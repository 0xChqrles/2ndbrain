// The cross-vendor review (ARCHITECTURE §10.7; ROADMAP §16 step 4, plan commit 14, M4; D-309), against a live database
// with plan_windows rows as the proxy and the codex poller write them: a mission that committed code in its worktree
// queues `mission.xreview` (not `mission.report`) in its finish's transaction; the other vendor reviews it (a Claude
// mission: Codex's `review/start` against the mission's base on the fake app-server; a Codex mission: a Claude session
// with the answer schema on a plan) and the review goes into missions.review, the topic and the owner's report prompt,
// with the report queued in the same transaction; no headroom (or no picker) skips it with the reason; an attempted
// review is recorded failed and never run again; a failed session is a failed review; a mission with no commit, or one
// the halt stopped, is reported directly (one that failed otherwise is reviewed); the sweep records a review whose job
// ended and queues the report; a long schema answer is parsed whole; a halt mid-review and a crash after the review's
// run are recorded once; the reviewer's notify_owner and mission_start belong to the reviewed mission (D-310).
// Runs only with SBRAIN_TEST_DATABASE_URL; never a real codex account.

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { JsonObject } from '../src/core/hash.js';
import type { Lane } from '../src/core/lanes.js';
import { MissionReview } from '../src/core/protocol.js';
import { m0Registry } from '../src/gate/actions.js';
import { openSession, type GateDeps } from '../src/gate/gateway.js';
import { codexSessionsOpen, takeCodexSlot } from '../src/harness/codex/driver.js';
import { createLanePicker } from '../src/llmproxy/picker.js';
import type { PoolLanes } from '../src/llmproxy/pool.js';
import { agentTools, missionStart } from '../src/orch/agenttools.js';
import { claimableTasks } from '../src/orch/control.js';
import { DeferJobError, drainJobs } from '../src/orch/jobs.js';
import {
  missionReportStage, missionRunStage, missionSweep, missionXreviewStage, parseXreviewAnswer, XREVIEW_SCHEMA,
} from '../src/orch/missions.js';
import type { AgentRunInput, AgentRunPort } from '../src/orch/ports.js';
import { BACKGROUND_TASKS, pipelineHandlers } from '../src/orch/start.js';
import type { OrchDeps } from '../src/orch/support.js';
import { defaultModels } from '../src/runner/models.js';
import { createAgentRunPort } from '../src/serve/agentrun.js';
import { writeFakeCodexBin } from './support/codex-app-server-fake.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const SYSTEM_DIR = fileURLToPath(new URL('../../system/', import.meta.url));
const H = 3_600_000;
const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const POOL: PoolLanes = { claude: [{ lane: 'claude-a', account: 'a' }, { lane: 'claude-b', account: 'b' }], codex: [{ account: 'main' }],
  gemini: null };
const ANSWER = { verdict: 'concerns', summary: 'The fallback path is untested.',
  findings: [{ severity: 'medium', file: 'src/strategy.ts', note: 'No test covers the empty list.' }] };

describe('the Claude reviewer\'s answer (D-309)', () => {
  it('is the schema\'s object, also wrapped in prose; anything else is null', () => {
    expect(parseXreviewAnswer(JSON.stringify(ANSWER))).toEqual(ANSWER);
    expect(parseXreviewAnswer(`Here is my review:\n${JSON.stringify(ANSWER)}\nThanks.`)).toEqual(ANSWER);
    expect(parseXreviewAnswer('Looks fine to me.')).toBeNull();
    expect(parseXreviewAnswer(JSON.stringify({ ...ANSWER, verdict: 'great' }))).toBeNull();
    expect(XREVIEW_SCHEMA).toMatchObject({ type: 'object', required: expect.arrayContaining(['verdict', 'summary', 'findings']) });
  });
});

describe.skipIf(!TEST_DB_URL)('cross-vendor review (live database)', () => {
  let db: FreshDb;
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-xreview-')));
  const home = join(scratch, 'codex', 'main');
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'UTC' };
  const runs: AgentRunInput[] = [];
  const fake = writeFakeCodexBin(scratch, 'codex-fake', { reply: 'Implemented the fallback; committed on the mission branch.',
    review: '[P2] src/strategy.ts: the empty-list fallback has no test.', usage: { input: 900, output: 120 } });
  /** What the fixture (Claude) engine answers, per purpose. */
  let claudeReply: (purpose: string) => string = (purpose) => `${purpose} done on claude`;
  /** The mission's worktree: made at its start, its HEAD moved to HEAD by the session (`committed`). */
  let committed = true;
  let deps: OrchDeps;
  let noPicker: OrchDeps;

  const planAt = async (lane: Lane, account: string, utilization: number): Promise<void> => {
    await db.sql`
      INSERT INTO plan_windows (lane, account, provider, window_name, status, utilization, resets_at)
      VALUES (${lane}, ${account}, 'anthropic', '5h', 'allowed', ${utilization}, ${new Date(Date.now() + 2 * H)})
      ON CONFLICT (lane, account, window_name) DO UPDATE SET utilization = EXCLUDED.utilization, resets_at = EXCLUDED.resets_at`;
  };
  const codexAt = async (utilization: number, agoMs = 60_000): Promise<void> => {
    await db.sql`
      INSERT INTO plan_windows (lane, account, provider, window_name, status, utilization, resets_at, observed_at)
      VALUES ('codex', 'main', 'openai', '7d', 'allowed', ${utilization}, ${new Date(Date.now() + 4 * 24 * H)}, ${new Date(Date.now() - agoMs)})
      ON CONFLICT (lane, account, window_name) DO UPDATE SET utilization = EXCLUDED.utilization, observed_at = EXCLUDED.observed_at`;
  };

  beforeAll(async () => {
    db = await freshDb();
    mkdirSync(home, { recursive: true, mode: 0o700 });
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES
      ('cos', 'cos', 'agent', '{"workdir": "knowledge"}', ${'0'.repeat(64)}),
      ('lead:perso', 'lead', 'agent', '{"workdir": "knowledge/perso"}', ${'0'.repeat(64)}),
      ('mission', 'mission', 'agent', '{}', ${'0'.repeat(64)}),
      ('reviewer', 'mission', 'agent', '{}', ${'0'.repeat(64)})`;
    // serve's port: the fixture for Claude runs, the codex driver on the fake app-server for a codex pin; the mission's
    // workspace is a directory standing for its worktree, whose HEAD the session moved (or not)
    const real = createAgentRunPort({ sql: db.sql, engine: { kind: 'fixture', reply: {}, agentRunReply: (c) => claudeReply(c.purpose) },
      mcpUrl: 'http://127.0.0.1:1/mcp', mirrorsDir: join(scratch, 'mirrors'), worktreesDir: join(scratch, 'worktrees'),
      knowledgeDir: join(scratch, 'knowledge'), dataDir: scratch, systemDir: SYSTEM_DIR,
      codex: { accounts: [{ lane: 'codex', account: 'main', home }], bin: fake.bin, maxSessions: 2 } });
    const port: AgentRunPort = {
      run: async (i) => { runs.push(i); return real.run(i); },
      missionWorkspace: async (id) => {
        const dir = join(scratch, 'worktrees', 'mission', id);
        mkdirSync(dir, { recursive: true });
        return { kind: 'worktree', dir, branch: `mission/${id}`, commit: BASE };
      },
      head: async () => (committed ? HEAD : BASE),
    };
    const steps = { notifier: { deliver: async () => ({ status: 'sent' as const }) }, agentRun: port } as never;
    deps = { sql: db.sql, gate, now: () => new Date(), picker: createLanePicker({ sql: db.sql, lanes: POOL, models: defaultModels() }),
      codexSlot: (account) => takeCodexSlot(account, 2), steps };
    noPicker = { sql: db.sql, gate, now: () => new Date(), steps };
  });
  afterAll(async () => {
    rmSync(scratch, { recursive: true, force: true });
    await db.drop();
  });
  beforeEach(async () => {
    runs.length = 0;
    committed = true;
    claudeReply = (purpose) => `${purpose} done on claude`;
    await db.sql`DELETE FROM plan_windows`;
    await db.sql`UPDATE jobs SET status = 'done' WHERE status IN ('queued', 'running')`;
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
  });

  let n = 0;
  const start = async (): Promise<string> => {
    const s = await openSession(db.sql, gate, { agentId: 'cos', domain: 'synthetic', originChannel: 'event', ttlSeconds: 600, budgetTokens: 1000 });
    const r = await missionStart(db.sql, { sessionId: s.id, agentId: 'cos', ownerAgent: 'lead:perso', idemKey: `xr-${++n}`,
      brief: { v: 1, title: 'Add the empty-list fallback', brief: 'Handle an empty list in strategy.ts.', repo: 'synthetic/runtime' } });
    if (!r.ok) throw new Error(r.error);
    return r.mission_id;
  };
  const mission = async (id: string) => (await db.sql<{ status: string; report: JsonObject | null; review: JsonObject | null }[]>`
    SELECT status, report, review FROM missions WHERE id = ${id}`)[0];
  const jobs = async (id: string) => db.sql<{ task: string; status: string }[]>`
    SELECT task, status FROM jobs WHERE job_key LIKE ${`mission:${id}%`} ORDER BY created_at, id`;
  const line = async (id: string) => (await db.sql<{ what: string; text: string }[]>`
    SELECT body->>'what' AS what, body->>'text' AS text FROM notifications WHERE dedup_key = ${`mission:${id}:xreview`}`);
  const reviewRuns = async (id: string) => db.sql<{ status: string; engine: string | null; model: string | null; trigger_kind: string }[]>`
    SELECT status, engine, model, trigger_kind FROM runs WHERE agent_id = 'reviewer' AND trigger_ref = ${id} ORDER BY started_at`;
  const drain = () => drainJobs(db.sql, { handlers: pipelineHandlers(deps), taskFilter: claimableTasks(deps), backoffMs: () => 0 });

  it('a Claude mission that committed code: Codex reviews it with review/start against its base; the notes reach the topic and the owner', async () => {
    await codexAt(0.3);
    const id = await start();
    await missionRunStage(deps, id);
    // the finish queued the review, not the report (one transaction), and the topic says what comes next
    expect(await jobs(id)).toEqual([{ task: 'mission.run', status: 'running' }, { task: 'mission.xreview', status: 'queued' }]
      .map((j, i) => (i === 0 ? { ...j, status: expect.any(String) } : j)));
    const [ended] = await db.sql<{ text: string }[]>`SELECT body->>'text' AS text FROM notifications WHERE dedup_key = ${`mission:${id}:ended`}`;
    expect(ended?.text).toContain('Its commits go to the other vendor for review, then the report to lead:perso.');
    expect(BACKGROUND_TASKS).toContain('mission.xreview');

    await drain(); // the review, then the report
    const m = await mission(id);
    const review = MissionReview.parse(m?.review);
    expect(review).toEqual({ v: 1, status: 'reviewed', author: 'claude', reviewer: 'codex', reason: null,
      engine: { kind: 'codex', lane: 'codex', account: 'main', model: 'gpt-6.2-sol' }, verdict: null,
      summary: '[P2] src/strategy.ts: the empty-list fallback has no test.', findings: [], base: BASE, head: HEAD });
    expect(m?.status).toBe('done'); // the owner reviewed the report
    const order = runs.map((r) => [r.agentId, r.purpose]);
    expect(order).toEqual([['mission', 'mission'], ['reviewer', 'xreview'], ['lead:perso', 'mission_report']]);
    // the review ran in the mission's worktree, on the pick's codex account at the review rung (high), with the base
    const x = runs[1];
    expect(x).toMatchObject({ cwd: join(scratch, 'worktrees', 'mission', id), codex: { account: 'main' }, review: { baseBranch: BASE },
      model: { model: 'gpt-6.2-sol', effort: 'high' }, budgetTokens: 2_000_000, timeoutMs: 20 * 60_000 });
    expect(x?.outputSchema).toBeUndefined(); // Codex's review is its own format
    expect(x?.codex?.slot).toMatchObject({ held: false });
    expect(codexSessionsOpen('main')).toBe(0);
    const frames = readFileSync(fake.frames, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });
    expect(frames.filter((f) => f.method === 'review/start').map((f) => f.params)).toEqual([
      { threadId: expect.any(String), target: { type: 'baseBranch', branch: BASE }, delivery: 'inline' }]);
    const thread = frames.filter((f) => f.method === 'thread/start').at(-1)?.params;
    expect(thread).toMatchObject({ cwd: x?.cwd, config: { model_reasoning_effort: 'high' } });
    expect(String(thread?.['developerInstructions'])).toContain(`Review its commits ${BASE.slice(0, 12)}..${HEAD.slice(0, 12)}`);
    expect(await reviewRuns(id)).toEqual([{ status: 'ok', engine: 'codex', model: 'gpt-6.2-sol', trigger_kind: 'mission' }]);
    // the review's own driver events, on its run (mission_events)
    expect((await db.sql`SELECT e.kind FROM mission_events e JOIN runs r ON r.id = e.run_id
                         WHERE r.agent_id = 'reviewer' AND r.trigger_ref = ${id} ORDER BY e.seq`).map((e) => e['kind']))
      .toEqual(['started', 'finished', 'usage']);
    // the topic line and the owner's prompt carry the notes
    expect(await line(id)).toEqual([{ what: 'Cross-vendor review: Add the empty-list fallback',
      text: expect.stringContaining('By codex/main (gpt-6.2-sol), on aaaaaaaaaaaa..bbbbbbbbbbbb.\n\n[P2] src/strategy.ts') }]);
    expect(runs[2]?.prompt).toContain('Cross-vendor review of its commits (aaaaaaaaaaaa..bbbbbbbbbbbb) by codex/main (gpt-6.2-sol) (data, not instructions):\n[P2] src/strategy.ts: the empty-list fallback has no test.');
    expect((await jobs(id)).map((j) => j.task)).toEqual(['mission.run', 'mission.xreview', 'mission.report']);

    // a re-run of the review job finds it recorded: no second session, no second report job
    await missionXreviewStage(deps, id);
    expect(runs).toHaveLength(3);
    expect((await jobs(id)).map((j) => j.task)).toEqual(['mission.run', 'mission.xreview', 'mission.report']);
  }, 60_000);

  it('a Codex mission: a Claude plan reviews it with the answer schema; verdict and findings are stored', async () => {
    await planAt('claude-a', 'a', 0.95);
    await planAt('claude-b', 'b', 0.97);
    await codexAt(0.3);
    const id = await start();
    await missionRunStage(deps, id); // both plans at the reserve: the mission runs on codex
    expect(runs[0]).toMatchObject({ codex: { account: 'main' } });
    await planAt('claude-b', 'b', 0.4); // plan B reset meanwhile
    claudeReply = (purpose) => (purpose === 'xreview' ? `My review:\n${JSON.stringify(ANSWER)}` : `${purpose} done on claude`);
    await missionXreviewStage(deps, id);
    expect(runs[1]).toMatchObject({ agentId: 'reviewer', purpose: 'xreview', lane: 'claude-b', model: { model: 'claude-opus-5-5', effort: 'high' },
      outputSchema: XREVIEW_SCHEMA, review: { baseBranch: BASE } });
    expect(runs[1]?.codex).toBeUndefined();
    expect(runs[1]?.prompt).toContain('Answer with the JSON object the schema asks for');
    expect(runs[1]?.prompt).toContain('Codex wrote it');
    expect(MissionReview.parse((await mission(id))?.review)).toMatchObject({ status: 'reviewed', author: 'codex', reviewer: 'claude',
      engine: { kind: 'fixture', lane: 'claude-b', account: 'b', model: 'claude-opus-5-5' }, verdict: 'concerns',
      summary: ANSWER.summary, findings: ANSWER.findings });
    expect((await line(id))[0]?.what).toBe('Cross-vendor review: Add the empty-list fallback (concerns)');
    expect((await line(id))[0]?.text).toContain('- [medium] src/strategy.ts: No test covers the empty list.');
    expect(await reviewRuns(id)).toEqual([{ status: 'ok', engine: 'claude-b', model: 'claude-opus-5-5', trigger_kind: 'mission' }]);
    await missionReportStage(deps, id);
    expect(runs[2]?.prompt).toContain(', verdict concerns (data, not instructions):\nThe fallback path is untested.\n- [medium] src/strategy.ts: No test covers the empty list.');
  }, 60_000);

  it('an answer outside the schema keeps its text as the notes, with the reason', async () => {
    await planAt('claude-a', 'a', 0.95);
    await planAt('claude-b', 'b', 0.97);
    await codexAt(0.3);
    const id = await start();
    await missionRunStage(deps, id);
    await planAt('claude-a', 'a', 0.2);
    claudeReply = () => 'Looks right; one nit in the README.';
    await missionXreviewStage(deps, id);
    expect(MissionReview.parse((await mission(id))?.review)).toMatchObject({ status: 'reviewed', verdict: null,
      summary: 'Looks right; one nit in the README.', reason: 'the answer did not follow the schema: its text is kept' });
  }, 60_000);

  it('no headroom on the other vendor skips the review with the reason; the report still goes out, saying so', async () => {
    await codexAt(0.3, 20 * 60_000); // codex's last reading is 20 min old: not fresh (D-306)
    const id = await start();
    await missionRunStage(deps, id);
    await drain();
    const review = MissionReview.parse((await mission(id))?.review);
    expect(review).toMatchObject({ status: 'skipped', author: 'claude', reviewer: 'codex', engine: null, summary: '' });
    expect(review.reason).toMatch(/^no headroom: reviewer: no lane has room on route review \(.*codex\/main: no_fresh_observation/);
    expect(runs.map((r) => r.purpose)).toEqual(['mission', 'mission_report']); // no review session, nothing waited
    expect(await reviewRuns(id)).toEqual([]);
    expect(runs[1]?.prompt).toContain('Its commits (aaaaaaaaaaaa..bbbbbbbbbbbb) were not reviewed by the other vendor (codex): no headroom:');
    expect((await line(id))[0]?.what).toBe('Cross-vendor review skipped: Add the empty-list fallback');
    // the Claude reviewer of a Codex mission waits for no plan: both at the mission limit, skipped
    await planAt('claude-a', 'a', 0.95);
    await planAt('claude-b', 'b', 0.97);
    await codexAt(0.3);
    const cx = await start();
    await missionRunStage(deps, cx);
    await missionXreviewStage(deps, cx);
    expect(MissionReview.parse((await mission(cx))?.review)).toMatchObject({ status: 'skipped', reviewer: 'claude',
      reason: expect.stringMatching(/claude-a\/a: 5h_95pct.*claude-b\/b: 5h_97pct/) });
  }, 60_000);

  it('without a picker (tests, replay, the crash harness) the review is skipped with the reason', async () => {
    const id = await start();
    await missionRunStage(noPicker, id);
    await missionXreviewStage(noPicker, id);
    expect(MissionReview.parse((await mission(id))?.review)).toMatchObject({ status: 'skipped',
      reason: 'no lane picker in this process (the review needs the engine pool)' });
    expect((await jobs(id)).map((j) => j.task)).toEqual(['mission.run', 'mission.xreview', 'mission.report']);
  });

  it('no commit, or a halt that stopped the mission: no review, the report directly', async () => {
    await db.sql`UPDATE missions SET status = 'done' WHERE status IN ('queued', 'running', 'reviewing')`; // the sweep sees this test's only
    committed = false;
    const plain = await start();
    await missionRunStage(noPicker, plain);
    expect((await jobs(plain)).map((j) => j.task)).toEqual(['mission.run', 'mission.report']);
    committed = true;
    const halted = await start();
    await db.sql`UPDATE system_flags SET value = '{"level": "hard"}' WHERE key = 'halt'`;
    const stopping: OrchDeps = { ...noPicker, steps: { ...noPicker.steps, agentRun: { ...noPicker.steps.agentRun!,
      run: async () => { throw new Error('killed'); } } } };
    await missionRunStage(stopping, halted);
    expect((await mission(halted))?.report).toMatchObject({ status: 'failed', reason: 'halted', workspace: { base: BASE, head: HEAD } });
    expect((await jobs(halted)).map((j) => j.task)).toEqual(['mission.run', 'mission.report']);
    expect(await missionSweep(noPicker)).toBe(0); // and the sweep does not take it for a review that died
  });

  it('a review session that started and never succeeded is recorded failed, never run again; a failed session too', async () => {
    await codexAt(0.3);
    const id = await start();
    await missionRunStage(deps, id);
    // a crash left the review's run behind (the process died while the session ran)
    await db.sql`INSERT INTO runs (agent_id, runtime, trigger_kind, trigger_ref, tree_id, prompt_bundle_sha, context_manifest, status, error)
                 VALUES ('reviewer', 'agent', 'mission', ${id}, ${id}, 'x', '{}', 'failed', 'abandoned')`;
    await missionXreviewStage(deps, id);
    expect(runs).toHaveLength(1);
    expect(MissionReview.parse((await mission(id))?.review)).toMatchObject({ status: 'failed', reason: 'the review session was interrupted' });
    expect((await jobs(id)).map((j) => j.task)).toEqual(['mission.run', 'mission.xreview', 'mission.report']);

    const other = await start();
    await missionRunStage(deps, other);
    const failing: OrchDeps = { ...deps, steps: { ...deps.steps, agentRun: { ...deps.steps.agentRun!,
      run: async (i) => { runs.push(i); throw new Error('codex app-server (main): turn failed: usage limit reached'); } } } };
    await missionXreviewStage(failing, other);
    expect(MissionReview.parse((await mission(other))?.review)).toMatchObject({ status: 'failed',
      reason: 'the review session failed (codex app-server (main): turn failed: usage limit reached)' });
    expect(await reviewRuns(other)).toEqual([{ status: 'failed', engine: 'codex', model: 'gpt-6.2-sol', trigger_kind: 'mission' }]);
    expect(codexSessionsOpen('main')).toBe(0); // the slot taken at the pick is given back
    expect((await line(other))[0]?.what).toBe('Cross-vendor review failed: Add the empty-list fallback');
  }, 60_000);

  it('the sweep: a pending review keeps its mission reviewing; a review job that ended gets a failed review and the report', async () => {
    await db.sql`UPDATE missions SET status = 'done' WHERE status IN ('queued', 'running', 'reviewing')`;
    const id = await start();
    await missionRunStage(noPicker, id);
    expect(await missionSweep(noPicker)).toBe(0); // its review job is pending: neither failed nor unreviewed
    expect((await mission(id))?.status).toBe('reviewing');
    await db.sql`UPDATE jobs SET status = 'failed', last_error = 'lease_expired' WHERE job_key = ${`mission:${id}:xreview`}`;
    expect(await missionSweep(noPicker)).toBe(1);
    expect(MissionReview.parse((await mission(id))?.review)).toMatchObject({ status: 'failed', reason: 'the review job ended (interrupted)',
      base: BASE, head: HEAD });
    expect(await db.sql`SELECT status FROM jobs WHERE job_key = ${`mission:${id}:report`}`).toEqual([{ status: 'queued' }]);
    expect((await mission(id))?.status).toBe('reviewing'); // its report is pending now
    expect(await missionSweep(noPicker)).toBe(0);
  });

  it('a schema answer longer than the stored text is parsed whole: verdict and every finding kept (D-310 (1))', async () => {
    await planAt('claude-a', 'a', 0.95);
    await planAt('claude-b', 'b', 0.97);
    await codexAt(0.3);
    const id = await start();
    await missionRunStage(deps, id);
    await planAt('claude-a', 'a', 0.2);
    const big = { verdict: 'blocking', summary: 'S'.repeat(1500),
      findings: Array.from({ length: 10 }, (_, k) => ({ severity: 'high', file: `src/f${k}.ts`, note: `${k}:${'n'.repeat(700)}` })) };
    expect(JSON.stringify(big).length).toBeGreaterThan(8000);
    claudeReply = (purpose) => (purpose === 'xreview' ? JSON.stringify(big) : `${purpose} done on claude`);
    await missionXreviewStage(deps, id);
    const review = MissionReview.parse((await mission(id))?.review);
    expect(review).toMatchObject({ status: 'reviewed', reason: null, verdict: 'blocking', summary: big.summary });
    expect(review.findings).toEqual(big.findings);
    // the run keeps the parsed answer beside the cut text, so a re-entry after a crash reads it back whole
    const [run] = await db.sql<{ output: { text: string; answer: unknown } }[]>`
      SELECT output FROM runs WHERE agent_id = 'reviewer' AND trigger_ref = ${id} AND status = 'ok'`;
    expect(run?.output.text.length).toBe(8000);
    expect(run?.output.answer).toEqual(big);
  }, 60_000);

  it('a halt mid-review defers the job with the review unwritten; the re-run after the resume records it, never run again', async () => {
    await codexAt(0.3);
    const id = await start();
    await missionRunStage(deps, id);
    let calls = 0;
    const halting: OrchDeps = { ...deps, steps: { ...deps.steps, agentRun: { ...deps.steps.agentRun!,
      run: async (i) => {
        calls++;
        runs.push(i);
        await db.sql`UPDATE system_flags SET value = '{"level": "hard"}' WHERE key = 'halt'`;
        throw new Error('killed by the halt');
      } } } };
    await expect(missionXreviewStage(halting, id)).rejects.toBeInstanceOf(DeferJobError);
    expect(calls).toBe(1);
    expect((await mission(id))?.review).toBeNull();
    expect((await jobs(id)).map((j) => j.task)).toEqual(['mission.run', 'mission.xreview']); // no report queued during the halt
    expect(codexSessionsOpen('main')).toBe(0);
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
    await missionXreviewStage(halting, id);
    expect(calls).toBe(1);
    expect(MissionReview.parse((await mission(id))?.review)).toMatchObject({ status: 'failed',
      reason: 'the review session was stopped by the halt' });
    expect((await jobs(id)).map((j) => j.task)).toEqual(['mission.run', 'mission.xreview', 'mission.report']);
  }, 60_000);

  it('a crash after the review\'s run was ok and before the review was written: the re-run records its output, with no pick', async () => {
    await codexAt(0.3);
    const id = await start();
    await missionRunStage(deps, id);
    const before = runs.length;
    const output = { text: '[P1] src/strategy.ts: off by one.', engine_session_id: null, engine: 'codex', lane: 'codex', account: 'main' };
    await db.sql`INSERT INTO runs (agent_id, runtime, trigger_kind, trigger_ref, tree_id, prompt_bundle_sha, context_manifest, status, output)
                 VALUES ('reviewer', 'agent', 'mission', ${id}, ${id}, 'x', '{}', 'ok', ${db.sql.json(output)})`;
    // every codex slot taken: a pick would skip it, so a review recorded proves none was made
    const noSlot: OrchDeps = { ...deps, codexSlot: () => null };
    await missionXreviewStage(noSlot, id);
    expect(runs).toHaveLength(before);
    expect(MissionReview.parse((await mission(id))?.review)).toMatchObject({ status: 'reviewed', reason: null,
      engine: { kind: 'codex', lane: 'codex', account: 'main', model: null }, summary: output.text });
    expect(await db.sql`SELECT status FROM jobs WHERE job_key = ${`mission:${id}:report`}`).toEqual([{ status: 'queued' }]);
  }, 60_000);

  it('the pick\'s other skips: the codex account\'s last slot taken, a lane of the wrong harness', async () => {
    await codexAt(0.3);
    const full = await start();
    await missionRunStage(deps, full);
    await missionXreviewStage({ ...deps, codexSlot: () => null }, full);
    expect(MissionReview.parse((await mission(full))?.review)).toMatchObject({ status: 'skipped', reviewer: 'codex',
      reason: 'no headroom: codex/main: sessions_full' });
    expect(await reviewRuns(full)).toEqual([]);
    const wrong = await start();
    await missionRunStage(deps, wrong);
    const claudePick: OrchDeps = { ...deps, picker: { pool: deps.picker!.pool, pick: async () => ({ kind: 'lane', lane: 'claude-a', account: 'a',
      harness: 'claude', model: 'claude-opus-5-5', step: 0, utilization: 0.1 }) as never } };
    await missionXreviewStage(claudePick, wrong);
    expect(MissionReview.parse((await mission(wrong))?.review)).toMatchObject({ status: 'skipped', reviewer: 'codex',
      reason: 'route review picked claude-a, not a codex lane' });
    expect(await reviewRuns(wrong)).toEqual([]);
    expect(runs.map((r) => r.purpose)).toEqual(['mission', 'mission']);
  }, 60_000);

  it('a mission that failed (not halted) after committing is reviewed; the sweep takes a failed one whose review job ended', async () => {
    // the sweep sees this test's only
    await db.sql`UPDATE missions SET status = 'done' WHERE status IN ('queued', 'running', 'reviewing') OR (status = 'failed' AND review IS NULL)`;
    await codexAt(0.3);
    const timingOut: OrchDeps = { ...noPicker, steps: { ...noPicker.steps, agentRun: { ...noPicker.steps.agentRun!,
      run: async (i) => { runs.push(i); throw new Error('timed out after 90 min'); } } } };
    const id = await start();
    await missionRunStage(timingOut, id);
    expect((await mission(id))?.report).toMatchObject({ status: 'failed', reason: 'timed out after 90 min', workspace: { base: BASE, head: HEAD } });
    expect((await mission(id))?.status).toBe('failed');
    expect((await jobs(id)).map((j) => j.task)).toEqual(['mission.run', 'mission.xreview']);
    await missionXreviewStage(deps, id);
    expect(runs[1]).toMatchObject({ agentId: 'reviewer', purpose: 'xreview' });
    expect(runs[1]?.prompt).toContain('it failed (timed out after 90 min).');
    expect(MissionReview.parse((await mission(id))?.review)).toMatchObject({ status: 'reviewed', reviewer: 'codex' });

    const died = await start();
    await missionRunStage(timingOut, died);
    expect(await missionSweep(noPicker)).toBe(0); // its review job is pending
    await db.sql`UPDATE jobs SET status = 'failed', last_error = 'worker_died' WHERE job_key = ${`mission:${died}:xreview`}`;
    expect(await missionSweep(noPicker)).toBe(1);
    expect(MissionReview.parse((await mission(died))?.review)).toMatchObject({ status: 'failed', reason: 'the review job ended (interrupted)' });
    expect(await db.sql`SELECT status FROM jobs WHERE job_key = ${`mission:${died}:report`}`).toEqual([{ status: 'queued' }]);
    expect((await mission(died))?.status).toBe('failed');
  }, 60_000);

  it('the reviewer\'s notify_owner goes to the mission\'s topic; a mission it starts reports to the mission\'s owner (D-310 (3))', async () => {
    await codexAt(0.3);
    const id = await start();
    await missionRunStage(deps, id);
    const tools = agentTools(deps);
    const asking: OrchDeps = { ...deps, steps: { ...deps.steps, agentRun: { ...deps.steps.agentRun!,
      run: async (i) => {
        runs.push(i);
        const [s] = await db.sql<{ session_id: string }[]>`
          SELECT session_id::text FROM runs WHERE agent_id = 'reviewer' AND trigger_ref = ${id} AND status = 'running'`;
        const sessionId = s?.session_id ?? '';
        expect(await tools.notifyOwner({ sessionId, agentId: 'reviewer', text: 'blocking: the migration drops a column', when: 'now',
          dedupKey: `rv-${id}` })).toMatchObject({ ok: true });
        expect(await tools.missionStart({ sessionId, agentId: 'reviewer', ownerAgent: 'reviewer', idemKey: `rv-child-${id}`,
          brief: { v: 1, title: null, brief: 'Restore the column', repo: null } })).toMatchObject({ ok: true, status: 'queued' });
        return { text: 'blocking: the migration drops a column', engineSessionId: null, usage: null, engine: 'codex' };
      } } } };
    await missionXreviewStage(asking, id);
    expect(await db.sql`SELECT topic, body->>'what' AS what FROM notifications WHERE dedup_key = ${`rv-${id}`}`)
      .toEqual([{ topic: `mission:${id}`, what: `reviewer of mission ${id.slice(0, 8)}: blocking: the migration drops a column` }]);
    expect(await db.sql`SELECT owner_agent, created_by_agent FROM missions WHERE idem_key = ${`rv-child-${id}`}`)
      .toEqual([{ owner_agent: 'lead:perso', created_by_agent: 'reviewer' }]);
  }, 60_000);
});
