// The codex step engine (ROADMAP §16 step 4, plan commit 16, W3; D-312), against the fake app-server only (never a real
// account): a step on a codex rung runs one ephemeral, full-access thread per attempt with no sbrain MCP server and the
// step's JSON Schema as turn/start's `outputSchema`; the answer is validated with the engines' one retry; Codex's usage
// or rate limit and a full account are `shed`, a timeout `timeout`, the halt `halted` / `killed`; a turn is metered on
// the step's session. Off by default: every codex rung of the repo's step ladders is `enabled: false`, so the picker
// never names codex for a step and a step whose plans are full waits; an engine set with no OpenAI engine (the tests',
// the replay and crash harnesses') never spawns codex. With a rung enabled (a models.yaml variant), runStep puts the
// step on the fake codex account, records lane, model and tokens, and a ledger row lands on the step's session.
// The DB part runs only with SBRAIN_TEST_DATABASE_URL.

import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { killAll } from '../src/core/children.js';
import type { CodexLaneConfig } from '../src/core/lanes.js';
import { m0Registry } from '../src/gate/actions.js';
import type { GateDeps } from '../src/gate/gateway.js';
import { CODEX_MODELS, type CodexTurnUsage } from '../src/harness/codex/driver.js';
import { codexMeter } from '../src/llmproxy/codex.js';
import { createLanePicker } from '../src/llmproxy/picker.js';
import { CODEX_RETRY_MS, pickLane, type PoolLanes, type PoolWindow } from '../src/llmproxy/pool.js';
import { DeferJobError } from '../src/orch/jobs.js';
import type { RecapInput, StepAuth as OrchStepAuth } from '../src/orch/ports.js';
import { runStep, type StepRunSpec } from '../src/orch/support.js';
import { CODEX_SHED_ERRORS, createCodexStepEngine, parseCodexTurn, type CodexStepOptions } from '../src/runner/codex.js';
import { outputJsonSchema, StepError, type StepAuth, type StepEngine, type StepSpec } from '../src/runner/engine.js';
import { CODEX_STEP_ROUTES, defaultModels, modelRoute, parseModels, routeProblems, type Models } from '../src/runner/models.js';
import { createStepPorts } from '../src/runner/ports.js';
import { createRoutedEngine, defaultRoutes, overrideRoute, stepRoutes } from '../src/runner/routes.js';
import { writeFakeCodexBin, type FakeScript } from './support/codex-app-server-fake.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const TOKEN = 'S'.repeat(43);
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-codex-step-')));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const ACCOUNT: CodexLaneConfig = { lane: 'codex', account: 'main', home: join(scratch, 'codex', 'main') };
const PARENT: NodeJS.ProcessEnv = { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: '/home/o', LANG: 'C.UTF-8',
  CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-poison', ANTHROPIC_API_KEY: 'sk-ant-api03-poison', GEMINI_API_KEY: 'gemini-poison',
  OPENAI_API_KEY: 'sk-openai-poison', SBRAIN_CRED_CLAUDE_OAUTH_TOKEN: 'sk-ant-oat01-poison-a' };
const FORBIDDEN = /^(CLAUDE|ANTHROPIC|GEMINI|GOOGLE)_|^CLAUDECODE$|^OPENAI_API_KEY$|^CODEX_API_KEY$|^SBRAIN_CRED_/;
const Answer = z.object({ v: z.literal(1), label: z.string() }).strict();
const SPEC: StepSpec<z.infer<typeof Answer>> = { agent: 'qreader', route: 'qreader', system: 'the qreader charter', input: { event: 'hello' },
  output: Answer };
const TARGET = { provider: 'openai' as const, model: 'gpt-6.2-sol', effort: 'medium' as const };
const AUTH = { sessionToken: TOKEN, lane: 'codex' as const, account: 'main', target: TARGET };

let n = 0;
function fake(script: FakeScript = {}): ReturnType<typeof writeFakeCodexBin> & { received: () => Record<string, unknown>[] } {
  const f = writeFakeCodexBin(scratch, `codex-step-${++n}`, script);
  return { ...f, received: () => (existsSync(f.frames) ? readFileSync(f.frames, 'utf8').trim().split('\n').filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>) : []) };
}
const sent = (frames: Record<string, unknown>[], m: string): Record<string, unknown>[] => frames.filter((f) => f['method'] === m);
const params = (f: Record<string, unknown> | undefined): Record<string, unknown> => (f?.['params'] ?? {}) as Record<string, unknown>;
const engine = (bin: string, o: Partial<CodexStepOptions> = {}): StepEngine => createCodexStepEngine({ accounts: [ACCOUNT], codexBin: bin,
  parentEnv: PARENT, timeouts: { requestMs: 5_000, interruptGraceMs: 1_000, closeGraceMs: 2_000 }, ...o });
const stepError = async (p: Promise<unknown>): Promise<StepError> => {
  const e = await p.then(() => null, (err: unknown) => err);
  expect(e).toBeInstanceOf(StepError);
  return e as StepError;
};
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('the codex step engine (plan W3, fake app-server)', () => {
  it('runs a step on an ephemeral full-access thread with no sbrain MCP server and the step schema as outputSchema', async () => {
    const f = fake({ reply: JSON.stringify({ v: 1, label: 'ok' }), usage: { input: 900, cachedInput: 100, output: 40 } });
    const turns: CodexTurnUsage[] = [];
    const r = await engine(f.bin, { onTurnUsage: (u) => { turns.push(u); } }).run(SPEC, AUTH);
    expect(r.output).toEqual({ v: 1, label: 'ok' });
    expect(r.usage).toMatchObject({ provider: 'openai', model: 'gpt-6.2-sol', attempts: 1, inputTokens: 800, cacheReadTokens: 100, outputTokens: 40 });
    const frames = f.received();
    const start = params(sent(frames, 'thread/start')[0]);
    expect(start).toMatchObject({ ephemeral: true, sandbox: 'danger-full-access', approvalPolicy: 'never', model: 'gpt-6.2-sol',
      developerInstructions: 'the qreader charter' });
    expect(start['config']).toEqual({ model_reasoning_effort: 'medium' }); // no mcp_servers.sbrain: a step has no tools of ours
    const turn = params(sent(frames, 'turn/start')[0]);
    expect(turn).toMatchObject({ model: 'gpt-6.2-sol', effort: 'medium', outputSchema: outputJsonSchema(Answer) });
    expect(JSON.stringify(turn['input'])).toContain('\\"event\\": \\"hello\\"');
    expect(sent(frames, 'turn/start')).toHaveLength(1);
    // one ledger row's worth on the step's session (serve: the poller's hook, D-303)
    expect(turns).toEqual([expect.objectContaining({ account: 'main', sessionToken: TOKEN, model: 'gpt-6.2-sol', totalTokens: 940, completed: true })]);
    // the app-server ran in an empty temp cwd, removed afterwards, under the allowlisted env (D-243), and its slot is free
    const cwd = readFileSync(f.argv, 'utf8').split('\n')[0] ?? '';
    expect(cwd).toContain('sbrain-codex-step-');
    expect(existsSync(cwd)).toBe(false); // this step's own dir: the shared tmpdir is not compared (other runs use it too)
    const env = readFileSync(f.env, 'utf8').trim().split('\n').map((l) => l.slice(0, l.indexOf('=')));
    expect(env.filter((k) => FORBIDDEN.test(k))).toEqual([]);
    expect(readFileSync(f.env, 'utf8')).toContain(`CODEX_HOME=${ACCOUNT.home}`);
  });

  it('an invalid answer is retried once with the note, on a new ephemeral thread; invalid twice is `invalid_output`', async () => {
    const f = fake({ reply: 'not json at all', retryReply: JSON.stringify({ v: 1, label: 'second' }) });
    const r = await engine(f.bin).run(SPEC, AUTH);
    expect(r.output).toEqual({ v: 1, label: 'second' });
    expect(r.usage?.attempts).toBe(2);
    const turns = sent(f.received(), 'turn/start');
    expect(turns).toHaveLength(2);
    expect(JSON.stringify(params(turns[1])['input'])).toContain('Your previous answer was rejected');
    // one thread per attempt (each its own app-server), never a second turn on the rejected answer's thread
    expect(sent(f.received(), 'thread/start')).toHaveLength(2);
    expect(sent(f.received(), 'thread/start').every((t) => params(t)['ephemeral'] === true)).toBe(true);

    const bad = fake({ reply: JSON.stringify({ v: 2, label: 'x' }) });
    expect((await stepError(engine(bad.bin).run(SPEC, AUTH))).code).toBe('invalid_output');
    const none = fake({ noReply: true });
    expect((await stepError(engine(none.bin).run(SPEC, AUTH))).code).toBe('invalid_output');
  });

  it('Codex\'s usage or rate limit, or a revoked account, is `shed` (the lane refused); another failure is `upstream`', async () => {
    // A refresh token the server revoked: the lane refuses until it signs in again, so the step moves on or waits
    // instead of using up the job's attempts (D-431).
    expect(CODEX_SHED_ERRORS).toContain('unauthorized');
    const revoked = fake({ failWith: 'Your access token could not be refreshed because your refresh token was revoked', failInfo: 'unauthorized' });
    expect(await stepError(engine(revoked.bin).run(SPEC, AUTH))).toMatchObject({ code: 'shed', message: 'codex: lane refused (unauthorized)' });
    for (const info of CODEX_SHED_ERRORS) {
      const f = fake({ failWith: 'You have hit your usage limit', failInfo: info });
      const e = await stepError(engine(f.bin).run(SPEC, AUTH));
      expect(e.code).toBe('shed');
      expect(sent(f.received(), 'turn/start')).toHaveLength(1); // never re-sent
    }
    const f = fake({ failWith: 'overloaded', failInfo: 'serverOverloaded' });
    const e = await stepError(engine(f.bin).run(SPEC, AUTH));
    expect(e.code).toBe('upstream');
    expect(e.message).toContain('serverOverloaded');
    const g = fake({ failWith: 'stream broke', failInfo: { responseStreamDisconnected: { httpStatusCode: 502 } } });
    expect((await stepError(engine(g.bin).run(SPEC, AUTH))).message).toContain('responseStreamDisconnected');
  });

  it('a turn past the step timeout is interrupted and the step is `timeout`; the app-server is gone', async () => {
    const pidFile = join(scratch, 'hang.pid');
    const f = fake({ hang: true, pidFile });
    const e = await stepError(engine(f.bin, { idleMs: 300 }).run(SPEC, AUTH));
    expect(e.code).toBe('timeout');
    expect(sent(f.received(), 'turn/interrupt')).toHaveLength(1);
    expect(alive(Number(readFileSync(pidFile, 'utf8')))).toBe(false);
  });

  it('the halt: nothing starts while the sentinel exists (`halted`); a turn killed by the halt is `killed`', async () => {
    const sentinel = join(scratch, 'HALT');
    writeFileSync(sentinel, '');
    const f = fake({ reply: JSON.stringify({ v: 1, label: 'x' }) });
    try {
      expect((await stepError(engine(f.bin, { haltSentinel: sentinel }).run(SPEC, AUTH))).code).toBe('halted');
      expect(existsSync(f.argv)).toBe(false);
    } finally {
      rmSync(sentinel);
    }
    const pidFile = join(scratch, 'halt.pid');
    const h = fake({ hang: true, pidFile });
    const run = engine(h.bin, { haltSentinel: sentinel }).run(SPEC, AUTH);
    const end = Date.now() + 10_000;
    while (sent(h.received(), 'turn/start').length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    writeFileSync(sentinel, '');
    try {
      const killedAt = Date.now();
      killAll(); // what the halt watcher does on the sentinel
      const e = await stepError(run);
      expect(e.code).toBe('killed');
      expect(Date.now() - killedAt).toBeLessThan(1_000);
      expect(alive(Number(readFileSync(pidFile, 'utf8')))).toBe(false);
    } finally {
      rmSync(sentinel);
    }
  });

  it('a halt while the app-server opens (before `thread/start` is answered) is `killed`, within a second', async () => {
    const sentinel = join(scratch, 'HALT-open');
    const pidFile = join(scratch, 'open.pid');
    const h = fake({ ignore: ['thread/start'], pidFile });
    const run = engine(h.bin, { haltSentinel: sentinel }).run(SPEC, AUTH);
    const end = Date.now() + 10_000;
    while (sent(h.received(), 'thread/start').length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    expect(sent(h.received(), 'thread/start')).toHaveLength(1);
    writeFileSync(sentinel, '');
    try {
      const killedAt = Date.now();
      killAll(); // what the halt watcher does on the sentinel
      const e = await stepError(run);
      expect(e.code).toBe('killed');
      expect(Date.now() - killedAt).toBeLessThan(1_000);
      expect(alive(Number(readFileSync(pidFile, 'utf8')))).toBe(false);
      expect(sent(h.received(), 'turn/start')).toHaveLength(0);
    } finally {
      rmSync(sentinel);
    }
  });

  it('refuses what it does not run, before any process: another lane, a non-OpenAI target, a model sbrain does not run, an unknown account', async () => {
    const f = fake();
    const e = engine(f.bin);
    expect((await stepError(e.run(SPEC, { ...AUTH, lane: 'claude-a' }))).code).toBe('engine');
    expect((await stepError(e.run(SPEC, { ...AUTH, target: { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' } }))).code).toBe('engine');
    expect((await stepError(e.run(SPEC, { ...AUTH, target: { ...TARGET, model: 'gpt-6.2-mini' } }))).code).toBe('engine');
    expect((await stepError(e.run(SPEC, { ...AUTH, account: 'other' }))).code).toBe('engine');
    expect(existsSync(f.argv)).toBe(false);
    // the account's model/list must offer the model (C6): checked when the app-server opens
    const g = fake({ models: ['gpt-6.2-astra'] });
    const err = await stepError(engine(g.bin).run(SPEC, AUTH));
    expect(err.code).toBe('engine');
    expect(err.message).toContain('model/list');
  });

  it('parseCodexTurn: a reply is the JSON answer; no reply or unparsable text is a retryable attempt', () => {
    const base = { durationMs: 5, toolCalls: [] };
    expect(parseCodexTurn({ ok: true, text: '{"v":1}', ...base }, 'gpt-6.2-sol', false)).toMatchObject({ ok: true, value: { v: 1 } });
    expect(parseCodexTurn({ ok: true, text: 'nope', ...base }, 'gpt-6.2-sol', false)).toMatchObject({ ok: false });
    expect(parseCodexTurn({ ok: false, reason: 'no_reply', detail: '', ...base }, 'gpt-6.2-sol', false)).toMatchObject({ ok: false });
    expect(() => parseCodexTurn({ ok: false, reason: 'failed', detail: 'x', ...base }, 'gpt-6.2-sol', true)).toThrow(/halt/);
  });
});

describe('the codex step engine is off by default (plan W3, §13.3)', () => {
  const sol = (name: string) => modelRoute(defaultModels(), name).ladder.filter((s) => s.lane === 'codex');

  it('every step ladder of the repo\'s models.yaml has one codex rung, enabled (D-316), then the Console key', () => {
    for (const name of CODEX_STEP_ROUTES) {
      const rungs = sol(name);
      expect(rungs, name).toHaveLength(1);
      expect(rungs[0], name).toMatchObject({ provider: 'openai', enabled: true });
      expect(modelRoute(defaultModels(), name).ladder.map((s) => s.lane), name).toEqual(['claude-plans', 'codex', 'claude-api']);
      expect(CODEX_MODELS, name).toContain(rungs[0]?.model);
    }
    expect(routeProblems(defaultModels(), { stepCodexModels: CODEX_MODELS })).toEqual([]);
  });

  it('serve\'s check refuses an enabled step codex rung on a model the codex step engine does not run', () => {
    const text = readFileSync(new URL('../../system/models.yaml', import.meta.url), 'utf8');
    const m = parseModels(text.replace(/model: openai\/gpt-6\.2-sol, effort: medium\}/g, 'model: openai/gpt-6.1-mini, effort: medium}'));
    expect(routeProblems(m, { stepCodexModels: CODEX_MODELS }).join('; ')).toMatch(/route qreader: the codex step engine does not run gpt-6\.1-mini/);
  });

  it('the picker never names codex for a step whose rung the owner turned off: plans refused and codex at 0.10 queue; on, codex runs', () => {
    const now = new Date();
    const lanes: PoolLanes = { claude: [{ lane: 'claude-a', account: 'a' }, { lane: 'claude-b', account: 'b' }], codex: [{ account: 'main' }],
      gemini: null };
    const at = (lane: PoolWindow['lane'], account: string, u: number, status = 'rejected'): PoolWindow => ({ lane, account, window: '5h', status,
      utilization: u, resetsAt: new Date(now.getTime() + 3_600_000), observedAt: now });
    const windows = [at('claude-a', 'a', 0.97), at('claude-b', 'b', 0.99), at('codex', 'main', 0.1, 'allowed')];
    for (const name of CODEX_STEP_ROUTES) {
      const off = pickLane({ ladder: modelRoute(disabled(), name).ladder, windows, lanes, now, codexFreshMs: 15 * 60_000 });
      expect(off.kind, name).toBe('queue');
      const on = pickLane({ ladder: modelRoute(defaultModels(), name).ladder, windows, lanes, now, codexFreshMs: 15 * 60_000 });
      expect(on, name).toMatchObject({ kind: 'lane', lane: 'codex', account: 'main', harness: 'codex', model: { provider: 'openai', model: 'gpt-6.2-sol' } });
    }
  });

  it('an engine set with no OpenAI engine (the tests\', replay\'s and the crash harness\') refuses a codex step: nothing spawns', async () => {
    const routed = createRoutedEngine({ anthropic: { name: 'x', run: () => Promise.reject(new Error('not this one')) } });
    const e = await stepError(routed.run(SPEC, AUTH));
    expect(e.code).toBe('engine');
    expect(e.message).toContain('openai');
  });

  // The CLI path itself (runEval's refusal with no codex account, runEvalSuite's wiring, eval_runs.engine) is in eval.test.ts.
  it('an eval\'s override (`--model qreader=openai/gpt-6.2-sol`) routes the step to the codex engine with no pick', async () => {
    const routes = overrideRoute(defaultRoutes(), 'qreader=openai/gpt-6.2-sol@medium');
    expect(routes['qreader']).toEqual({ provider: 'openai', model: 'gpt-6.2-sol', effort: 'medium' });
    expect(() => overrideRoute(defaultRoutes(), 'writer=openai/gpt-6.2-sol@medium')).toThrow(/runs google models/);
    const f = fake({ reply: JSON.stringify({ v: 1, label: 'eval' }) });
    const routed = createRoutedEngine({ anthropic: { name: 'x', run: () => Promise.reject(new Error('not this one')) },
      openai: engine(f.bin, { routes }) }, routes);
    expect((await routed.run(SPEC, { sessionToken: TOKEN })).output).toEqual({ v: 1, label: 'eval' });
    expect(params(sent(f.received(), 'turn/start')[0])).toMatchObject({ model: 'gpt-6.2-sol', effort: 'medium' });
  });
});

/** The repo's models.yaml: every codex rung of the step ladders is enabled (D-316). */
function enabled(): Models {
  return defaultModels();
}

/** The repo's models.yaml with the step ladders' codex rungs turned off (an owner's `enabled: false`). */
function disabled(): Models {
  const text = readFileSync(new URL('../../system/models.yaml', import.meta.url), 'utf8');
  return parseModels(text.replace(/\{lane: codex, model: openai\/gpt-6\.2-sol, effort: medium\}, claude-api\]/g,
    '{lane: codex, model: openai/gpt-6.2-sol, effort: medium, enabled: false}, claude-api]'));
}

describe.skipIf(!TEST_DB_URL)('a step on the codex rung, through runStep (live database)', () => {
  let db: FreshDb;
  let k = 0;
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'Europe/Paris' };
  const LANES: PoolLanes = { claude: [{ lane: 'claude-a', account: 'a' }, { lane: 'claude-b', account: 'b' }], codex: [{ account: 'main' }],
    gemini: null };
  const ref = (): string => `00000000-0000-7000-8000-${String(++k).padStart(12, '0')}`;
  const DAY = 24 * 3_600_000;
  /** A 5h window; at 0.97 or above it is refused (`rejected`), as Anthropic or Codex would report a full one. */
  const window = async (lane: string, account: string, provider: string, u: number, resetsInMs = 2 * 3_600_000): Promise<void> => {
    await db.sql`
      INSERT INTO plan_windows (lane, account, provider, window_name, status, utilization, resets_at, observed_at)
      VALUES (${lane}, ${account}, ${provider}, '5h', ${u >= 0.97 ? 'rejected' : 'allowed'}, ${u}, ${new Date(Date.now() + resetsInMs)}, now())`;
  };
  const recap = (): StepRunSpec => {
    const r = ref();
    return { agent: 'recap', runtime: 'step', triggerKind: 'thread', triggerRef: r, treeId: r, domain: 'synthetic', manifest: {}, pick: { route: 'recap' } };
  };
  /** serve's wiring: the step ports on a routed engine whose OpenAI engine is the codex step engine, metered by codexMeter. */
  const ports = (bin: string, o: Partial<CodexStepOptions> = {}, anthropic?: StepEngine) => createStepPorts(createRoutedEngine({
    anthropic: anthropic ?? { name: 'claude', run: () => Promise.reject(new StepError('engine', 'no Claude in this test')) },
    openai: engine(bin, { onTurnUsage: (u) => codexMeter(db.sql).recordTurn(u), ...o }),
  }, stepRoutes(enabled())));
  const FIRST: CodexLaneConfig = { lane: 'codex', account: 'first', home: join(scratch, 'codex', 'first') };
  const SECOND: CodexLaneConfig = { lane: 'codex', account: 'second', home: join(scratch, 'codex', 'second') };
  const TWO: PoolLanes = { ...LANES, codex: [{ account: 'first' }, { account: 'second' }] };
  /** The CODEX_HOME the fake app-server was started under. */
  const home = (envFile: string): string | undefined => readFileSync(envFile, 'utf8').split('\n').find((l) => l.startsWith('CODEX_HOME='))?.slice(11);
  const input = { thread: [] } as unknown as RecapInput;
  const EMPTY_RECAP = { v: 2, captures: [], summary: '', follow_ups: [], learned_about_owner: [], learned_about_people: [] };

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('recap', 'step', 'step', '{}', ${'0'.repeat(64)})`;
  });
  afterAll(async () => {
    await db?.drop();
  });
  /** Both plans refused until `ms` from now (a 7d window, say), codex/main at 0.30. */
  const plansFullFor = async (ms: number): Promise<void> => {
    await db.sql`DELETE FROM plan_windows`;
    await window('claude-a', 'a', 'anthropic', 0.97, ms);
    await window('claude-b', 'b', 'anthropic', 0.99, ms);
    await window('codex', 'main', 'openai', 0.3);
  };
  beforeEach(async () => {
    await plansFullFor(2 * 3_600_000);
  });

  it('off (an owner\'s `enabled: false`): both plans refused and codex at 0.30, the step waits for the plans; no session, no run, no process', async () => {
    await plansFullFor(3 * DAY);
    const f = fake({ reply: JSON.stringify(EMPTY_RECAP) });
    const spec = recap();
    const picker = createLanePicker({ sql: db.sql, lanes: LANES, models: disabled() });
    const err = await runStep({ sql: db.sql, gate, picker }, spec, (a) => ports(f.bin).recap.capture(input, a), (o) => o as never)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeferJobError);
    expect((err as DeferJobError).delayMs).toBeGreaterThan(2 * DAY); // codex never tried: the plans' reset
    expect(await db.sql`SELECT 1 FROM runs WHERE trigger_ref = ${spec.triggerRef}`).toHaveLength(0);
    expect(existsSync(f.argv)).toBe(false);
  });

  it('enabled: the step runs on the codex account, the run records lane, model and tokens, the turn\'s ledger row is on its session', async () => {
    const f = fake({ reply: JSON.stringify(EMPTY_RECAP), usage: { input: 500, output: 25 } });
    const spec = recap();
    const seen: OrchStepAuth[] = [];
    const picker = createLanePicker({ sql: db.sql, lanes: LANES, models: enabled() });
    const out = await runStep({ sql: db.sql, gate, picker }, spec, (a) => {
      seen.push(a);
      return ports(f.bin).recap.capture(input, a);
    }, (o) => o as typeof EMPTY_RECAP);
    expect(out).toEqual(EMPTY_RECAP);
    expect(seen[0]).toMatchObject({ lane: 'codex', account: 'main', target: TARGET });
    const [run] = await db.sql<{ status: string; engine: string; model: string; tokens: Record<string, number>; lane: string; session_id: string }[]>`
      SELECT r.status, r.engine, r.model, r.tokens, s.lane, r.session_id FROM runs r JOIN sessions s ON s.id = r.session_id
      WHERE r.trigger_ref = ${spec.triggerRef}`;
    expect(run).toMatchObject({ status: 'ok', engine: 'codex', model: 'gpt-6.2-sol', lane: 'codex',
      tokens: { input: 500, output: 25, cache_read: 0, cache_write: 0, thinking: 0 } });
    const ledger = await db.sql<{ lane: string; account: string; provider: string; tokens: number }[]>`
      SELECT lane, account, provider, tokens::int AS tokens FROM ledger WHERE session_id = ${run?.session_id ?? null}`;
    expect(ledger).toEqual([{ lane: 'codex', account: 'main', provider: 'openai', tokens: 525 }]);
    expect(params(sent(f.received(), 'thread/start')[0])).toMatchObject({ sandbox: 'danger-full-access', ephemeral: true });
  });

  it('enabled, Codex at its usage limit: `shed` at the bottom of the ladder defers the job, within CODEX_RETRY_MS, not to the plans\' reset', async () => {
    await plansFullFor(3 * DAY);
    const f = fake({ failWith: 'usage limit', failInfo: 'usageLimitExceeded' });
    const spec = recap();
    const picker = createLanePicker({ sql: db.sql, lanes: LANES, models: enabled() });
    const err = await runStep({ sql: db.sql, gate, picker }, spec, (a) => ports(f.bin).recap.capture(input, a), (o) => o as never)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeferJobError);
    // the re-pick excludes codex, so the plans alone would say 3 days; codex's refusal is asked again soon (D-307)
    expect((err as DeferJobError).delayMs).toBeLessThanOrEqual(CODEX_RETRY_MS);
    expect((err as DeferJobError).delayMs).toBeGreaterThan(CODEX_RETRY_MS - 60_000);
    expect((err as Error).message).toContain('codex: refused this step');
    expect(sent(f.received(), 'turn/start')).toHaveLength(1);
    expect(await db.sql`SELECT status FROM runs WHERE trigger_ref = ${spec.triggerRef}`).toEqual([{ status: 'failed' }]);
  });

  it('two codex accounts, the first full: the step runs under the picked second account\'s CODEX_HOME and its ledger row is the second\'s', async () => {
    await db.sql`DELETE FROM plan_windows WHERE lane = 'codex'`;
    await window('codex', 'first', 'openai', 0.99);
    await window('codex', 'second', 'openai', 0.3);
    const f = fake({ reply: JSON.stringify(EMPTY_RECAP), usage: { input: 300, output: 20 } });
    const spec = recap();
    const seen: OrchStepAuth[] = [];
    const picker = createLanePicker({ sql: db.sql, lanes: TWO, models: enabled() });
    await runStep({ sql: db.sql, gate, picker }, spec, (a) => {
      seen.push(a);
      return ports(f.bin, { accounts: [FIRST, SECOND] }).recap.capture(input, a);
    }, (o) => o as typeof EMPTY_RECAP);
    expect(seen.map((a) => [a.lane, a.account])).toEqual([['codex', 'second']]);
    expect(home(f.env)).toBe(SECOND.home); // the engine got the pick's account, not the first configured one
    const ledger = await db.sql<{ account: string }[]>`
      SELECT l.account FROM ledger l JOIN runs r ON r.session_id = l.session_id WHERE r.trigger_ref = ${spec.triggerRef}`;
    expect(ledger).toEqual([{ account: 'second' }]);
  });

  it('a Claude plan that sheds the step falls over to the codex rung on the picked account (runStep carries the new account)', async () => {
    await db.sql`DELETE FROM plan_windows`;
    await window('claude-a', 'a', 'anthropic', 0.5);
    await window('claude-b', 'b', 'anthropic', 0.99);
    await window('codex', 'first', 'openai', 0.99);
    await window('codex', 'second', 'openai', 0.3);
    const f = fake({ reply: JSON.stringify(EMPTY_RECAP) });
    const spec = recap();
    const seen: OrchStepAuth[] = [];
    const claude: StepAuth[] = [];
    const shedding: StepEngine = { name: 'claude', run: (_s, a) => {
      claude.push(a);
      return Promise.reject(new StepError('shed', 'plan a: refused by Anthropic'));
    } };
    const picker = createLanePicker({ sql: db.sql, lanes: TWO, models: enabled() });
    const out = await runStep({ sql: db.sql, gate, picker }, spec, (a) => {
      seen.push(a);
      return ports(f.bin, { accounts: [FIRST, SECOND] }, shedding).recap.capture(input, a);
    }, (o) => o as typeof EMPTY_RECAP);
    expect(out).toEqual(EMPTY_RECAP);
    expect(claude.map((a) => [a.lane, a.account])).toEqual([['claude-a', 'a']]);
    expect(seen.map((a) => [a.lane, a.account])).toEqual([['claude-a', 'a'], ['codex', 'second']]);
    expect(home(f.env)).toBe(SECOND.home);
    const [run] = await db.sql<{ engine: string; lane: string }[]>`
      SELECT r.engine, s.lane FROM runs r JOIN sessions s ON s.id = r.session_id WHERE r.trigger_ref = ${spec.triggerRef}`;
    expect(run).toEqual({ engine: 'codex', lane: 'codex' });
  });
});
