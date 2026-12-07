// mission_events (plan M3, D-308; migration 0023): a mission session's driver events and usage, metadata only, written
// best-effort by a buffered writer (orch/missionevents.ts): in order, on the mission's run; batched, one write in flight,
// the cap counting rows in flight; a failed write or a full buffer drops rows and never fails the mission; not
// exported, not a counted table; `sbrain trace` counts the tool calls on the run's line. The codex end-to-end (the fake
// app-server's events and usage through serve's port) is in test/missions.routing.test.ts. The database parts run only
// with SBRAIN_TEST_DATABASE_URL.

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { collectTrace, renderTrace } from '../src/cli/trace.js';
import type { Sql } from '../src/core/db.js';
import type { LogFields, Logger } from '../src/core/log.js';
import { m0Registry } from '../src/gate/actions.js';
import { openSession, type GateDeps } from '../src/gate/gateway.js';
import { TYPE_ORDER } from '../src/gate/portability.js';
import { COUNTED_TABLES } from '../src/ops/backup.js';
import { missionStart } from '../src/orch/agenttools.js';
import { eventColumns, missionEventWriter, type MissionEventRow } from '../src/orch/missionevents.js';
import { missionRunStage } from '../src/orch/missions.js';
import type { AgentRunEvent, AgentRunPort } from '../src/orch/ports.js';
import type { OrchDeps } from '../src/orch/support.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const USAGE = { model: 'claude-opus-5-5', inputTokens: 1200, outputTokens: 340, cacheReadTokens: 50, cacheWriteTokens: 7 };
/** A session's events as a Claude driver reports them, plus the port's usage. */
const SESSION: AgentRunEvent[] = [
  { kind: 'started', model: 'claude-opus-5-5' },
  { kind: 'tool_call', name: 'Bash', item: 'tool_use' },
  { kind: 'tool_call', name: 'mcp__sbrain__memory_search', item: 'tool_use' },
  { kind: 'tool_call', name: 'Bash', item: 'tool_use' },
  { kind: 'finished', isError: false, status: 'success' },
  { kind: 'usage', usage: USAGE },
];

function recordingLog(): Logger & { lines: { level: string; msg: string; fields?: LogFields | undefined }[] } {
  const lines: { level: string; msg: string; fields?: LogFields | undefined }[] = [];
  const at = (level: string) => (msg: string, fields?: LogFields): void => void lines.push({ level, msg, fields });
  return { lines, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}

describe('mission_events: columns and scope', () => {
  it('maps each event to bounded metadata columns', () => {
    expect(eventColumns({ kind: 'started', model: 'gpt-6.2-sol' })).toMatchObject({ kind: 'started', model: 'gpt-6.2-sol', tool: null });
    expect(eventColumns({ kind: 'tool_call', name: 'shell', item: 'commandExecution' }))
      .toMatchObject({ kind: 'tool_call', tool: 'shell', item_type: 'commandExecution', status: null });
    expect(eventColumns({ kind: 'rerouted', from: 'gpt-6.2-sol', to: 'gpt-6.2-astra', reason: 'highRiskCyberActivity' }))
      .toMatchObject({ kind: 'rerouted', from_model: 'gpt-6.2-sol', model: 'gpt-6.2-astra', status: 'highRiskCyberActivity' });
    expect(eventColumns({ kind: 'finished', isError: true, status: 'interrupted' })).toMatchObject({ is_error: true, status: 'interrupted' });
    expect(eventColumns({ kind: 'finished', isError: false })).toMatchObject({ is_error: false, status: null });
    expect(eventColumns({ kind: 'usage', usage: USAGE })).toMatchObject({ model: 'claude-opus-5-5', input_tokens: 1200, output_tokens: 340,
      cache_read_tokens: 50, cache_write_tokens: 7 });
    // the column checks hold whatever an engine sends: cut to length, blank → null, no negative or fractional counts
    const long = eventColumns({ kind: 'tool_call', name: `mcp__${'x'.repeat(300)}`, item: ' ' });
    expect([long.tool?.length, long.item_type]).toEqual([200, null]);
    expect(eventColumns({ kind: 'usage', usage: { model: null, inputTokens: -5, outputTokens: 2.7, cacheReadTokens: Number.NaN, cacheWriteTokens: 0 } }))
      .toMatchObject({ model: null, input_tokens: 0, output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: 0 });
  });

  it('writes a full batch at once, one INSERT in flight in seq order; the cap counts rows in flight (a held sql stub)', async () => {
    // A stand-in for postgres: `sql(rows)` returns the rows, the tagged INSERT stays open until released.
    const inserts: { seqs: number[]; release: () => void }[] = [];
    let open = 0;
    let maxOpen = 0;
    const sql = ((first: unknown, ...rest: unknown[]) => {
      if (!(Array.isArray(first) && 'raw' in first)) return { rows: first as MissionEventRow[] };
      const rows = (rest[0] as { rows: MissionEventRow[] }).rows;
      open++;
      maxOpen = Math.max(maxOpen, open);
      return new Promise<void>((resolve) => void inserts.push({ seqs: rows.map((r) => r.seq), release: () => { open--; resolve(); } }));
    }) as unknown as Sql;
    const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
    const w = missionEventWriter({ sql, missionId: randomUUID(), runId: randomUUID(), now: () => new Date(), batch: 2, flushMs: 60_000,
      maxPending: 4 });
    const push = (i: number): void => w.push({ kind: 'tool_call', name: `t${i}`, item: 'tool_use' });
    push(1);
    push(2);
    await tick();
    expect(inserts.map((i) => i.seqs)).toEqual([[1, 2]]); // the batch threshold flushed, no timer, no close
    push(3);
    push(4);
    await tick();
    expect(inserts.map((i) => i.seqs)).toEqual([[1, 2]]); // the second batch waits for the first
    push(5); // buffer empty, four rows in flight or queued: over the cap, dropped
    expect(w.stats).toEqual({ written: 0, dropped: 1 });
    inserts[0]?.release();
    await tick();
    expect(inserts.map((i) => i.seqs)).toEqual([[1, 2], [3, 4]]);
    expect(w.stats).toEqual({ written: 2, dropped: 1 });
    push(6); // two in flight, room again
    const closing = w.close();
    inserts[1]?.release();
    await tick();
    inserts[2]?.release();
    await closing;
    expect(inserts.map((i) => i.seqs)).toEqual([[1, 2], [3, 4], [6]]);
    expect(maxOpen).toBe(1);
    expect(w.stats).toEqual({ written: 5, dropped: 1 });
  });

  it('is operational state: not exported, not a counted table (plan M3)', () => {
    expect(TYPE_ORDER.some((t) => t.startsWith('mission'))).toBe(false);
    expect((COUNTED_TABLES as readonly string[]).includes('mission_events')).toBe(false);
    expect((COUNTED_TABLES as readonly string[]).includes('missions')).toBe(false);
  });
});

describe.skipIf(!TEST_DB_URL)('mission_events (live database)', () => {
  let db: FreshDb;
  const T0 = new Date(Date.now() - 60_000);
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'UTC', now: () => T0 };
  let emit: AgentRunEvent[] = SESSION;
  let fail: string | null = null;
  const port: AgentRunPort = {
    run: async (i) => {
      for (const e of emit) i.onEvent?.(e);
      if (fail !== null) throw new Error(fail);
      return { text: 'Done: three shops compared.', engineSessionId: null, usage: USAGE, engine: 'claude' };
    },
    missionWorkspace: async (id) => ({ kind: 'scratch', dir: `/data/missions/${id}`, branch: null, commit: null }),
  };
  let log: ReturnType<typeof recordingLog>;
  let deps: OrchDeps;

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES
      ('cos', 'cos', 'agent', '{"workdir": "knowledge"}', ${'0'.repeat(64)}),
      ('mission', 'mission', 'agent', '{}', ${'0'.repeat(64)})`;
  });
  afterAll(async () => { await db.drop(); });
  beforeEach(() => {
    emit = SESSION;
    fail = null;
    log = recordingLog();
    deps = { sql: db.sql, gate, now: () => T0, log,
      steps: { notifier: { deliver: async () => ({ status: 'sent' as const }) }, agentRun: port } as never };
  });

  let n = 0;
  const start = async (): Promise<string> => {
    const s = await openSession(db.sql, gate, { agentId: 'cos', domain: 'synthetic', originChannel: 'event', ttlSeconds: 600, budgetTokens: 1000 });
    const r = await missionStart(db.sql, { sessionId: s.id, agentId: 'cos', ownerAgent: 'cos', idemKey: `events-${++n}`,
      brief: { v: 1, title: 'Compare passport photo shops', brief: 'Compare three shops near home.', repo: null } });
    if (!r.ok) throw new Error(r.error);
    return r.mission_id;
  };
  const runOf = async (id: string) => (await db.sql<{ id: string; session_id: string; status: string }[]>`
    SELECT id::text, session_id::text, status FROM runs WHERE agent_id = 'mission' AND trigger_ref = ${id}`)[0];
  const eventsOf = (id: string) => db.sql<{ run_id: string; seq: number; kind: string; tool: string | null; status: string | null }[]>`
    SELECT run_id::text, seq, kind, tool, status FROM mission_events WHERE mission_id = ${id} ORDER BY seq`;

  it('a mission\'s session events land on its run, in order, before the run is marked; the trace counts its tools', async () => {
    const id = await start();
    await missionRunStage(deps, id);
    const run = await runOf(id);
    expect(run?.status).toBe('ok');
    const rows = await eventsOf(id);
    expect(rows.map((r) => [r.seq, r.kind, r.tool, r.status])).toEqual([[1, 'started', null, null], [2, 'tool_call', 'Bash', null],
      [3, 'tool_call', 'mcp__sbrain__memory_search', null], [4, 'tool_call', 'Bash', null], [5, 'finished', null, 'success'],
      [6, 'usage', null, null]]);
    expect(new Set(rows.map((r) => r.run_id))).toEqual(new Set([run?.id]));
    const [at] = await db.sql<{ at: Date }[]>`SELECT min(at) AS at FROM mission_events WHERE mission_id = ${id}`;
    expect(at?.at.getTime()).toBe(T0.getTime()); // orch's clock, like the mission's own times
    const t = await collectTrace(db.sql, { kind: 'session', id: run?.session_id ?? '' });
    const line = renderTrace(t).find((l) => l.includes('mission agent mission ok')) ?? '';
    expect(line).toContain(' tools=Bash×2,mcp__sbrain__memory_search×1 ');
    expect(t.entries.find((e) => e.kind === 'run')?.data).toMatchObject({ tools: { Bash: 2, mcp__sbrain__memory_search: 1 } });
  });

  it('a failed session keeps its events; the mission fails as before', async () => {
    emit = [{ kind: 'started', model: 'claude-opus-5-5' }, { kind: 'tool_call', name: 'Bash', item: 'tool_use' },
      { kind: 'finished', isError: true, status: 'error_during_execution' }];
    fail = 'failed: the session died';
    const id = await start();
    await missionRunStage(deps, id);
    expect((await db.sql`SELECT status FROM missions WHERE id = ${id}`)[0]).toEqual({ status: 'failed' });
    expect((await eventsOf(id)).map((r) => r.kind)).toEqual(['started', 'tool_call', 'finished']);
  });

  it('best-effort: with mission_events unwritable the mission still finishes; the write is logged and dropped', async () => {
    await db.sql`ALTER TABLE mission_events RENAME TO mission_events_away`;
    try {
      const id = await start();
      await missionRunStage(deps, id);
      expect((await db.sql`SELECT status FROM missions WHERE id = ${id}`)[0]).toEqual({ status: 'reviewing' });
      expect((await runOf(id))?.status).toBe('ok');
      const warn = log.lines.find((l) => l.msg === 'mission_events_write_failed');
      expect(warn).toMatchObject({ level: 'warn', fields: { mission: id, rows: SESSION.length, code: '42P01' } });
      expect(log.lines.find((l) => l.msg === 'mission_events_dropped')?.fields).toMatchObject({ dropped: SESSION.length, written: 0 });
    } finally {
      await db.sql`ALTER TABLE mission_events_away RENAME TO mission_events`;
    }
  });

  /** A run row of a mission, for the writer's own tests. */
  const missionRun = async (): Promise<{ missionId: string; runId: string }> => {
    const missionId = await start();
    await missionRunStage({ ...deps, steps: { ...deps.steps, agentRun: { ...port, run: async () => ({ text: 'ok', engineSessionId: null }) } } }, missionId);
    const run = await runOf(missionId);
    if (!run) throw new Error('no run');
    await db.sql`DELETE FROM mission_events WHERE run_id = ${run.id}`;
    return { missionId, runId: run.id };
  };

  it('batches: a full batch is written before close, in seq order; close writes the rest', async () => {
    const { missionId, runId } = await missionRun();
    const w = missionEventWriter({ sql: db.sql, missionId, runId, now: () => new Date(), batch: 2, flushMs: 60_000 });
    w.push({ kind: 'tool_call', name: 't0', item: 'tool_use' });
    w.push({ kind: 'tool_call', name: 't1', item: 'tool_use' });
    const deadline = Date.now() + 5_000; // the threshold flush, well before the 60 s timer and without close
    while ((await eventsOf(missionId)).length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect((await eventsOf(missionId)).map((r) => r.tool)).toEqual(['t0', 't1']);
    for (let i = 2; i < 5; i++) w.push({ kind: 'tool_call', name: `t${i}`, item: 'tool_use' });
    await w.close();
    expect(w.stats).toEqual({ written: 5, dropped: 0 });
    expect((await eventsOf(missionId)).map((r) => [r.seq, r.tool])).toEqual([[1, 't0'], [2, 't1'], [3, 't2'], [4, 't3'], [5, 't4']]);
    w.push({ kind: 'finished', isError: false }); // after close: ignored
    expect((await eventsOf(missionId)).length).toBe(5);
  });

  it('a lone event is written after FLUSH_MS, before close', async () => {
    const { missionId, runId } = await missionRun();
    const w = missionEventWriter({ sql: db.sql, missionId, runId, now: () => new Date(), flushMs: 20 });
    w.push({ kind: 'started', model: 'gpt-6.2-sol' });
    const deadline = Date.now() + 5_000;
    while ((await eventsOf(missionId)).length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect((await eventsOf(missionId)).map((r) => r.kind)).toEqual(['started']);
    await w.close();
    expect(w.stats).toEqual({ written: 1, dropped: 0 });
  });

  it('a full buffer drops what comes next (seq keeps counting, so the gap shows); a failed write drops its rows', async () => {
    const { missionId, runId } = await missionRun();
    const w = missionEventWriter({ sql: db.sql, missionId, runId, now: () => new Date(), maxPending: 3, flushMs: 60_000, log });
    for (let i = 0; i < 10; i++) w.push({ kind: 'tool_call', name: `t${i}` });
    await w.close();
    expect(w.stats).toEqual({ written: 3, dropped: 7 });
    w.push({ kind: 'started', model: 'x' });
    expect((await eventsOf(missionId)).map((r) => r.seq)).toEqual([1, 2, 3]);
    // a run that does not exist: the insert fails (foreign key), close still resolves, the rows are counted dropped
    const broken = missionEventWriter({ sql: db.sql, missionId, runId: randomUUID(), now: () => new Date(), log });
    for (const e of SESSION) broken.push(e);
    await expect(broken.close()).resolves.toBeUndefined();
    expect(broken.stats).toEqual({ written: 0, dropped: SESSION.length });
    expect(log.lines.filter((l) => l.msg === 'mission_events_write_failed').at(-1)?.fields).toMatchObject({ code: '23503' });
  });

  it('the columns refuse an unknown kind and a non-object review (migration 0023)', async () => {
    const { missionId, runId } = await missionRun();
    await expect(db.sql`INSERT INTO mission_events (run_id, seq, mission_id, kind, at) VALUES (${runId}, 1, ${missionId}, 'prompt', now())`)
      .rejects.toMatchObject({ code: '23514' });
    await expect(db.sql`INSERT INTO mission_events (run_id, seq, mission_id, kind, tool, at) VALUES (${runId}, 1, ${missionId}, 'tool_call', '', now())`)
      .rejects.toMatchObject({ code: '23514' });
    expect((await db.sql`SELECT review FROM missions WHERE id = ${missionId}`)[0]).toEqual({ review: null });
    await expect(db.sql`UPDATE missions SET review = '"a string"' WHERE id = ${missionId}`).rejects.toMatchObject({ code: '23514' });
    await db.sql`UPDATE missions SET review = ${db.sql.json({ v: 1, verdict: 'ok' })} WHERE id = ${missionId}`;
  });
});
