// Mission routing (ROADMAP §16 step 4, plan commit 12, M2, L5–L7; D-305, D-306, D-307), against a live database with
// plan_windows rows written as the proxy and the codex poller write them: the pre-flight pick runs before anything is
// written (every lane of the ladder refused by its vendor defers the job with no run row, no session and no workspace:
// not an attempt; a codex account passed over as stale retries within CODEX_RETRY_MS, not at a plan's reset), no
// reserve and no codex session cap (D-316), the engine, lane and model are pinned in the queued → running update, a
// re-entry before the session re-pins, a session that already succeeded is never re-picked, an attempted one ends
// `interrupted` before any pick, the report names the engine (failed and swept missions too); and plan M2's acceptance
// case: both Claude plans refused, codex at 0.30 → the mission runs on the fake codex app-server, metered through the
// poller's hooks.
// Runs only with SBRAIN_TEST_DATABASE_URL; never a real codex account.

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { JsonObject } from '../src/core/hash.js';
import type { Lane } from '../src/core/lanes.js';
import { MissionReport } from '../src/core/protocol.js';
import { m0Registry } from '../src/gate/actions.js';
import { openSession, type GateDeps } from '../src/gate/gateway.js';
import type { GetAccountRateLimitsResponse } from '../src/harness/codex/protocol/index.js';
import { ensureKnowledgeRepo } from '../src/harness/knowledge.js';
import { startCodexPoller } from '../src/llmproxy/codex-poller.js';
import { createLanePicker } from '../src/llmproxy/picker.js';
import { CODEX_RETRY_MS, type PoolLanes } from '../src/llmproxy/pool.js';
import { missionStart } from '../src/orch/agenttools.js';
import { claimableTasks } from '../src/orch/control.js';
import { DeferJobError, drainJobs } from '../src/orch/jobs.js';
import { missionRunStage, missionSweep } from '../src/orch/missions.js';
import type { AgentRunInput, AgentRunPort } from '../src/orch/ports.js';
import { noteStage, type NoteJob } from '../src/orch/notes.js';
import { pipelineHandlers } from '../src/orch/start.js';
import type { OrchDeps } from '../src/orch/support.js';
import { defaultModels } from '../src/runner/models.js';
import { createAgentRunPort } from '../src/serve/agentrun.js';
import { writeFakeCodexBin } from './support/codex-app-server-fake.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const SYSTEM_DIR = fileURLToPath(new URL('../../system/', import.meta.url));
const H = 3_600_000;
const POOL: PoolLanes = { claude: [{ lane: 'claude-a', account: 'a' }, { lane: 'claude-b', account: 'b' }], codex: [{ account: 'main' }],
  gemini: null };

describe.skipIf(!TEST_DB_URL)('mission routing (live database)', () => {
  let db: FreshDb;
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-mission-routing-')));
  const home = join(scratch, 'codex', 'main');
  const sentinel = join(scratch, 'halt');
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'UTC' };
  const runs: AgentRunInput[] = [];
  const nowS = (): number => Math.floor(Date.now() / 1000);
  const R5 = nowS() + 3 * 3600;
  const R7 = nowS() + 4 * 86_400;
  /** The account's rate limits as the fake app-server reports them: 30% on both windows. */
  const limits: GetAccountRateLimitsResponse = { ordinaryUsageAllowed: true, rateLimitsByLimitId: null, rateLimitResetCredits: null, accountId: null,
    rateLimitUpsell: null, rateLimits: { limitId: 'codex', limitName: null, normalModelSlug: null, credits: null, individualLimit: null,
      spendControlReached: null, planType: 'plus', rateLimitReachedType: null,
      primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: R5 }, secondary: { usedPercent: 30, windowDurationMins: 10_080, resetsAt: R7 } } };
  const script = { reply: 'Compared three shops: the one on rue Lepic is cheapest.', tools: ['sbrain/memory_search'],
    usage: { input: 1200, cachedInput: 200, output: 300 }, rateLimits: limits };
  const fake = writeFakeCodexBin(scratch, 'codex-fake', script);
  const poller = () => startCodexPoller({ sql: db.sql, accounts: [{ lane: 'codex', account: 'main', home }], codexBin: fake.bin,
    haltSentinel: sentinel, everyMs: null });
  let codexHooks: ReturnType<typeof poller> | null = null;
  let deps: OrchDeps;

  /** A Claude plan's window as the proxy files it from the response headers. */
  const planAt = async (lane: Lane, account: string, utilization: number, resetsInMs = 2 * H, status = 'allowed'): Promise<void> => {
    await db.sql`
      INSERT INTO plan_windows (lane, account, provider, window_name, status, utilization, resets_at)
      VALUES (${lane}, ${account}, 'anthropic', '5h', ${status}, ${utilization}, ${new Date(Date.now() + resetsInMs)})
      ON CONFLICT (lane, account, window_name) DO UPDATE SET utilization = EXCLUDED.utilization, resets_at = EXCLUDED.resets_at,
        status = EXCLUDED.status`;
  };
  /** A plan Anthropic refuses (its window `rejected`) until `resetsInMs` from now. */
  const refused = (lane: Lane, account: string, resetsInMs = 2 * H): Promise<void> => planAt(lane, account, 1, resetsInMs, 'rejected');
  /** A codex account's weekly window as the poller writes it (observed `agoMs` ago). */
  const codexAt = async (utilization: number, agoMs = 60_000, status = 'allowed'): Promise<void> => {
    await db.sql`
      INSERT INTO plan_windows (lane, account, provider, window_name, status, utilization, resets_at, observed_at)
      VALUES ('codex', 'main', 'openai', '7d', ${status}, ${utilization}, ${new Date(R7 * 1000)}, ${new Date(Date.now() - agoMs)})
      ON CONFLICT (lane, account, window_name) DO UPDATE SET utilization = EXCLUDED.utilization, observed_at = EXCLUDED.observed_at,
        status = EXCLUDED.status`;
  };

  beforeAll(async () => {
    db = await freshDb();
    mkdirSync(home, { recursive: true, mode: 0o700 });
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES
      ('cos', 'cos', 'agent', '{"workdir": "knowledge"}', ${'0'.repeat(64)}),
      ('lead:perso', 'lead', 'agent', '{"workdir": "knowledge/perso"}', ${'0'.repeat(64)}),
      ('mission', 'mission', 'agent', '{}', ${'0'.repeat(64)})`;
    codexHooks = poller();
    // serve's port: the fixture for Claude runs (it ignores the lane: the recorded input says which was asked), the codex
    // driver in the account's home for a codex pin, metered by the poller's hooks (serve.ts wires the same)
    const real = createAgentRunPort({ sql: db.sql, engine: { kind: 'fixture', agentRunReply: (c) => `${c.purpose} done on claude` },
      mcpUrl: 'http://127.0.0.1:1/mcp', mirrorsDir: join(scratch, 'mirrors'), worktreesDir: join(scratch, 'worktrees'),
      knowledgeDir: join(scratch, 'knowledge'), dataDir: scratch, systemDir: SYSTEM_DIR,
      codex: { accounts: [{ lane: 'codex', account: 'main', home }], bin: fake.bin,
        onRateLimits: (a, r) => codexHooks?.onRateLimits(a, r), onTurnUsage: (u) => codexHooks?.onTurnUsage(u) ?? undefined } });
    const port: AgentRunPort = { ...real, run: async (i) => { runs.push(i); return real.run(i); } };
    deps = { sql: db.sql, gate, now: () => new Date(), picker: createLanePicker({ sql: db.sql, lanes: POOL, models: defaultModels() }),
      steps: { notifier: { deliver: async () => ({ status: 'sent' as const }) }, agentRun: port } as never };
  });
  afterAll(async () => {
    await codexHooks?.stop();
    rmSync(scratch, { recursive: true, force: true });
    await db.drop();
  });
  beforeEach(async () => {
    runs.length = 0;
    await db.sql`DELETE FROM plan_windows`;
    await db.sql`UPDATE jobs SET status = 'done' WHERE status IN ('queued', 'running')`;
    await db.sql`UPDATE agents SET status = 'active'`;
  });

  let n = 0;
  const start = async (): Promise<string> => {
    const s = await openSession(db.sql, gate, { agentId: 'cos', domain: 'synthetic', originChannel: 'event' });
    const r = await missionStart(db.sql, { sessionId: s.id, agentId: 'cos', ownerAgent: 'lead:perso', idemKey: `route-${++n}`,
      brief: { v: 1, title: 'Compare passport photo shops', brief: 'Compare three shops near home.', repo: null } });
    if (!r.ok) throw new Error(r.error);
    return r.mission_id;
  };
  const mission = async (id: string) => (await db.sql<{ status: string; engine: string | null; lane: string | null; model: string | null;
    workspace: JsonObject | null; report: JsonObject | null }[]>`
    SELECT status, engine, lane, model, workspace, report FROM missions WHERE id = ${id}`)[0];
  const runRows = async (id: string) => db.sql<{ status: string; engine: string | null; model: string | null; lane: string | null;
    tokens: Record<string, number> | null; session_id: string }[]>`
    SELECT r.status, r.engine, r.model, s.lane, r.tokens, r.session_id::text FROM runs r JOIN sessions s ON s.id = r.session_id
    WHERE r.trigger_ref = ${id} AND r.agent_id = 'mission' ORDER BY r.started_at`;

  it('both Claude plans refused, codex at 0.30: the mission runs on the fake codex app-server (plan M2\'s acceptance)', async () => {
    await refused('claude-a', 'a');
    await refused('claude-b', 'b');
    await codexHooks?.pollNow(); // the poller reads the account: 30% on its 5 h and weekly windows
    expect(await db.sql`SELECT window_name, utilization FROM plan_windows WHERE lane = 'codex' ORDER BY window_name`)
      .toEqual([{ window_name: '5h', utilization: 0.3 }, { window_name: '7d', utilization: 0.3 }]);
    const [polled] = await db.sql<{ at: Date }[]>`SELECT max(observed_at) AS at FROM plan_windows WHERE lane = 'codex'`;
    const id = await start();
    await missionRunStage(deps, id);

    const m = await mission(id);
    expect(m).toMatchObject({ status: 'reviewing', engine: 'codex', lane: 'codex', model: 'gpt-6.2-sol' }); // pinned when it started
    const report = MissionReport.parse(m?.report);
    expect(report).toMatchObject({ status: 'done', summary: 'Compared three shops: the one on rue Lepic is cheapest.',
      engine: { kind: 'codex', lane: 'codex', account: 'main', model: 'gpt-6.2-sol' } });
    expect(runs.map((r) => [r.purpose, r.codex?.account, r.lane, r.model])).toEqual([
      ['mission', 'main', undefined, { model: 'gpt-6.2-sol', effort: 'medium' }]]);
    const [run] = await runRows(id);
    expect(run).toMatchObject({ status: 'ok', engine: 'codex', model: 'gpt-6.2-sol', lane: 'codex' });
    expect(run?.tokens).toMatchObject({ input: 1000, output: 300, cache_read: 200 });
    // the session's driver events, metadata only, in order, on its run (mission_events, D-308)
    expect(await db.sql`SELECT e.seq, e.kind, e.item_type, e.tool, e.status, e.is_error, e.model, e.input_tokens::int AS i,
                               e.output_tokens::int AS o, e.cache_read_tokens::int AS cr
                        FROM mission_events e JOIN runs r ON r.id = e.run_id WHERE e.mission_id = ${id} AND r.session_id = ${run?.session_id ?? ''}
                        ORDER BY seq`).toEqual([
      { seq: 1, kind: 'started', item_type: null, tool: null, status: null, is_error: null, model: 'gpt-6.2-sol', i: null, o: null, cr: null },
      { seq: 2, kind: 'tool_call', item_type: 'mcpToolCall', tool: 'mcp__sbrain__memory_search', status: null, is_error: null, model: null,
        i: null, o: null, cr: null },
      { seq: 3, kind: 'finished', item_type: null, tool: null, status: 'completed', is_error: false, model: null, i: null, o: null, cr: null },
      { seq: 4, kind: 'usage', item_type: null, tool: null, status: null, is_error: null, model: 'gpt-6.2-sol', i: 1000, o: 300, cr: 200 }]);

    // the app-server ran in the mission's workspace, in the account's home, at the rung's model and effort
    const frames = readFileSync(fake.frames, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });
    const ws = m?.workspace as { dir: string };
    expect(frames.find((f) => f.method === 'thread/start')?.params).toMatchObject({ model: 'gpt-6.2-sol', cwd: ws.dir, approvalPolicy: 'never' });
    expect(frames.find((f) => f.method === 'turn/start')?.params).toMatchObject({ model: 'gpt-6.2-sol', effort: 'medium' });
    expect(readFileSync(fake.env, 'utf8')).toContain(`CODEX_HOME=${home}\n`);
    // metered: one ledger row for the turn on the run's session; the rolling rate limits merged into plan_windows
    expect(await db.sql`SELECT lane, account, provider, tokens::int AS tokens FROM ledger WHERE session_id = ${run?.session_id ?? ''}`)
      .toEqual([{ lane: 'codex', account: 'main', provider: 'openai', tokens: 1500 }]);
    await codexHooks?.stop(); // its writes settled (and serve stops it the same way)
    codexHooks = poller();
    const [merged] = await db.sql<{ at: Date }[]>`SELECT max(observed_at) AS at FROM plan_windows WHERE lane = 'codex'`;
    expect(merged?.at.getTime()).toBeGreaterThan(polled?.at.getTime() ?? Infinity);

    // the owner's review runs on route lead (the plans, then the Console key, which this pool has not): both plans
    // refused, its job waits, unattempted
    await drainJobs(db.sql, { handlers: pipelineHandlers(deps), taskFilter: claimableTasks(deps), backoffMs: () => 0 });
    expect(await db.sql`SELECT status, attempts, last_error LIKE 'deferred: lead:perso: no lane has room on route lead%' AS deferred
                        FROM jobs WHERE job_key = ${`mission:${id}:report`}`).toEqual([{ status: 'queued', attempts: 0, deferred: true }]);
  });

  it('no reserve (D-316): a plan at 0.92 (the plan in use) takes the mission, at the route\'s model; the topic line and report say where', async () => {
    await planAt('claude-a', 'a', 0.4);
    await planAt('claude-b', 'b', 0.92); // above the old 0.90 pre-flight limit: no longer a reason to skip it
    await codexAt(0.1);
    const id = await start();
    await missionRunStage(deps, id);
    expect(runs.map((r) => [r.lane, r.codex, r.model])).toEqual([['claude-b', undefined, { model: 'claude-opus-5-5', effort: 'medium' }]]);
    const m = await mission(id);
    expect(m).toMatchObject({ status: 'reviewing', engine: 'claude', lane: 'claude-b', model: 'claude-opus-5-5' });
    expect(MissionReport.parse(m?.report).engine).toEqual({ kind: 'fixture', lane: 'claude-b', account: 'b', model: 'claude-opus-5-5' });
    expect((await runRows(id))[0]).toMatchObject({ status: 'ok', engine: 'claude-b', model: 'claude-opus-5-5', lane: 'claude-b' });
    const [line] = await db.sql<{ text: string }[]>`SELECT body->>'text' AS text FROM notifications WHERE dedup_key = ${`mission:${id}:started`}`;
    expect(line?.text).toContain('On claude-b (claude-opus-5-5).');
  });

  /** Nothing written for the mission: still queued, no pin, no workspace, no run, no session (not an attempt). */
  const untouched = async (id: string): Promise<void> => {
    expect(await mission(id)).toMatchObject({ status: 'queued', engine: null, lane: null, model: null, workspace: null });
    expect(runs).toHaveLength(0);
    expect(await db.sql`SELECT 1 FROM runs WHERE trigger_ref = ${id}`).toHaveLength(0);
    expect(await db.sql`SELECT 1 FROM sessions WHERE tree_id = ${id}`).toHaveLength(0);
  };
  const deferral = async (p: Promise<void>): Promise<DeferJobError> => {
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeferJobError);
    return err as DeferJobError;
  };

  it('every lane refused: deferred until the first reopening, with no workspace, no session and no run (not an attempt)', async () => {
    await refused('claude-a', 'a', 3 * H);
    await refused('claude-b', 'b', 1 * H);
    await codexAt(1, 60_000, 'rejected'); // read a minute ago, refused until its weekly reset
    const first = await start();
    const full = await deferral(missionRunStage(deps, first));
    expect(full.message).toMatch(/codex\/main: 7d_rejected/);
    expect(full.delayMs).toBeGreaterThan(H - 60_000); // plan B's reopening, the first one
    expect(full.delayMs).toBeLessThanOrEqual(H);
    await untouched(first);
    await db.sql`UPDATE missions SET status = 'cancelled' WHERE id = ${first}`;

    // the account not read for 20 min (a lapsed sign-in, a halt, a boot the poller has not caught up with): not eligible
    // (D-306), and transient, so the pick is tried again within CODEX_RETRY_MS, not at plan B's reset (D-307)
    await codexAt(0.3, 20 * 60_000);
    const id = await start();
    const err = await deferral(missionRunStage(deps, id));
    expect(err.message).toMatch(/codex\/main: no_fresh_observation/);
    expect(err.delayMs).toBeGreaterThan(CODEX_RETRY_MS - 60_000);
    expect(err.delayMs).toBeLessThanOrEqual(CODEX_RETRY_MS);
    await untouched(id);
    // through the queue: deferred, the attempt given back; the sweep never touches it (its job is pending)
    await drainJobs(db.sql, { handlers: pipelineHandlers(deps), taskFilter: claimableTasks(deps), backoffMs: () => 0 });
    expect(await db.sql`SELECT status, attempts FROM jobs WHERE job_key = ${`mission:${id}`}`).toEqual([{ status: 'queued', attempts: 0 }]);
    // a fresh reading of the account: it runs there
    await codexAt(0.3);
    await missionRunStage(deps, id);
    expect(await mission(id)).toMatchObject({ status: 'reviewing', engine: 'codex', lane: 'codex' });
  });

  it('a pinned session that fails reports its engine; re-entered, an attempted session ends interrupted before any pick; so does the sweep', async () => {
    await refused('claude-a', 'a', 3 * H);
    await refused('claude-b', 'b', 3 * H);
    await codexAt(0.3);
    const engine = { kind: 'codex', lane: 'codex', account: 'main', model: 'gpt-6.2-sol' };
    writeFileSync(`${fake.bin}.script.json`, JSON.stringify({ ...script, failWith: 'usage limit reached' }));
    const id = await start();
    try {
      await missionRunStage(deps, id);
    } finally {
      writeFileSync(`${fake.bin}.script.json`, JSON.stringify(script));
    }
    let m = await mission(id);
    expect(m).toMatchObject({ status: 'failed', engine: 'codex', lane: 'codex', model: 'gpt-6.2-sol' });
    expect(MissionReport.parse(m?.report)).toMatchObject({ status: 'failed', engine });
    expect(MissionReport.parse(m?.report).reason).toMatch(/usage limit reached/);
    // the failed session's events are kept too, with its usage (the port reports it whatever the outcome, D-308)
    expect(await db.sql`SELECT kind, status, is_error, output_tokens::int AS o FROM mission_events WHERE mission_id = ${id}
                        AND kind IN ('finished', 'usage') ORDER BY seq`).toEqual([
      { kind: 'finished', status: 'failed', is_error: true, o: null }, { kind: 'usage', status: null, is_error: null, o: 300 }]);

    // a crash while that session ran (the run row says it was attempted), and now every lane is refused and codex is
    // stale: the re-entry ends the mission `interrupted` with the pinned engine, never a deferral that would hold it
    await db.sql`UPDATE missions SET status = 'running', report = NULL WHERE id = ${id}`;
    await refused('claude-b', 'b', 3 * H);
    await codexHooks?.stop(); // the session's rolling rate limits written (serve stops the poller the same way)
    codexHooks = poller();
    await db.sql`UPDATE plan_windows SET observed_at = now() - interval '30 minutes' WHERE lane = 'codex'`;
    expect(await deps.picker?.pick({ route: 'mission' })).toMatchObject({ kind: 'queue' }); // every lane refused
    runs.length = 0;
    await missionRunStage(deps, id);
    m = await mission(id);
    expect(m?.status).toBe('failed');
    expect(MissionReport.parse(m?.report)).toMatchObject({ reason: 'interrupted', engine: { ...engine, account: null } });
    expect(runs).toHaveLength(0);

    // the sweep (its job ended while it read running) reports the pin too
    await db.sql`UPDATE missions SET status = 'running', report = NULL WHERE id = ${id}`;
    await db.sql`UPDATE jobs SET status = 'failed', last_error = 'lease expired' WHERE job_key = ${`mission:${id}`}`;
    await db.sql`UPDATE jobs SET status = 'done' WHERE job_key = ${`mission:${id}:report`}`; // the earlier finish's review
    expect(await missionSweep(deps)).toBeGreaterThanOrEqual(1);
    m = await mission(id);
    expect(m?.status).toBe('failed');
    expect(MissionReport.parse(m?.report).engine).toEqual({ ...engine, account: null });
  });

  it('a re-entry before the session re-pins when the pinned lane was refused since; a session that succeeded is never re-picked', async () => {
    await planAt('claude-a', 'a', 0.5);
    await planAt('claude-b', 'b', 0.2);
    await db.sql`UPDATE agents SET status = 'paused' WHERE id = 'mission'`;
    const id = await start();
    await expect(missionRunStage(deps, id)).rejects.toThrow(/paused/); // pinned, then runStep waits for the agent
    expect(await mission(id)).toMatchObject({ status: 'running', engine: 'claude', lane: 'claude-a' });
    await db.sql`UPDATE agents SET status = 'active' WHERE id = 'mission'`;
    await refused('claude-a', 'a'); // Anthropic refuses plan A meanwhile; no run used the pin
    await missionRunStage(deps, id);
    expect(runs.map((r) => r.lane)).toEqual(['claude-b']);
    expect(await mission(id)).toMatchObject({ status: 'reviewing', engine: 'claude', lane: 'claude-b' });

    // A crash after the session's run was `ok` and before the finish: the re-run reuses its output, with no pick, even
    // with every lane refused (a deferral would hold a mission whose work is done).
    runs.length = 0;
    const done = await start();
    await missionRunStage(deps, done);
    await db.sql`UPDATE missions SET status = 'running', report = NULL WHERE id = ${done}`;
    await refused('claude-a', 'a');
    await refused('claude-b', 'b');
    await missionRunStage(deps, done);
    expect(runs).toHaveLength(1);
    const m = await mission(done);
    expect(m?.status).toBe('reviewing');
    expect(MissionReport.parse(m?.report).engine).toEqual({ kind: 'fixture', lane: 'claude-b', account: null, model: 'claude-opus-5-5' });
  });

  it('a Codex-pinned mission leaves its note too (D-344): the schema on turn/start, the report from the object, the note under the project', async () => {
    await refused('claude-a', 'a');
    await refused('claude-b', 'b');
    await codexAt(0.3);
    const note = { report: 'Compared three shops; rue Lepic is cheapest.', summary: 'Three shops compared on price and delay.',
      follow_ups: [{ text: 'Book the rue Lepic shop', due_text: 'this week' }], learned_about_owner: [], learned_about_people: [] };
    const fakeNote = writeFakeCodexBin(scratch, 'codex-fake-note', { ...script, reply: JSON.stringify(note) });
    const kdir = join(scratch, 'knowledge-notes');
    expect(ensureKnowledgeRepo(kdir, { projects: ['acme-api'] }).error).toBeNull();
    const port = createAgentRunPort({ sql: db.sql, engine: { kind: 'fixture', agentRunReply: 'unused' },
      mcpUrl: 'http://127.0.0.1:1/mcp', mirrorsDir: join(scratch, 'mirrors'), worktreesDir: join(scratch, 'worktrees'),
      knowledgeDir: kdir, dataDir: scratch, systemDir: SYSTEM_DIR, codex: { accounts: [{ lane: 'codex', account: 'main', home }], bin: fakeNote.bin } });
    const d: OrchDeps = { ...deps, knowledgeDir: kdir, steps: { ...deps.steps, agentRun: port } };
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('pl:acme-api', 'project_lead', 'agent', '{}', ${'0'.repeat(64)})
                 ON CONFLICT (id) DO NOTHING`;
    const s = await openSession(db.sql, gate, { agentId: 'cos', domain: 'synthetic', originChannel: 'event' });
    const r = await missionStart(db.sql, { sessionId: s.id, agentId: 'cos', ownerAgent: 'pl:acme-api', idemKey: `route-${++n}`,
      brief: { v: 1, title: 'Compare passport photo shops', brief: 'Compare three shops near home.', repo: null } });
    if (!r.ok) throw new Error(r.error);
    await missionRunStage(d, r.mission_id);

    const m = await mission(r.mission_id);
    expect(MissionReport.parse(m?.report)).toMatchObject({ status: 'done', summary: note.report, engine: { kind: 'codex' } });
    const frames = readFileSync(fakeNote.frames, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });
    expect(frames.find((f) => f.method === 'turn/start')?.params?.['outputSchema']).toMatchObject({ type: 'object',
      required: expect.arrayContaining(['report', 'summary', 'follow_ups']) });
    const [job] = await db.sql<{ payload: NoteJob }[]>`SELECT payload FROM jobs WHERE job_key = ${`mission:${r.mission_id}:note`}`;
    expect(job?.payload.path).toMatch(new RegExp(`^projects/acme-api/notes/\\d{4}-\\d{2}-\\d{2}/mission-${r.mission_id}\\.md$`));
    await noteStage(d, job?.payload as NoteJob);
    const text = readFileSync(join(kdir, job?.payload.path ?? ''), 'utf8');
    expect(text).toContain(`## Summary\n\n${note.summary}`);
    expect(text).toContain('- Follow-up: Book the rue Lepic shop (due: this week)');
  });
});
