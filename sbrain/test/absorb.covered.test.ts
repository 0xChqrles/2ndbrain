// History the rebuild covered (D-429): `sbrain absorb covered` records, per message routed to the absorb pass, that the
// offline rebuild read it. The pass's queued jobs then end as 'nothing' before any session, worktree or STYLE.md job; the
// retrospective plans no revisit of them; a message already read keeps its own record; a second run marks nothing; a dry
// run writes nothing; the command refuses while serve holds its lock. Synthetic messages, a live database and repository.

import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runAbsorb } from '../src/cli/absorb.js';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { simSay } from '../src/conn/sim.js';
import { m0Registry } from '../src/gate/actions.js';
import { ensureKnowledgeRepo } from '../src/harness/knowledge.js';
import { absorbStatus, markCovered } from '../src/orch/absorb.js';
import { drainJobs, enqueue } from '../src/orch/jobs.js';
import type { AgentRunPort } from '../src/orch/ports.js';
import { scheduleRetrospective, waitForHistory } from '../src/orch/retrospective.js';
import { pipelineHandlers } from '../src/orch/start.js';
import type { OrchDeps } from '../src/orch/support.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { SERVE_LOCK_KEY } from '../src/serve.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const BY = '1d2501d0c0ffee';

describe.skipIf(!TEST_DB_URL)('history the rebuild covered (D-429)', () => {
  let db: FreshDb;
  let tmp: string;
  let deps: OrchDeps;
  let sessions = 0;
  /** The sim source's activation; every message below is from before it: history, routed to the pass. */
  const ACT = new Date('2026-11-01T09:00:00Z');
  const ago = (days: number): Date => new Date(ACT.getTime() - days * 86_400_000);
  const port: AgentRunPort = {
    run: async () => { sessions += 1; throw new Error('no session: the history is covered'); },
    missionWorkspace: async () => { throw new Error('no missions here'); },
  };
  const io = { lines: [] as string[], out: (l: string) => { io.lines.push(l); }, err: (l: string) => { io.lines.push(`err ${l}`); } };
  const handlers = () => {
    const all = pipelineHandlers(deps);
    return { normalize: all.normalize!, route: all.route!, absorb: all.absorb! };
  };
  /** History: three messages from people and one of the owner's, in two chats, normalized and routed. */
  const history = async (): Promise<string[]> => {
    for (const [as, text, days, thread] of [['alex', 'Can you review the plan?', 60, 'plan'], ['me', 'Yes, on Friday.', 59, 'plan'],
      ['sam', 'Lunch next week?', 30, 'lunch'], ['bob', 'Thanks for the notes', 20, null]] as const) {
      await simSay(db.sql, { as, channel: 'runtime', text, at: ago(days), thread });
    }
    const { normalize, route } = handlers();
    await drainJobs(db.sql, { handlers: { normalize, route }, backoffMs: () => 0 });
    const rows = await db.sql<{ id: string }[]>`
      SELECT e.id::text FROM events e JOIN event_stages r ON r.event_id = e.id AND r.stage = 'route' AND r.result->>'next' = 'absorb'
      WHERE e.source_id = 'sim' ORDER BY e.occurred_at`;
    expect(rows).toHaveLength(4);
    return rows.map((r) => r.id);
  };
  const absorbRows = async () => db.sql<{ event: string; result: Record<string, unknown> }[]>`
    SELECT event_id::text AS event, result FROM event_stages WHERE stage = 'absorb' ORDER BY event_id`;

  beforeEach(async () => {
    sessions = 0;
    io.lines.length = 0;
    tmp = mkdtempSync(join(tmpdir(), 'sbrain-covered-'));
    db = await freshDb();
    await seedWorld(db.sql, await loadWorld(DEFAULT_WORLD_DIR));
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
    await db.sql`UPDATE sources SET activated_at = ${ACT} WHERE id = 'sim'`;
    const dir = join(tmp, 'knowledge');
    expect(ensureKnowledgeRepo(dir).error).toBeNull();
    deps = { sql: db.sql, gate: { registry: m0Registry(), timeZone: 'Europe/Paris', now: () => ACT }, now: () => ACT,
      knowledgeDir: dir, dataDir: join(tmp, 'data'), steps: { agentRun: port } as never };
  });
  afterEach(async () => {
    await db.drop();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('ends the queued jobs of a covered source with nothing: no session, run, worktree or STYLE.md job', async () => {
    const events = await history();
    // The route stage queued one job per chat; a source-wide job (an export's or a chat archive's) is queued too.
    await enqueue(db.sql, 'absorb', { source: 'sim', all: true }, { jobKey: 'absorb:sim:all' });
    const queued = await db.sql`SELECT 1 FROM jobs WHERE task = 'absorb' AND status = 'queued'`;
    expect(queued.length).toBeGreaterThan(1);
    expect(await markCovered(db.sql, { sources: ['sim'], by: BY })).toEqual({ dryRun: false, by: BY, marked: { sim: 4 } });
    expect((await absorbRows()).map((r) => r.result)).toEqual(events.map(() => ({ run: null, asks: [], covered_by: `rebuild:${BY}` })));
    const [audit] = await db.sql`SELECT actor, payload FROM audit_log WHERE event = 'absorb.covered'`;
    expect(audit).toEqual({ actor: 'owner:cli', payload: { dryRun: false, by: BY, marked: { sim: 4 } } });

    expect(await drainJobs(db.sql, { handlers: { absorb: handlers().absorb }, backoffMs: () => 0 })).toBe(queued.length);
    expect(sessions).toBe(0);
    expect(await db.sql`SELECT 1 FROM runs WHERE trigger_kind = 'absorb'`).toEqual([]);
    expect(await db.sql`SELECT status, count(*)::int AS n FROM jobs WHERE task = 'absorb' GROUP BY status`)
      .toEqual([{ status: 'done', n: queued.length }]);
    expect(await db.sql`SELECT 1 FROM jobs WHERE task = 'absorb' AND payload ? 'style'`).toEqual([]);
    const absorbDir = join(tmp, 'data', 'absorb');
    expect(existsSync(absorbDir) ? readdirSync(absorbDir) : []).toEqual([]);
    const sim = (await absorbStatus(db.sql)).sources.find((s) => s.source === 'sim');
    expect(sim).toMatchObject({ routed: 4, absorbed: 4, queued: 0, running: 0, failed: 0 });
    // The retrospective's history check finds nothing missing.
    await expect(waitForHistory(db.sql)).resolves.toBeUndefined();
  });

  it('marks nothing twice, keeps what was read already, and writes nothing on a dry run', async () => {
    const [read, ...rest] = await history();
    const run = '00000000-0000-4000-8000-000000000001';
    await db.sql`INSERT INTO event_stages (event_id, stage, result)
                 VALUES (${read!}, 'absorb', ${db.sql.json({ run, asks: [{ index: 0, text: 'Review the plan', triage: 'brief', reason: 'unanswered' }] })})`;
    expect(await markCovered(db.sql, { sources: ['sim'], by: BY, dryRun: true })).toEqual({ dryRun: true, by: BY, marked: { sim: 3 } });
    expect((await absorbRows()).map((r) => r.event)).toEqual([read]);
    expect(await db.sql`SELECT 1 FROM audit_log WHERE event = 'absorb.covered'`).toEqual([]);

    expect((await markCovered(db.sql, { sources: ['sim', 'sim'], by: BY })).marked).toEqual({ sim: 3 });
    const after = new Map((await absorbRows()).map((r) => [r.event, r.result]));
    expect(after.get(read!)).toEqual({ run, asks: [{ index: 0, text: 'Review the plan', triage: 'brief', reason: 'unanswered' }] });
    for (const id of rest) expect(after.get(id)).toEqual({ run: null, asks: [], covered_by: `rebuild:${BY}` });
    // A second run, even for another rebuild, marks nothing and changes no record.
    expect((await markCovered(db.sql, { sources: ['sim'], by: 'abcdef0' })).marked).toEqual({ sim: 0 });
    expect(new Map((await absorbRows()).map((r) => [r.event, r.result]))).toEqual(after);
    await expect(markCovered(db.sql, { sources: ['sim', 'nope'], by: BY })).rejects.toThrow('unknown source: nope');
  });

  it('plans no retrospective revisit of covered history', async () => {
    await history();
    await markCovered(db.sql, { sources: ['sim'], by: BY });
    expect(await scheduleRetrospective(db.sql, '2026-12-17', true)).toMatchObject({ status: 'planned', revisit: 0 });
  });

  it('is `sbrain absorb covered`: checks its arguments, refuses while serve runs, counts on a dry run', async () => {
    await history();
    expect(await runAbsorb(['covered', '--sources', 'sim'], db.sql, io)).toBe(64);
    expect(await runAbsorb(['covered', '--sources', 'sim', '--by', 'not a commit'], db.sql, io)).toBe(64);
    expect(await runAbsorb(['covered', '--sources', 'nope', '--by', BY], db.sql, io)).toBe(65);
    expect(io.lines.at(-1)).toBe('err absorb covered: unknown source: nope');
    const conn = await db.sql.reserve();
    try {
      await conn`SELECT pg_advisory_lock(${SERVE_LOCK_KEY})`;
      io.lines.length = 0;
      expect(await runAbsorb(['covered', '--sources', 'sim', '--by', BY], db.sql, io)).toBe(75);
      expect(io.lines).toEqual(['err covered: sbrain serve is running; stop it first (systemctl stop sbrain)']);
      expect(await absorbRows()).toEqual([]);
      await conn`SELECT pg_advisory_unlock(${SERVE_LOCK_KEY})`;
    } finally {
      conn.release();
    }
    io.lines.length = 0;
    expect(await runAbsorb(['covered', '--sources', 'sim', '--by', BY, '--dry-run'], db.sql, io)).toBe(0);
    expect(io.lines).toEqual([`dry run: sim: 4 messages of history would be recorded as read by the rebuild at ${BY}`]);
    expect(await absorbRows()).toEqual([]);
    expect(await runAbsorb(['covered', '--sources', 'sim', '--by', BY], db.sql, io)).toBe(0);
    expect(io.lines.at(-1)).toBe(`sim: 4 messages of history recorded as read by the rebuild at ${BY}`);
    expect(await absorbRows()).toHaveLength(4);
  });
});
