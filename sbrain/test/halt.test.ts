// Kill switch (issue #13; SECURITY.md §9.8, D-24, D-59). Zero-tolerance: the sentinel is written before anything
// else; registered children die within 1 s of the sentinel appearing; nothing executes while halted, and an
// approval given before the halt never executes after the resume (R6 freeze drill); the proxy answers 403 (D-148).

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { killAll, liveCount, register } from '../src/core/children.js';
import type { Sql } from '../src/core/db.js';
import { m0Registry } from '../src/gate/actions.js';
import { approve, getCard, openSession, propose, runOutbox, type GateDeps } from '../src/gate/gateway.js';
import { clearHalt, haltFlag, reconcileHalt, setHalt } from '../src/gate/halt.js';
import { haltAll, resumeAll } from '../src/halt/halt.js';
import { startHaltReconciler } from '../src/halt/reconcile.js';
import { clearSentinel, haltSentinelPath, readSentinel, sentinelHash, writeSentinel } from '../src/halt/sentinel.js';
import { startHaltWatcher, type SentinelWatch } from '../src/halt/watch.js';
import { createMeteringProxy } from '../src/llmproxy/proxy.js';
import { pgMeterStore } from '../src/llmproxy/store.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const tmp = mkdtempSync(join(tmpdir(), 'sbrain-halt-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const freshSentinel = (): string => join(tmp, `case${n++}`, 'HALT');

function sleeper(): ChildProcess {
  return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
}
const exited = (c: ChildProcess): Promise<number> => new Promise((resolve) => {
  if (c.exitCode !== null || c.signalCode !== null) resolve(Date.now());
  else c.once('exit', () => resolve(Date.now()));
});

describe('halt sentinel and child processes', () => {
  let watch: SentinelWatch | null = null;
  afterEach(() => {
    watch?.stop();
    watch = null;
    killAll();
  });

  it('the path comes from SBRAIN_HALT_SENTINEL, default /run/sbrain/halt/HALT', () => {
    expect(haltSentinelPath({})).toBe('/run/sbrain/halt/HALT');
    expect(haltSentinelPath({ SBRAIN_HALT_SENTINEL: '/x/HALT' })).toBe('/x/HALT');
  });

  it('writes the sentinel before touching the DB, and still halts when the DB is down', async () => {
    const sentinel = freshSentinel();
    let presentWhenDbCalled: boolean | null = null;
    const deadDb = {
      begin: () => {
        presentWhenDbCalled = existsSync(sentinel);
        return Promise.reject(new Error('ECONNREFUSED'));
      },
    } as unknown as Sql;
    const r = await haltAll({ sentinel, sql: deadDb, killAll: () => 0 }, { actor: 'owner:cli', reason: 'test' });
    expect(presentWhenDbCalled).toBe(true);
    expect(r).toMatchObject({ sentinel: 'written', flag: 'failed' });
    expect(existsSync(sentinel)).toBe(true);
  });

  it('kills every registered child within 1 s of the sentinel appearing (fs.watch path)', async () => {
    const sentinel = freshSentinel();
    writeSentinel(sentinel, { by: 'test' });
    clearSentinel(sentinel); // the directory exists, so fs.watch is active
    const kids = [sleeper(), sleeper(), sleeper()];
    kids.forEach(register);
    expect(liveCount()).toBe(3);
    watch = startHaltWatcher({ sentinel });
    await new Promise((r) => setTimeout(r, 100));
    const t0 = Date.now();
    writeSentinel(sentinel, { by: 'test' });
    const ends = await Promise.all(kids.map(exited));
    expect(Math.max(...ends) - t0).toBeLessThan(1000);
    expect(kids.every((k) => k.signalCode === 'SIGKILL')).toBe(true);
    expect(liveCount()).toBe(0);
  });

  it('kills within 1 s by polling when the directory does not exist yet, and kills children registered later', async () => {
    const sentinel = freshSentinel(); // its directory is created by the halt itself
    const kid = sleeper();
    register(kid);
    watch = startHaltWatcher({ sentinel });
    const t0 = Date.now();
    const r = await haltAll({ sentinel, sql: null, killAll: () => 0 }, { actor: 'owner:cli' }); // another process's halt
    expect(r).toMatchObject({ sentinel: 'written', flag: 'skipped' });
    expect((await exited(kid)) - t0).toBeLessThan(1000);
    const late = sleeper(); // spawned while halted (a runner that did not check)
    register(late);
    const t1 = Date.now();
    expect((await exited(late)) - t1).toBeLessThan(1000);
  });
});

describe.skipIf(!TEST_DB_URL)('halt with the gate and the proxy (live database)', () => {
  let db: FreshDb;
  const sentinel = join(tmp, 'db', 'HALT');
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'UTC', haltSentinel: sentinel };

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('cos', 'cos', 'step', '{}', ${'0'.repeat(64)})`;
    await db.sql`INSERT INTO known_recipients (recipient, via) VALUES ('chat:general', 'seed')`;
  });
  afterAll(async () => {
    const [row] = await db.sql<{ broken: string | null }[]>`SELECT audit_verify()::text AS broken`;
    expect(row?.broken ?? null).toBeNull();
    await db.drop();
  });
  afterEach(async () => {
    clearSentinel(sentinel);
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
  });

  const sent = async () => Number((await db.sql`SELECT count(*)::int AS n FROM sim_outbox`)[0]?.['n']);
  async function approvedCard(text: string): Promise<string> {
    const s = await openSession(db.sql, gate, { agentId: 'cos', domain: 'synthetic', originChannel: 'event', ttlSeconds: 600, budgetTokens: 1000 });
    const p = await propose(db.sql, gate, { sessionId: s.id, caseId: null, what: 'w', why: 'y', recommend: 'r',
      actions: [{ type: 'chat.send', params: { channel: 'general', thread_key: null, text } }] });
    if (!p.ok) throw new Error('propose failed');
    const h = (await getCard(db.sql, gate, p.proposalId))?.renderedHash.slice(0, 8) ?? '';
    expect(await approve(db.sql, gate, { proposalId: p.proposalId, renderedHash: h, channel: 'telegram' })).toMatchObject({ ok: true });
    return p.proposalId;
  }

  it('R6: /halt between approval and execution → nothing executes, then or after the resume', async () => {
    const id = await approvedCard('approved before the halt');
    const before = await sent();
    const r = await haltAll({ sentinel, sql: db.sql, killAll: () => 0 }, { actor: 'owner:telegram', reason: 'drill' });
    expect(r).toMatchObject({ sentinel: 'written', flag: 'set', revokedApprovals: 1 });
    const [flag] = await db.sql`SELECT value->>'level' AS level FROM system_flags WHERE key = 'halt'`;
    expect(flag?.['level']).toBe('hard');
    expect(await runOutbox(db.sql, gate)).toEqual([]); // the queued execution was failed by the revocation
    const [p] = await db.sql`SELECT status FROM proposals WHERE id = ${id}`;
    expect(p?.['status']).toBe('invalidated');
    const [ap] = await db.sql`SELECT revoked_at FROM approvals WHERE proposal_id = ${id}`;
    expect(ap?.['revoked_at']).toBeInstanceOf(Date);

    const rs = await resumeAll({ sentinel, sql: db.sql }, { actor: 'owner:cli' });
    expect(rs).toEqual({ flag: 'cleared', sentinel: 'cleared', revokedApprovals: 0, errors: [] });
    expect(existsSync(sentinel)).toBe(false);
    await runOutbox(db.sql, gate);
    expect(await sent()).toBe(before);
    const events = await db.sql`SELECT event FROM audit_log WHERE event LIKE 'system.%' ORDER BY seq`;
    expect(events.map((e) => e['event'])).toEqual(['system.halt', 'system.resume']);
  });

  it('the sentinel alone (DB flag still none) stops approving and executing', async () => {
    const id = await approvedCard('queued, then the sentinel appears');
    const before = await sent();
    writeSentinel(sentinel, { by: 'test' });
    expect(await runOutbox(db.sql, gate)).toEqual([{ actionId: expect.any(String), status: 'skipped', reason: 'halted' }]);
    expect(await sent()).toBe(before);
    const s = await openSession(db.sql, gate, { agentId: 'cos', domain: 'synthetic', originChannel: 'event', ttlSeconds: 600, budgetTokens: 1000 });
    const p = await propose(db.sql, gate, { sessionId: s.id, caseId: null, what: 'w', why: 'y', recommend: 'r',
      actions: [{ type: 'chat.send', params: { channel: 'general', thread_key: null, text: 'during halt' } }] });
    expect(p).toMatchObject({ ok: false, denied: [{ seq: 0, reason: 'halted' }] });
    // Removed by hand (no resume, no serve to reconcile): the gate alone lets the approval run again.
    clearSentinel(sentinel);
    expect((await runOutbox(db.sql, gate)).map((o) => o.status)).toEqual(['succeeded']);
    const [row] = await db.sql`SELECT status FROM proposals WHERE id = ${id}`;
    expect(row?.['status']).toBe('approved');
  });

  it('D-216: a halt that never reached the DB is reconciled late (flag hard, approval revoked), once', async () => {
    const id = await approvedCard('approved, then a halt with the DB down');
    const before = await sent();
    writeSentinel(sentinel, { by: 'owner:cli', reason: 'db down' });
    const hash = sentinelHash(readSentinel(sentinel) ?? '');
    expect(await reconcileHalt(db.sql, { actor: 'system:halt-sentinel', reason: 'db down', sentinelHash: hash }))
      .toEqual({ changed: true, revoked: [id] });
    expect(await reconcileHalt(db.sql, { actor: 'system:halt-sentinel', sentinelHash: hash })).toEqual({ changed: false, revoked: [] });
    expect(await haltFlag(db.sql)).toEqual({ level: 'hard', reason: 'db down' });
    const rs = await resumeAll({ sentinel, sql: db.sql }, { actor: 'owner:cli' });
    expect(rs).toEqual({ flag: 'cleared', sentinel: 'cleared', revokedApprovals: 0, errors: [] });
    expect(await runOutbox(db.sql, gate)).toEqual([]);
    expect(await sent()).toBe(before);
    const [halt] = await db.sql`SELECT actor, payload FROM audit_log WHERE event = 'system.halt' ORDER BY seq DESC LIMIT 1`;
    expect(halt).toMatchObject({ actor: 'system:halt-sentinel', payload: { reconciled: true, revoked: 1 } });
  });

  it('D-238: a /halt the reconciler beat to the DB still reports the approvals this halt revoked, and owns the flag', async () => {
    const id = await approvedCard('approved, then /halt races the reconciler');
    writeSentinel(sentinel, { by: 'owner:telegram', reason: 'race' });
    const hash = sentinelHash(readSentinel(sentinel) ?? '');
    expect(await reconcileHalt(db.sql, { actor: 'system:halt-sentinel', reason: 'race', sentinelHash: hash }))
      .toEqual({ changed: true, revoked: [id] });
    expect(await setHalt(db.sql, { actor: 'owner:telegram', reason: 'race' })).toEqual({ revoked: [id] });
    const [f] = await db.sql<{ by: string }[]>`SELECT updated_by AS by FROM system_flags WHERE key = 'halt'`;
    expect(f?.by).toBe('owner:telegram');
    await resumeAll({ sentinel, sql: db.sql }, { actor: 'owner:cli' });
  });

  it('D-216: the reconciler leaves a resume in progress alone (flag cleared for this sentinel, sentinel not yet removed)', async () => {
    writeSentinel(sentinel, { by: 'owner:cli' });
    const hash = sentinelHash(readSentinel(sentinel) ?? '');
    await clearHalt(db.sql, { actor: 'owner:cli', sentinelHash: hash }); // resume step 1; step 2 removes the sentinel
    expect(await reconcileHalt(db.sql, { actor: 'system:halt-sentinel', sentinelHash: hash })).toEqual({ changed: false, revoked: [] });
    expect((await haltFlag(db.sql))?.level).toBe('none');
    writeSentinel(sentinel, { by: 'owner:cli', at: new Date(Date.now() + 1000) }); // a new halt: another sentinel
    expect(await reconcileHalt(db.sql, { actor: 'system:halt-sentinel', sentinelHash: sentinelHash(readSentinel(sentinel) ?? '') }))
      .toMatchObject({ changed: true });
  });

  it('D-216: with no serve to reconcile, the resume revokes what the halt could not', async () => {
    const id = await approvedCard('approved, halted with the DB down, no serve running');
    const before = await sent();
    writeSentinel(sentinel, { by: 'owner:cli' }); // the flag step failed: the flag is still none
    const rs = await resumeAll({ sentinel, sql: db.sql }, { actor: 'owner:cli' });
    expect(rs).toEqual({ flag: 'cleared', sentinel: 'cleared', revokedApprovals: 1, errors: [] });
    expect(await runOutbox(db.sql, gate)).toEqual([]);
    expect(await sent()).toBe(before);
    const [p] = await db.sql`SELECT status FROM proposals WHERE id = ${id}`;
    expect(p?.['status']).toBe('invalidated');
  });

  it('D-216: serve\'s reconciler writes the halt as soon as the sentinel appears', async () => {
    const id = await approvedCard('approved, then the sentinel alone');
    const rec = startHaltReconciler({ sql: db.sql, sentinel, pollMs: 50 });
    try {
      writeSentinel(sentinel, { by: 'owner:cli' });
      const end = Date.now() + 5_000;
      while ((await haltFlag(db.sql))?.level !== 'hard' && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
      expect((await haltFlag(db.sql))?.level).toBe('hard');
      const [p] = await db.sql`SELECT status FROM proposals WHERE id = ${id}`;
      expect(p?.['status']).toBe('invalidated');
    } finally {
      rec.stop();
    }
  });

  it('the metering proxy aborts an in-flight stream within 1 s of the sentinel appearing, and settles it', async () => {
    const upstream: Server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: message_start\ndata: {"type":"message_start","message":{"model":"m","usage":{"input_tokens":5,"output_tokens":1}}}\n\n');
      // …then a long thinking stream that never ends on its own
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const store = pgMeterStore(db.sql, { haltSentinel: sentinel });
    const proxy = createMeteringProxy({ store, haltSentinel: sentinel,
      upstream: new URL(`http://127.0.0.1:${(upstream.address() as AddressInfo).port}`) });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    const port = (proxy.address() as AddressInfo).port;
    const s = await openSession(db.sql, gate, { agentId: 'cos', domain: 'synthetic', originChannel: 'event', ttlSeconds: 600, budgetTokens: 1000 });
    try {
      const { done: ended } = await new Promise<{ done: Promise<number> }>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path: '/v1/messages', method: 'POST',
          headers: { 'content-type': 'application/json', 'x-sbrain-session': s.token } }, (res) => {
          const done = new Promise<number>((r) => {
            res.on('close', () => r(Date.now()));
            res.on('error', () => r(Date.now()));
          });
          res.once('data', () => resolve({ done })); // the stream is flowing
          res.resume();
        });
        req.on('error', reject);
        req.end('{"model":"m","max_tokens":1,"messages":[]}');
      });
      const t0 = Date.now();
      writeSentinel(sentinel, { by: 'test' });
      expect((await ended) - t0).toBeLessThan(1000);
      await new Promise((r) => setTimeout(r, 100));
      const [row] = await db.sql`SELECT incomplete, tokens FROM ledger WHERE session_id = ${s.id}`;
      expect(row).toMatchObject({ incomplete: true });
    } finally {
      proxy.closeAllConnections();
      upstream.closeAllConnections();
      await new Promise<void>((r) => proxy.close(() => r()));
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });

  it('the metering proxy answers 403 while the sentinel exists, without calling upstream', async () => {
    let upstreamCalls = 0;
    const upstream: Server = createServer((_req, res) => {
      upstreamCalls++;
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const store = pgMeterStore(db.sql, { haltSentinel: sentinel });
    const proxy = createMeteringProxy({ store, upstream: new URL(`http://127.0.0.1:${(upstream.address() as AddressInfo).port}`) });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    const port = (proxy.address() as AddressInfo).port;
    const s = await openSession(db.sql, gate, { agentId: 'cos', domain: 'synthetic', originChannel: 'event', ttlSeconds: 600, budgetTokens: 1000 });
    const post = () => new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/v1/messages', method: 'POST',
        headers: { 'content-type': 'application/json', 'x-sbrain-session': s.token } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end('{"model":"m","max_tokens":1,"messages":[]}');
    });
    try {
      await haltAll({ sentinel, sql: null, killAll: () => 0 }, { actor: 'owner:cli' });
      expect(await post()).toBe(403); // not 503: Claude Code retries 5xx (D-148)
      expect(upstreamCalls).toBe(0);
      clearSentinel(sentinel);
      expect(await post()).toBe(200);
      expect(upstreamCalls).toBe(1);
    } finally {
      proxy.closeAllConnections();
      upstream.closeAllConnections();
      await new Promise<void>((r) => proxy.close(() => r()));
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });
});

describe('halt with the DB stopped', () => {
  it('D-217: the proxy refuses on the sentinel before any DB read (a stalled DB never holds a request)', async () => {
    const sentinel = freshSentinel();
    const never = <T>(): Promise<T> => new Promise<T>(() => {}); // a stopped DB: every query hangs
    const store = { resolve: never, spent: never, halted: never, planWindows: never, settle: never, observePlan: never };
    const proxy = createMeteringProxy({ store, haltSentinel: sentinel, upstream: new URL('http://127.0.0.1:9') });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    const port = (proxy.address() as AddressInfo).port;
    try {
      writeSentinel(sentinel, { by: 'test' });
      const t0 = Date.now();
      const status = await new Promise<number>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path: '/v1/messages', method: 'POST',
          headers: { 'content-type': 'application/json', 'x-sbrain-session': 'x'.repeat(43) } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on('error', reject);
        req.end('{}');
      });
      expect(status).toBe(403);
      expect(Date.now() - t0).toBeLessThan(500);
    } finally {
      proxy.closeAllConnections();
      await new Promise<void>((r) => proxy.close(() => r()));
    }
  });
});
