// The owner's live view of a turn and its Stop (orch/turnlive.ts, D-434). First the registry alone: a late subscriber
// gets the buffer, then the rest; Stop aborts the turn's signal; `done` ends the view. Then owner turns end to end
// (live database): the fixture driver's events and a Claude session's text and tool labels reach the view through
// serve's owner-turn port; Stop kills a running Claude turn, the owner gets a "Stopped" reply, the job ends done with no
// retry; and a stopped turn is not run again after a worker restart between the stop and its reply (ACTIONS §9.8).

import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { planACredentials } from '../src/core/lanes.js';
import { m0Registry } from '../src/gate/actions.js';
import type { GateDeps } from '../src/gate/gateway.js';
import type { LeadEngine } from '../src/harness/driver.js';
import { drainJobs } from '../src/orch/jobs.js';
import { leadTurnStage, openAppThread, postOwnerMessage, STOPPED_REPLY, STOPPED_RUN } from '../src/orch/ownerturn.js';
import { createTurnLive, type LiveEvent, type TurnLive } from '../src/orch/turnlive.js';
import { createOwnerTurnPort } from '../src/serve/ownerturn.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const SYSTEM_DIR = fileURLToPath(new URL('../../system/', import.meta.url));

describe('the live view registry', () => {
  it('no turn: no view; a late subscriber gets the buffer then the rest; end sends done and drops the view', () => {
    const live = createTurnLive();
    expect(live.subscribe('t1', () => {})).toBeNull();
    expect(live.stop('t1')).toBe(false);
    const h = live.start('t1');
    h.emit({ kind: 'text', text: 'Looking.' });
    const a: LiveEvent[] = [];
    const off = live.subscribe('t1', (e) => a.push(e));
    h.emit({ kind: 'tool', label: 'Searching the memory' });
    h.emit({ kind: 'done', stopped: true }); // `done` is end()'s alone
    expect(a).toEqual([{ kind: 'text', text: 'Looking.' }, { kind: 'tool', label: 'Searching the memory' }]);
    off?.();
    h.emit({ kind: 'text', text: 'after unsubscribe' });
    expect(a).toHaveLength(2);
    const b: LiveEvent[] = [];
    live.subscribe('t1', (e) => b.push(e));
    expect(b).toHaveLength(3); // the whole buffer
    h.end();
    expect(b.at(-1)).toEqual({ kind: 'done', stopped: false });
    expect(live.subscribe('t1', () => {})).toBeNull();
    h.emit({ kind: 'text', text: 'too late' }); // an ended view takes nothing
    h.end(); // twice: a no-op
    expect(b).toHaveLength(4);
  });

  it('Stop aborts the running turn\'s signal; done says it was stopped; a throwing listener is dropped', () => {
    const live = createTurnLive();
    const h = live.start('t1');
    const other = live.start('t2');
    const seen: LiveEvent[] = [];
    live.subscribe('t1', () => { throw new Error('closed response'); });
    live.subscribe('t1', (e) => seen.push(e));
    h.emit({ kind: 'tool', label: 'Push the branch' });
    expect(live.stopped('t1')).toBe(false);
    expect(live.stop('t1')).toBe(true);
    expect(h.signal.aborted).toBe(true);
    expect(live.stopped('t1')).toBe(true);
    expect(other.signal.aborted).toBe(false); // only that thread's turn
    h.end();
    expect(seen).toEqual([{ kind: 'tool', label: 'Push the branch' }, { kind: 'done', stopped: true }]);
    expect(live.stopped('t1')).toBe(false);
  });

  it('a new turn of a thread ends one left running: its listeners get done', () => {
    const live = createTurnLive();
    const first = live.start('t1');
    const seen: LiveEvent[] = [];
    live.subscribe('t1', (e) => seen.push(e));
    const second = live.start('t1');
    expect(seen).toEqual([{ kind: 'done', stopped: false }]);
    first.end(); // the old handle no longer ends the new turn
    expect(live.subscribe('t1', () => {})).not.toBeNull();
    second.end();
  });
});

describe.skipIf(!TEST_DB_URL)('owner turns with a live view and Stop (live database)', () => {
  let db: FreshDb;
  let mcp: Server;
  let mcpUrl = '';
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-turnlive-test-')));
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'UTC' };

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES
      ('main', 'main', 'agent', ${db.sql.json({ workdir: 'knowledge', default_mode: 'quick' })}, ${'0'.repeat(64)})`;
    await db.sql.unsafe(`CREATE FUNCTION crash_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected failure on %', TG_TABLE_NAME; END $$`);
    // The fixture driver's MCP calls: an endpoint that answers initialize and every tool call with `{}`.
    mcp = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => { body += c.toString(); });
      req.on('end', () => {
        const m = JSON.parse(body) as { id?: number; method: string };
        if (m.id === undefined) { res.writeHead(202).end(); return; }
        const result = m.method === 'initialize' ? { protocolVersion: '2025-06-18' } : { content: [{ type: 'text', text: '{}' }] };
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
      });
    });
    await new Promise<void>((r) => mcp.listen(0, '127.0.0.1', r));
    mcpUrl = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}/mcp`;
  });
  afterAll(async () => {
    await new Promise((r) => mcp.close(r));
    await db.drop();
    rmSync(scratch, { recursive: true, force: true });
  });

  /** A live view that subscribes `seen` to every turn it starts, as the cockpit page would. */
  function watched(): { live: TurnLive; seen: LiveEvent[]; threads: string[] } {
    const inner = createTurnLive();
    const seen: LiveEvent[] = [];
    const threads: string[] = [];
    return { seen, threads, live: { ...inner, start: (id) => {
      const h = inner.start(id);
      threads.push(id);
      inner.subscribe(id, (e) => seen.push(e));
      return h;
    } } };
  }

  const port = (engine: LeadEngine, live: TurnLive) => createOwnerTurnPort({ sql: db.sql, engine, mcpUrl,
    mirrorsDir: join(scratch, 'mirrors'), worktreesDir: join(scratch, 'worktrees'), knowledgeDir: join(scratch, 'knowledge'),
    dataDir: join(scratch, 'data'), systemDir: SYSTEM_DIR, live });

  /** A stand-in `claude -p`: logs each start, says what it does, calls Bash, then answers, or hangs when told to. */
  function claudeStandIn(): { bin: string; starts: () => number } {
    const log = join(scratch, 'claude-starts.log');
    writeFileSync(log, '');
    const js = join(scratch, 'claude-live.cjs');
    writeFileSync(js, `
      const fs = require('node:fs');
      let input = '';
      process.stdin.on('data', (c) => { input += c; });
      process.stdin.on('end', () => {
        fs.appendFileSync(${JSON.stringify(log)}, 'x');
        const out = (o) => fs.writeSync(1, JSON.stringify(o) + '\\n');
        out({ type: 'system', subtype: 'init', tools: ['Bash'], mcp_servers: [], model: 'claude-opus-5-5' });
        out({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Pushing the branch.' },
          { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'git push', description: 'Push the branch' } }] } });
        if (input.includes('HANG')) { setInterval(() => {}, 1000); return; }
        out({ type: 'result', subtype: 'success', is_error: false, result: 'Pushed.' });
      });`);
    const bin = join(scratch, 'claude-live');
    writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(js)} "$@"\n`);
    chmodSync(bin, 0o755);
    return { bin, starts: () => readFileSync(log, 'utf8').length };
  }
  const claudeEngine = (bin: string): LeadEngine => ({ kind: 'claude-cli', proxyUrl: 'http://127.0.0.1:1',
    credentials: planACredentials('sk-ant-oat01-fake-test-token'), claudeBin: bin });

  async function ask(text: string): Promise<{ threadId: string; messageId: string }> {
    await db.sql`UPDATE threads SET closed_at = now() WHERE closed_at IS NULL`;
    const opened = await openAppThread(db.sql, gate, { agentId: 'main', mode: 'quick' });
    if (!opened.ok) throw new Error(opened.reason);
    const m = await postOwnerMessage(db.sql, opened.threadId, { text, now: new Date() });
    if (!m.ok) throw new Error(m.reason);
    return { threadId: opened.threadId, messageId: m.messageId };
  }
  const handlersFor = (ownerTurn: ReturnType<typeof port>) => ({ 'lead.turn': async (j: { payload: Record<string, unknown> }) => {
    await leadTurnStage({ sql: db.sql, gate, ownerTurn }, String(j.payload['thread_id']), String(j.payload['message_id']));
  } });
  const replies = async (threadId: string) =>
    db.sql<{ author: string; text: string }[]>`SELECT author, text FROM messages WHERE thread_id = ${threadId} ORDER BY seq`;
  const turnJob = async (messageId: string) => db.sql<{ status: string; attempts: number }[]>`
    SELECT status, attempts FROM jobs WHERE task = 'lead.turn' AND payload->>'message_id' = ${messageId}`;

  it('onEvent receives the fixture driver\'s events: its edits and MCP calls, by label, then done', async () => {
    const w = watched();
    const fixture: LeadEngine = { kind: 'fixture', turnReply: () => ({ edits: [{ path: 'notes/a.md', text: 'a' }],
      calls: [{ name: 'message_find', arguments: { who: 'someone' } }], text: 'Found it.' }) };
    const { threadId, messageId } = await ask('look at what they said');
    await drainJobs(db.sql, { handlers: handlersFor(port(fixture, w.live)), backoffMs: () => 0 });
    expect(w.threads).toEqual([threadId]);
    expect(w.seen).toEqual([{ kind: 'tool', label: `Write ${join(scratch, 'knowledge', 'notes', 'a.md')}` },
      { kind: 'tool', label: 'Looking up messages' }, { kind: 'done', stopped: false }]);
    expect(await replies(threadId)).toEqual([{ author: 'owner', text: 'look at what they said' }, { author: 'agent', text: 'Found it.' }]);
    expect(await turnJob(messageId)).toEqual([{ status: 'done', attempts: 1 }]);
  });

  it('a Claude turn\'s text blocks and tool labels reach the view; done comes after the reply is stored and pushed', async () => {
    const w = watched();
    const r = claudeStandIn();
    const { threadId } = await ask('push it');
    const order: string[] = [];
    const p = createOwnerTurnPort({ sql: db.sql, engine: claudeEngine(r.bin), mcpUrl, mirrorsDir: join(scratch, 'mirrors'),
      worktreesDir: join(scratch, 'worktrees'), knowledgeDir: join(scratch, 'knowledge'), dataDir: join(scratch, 'data'),
      systemDir: SYSTEM_DIR, replied: async () => { order.push('replied'); } });
    const live: TurnLive = { ...w.live, start: (id) => {
      const h = w.live.start(id);
      return { ...h, end: () => { order.push('done'); h.end(); } };
    } };
    await drainJobs(db.sql, { handlers: handlersFor({ ...p, live }), backoffMs: () => 0 });
    expect(w.seen).toEqual([{ kind: 'text', text: 'Pushing the branch.' }, { kind: 'tool', label: 'Push the branch' },
      { kind: 'done', stopped: false }]);
    expect((await replies(threadId)).at(-1)).toEqual({ author: 'agent', text: 'Pushed.' });
    expect(order).toEqual(['replied', 'done']);
  });

  it('Stop kills the running turn: a "Stopped" reply, the job done after one attempt, no lead.turn retry', async () => {
    const w = watched();
    const r = claudeStandIn();
    const { threadId, messageId } = await ask('HANG: delete the old branches and push');
    const live: TurnLive = { ...w.live, start: (id) => {
      const h = w.live.start(id);
      w.live.subscribe(id, (e) => { if (e.kind === 'tool') w.live.stop(id); }); // the owner taps Stop while it pushes
      return h;
    } };
    const t0 = Date.now();
    expect(await drainJobs(db.sql, { handlers: handlersFor({ ...port(claudeEngine(r.bin), w.live), live }), backoffMs: () => 0 })).toBe(1);
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(w.seen.at(-1)).toEqual({ kind: 'done', stopped: true });
    expect(await replies(threadId)).toEqual([{ author: 'owner', text: 'HANG: delete the old branches and push' },
      { author: 'agent', text: STOPPED_REPLY }]);
    expect(await turnJob(messageId)).toEqual([{ status: 'done', attempts: 1 }]);
    expect(await db.sql`SELECT status, error FROM runs WHERE trigger_kind = 'message' AND trigger_ref = ${messageId}`)
      .toEqual([{ status: 'failed', error: STOPPED_RUN }]);
    expect(await db.sql`SELECT 1 FROM sessions s JOIN runs r ON r.session_id = s.id
                        WHERE r.trigger_ref = ${messageId} AND s.closed_at IS NULL`).toEqual([]);
    expect(r.starts()).toBe(1);
    expect(await drainJobs(db.sql, { handlers: handlersFor(port(claudeEngine(r.bin), createTurnLive())), backoffMs: () => 0 })).toBe(0);
    expect(r.starts()).toBe(1);
  });

  it('a stopped turn with tool calls is not run again after a worker restart between the stop and its reply', async () => {
    const r = claudeStandIn();
    const { threadId, messageId } = await ask('HANG: run the migration');
    const first = watched();
    const live: TurnLive = { ...first.live, start: (id) => {
      const h = first.live.start(id);
      first.live.subscribe(id, (e) => { if (e.kind === 'tool') first.live.stop(id); });
      return h;
    } };
    // The worker dies once the stopped run is recorded, before the reply is stored (as kill -9 would cut it short).
    await db.sql.unsafe(`CREATE TRIGGER crash_test BEFORE INSERT ON messages FOR EACH ROW WHEN (NEW.author = 'agent')
      EXECUTE FUNCTION crash_test_fail()`);
    try {
      await drainJobs(db.sql, { handlers: handlersFor({ ...port(claudeEngine(r.bin), first.live), live }), backoffMs: () => 0 }, 1);
    } finally {
      await db.sql.unsafe('DROP TRIGGER crash_test ON messages');
    }
    expect(await turnJob(messageId)).toEqual([{ status: 'queued', attempts: 1 }]);
    expect(await db.sql`SELECT status, error FROM runs WHERE trigger_kind = 'message' AND trigger_ref = ${messageId}`)
      .toEqual([{ status: 'failed', error: STOPPED_RUN }]);
    // The restarted worker: a new process, so a new live view that knows nothing of the stop; the run says it.
    const after = watched();
    expect(await drainJobs(db.sql, { handlers: handlersFor(port(claudeEngine(r.bin), after.live)), backoffMs: () => 0 })).toBe(1);
    expect(r.starts()).toBe(1); // the session that pushed is never started again
    expect(after.threads).toEqual([]);
    expect((await replies(threadId)).at(-1)).toEqual({ author: 'agent', text: STOPPED_REPLY });
    expect(await turnJob(messageId)).toEqual([{ status: 'done', attempts: 2 }]);
  });
});
