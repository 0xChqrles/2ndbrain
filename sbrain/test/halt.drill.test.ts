// S-halt drill (M4, issue #37; ARCHITECTURE.md §13.2 invariant 7 and "S-halt drill, as built"; ACTIONS.md §9.8;
// D-216, D-217): halt stops actions and model calls, in-flight streams included, within 1 s, even with the DB stopped
// or serve SIGSTOPped. Real processes throughout:
//   - `sbrain serve` as a child (test/support/halt-drill-child.ts) on a fresh database reached through a TCP link the
//     test controls (DbLink below): stalling it is a stopped PostgreSQL (connections accepted, nothing answered,
//     everything delivered on restore) without touching the shared test server;
//   - a model call streaming slowly through serve's metering proxy from a mock upstream that never ends on its own;
//   - an agent session started the way the Lead harness starts one (a host process leading its own group) whose
//     stand-in `claude` put a tool child in a process group of its own; that grandchild's TCP connection to the test
//     closes when it dies, so halt must reach it through the session's process tree (D-273);
//   - a Codex session opened through the codex driver (plan C5, D-301): a stand-in `codex app-server` (the fake
//     app-server) mid-turn, whose tool child runs in a session of its own (setsid) and holds a second connection;
//   - an approved action held in the outbox: approved through the test's own connection while serve could not run it,
//     and a reply queued without an approval (the default, D-258): the halt cancels both (G6);
//   - the real `sbrain halt` and `sbrain resume --confirm` CLIs as processes.
// Measured times are printed (`S-halt drill …`) and asserted: stream aborted, upstream call dropped and stand-in dead
// within 1 s of the sentinel (DB stopped) or of SIGCONT (serve stopped); nothing executes, then or after the resume.
//
// About 13 s; skipped without SBRAIN_TEST_DATABASE_URL. `pnpm test` runs it after the main run, with the crash harness
// (child processes and timing assertions stay out of the parallel main run); `pnpm test:halt-drill` runs it alone.

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, request, type IncomingMessage, type Server } from 'node:http';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Sql } from '../src/core/db.js';
import { gateRegistry } from '../src/gate/actions.js';
import { approve, getCard, openSession, propose, type GateDeps } from '../src/gate/gateway.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const SBRAIN_DIR = fileURLToPath(new URL('..', import.meta.url));
const CHILD = fileURLToPath(new URL('./support/halt-drill-child.ts', import.meta.url));
const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));

// ─────────────────────────────── the DB link ───────────────────────────────

/** A TCP relay in front of PostgreSQL. stall(): stop reading both ways and hold new connections; restore(): go on. */
class DbLink {
  readonly #server = createServer((c) => this.#accept(c));
  readonly #pairs = new Set<{ client: Socket; upstream: Socket | null }>();
  #stalled = false;
  readonly #host: string;
  readonly #targetPort: number;
  port = 0;
  constructor(host: string, targetPort: number) {
    this.#host = host;
    this.#targetPort = targetPort;
  }

  async start(): Promise<void> {
    await new Promise<void>((r) => this.#server.listen(0, '127.0.0.1', r));
    this.port = (this.#server.address() as AddressInfo).port;
  }

  #accept(client: Socket): void {
    const pair = { client, upstream: null as Socket | null };
    this.#pairs.add(pair);
    client.on('error', () => {});
    client.on('close', () => {
      pair.upstream?.destroy();
      this.#pairs.delete(pair);
    });
    client.pause();
    if (!this.#stalled) this.#connect(pair);
  }

  #connect(pair: { client: Socket; upstream: Socket | null }): void {
    const up = connect(this.#targetPort, this.#host);
    pair.upstream = up;
    up.on('error', () => pair.client.destroy());
    up.on('close', () => pair.client.destroy());
    up.on('data', (d: Buffer) => pair.client.write(d));
    pair.client.on('data', (d: Buffer) => up.write(d));
    pair.client.resume();
  }

  stall(): void {
    this.#stalled = true;
    for (const p of this.#pairs) {
      p.client.pause();
      p.upstream?.pause();
    }
  }

  restore(): void {
    this.#stalled = false;
    for (const p of this.#pairs) {
      if (p.upstream === null) this.#connect(p);
      else {
        p.client.resume();
        p.upstream.resume();
      }
    }
  }

  async close(): Promise<void> {
    for (const p of this.#pairs) {
      p.client.destroy();
      p.upstream?.destroy();
    }
    await new Promise<void>((r) => this.#server.close(() => r()));
  }
}

// ─────────────────────────────── the slow upstream ───────────────────────────────

interface Upstream {
  url: string;
  /** One entry per request that reached it: when it arrived and when its connection closed. */
  calls: { at: number; closedAt: number | null }[];
  close(): Promise<void>;
}

/** A Messages API stand-in whose stream never ends: message_start, then a ping every 50 ms (a long thinking stream). */
async function slowUpstream(): Promise<Upstream> {
  const calls: Upstream['calls'] = [];
  const server: Server = createHttpServer((req, res) => {
    const call = { at: Date.now(), closedAt: null as number | null };
    calls.push(call);
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: message_start\ndata: {"type":"message_start","message":{"model":"m","usage":{"input_tokens":5,"output_tokens":1}}}\n\n');
    const timer = setInterval(() => res.write('event: ping\ndata: {"type":"ping"}\n\n'), 50);
    res.on('close', () => {
      clearInterval(timer);
      call.closedAt = Date.now();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

// ─────────────────────────────── processes ───────────────────────────────

interface Serve {
  proc: ChildProcess;
  proxyUrl: string;
  standInPid: number;
  codexStandInPid: number;
  stderr: () => string;
  exited: Promise<unknown>;
}

async function startServeChild(env: Record<string, string>): Promise<Serve> {
  const proc = spawn(process.execPath, ['--import', 'tsx', CHILD], {
    cwd: SBRAIN_DIR, env: { ...process.env, SBRAIN_ENV: 'dev', SBRAIN_CRASH_AT: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = '';
  let out = '';
  proc.stderr?.on('data', (b: Buffer) => { err += b.toString('utf8'); });
  const exited = new Promise((resolve) => proc.once('exit', resolve));
  const line = await new Promise<string>((resolve, reject) => {
    proc.stdout?.on('data', (b: Buffer) => {
      out += b.toString('utf8');
      const m = /^ready .*$/m.exec(out);
      if (m) resolve(m[0]);
    });
    void exited.then(() => reject(new Error(`serve exited before ready:\n${err.slice(-3000)}`)));
  });
  const [, proxyUrl = '', pid = '0', codexPid = '0'] = line.split(' ');
  return { proc, proxyUrl, standInPid: Number(pid), codexStandInPid: Number(codexPid), stderr: () => err, exited };
}

interface CliRun {
  code: number | null;
  stdout: string;
  stderr: string;
  startedAt: number;
  endedAt: number;
}

function runCli(args: string[], env: Record<string, string>): Promise<CliRun> {
  const startedAt = Date.now();
  const proc = spawn(process.execPath, ['--import', 'tsx', MAIN, ...args], {
    cwd: SBRAIN_DIR, env: { ...process.env, SBRAIN_ENV: 'dev', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  proc.stdout?.on('data', (b: Buffer) => { stdout += b.toString('utf8'); });
  proc.stderr?.on('data', (b: Buffer) => { stderr += b.toString('utf8'); });
  return new Promise((resolve) => proc.once('exit', (code) => resolve({ code, stdout, stderr, startedAt, endedAt: Date.now() })));
}

const HOLDERS = ['claude', 'codex'] as const;

/**
 * The test's end of the stand-ins' TCP connections, told apart by the tag each writes first: `died.<tag>` resolves with
 * the time that connection closed (its holder died); `connected()` says whether both are up.
 */
async function heartbeat(): Promise<{ port: number; died: Record<(typeof HOLDERS)[number], Promise<number>>; connected(): boolean;
  close(): Promise<void> }> {
  const resolvers = new Map<string, (t: number) => void>();
  const up = new Set<string>();
  const died = Object.fromEntries(HOLDERS.map((h) => [h, new Promise<number>((r) => { resolvers.set(h, r); })])) as
    Record<(typeof HOLDERS)[number], Promise<number>>;
  const server = createServer((s) => {
    let tag = '';
    let buf = '';
    s.setEncoding('utf8');
    s.on('data', (c: string) => {
      if (tag !== '') return;
      buf += c;
      if (buf.includes('\n')) {
        tag = buf.slice(0, buf.indexOf('\n'));
        up.add(tag);
      }
    });
    s.on('error', () => {});
    s.on('close', () => resolvers.get(tag)?.(Date.now()));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as AddressInfo).port,
    died,
    connected: () => HOLDERS.every((h) => up.has(h)),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

interface Stream {
  chunks: () => number;
  lastChunkAt: () => number;
  /** When the client's response ended, and whether it was complete (an abort is not). */
  ended: Promise<{ at: number; complete: boolean }>;
}

/** A model call through serve's metering proxy; resolves once the stream is flowing. */
function openStream(proxyUrl: string, token: string): Promise<Stream> {
  const u = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    let chunks = 0;
    let lastChunkAt = 0;
    const req = request({ host: u.hostname, port: u.port, path: '/v1/messages', method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sbrain-session': token } }, (res: IncomingMessage) => {
      const ended = new Promise<{ at: number; complete: boolean }>((r) => {
        res.on('close', () => r({ at: Date.now(), complete: res.complete }));
      });
      res.on('error', () => {});
      res.on('data', () => {
        chunks++;
        lastChunkAt = Date.now();
        if (chunks === 2) resolve({ chunks: () => chunks, lastChunkAt: () => lastChunkAt, ended });
      });
    });
    req.on('error', (e) => { if (chunks < 2) reject(e); });
    req.end('{"model":"m","max_tokens":1024,"stream":true,"messages":[]}');
  });
}

/** One request to the proxy; its status and how long it took (a halted proxy answers at once). */
function postOnce(proxyUrl: string, token: string): Promise<{ status: number; ms: number }> {
  const u = new URL(proxyUrl);
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const req = request({ host: u.hostname, port: u.port, path: '/v1/messages', method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sbrain-session': token } }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, ms: Date.now() - t0 });
      res.destroy();
    });
    req.setTimeout(5_000, () => req.destroy(new Error('no answer within 5 s')));
    req.on('error', reject);
    req.end('{"model":"m","max_tokens":1,"messages":[]}');
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor(what: string, fn: () => Promise<boolean>, ms: number): Promise<number> {
  const end = Date.now() + ms;
  for (;;) {
    if (await fn()) return Date.now();
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

// ─────────────────────────────── the world ───────────────────────────────

interface Drill {
  db: FreshDb;
  link: DbLink;
  linkUrl: string;
  upstream: Upstream;
  hb: Awaited<ReturnType<typeof heartbeat>>;
  serve: Serve;
  dataDir: string;
  sentinel: string;
  gate: GateDeps;
  cliEnv: Record<string, string>;
}

async function setUp(): Promise<Drill> {
  const db = await freshDb();
  await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('cos', 'cos', 'step', '{}', ${'0'.repeat(64)})`;
  const target = new URL(db.url);
  const link = new DbLink(target.hostname, Number(target.port || 5432));
  await link.start();
  const linkUrl = new URL(db.url);
  linkUrl.hostname = '127.0.0.1';
  linkUrl.port = String(link.port);
  const upstream = await slowUpstream();
  const hb = await heartbeat();
  const dataDir = mkdtempSync(join(tmpdir(), 'sbrain-drill-'));
  const sentinel = join(dataDir, 'halt', 'HALT');
  mkdirSync(join(dataDir, 'halt'), { recursive: true }); // as tmpfiles.d makes it on the VPS
  const serve = await startServeChild({ DRILL_DB_URL: linkUrl.toString(), DRILL_DATA_DIR: dataDir, DRILL_UPSTREAM: upstream.url,
    DRILL_HEARTBEAT_PORT: String(hb.port) });
  await waitFor('both stand-ins connected', async () => hb.connected(), 10_000);
  return { db, link, linkUrl: linkUrl.toString(), upstream, hb, serve, dataDir, sentinel,
    gate: { registry: gateRegistry(), timeZone: 'UTC', haltSentinel: sentinel },
    cliEnv: { SBRAIN_DATABASE_URL: linkUrl.toString(), SBRAIN_HALT_SENTINEL: sentinel, SBRAIN_DATA_DIR: dataDir } };
}

async function tearDown(d: Drill): Promise<void> {
  const p = d.serve.proc;
  if (p.exitCode === null && p.signalCode === null) {
    p.kill('SIGCONT');
    p.kill('SIGKILL');
  }
  await d.serve.exited;
  for (const pid of [d.serve.standInPid, d.serve.codexStandInPid]) {
    try {
      process.kill(pid, 'SIGKILL'); // only if a failed drill left it running
    } catch {
      // gone, as it should be
    }
  }
  d.link.restore();
  await d.hb.close();
  await d.upstream.close();
  await d.link.close();
  await d.db.drop();
  rmSync(d.dataDir, { recursive: true, force: true });
}

/** A card approved through the test's own connection: its chat.send waits in the outbox for serve. */
async function approvedCard(sql: Sql, gate: GateDeps, text: string): Promise<string> {
  const s = await openSession(sql, gate, { agentId: 'cos', domain: 'synthetic', originChannel: 'event', ttlSeconds: 600, budgetTokens: 1000 });
  const p = await propose(sql, gate, { ask: true, sessionId: s.id, caseId: null, what: 'w', why: 'y', recommend: 'r',
    actions: [{ type: 'chat.send', params: { channel: 'general', thread_key: null, text } }] });
  if (!p.ok) throw new Error(`propose failed: ${JSON.stringify(p)}`);
  const h = (await getCard(sql, gate, p.proposalId))?.renderedHash.slice(0, 8) ?? '';
  const a = await approve(sql, gate, { proposalId: p.proposalId, renderedHash: h, channel: 'telegram' });
  if (!a.ok) throw new Error(`approve failed: ${JSON.stringify(a)}`);
  return p.proposalId;
}

/** A reply queued without a card (the default, D-241, D-258): its chat.send waits in the outbox for serve. */
async function queuedAuto(sql: Sql, gate: GateDeps, text: string): Promise<string> {
  const s = await openSession(sql, gate, { agentId: 'cos', domain: 'synthetic', originChannel: 'event', ttlSeconds: 600, budgetTokens: 1000 });
  const p = await propose(sql, gate, { sessionId: s.id, caseId: null, what: 'w', why: 'y', recommend: 'r',
    actions: [{ type: 'chat.send', params: { channel: 'general', thread_key: null, text } }] });
  if (!p.ok || p.status !== 'approved') throw new Error(`propose failed: ${JSON.stringify(p)}`);
  return p.proposalId;
}

async function streamSession(d: Drill): Promise<string> {
  const s = await openSession(d.db.sql, d.gate, { agentId: 'cos', domain: 'synthetic', originChannel: 'event', ttlSeconds: 600,
    budgetTokens: 10_000_000 });
  return s.token;
}

const sentinelAt = (path: string): number => Date.parse((JSON.parse(readFileSync(path, 'utf8')) as { at: string }).at);
const sends = async (sql: Sql): Promise<number> => (await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM sim_outbox`)[0]?.n ?? -1;
const flagLevel = async (sql: Sql): Promise<string | null> =>
  (await sql<{ level: string | null }[]>`SELECT value->>'level' AS level FROM system_flags WHERE key = 'halt'`)[0]?.level ?? null;

/** Neither the approved card nor the auto-queued reply ran: both bundles stopped (G6), the approval revoked. */
async function assertNothingRan(sql: Sql, [asked, auto]: readonly [string, string]): Promise<void> {
  expect(await sends(sql)).toBe(0);
  const ps = await sql<{ id: string; status: string }[]>`SELECT id, status FROM proposals WHERE id IN (${asked}, ${auto}) ORDER BY id`;
  expect(ps.map((p) => p.status)).toEqual(['invalidated', 'invalidated']);
  const [a] = await sql<{ revoked: boolean }[]>`SELECT revoked_at IS NOT NULL AS revoked FROM approvals WHERE proposal_id = ${asked}`;
  expect(a?.revoked).toBe(true);
  expect(await sql`SELECT error FROM executions x JOIN actions a ON a.id = x.action_id WHERE a.proposal_id IN (${asked}, ${auto})`)
    .toEqual([{ error: 'cancelled:halted' }, { error: 'cancelled:halted' }]);
  expect(await sql`SELECT status FROM executions WHERE status NOT IN ('failed', 'cancelled')`).toEqual([]);
}

/**
 * Resume through the real CLI, then give the outbox a second (ten ticks): neither the approval given before the halt nor
 * the reply queued without one may run.
 */
async function resumeAndCheck(d: Drill, proposalIds: readonly [string, string]): Promise<CliRun> {
  const r = await runCli(['resume', '--confirm', 'drill over'], d.cliEnv);
  expect(r.code, r.stderr).toBe(0);
  expect(r.stdout).toMatch(/DB flag cleared; sentinel cleared/);
  expect(await flagLevel(d.db.sql)).toBe('none');
  await sleep(1_000);
  await assertNothingRan(d.db.sql, proposalIds);
  return r;
}

// ─────────────────────────────── the drill ───────────────────────────────

describe.skipIf(!TEST_DB_URL)('S-halt drill (M4): halt within 1 s with the DB stopped or serve SIGSTOPped', () => {
  it('DB stopped: the CLI halts on the sentinel alone; stream, children and outbox stop within 1 s; neither the approval nor the queued reply runs (R6, G6)', async () => {
    const d = await setUp();
    try {
      const token = await streamSession(d);
      const stream = await openStream(d.serve.proxyUrl, token);
      expect(d.upstream.calls).toHaveLength(1);

      // PostgreSQL stops. The stream keeps flowing: it never needed the DB.
      d.link.stall();
      const before = stream.chunks();
      await sleep(300);
      expect(stream.chunks()).toBeGreaterThan(before);
      // The owner had approved a card that serve could not run yet, and a reply was queued without one: both wait in
      // the outbox.
      const proposalIds = [await approvedCard(d.db.sql, d.gate, 'approved before the halt, DB stopped'),
        await queuedAuto(d.db.sql, d.gate, 'queued before the halt, DB stopped')] as const;

      const haltRun = runCli(['halt', 'drill: DB stopped'], d.cliEnv);
      const t = await waitFor('the sentinel', async () => { try { return sentinelAt(d.sentinel) > 0; } catch { return false; } }, 15_000);
      const at = sentinelAt(d.sentinel);
      const end = await stream.ended;
      const died = await d.hb.died.claude;
      const codexDied = await d.hb.died.codex;
      const upstreamClosed = await waitFor('the upstream call dropped', async () => d.upstream.calls[0]?.closedAt != null, 2_000);
      const refused = await postOnce(d.serve.proxyUrl, token); // the DB is still stopped
      const halt = await haltRun;

      const times = { cliStartToSentinel: at - halt.startedAt, sentinelSeenByTest: t - at, streamAborted: end.at - at,
        upstreamDropped: (d.upstream.calls[0]?.closedAt ?? upstreamClosed) - at, standInDead: died - at, codexStandInDead: codexDied - at,
        newCallRefusedMs: refused.ms,
        cliTotal: halt.endedAt - halt.startedAt };
      console.log('S-halt drill, DB stopped (ms):', JSON.stringify(times));
      expect(end.complete).toBe(false);
      expect(times.streamAborted).toBeLessThan(1_000);
      expect(times.upstreamDropped).toBeLessThan(1_000);
      expect(times.standInDead).toBeLessThan(1_000);
      expect(times.codexStandInDead).toBeLessThan(1_000);
      expect(refused.status).toBe(403);
      expect(refused.ms).toBeLessThan(500);
      expect(d.upstream.calls).toHaveLength(1); // nothing new reached upstream
      // The CLI: sentinel written, flag step failed (the DB is stopped), exit 0.
      expect(halt.code, halt.stderr).toBe(0);
      expect(halt.stdout).toMatch(/sentinel written .*; DB flag failed/);
      expect(await sends(d.db.sql)).toBe(0);
      expect(await flagLevel(d.db.sql)).toBe('none'); // the halt never reached the DB

      // PostgreSQL is back: serve writes the halt to the DB itself (D-216) and stops both bundles.
      const restored = Date.now();
      d.link.restore();
      const reconciled = await waitFor('the reconciled halt flag', async () => (await flagLevel(d.db.sql)) === 'hard', 10_000);
      console.log('S-halt drill, DB stopped: halt reconciled after the DB came back (ms):', reconciled - restored);
      await sleep(500);
      await assertNothingRan(d.db.sql, proposalIds);
      const [audit] = await d.db.sql`SELECT actor, payload FROM audit_log WHERE event = 'system.halt'`;
      expect(audit).toMatchObject({ actor: 'system:halt-sentinel', payload: { reconciled: true, revoked: 2, reason: 'drill: DB stopped' } });

      // The resume brings nothing back: the owner restarts or re-approves on purpose.
      await resumeAndCheck(d, proposalIds);
      expect((await postOnce(d.serve.proxyUrl, token)).status).toBe(200); // model calls flow again
      expect(d.serve.stderr()).toContain('halt reached the DB late');
    } catch (err) {
      throw new Error(`${err instanceof Error ? err.message : String(err)}\n--- serve stderr ---\n${d.serve.stderr().slice(-4000)}`, { cause: err });
    } finally {
      await tearDown(d);
    }
  }, 60_000);

  it('serve SIGSTOPped: the CLI returns without serve; within 1 s of SIGCONT the stream, children and outbox stop', async () => {
    const d = await setUp();
    try {
      const token = await streamSession(d);
      const stream = await openStream(d.serve.proxyUrl, token);

      // serve freezes mid-stream: the stream stalls.
      d.serve.proc.kill('SIGSTOP');
      await sleep(200);
      const stalledAt = stream.chunks();
      await sleep(300);
      expect(stream.chunks()).toBe(stalledAt);
      const proposalIds = [await approvedCard(d.db.sql, d.gate, 'approved before the halt, serve stopped'),
        await queuedAuto(d.db.sql, d.gate, 'queued before the halt, serve stopped')] as const;

      // The halt CLI needs neither serve nor its locks: sentinel, flag and revocation, then exit.
      const halt = await runCli(['halt', 'drill: serve stopped'], d.cliEnv);
      const at = sentinelAt(d.sentinel);
      expect(halt.code, halt.stderr).toBe(0);
      expect(halt.stdout).toMatch(/sentinel written .*; DB flag set; approved actions stopped 2/);
      expect(await flagLevel(d.db.sql)).toBe('hard');
      await sleep(300);
      expect(stream.chunks()).toBe(stalledAt); // still frozen: nothing reacts until serve runs again

      const cont = Date.now();
      d.serve.proc.kill('SIGCONT');
      const end = await stream.ended;
      const died = await d.hb.died.claude;
      const codexDied = await d.hb.died.codex;
      await waitFor('the upstream call dropped', async () => d.upstream.calls[0]?.closedAt != null, 2_000);
      const refused = await postOnce(d.serve.proxyUrl, token);

      const times = { cliTotal: halt.endedAt - halt.startedAt, cliStartToSentinel: at - halt.startedAt,
        streamAborted: end.at - cont, upstreamDropped: (d.upstream.calls[0]?.closedAt ?? 0) - cont, standInDead: died - cont,
        codexStandInDead: codexDied - cont, newCallRefusedMs: refused.ms };
      console.log('S-halt drill, serve SIGSTOPped (ms after SIGCONT):', JSON.stringify(times));
      expect(times.cliTotal).toBeLessThan(5_000); // under setHalt's 5 s timeout: no step waited for serve
      expect(end.complete).toBe(false);
      expect(times.streamAborted).toBeLessThan(1_000);
      expect(times.upstreamDropped).toBeLessThan(1_000);
      expect(times.standInDead).toBeLessThan(1_000);
      expect(times.codexStandInDead).toBeLessThan(1_000);
      expect(refused.status).toBe(403);
      expect(d.upstream.calls).toHaveLength(1);

      await sleep(500);
      await assertNothingRan(d.db.sql, proposalIds);
      await resumeAndCheck(d, proposalIds);
      expect(d.serve.stderr()).not.toContain('halt reached the DB late'); // the CLI set the flag: nothing to reconcile
    } catch (err) {
      throw new Error(`${err instanceof Error ? err.message : String(err)}\n--- serve stderr ---\n${d.serve.stderr().slice(-4000)}`, { cause: err });
    } finally {
      await tearDown(d);
    }
  }, 60_000);
});
