// The gemini-plan lane (D-354): the owner's Google AI plan through the official Antigravity CLI, against a fake `agy`
// only (test/fixtures/fake-agy.mjs, never the real binary). The agy step engine's launch (stream-json on stdin, the
// schema file, the model's level suffix, the system text as AGENTS.md, the tool-less settings, never
// --dangerously-skip-permissions, an env from scratch with HOME in the lane's home and self-update off), its answers
// (retry, shed, engine, upstream, timeout), halt (no spawn under the sentinel, a running child killed within a second);
// the usage windows and the poller; the lane config; the pick (the Writer's ladder: gemini-plan, then gemini-api); the
// dispatch by lane; and, with SBRAIN_TEST_DATABASE_URL, the meter's rows and the fallover inside one activation.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { killAll } from '../src/core/children.js';
import type { JsonObject } from '../src/core/hash.js';
import { agyLane, agyRuntime, AGY_BIN_DEFAULT, type AgyLaneConfig, type Lane } from '../src/core/lanes.js';
import { m0Registry } from '../src/gate/actions.js';
import { openSession, type GateDeps } from '../src/gate/gateway.js';
import { agyMeter, agyUsageWindows } from '../src/llmproxy/agy.js';
import { readAgyUsage, startAgyPoller } from '../src/llmproxy/agy-poller.js';
import { createLanePicker } from '../src/llmproxy/picker.js';
import { pickLane, type PoolLanes } from '../src/llmproxy/pool.js';
import { runStep, type StepRunSpec } from '../src/orch/support.js';
import { agyEnv, agyFailure, agyModel, parseAgyOutcome, agyPrompt, agyResponseJson, agyUnwrap, AGY_RULE_MAX_BYTES, createAgyStepEngine, type AgyCall } from '../src/runner/agy.js';
import { StepError, type StepAuth, type StepEngine, type StepSpec } from '../src/runner/engine.js';
import { defaultModels, modelRoute } from '../src/runner/models.js';
import { createRoutedEngine } from '../src/runner/routes.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-agy.mjs', import.meta.url));
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-agy-')));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let k = 0;
const fresh = (name: string): string => {
  const d = join(scratch, `${name}-${++k}`);
  mkdirSync(d, { recursive: true });
  return d;
};
const lane = (): AgyLaneConfig => ({ lane: 'gemini-plan', account: 'default', bin: FAKE, home: fresh('home') });
const AUTH: StepAuth = { sessionToken: 'tok-agy-test' };
const Out = z.object({ text: z.string().min(1) });
const spec = (o: Partial<StepSpec<{ text: string }>> = {}): StepSpec<{ text: string }> =>
  ({ agent: 'writer', route: 'writer', system: 'Write in the owner\'s voice.', input: { brief: 'say hi' }, output: Out, ...o });
interface Seen { argv: string[]; env: Record<string, string>; cwd: string; cwdEntries: string[]; agents: string | null; stdin: string }
const seen = (record: string): Seen[] => readFileSync(record, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Seen);
const parentEnv = (o: Record<string, string> = {}): NodeJS.ProcessEnv =>
  ({ PATH: process.env['PATH'] ?? '/usr/bin:/bin', GEMINI_API_KEY: 'AIza-must-not-pass', SBRAIN_CRED_X: 'nope', ANTHROPIC_API_KEY: 'nope', ...o });

describe('the agy step engine (runner/agy.ts)', () => {
  it('runs the unmodified binary: stream-json on stdin, the schema file, model-level, AGENTS.md, tool-less settings, a scratch env', async () => {
    const record = join(fresh('rec'), 'r.jsonl');
    const l = lane();
    const calls: AgyCall[] = [];
    const engine = createAgyStepEngine({ lane: l, parentEnv: parentEnv({ AGY_FAKE_RECORD: record, AGY_FAKE_OUTPUT: '{"text":"Salut !"}', USER: 'owner' }),
      onCall: (c) => { calls.push(c); } });
    const r = await engine.run(spec(), { ...AUTH, lane: 'gemini-plan', target: { provider: 'google', model: 'gemini-4-hydrogen', thinking: 'minimal' } });
    expect(r.output).toEqual({ text: 'Salut !' });
    expect(r.usage).toMatchObject({ provider: 'google', model: 'gemini-4-hydrogen-low', attempts: 1, inputTokens: 10897 - 8000, cacheReadTokens: 8000,
      outputTokens: 124 - 95, thinkingTokens: 95 });
    const [s] = seen(record);
    if (!s) throw new Error('no record');
    expect(s.argv.slice(0, 4)).toEqual(['--input-format', 'stream-json', '--output-format', 'stream-json']);
    expect(s.argv[s.argv.indexOf('--model') + 1]).toBe('gemini-4-hydrogen-low');
    expect(s.argv).toContain('--disable-slash-commands');
    expect(s.argv).not.toContain('--dangerously-skip-permissions');
    expect(s.argv).not.toContain('-p');
    const settings = JSON.parse(s.argv[s.argv.indexOf('--settings') + 1] ?? '{}') as { permissions: { deny: string[] } };
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'mcp(*)']));
    expect(s.argv[s.argv.indexOf('--json-schema') + 1]).toMatch(/schema\.json$/);
    // the system text is the workspace rule file; the prompt is one user event on stdin
    expect(s.cwdEntries).toEqual(['AGENTS.md']);
    expect(s.agents).toBe('Write in the owner\'s voice.');
    const ev = JSON.parse(s.stdin.trim()) as { event: string; message: { content: string } };
    expect(ev.event).toBe('user');
    expect(ev.message.content).toContain('"brief": "say hi"');
    // the env: from scratch, HOME and XDG in the lane's home, self-update off, no vendor credential
    expect(s.env['HOME']).toBe(l.home);
    expect(s.env['XDG_CONFIG_HOME']).toBe(join(l.home, '.config'));
    expect(s.env['AGY_CLI_DISABLE_AUTO_UPDATE']).toBe('true');
    expect(s.env['USER']).toBe('owner');
    for (const v of ['GEMINI_API_KEY', 'SBRAIN_CRED_X', 'ANTHROPIC_API_KEY']) expect(s.env[v]).toBeUndefined();
    expect(calls).toEqual([expect.objectContaining({ sessionToken: 'tok-agy-test', model: 'gemini-4-hydrogen-low', ok: true,
      usage: { inputTokens: 10897, outputTokens: 124, thinkingTokens: 95, cacheReadTokens: 8000, totalTokens: 11021 } })]);
  });

  it('without a pick, the route decides (the repo\'s writer: gemini-4-hydrogen at low); an invalid answer is retried once with a note', async () => {
    const record = join(fresh('rec'), 'r.jsonl');
    const state = join(fresh('st'), 'n');
    const engine = createAgyStepEngine({ lane: lane(), parentEnv: parentEnv({ AGY_FAKE_RECORD: record, AGY_FAKE_STATE: state, AGY_FAKE_MODE: 'invalid-then-ok' }) });
    const r = await engine.run(spec(), AUTH);
    expect(r.output).toEqual({ text: 'hello' });
    expect(r.usage?.attempts).toBe(2);
    const all = seen(record);
    expect(all.map((x) => x.argv[x.argv.indexOf('--model') + 1])).toEqual(['gemini-4-hydrogen-low', 'gemini-4-hydrogen-low']);
    expect(all[1]?.stdin).toContain('Your previous answer was rejected');
    await expect(createAgyStepEngine({ lane: lane(), parentEnv: parentEnv({ AGY_FAKE_MODE: 'invalid' }) }).run(spec(), AUTH))
      .rejects.toMatchObject({ code: 'invalid_output' });
  });

  it('each run\'s saved conversation is deleted from agy\'s home once it returned (D-356), one clean per attempt', async () => {
    const cleaned = join(fresh('cl'), 'c.log');
    const state = join(fresh('st'), 'n');
    const engine = createAgyStepEngine({ lane: lane(), parentEnv: parentEnv({ AGY_FAKE_CLEANED: cleaned, AGY_FAKE_STATE: state, AGY_FAKE_MODE: 'invalid-then-ok' }) });
    expect((await engine.run(spec(), AUTH)).output).toEqual({ text: 'hello' });
    expect(readFileSync(cleaned, 'utf8').trim().split('\n'))
      .toEqual(['conversations clean -y c74e1692-404f-4b07-80fe-40d27ed57c05', 'conversations clean -y c74e1692-404f-4b07-80fe-40d27ed57c05']);
    expect(readFileSync(state, 'utf8')).toBe('2'); // the cleans are not runs
  });

  it('the model\'s JSON answer that agy put as text into a field is unwrapped; with no structured_output, the response\'s last line', async () => {
    const run = (mode: string) => createAgyStepEngine({ lane: lane(), parentEnv: parentEnv({ AGY_FAKE_MODE: mode, AGY_FAKE_OUTPUT: '{"text":"thanks, glad it worked"}' }) })
      .run(spec(), AUTH);
    const wrapped = await run('wrapped');
    expect(wrapped.output).toEqual({ text: 'thanks, glad it worked' }); // the step's schema keeps its own keys
    expect(wrapped.usage?.attempts).toBe(1);
    expect((await run('response-only')).output).toEqual({ text: 'thanks, glad it worked' });
    // the shapes seen live (2026-12-08): bare, pretty-printed, fenced; a plain text, or JSON without that key, stays as is
    expect(agyUnwrap({ v: 1, text: '{"text": "thanks"}' })).toEqual({ v: 1, text: 'thanks' });
    expect(agyUnwrap({ v: 1, text: '{\n "text": "thanks"\n}' })).toEqual({ v: 1, text: 'thanks' });
    expect(agyUnwrap({ v: 1, text: '```json\n{"text": "thanks"}\n```' })).toEqual({ v: 1, text: 'thanks' });
    expect(agyUnwrap({ v: 1, text: 'thanks, {see} you' })).toEqual({ v: 1, text: 'thanks, {see} you' });
    expect(agyUnwrap({ v: 1, text: '{"other": 1}' })).toEqual({ v: 1, text: '{"other": 1}' });
    expect(agyUnwrap('x')).toBe('x');
    expect(agyResponseJson('hello\n{"text":"hello","v":1}\n')).toEqual({ text: 'hello', v: 1 });
    expect(agyResponseJson('```json\n{"text": "a"}\n```')).toEqual({ text: 'a' });
    expect(agyResponseJson('just words')).toBeNull();
  });

  it('refusals are `shed` (not signed in, the plan\'s limit), an unknown model `engine`, anything else `upstream`', async () => {
    const run = (mode: string) => createAgyStepEngine({ lane: lane(), parentEnv: parentEnv({ AGY_FAKE_MODE: mode }) }).run(spec(), AUTH);
    await expect(run('signed-out')).rejects.toMatchObject({ code: 'shed' });
    await expect(run('quota')).rejects.toMatchObject({ code: 'shed' });
    await expect(run('bad-model')).rejects.toMatchObject({ code: 'engine' });
    await expect(run('error')).rejects.toMatchObject({ code: 'upstream' });
    await expect(run('garbage')).rejects.toMatchObject({ code: 'engine' });
    expect(agyFailure('stored credentials are expired or revoked').code).toBe('shed');
    expect(agyFailure('RESOURCE_EXHAUSTED (429)').code).toBe('shed');
    // Google's transient refusals are the plan lane having no room now: shed too, so the Writer tries the key (D-431).
    for (const t of ['503 UNAVAILABLE: The model is overloaded due to high demand. Please try again later.', 'HTTP 503',
      'This model is currently experiencing high demand', '500 INTERNAL: an internal error has occurred']) {
      expect(agyFailure(t).code, t).toBe('shed');
    }
    const outcome = (result: Record<string, unknown> | null, stderr: string): unknown => {
      try {
        return parseAgyOutcome({ result, stderr, code: 1, signal: null, timedOut: false, durationMs: 5 }, 'gemini-4-hydrogen-low', false);
      } catch (err) {
        return err;
      }
    };
    expect(outcome({ status: 'ERROR', error: '503 UNAVAILABLE' }, '')).toMatchObject({ code: 'shed' });
    expect(outcome(null, 'error: 503 UNAVAILABLE: high demand\n')).toMatchObject({ code: 'shed' }); // no result, stderr only
    expect(outcome(null, 'something broke\n')).toMatchObject({ code: 'engine' });
    await expect(createAgyStepEngine({ lane: { ...lane(), bin: join(scratch, 'no-such-agy') } }).run(spec(), AUTH)).rejects.toMatchObject({ code: 'engine' });
    await expect(createAgyStepEngine({ lane: lane() }).run(spec(), { ...AUTH, lane: 'gemini-api' })).rejects.toMatchObject({ code: 'engine' });
    await expect(createAgyStepEngine({ lane: lane() }).run(spec(), { ...AUTH, target: { provider: 'anthropic', model: 'claude-opus-5-5' } }))
      .rejects.toMatchObject({ code: 'engine' });
  });

  it('a silent run is reaped as hung (D-317); the halt sentinel stops a spawn; halt kills a running child within a second', async () => {
    await expect(createAgyStepEngine({ lane: lane(), idleMs: 300, parentEnv: parentEnv({ AGY_FAKE_MODE: 'hang' }) }).run(spec(), AUTH))
      .rejects.toMatchObject({ code: 'timeout' });
    const sentinel = join(fresh('halt'), 'HALT');
    writeFileSync(sentinel, '');
    const record = join(fresh('rec'), 'r.jsonl');
    await expect(createAgyStepEngine({ lane: lane(), haltSentinel: sentinel, parentEnv: parentEnv({ AGY_FAKE_RECORD: record }) }).run(spec(), AUTH))
      .rejects.toMatchObject({ code: 'halted' });
    expect(existsSync(record)).toBe(false); // nothing was spawned
    const later = join(fresh('halt'), 'HALT');
    const running = createAgyStepEngine({ lane: lane(), haltSentinel: later, parentEnv: parentEnv({ AGY_FAKE_MODE: 'hang' }) }).run(spec(), AUTH);
    const caught = running.catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 400));
    writeFileSync(later, '');
    const t0 = Date.now();
    expect(killAll()).toBeGreaterThanOrEqual(1);
    const e = await caught;
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(e).toMatchObject({ code: 'killed' });
  });

  it('a Writer draft that is JSON or a code block is invalid output (D-356), a plain message is not', async () => {
    const { WriterOutput } = await import('../src/core/protocol.js');
    expect(WriterOutput.safeParse({ v: 1, text: '{"reply": "Hi Sam"}' }).success).toBe(false);
    expect(WriterOutput.safeParse({ v: 1, text: '  ```json\n{"text":"hi"}\n```' }).success).toBe(false);
    expect(WriterOutput.safeParse({ v: 1, text: 'Hi Sam, the build is green {finally}' }).success).toBe(true);
  });

  it('model and prompt helpers: the level suffix, a system text too large for a rule file goes in the prompt', () => {
    expect(agyModel('gemini-4-hydrogen', 'minimal')).toBe('gemini-4-hydrogen-low');
    expect(agyModel('gemini-4-hydrogen', 'high')).toBe('gemini-4-hydrogen-high');
    expect(agyModel('gemini-4-hydrogen', undefined)).toBe('gemini-4-hydrogen-low');
    expect(agyPrompt('short', 'P')).toEqual({ rule: 'short', prompt: 'P' });
    const big = 'x'.repeat(AGY_RULE_MAX_BYTES + 1);
    expect(agyPrompt(big, 'P')).toEqual({ rule: null, prompt: `<system>\n${big}\n</system>\n\nP` });
    const env = agyEnv('/h', { PATH: '/p', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true', AGY_CLI_DISABLE_AUTO_UPDATE: '1', SECRET: 's' });
    expect(env).toEqual({ PATH: '/p', HOME: '/h', XDG_CONFIG_HOME: '/h/.config', XDG_DATA_HOME: '/h/.local/share', XDG_CACHE_HOME: '/h/.cache',
      XDG_STATE_HOME: '/h/.local/state', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
  });

  it('dispatch by lane: gemini-plan on the agy engine, gemini-api (or no lane) on the provider\'s, a lane without its engine fails', async () => {
    const named = (name: string): StepEngine => ({ name, run: async () => ({ output: name as never }) });
    const routed = createRoutedEngine({ google: named('gemini'), anthropic: named('claude') }, undefined, { 'gemini-plan': named('agy') });
    expect((await routed.run(spec(), { ...AUTH, lane: 'gemini-plan' })).output).toBe('agy');
    expect((await routed.run(spec(), { ...AUTH, lane: 'gemini-api' })).output).toBe('gemini');
    expect((await routed.run(spec(), AUTH)).output).toBe('gemini');
    await expect(createRoutedEngine({ google: named('gemini') }).run(spec(), { ...AUTH, lane: 'gemini-plan' })).rejects.toMatchObject({ code: 'engine' });
  });
});

describe('the plan\'s usage (llmproxy/agy.ts, agy-poller.ts)', () => {
  it('maps the Gemini group: 5h and weekly → 5h and 7d, used = 1 − remaining, `rejected` with nothing left, the epoch is no reset', () => {
    const env = (buckets: unknown[], status = 'SUCCESS') => ({ status, command: { name: 'usage', data: { groups: [
      { name: 'Claude and GPT models', buckets: [{ id: '3p-5h', window: '5h', remaining_fraction: 0, reset_time: '1970-01-01T00:00:00Z' }] },
      { name: 'Gemini Models', buckets }] } } });
    const r = agyUsageWindows(env([{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.75, reset_time: '2026-12-15T18:17:53Z' },
      { id: 'gemini-5h', window: '5h', remaining_fraction: 0, reset_time: '1970-01-01T00:00:00Z' },
      { id: 'gemini-day', window: 'daily', remaining_fraction: 1 }]));
    expect(r).toEqual({ unmapped: ['daily'], windows: [
      { window: '5h', status: 'rejected', utilization: 1, resetsAt: null, representative: true },
      { window: '7d', status: 'allowed', utilization: 0.25, resetsAt: new Date('2026-12-15T18:17:53Z'), representative: false }] });
    expect(agyUsageWindows(env([]))).toEqual({ unmapped: [], windows: [{ window: 'overall', status: 'allowed', utilization: null, resetsAt: null,
      representative: false }] });
    expect(agyUsageWindows(env([], 'ERROR'))).toBeNull();
    expect(agyUsageWindows({ status: 'SUCCESS' })).toBeNull();
  });

  it('reads `agy usage` through the binary: windows, a home not signed in, a failure that says nothing', async () => {
    const r = await readAgyUsage({ lane: lane(), parentEnv: parentEnv() });
    expect(r).toMatchObject({ kind: 'windows', windows: [{ window: '5h', status: 'allowed' }, { window: '7d', status: 'allowed' }] });
    expect(await readAgyUsage({ lane: lane(), parentEnv: parentEnv({ AGY_FAKE_USAGE: 'signed-out' }) })).toEqual({ kind: 'signed_out' });
    await expect(readAgyUsage({ lane: lane(), parentEnv: parentEnv({ AGY_FAKE_USAGE: 'garbage' }) })).rejects.toThrow(/agy usage: exit 2/);
  });

  it('the lane: configured when the binary and the home exist (SBRAIN_AGY_BIN, SBRAIN_AGY_HOME; default /opt/sbrain/agy/agy, <data>/agy)', () => {
    const data = fresh('data');
    expect(agyRuntime(data, {})).toEqual({ bin: AGY_BIN_DEFAULT, home: join(data, 'agy') });
    expect(agyLane(data, { SBRAIN_AGY_BIN: FAKE })).toBeNull(); // no home yet
    mkdirSync(join(data, 'agy'));
    expect(agyLane(data, { SBRAIN_AGY_BIN: FAKE })).toEqual({ lane: 'gemini-plan', account: 'default', bin: FAKE, home: join(data, 'agy') });
    expect(agyLane(data, { SBRAIN_AGY_BIN: join(data, 'nope') })).toBeNull();
    expect(agyLane(data, { SBRAIN_AGY_BIN: FAKE, SBRAIN_AGY_HOME: data })?.home).toBe(data);
  });
});

describe('the pick (llmproxy/pool.ts): the Writer on gemini-plan, then gemini-api (D-333, D-354)', () => {
  const ladder = modelRoute(defaultModels(), 'writer').ladder;
  const NOW = new Date('2026-12-08T12:00:00Z');
  const lanes: PoolLanes = { claude: [{ lane: 'claude-a', account: 'a' }], codex: [], gemini: { account: 'default' }, geminiPlan: { account: 'default' } };
  const w = (window: string, status: string, utilization: number, resetsAt: Date | null) =>
    ({ lane: 'gemini-plan' as Lane, account: 'default', window, status, utilization, resetsAt });

  it('the repo\'s writer route: gemini-plan then gemini-api, both Gemini 4 Hydrogen at low, no Claude rung', () => {
    expect(ladder.map((s) => [s.lane, s.provider, s.model, s.thinking])).toEqual([
      ['gemini-plan', 'google', 'gemini-4-hydrogen', 'low'], ['gemini-api', 'google', 'gemini-4-hydrogen', 'low']]);
  });

  it('picks the plan (harness agy) when it is configured and its windows allow; else the key', () => {
    expect(pickLane({ ladder, windows: [], lanes, now: NOW })).toMatchObject({ kind: 'lane', lane: 'gemini-plan', harness: 'agy', step: 0, utilization: 0 });
    expect(pickLane({ ladder, windows: [w('5h', 'allowed', 0.4, new Date('2026-12-08T15:00:00Z'))], lanes, now: NOW }))
      .toMatchObject({ lane: 'gemini-plan', utilization: 0.4 });
    expect(pickLane({ ladder, windows: [w('5h', 'rejected', 1, new Date('2026-12-08T15:00:00Z'))], lanes, now: NOW }))
      .toMatchObject({ kind: 'lane', lane: 'gemini-api', harness: 'gemini', step: 1 });
    expect(pickLane({ ladder, windows: [w('overall', 'rejected', 0, null)], lanes, now: NOW })).toMatchObject({ lane: 'gemini-api' }); // not signed in
    expect(pickLane({ ladder, windows: [w('5h', 'rejected', 1, new Date('2026-12-08T11:00:00Z'))], lanes, now: NOW })) // reset passed
      .toMatchObject({ lane: 'gemini-plan' });
    expect(pickLane({ ladder, windows: [], lanes: { ...lanes, geminiPlan: null }, now: NOW })).toMatchObject({ lane: 'gemini-api' });
    const q = pickLane({ ladder, windows: [w('7d', 'rejected', 1, new Date('2026-12-10T00:00:00Z'))], lanes: { ...lanes, gemini: null }, now: NOW });
    expect(q).toMatchObject({ kind: 'queue', until: new Date('2026-12-10T00:00:00Z') });
  });
});

describe('the agy pin (deploy/agy) and the deploy', () => {
  const root = fileURLToPath(new URL('../../deploy/', import.meta.url));
  it('pins 1.5.26 for linux-x64 with its SHA-512; deploy.sh checks it and installs /opt/sbrain/agy/agy; self-update is off', () => {
    const pin = readFileSync(join(root, 'agy', 'pin'), 'utf8');
    expect(pin).toMatch(/^AGY_VERSION=1\.5\.26$/m);
    expect(pin).toMatch(/^AGY_URL_X64=https:\/\/storage\.googleapis\.com\/antigravity-public\/antigravity-cli\/1\.5\.26-[0-9]+\/linux-x64\/cli_linux_x64\.tar\.gz$/m);
    expect(pin).toMatch(/^AGY_SHA512_X64=[0-9a-f]{128}$/m);
    const deploy = readFileSync(join(root, 'deploy.sh'), 'utf8');
    expect(deploy).toContain('. deploy/agy/pin');
    expect(deploy).toContain('sha512sum /opt/sbrain/agy.new/agy.tar.gz');
    expect(deploy).toContain('mv /opt/sbrain/agy.new /opt/sbrain/agy');
    const env = readFileSync(join(root, 'sbrain.env.example'), 'utf8');
    expect(env).toContain('SBRAIN_AGY_BIN=/opt/sbrain/agy/agy');
    expect(env).toContain('AGY_CLI_DISABLE_AUTO_UPDATE=true');
  });
});

describe.skipIf(!TEST_DB_URL)('the gemini-plan lane against a live database', () => {
  let db: FreshDb;
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'Europe/Paris' };
  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('writer', 'step', 'step', '{}', ${'0'.repeat(64)})`;
  });
  afterAll(async () => { await db.drop(); });
  const rows = () => db.sql<{ window_name: string; status: string; utilization: number | null; provider: string }[]>`
    SELECT window_name, status, utilization, provider FROM plan_windows WHERE lane = 'gemini-plan' ORDER BY window_name`;

  it('the poller writes the plan\'s windows, the signed-out marker, and one ledger row per call (lane gemini-plan, no dollars)', async () => {
    const l = lane();
    const sentinel = join(fresh('halt'), 'HALT');
    const p = startAgyPoller({ sql: db.sql, lane: l, haltSentinel: sentinel, everyMs: null, parentEnv: parentEnv() });
    await p.pollNow();
    expect(await rows()).toEqual([{ window_name: '5h', status: 'allowed', utilization: expect.closeTo(0.0116, 3), provider: 'google' },
      { window_name: '7d', status: 'allowed', utilization: expect.closeTo(0.0104, 3), provider: 'google' }]);
    const out = startAgyPoller({ sql: db.sql, lane: l, haltSentinel: sentinel, everyMs: null, parentEnv: parentEnv({ AGY_FAKE_USAGE: 'signed-out' }) });
    await out.pollNow();
    expect(await rows()).toEqual([{ window_name: 'overall', status: 'rejected', utilization: null, provider: 'google' }]);
    writeFileSync(sentinel, ''); // halted: nothing spawned, nothing written
    await p.pollNow();
    expect(await rows()).toHaveLength(1);
    rmSync(sentinel);
    const session = await openSession(db.sql, gate, { agentId: 'writer', domain: 'synthetic', originChannel: 'event', treeId: '00000000-0000-7000-8000-000000000001' });
    await p.onCall({ sessionToken: session.token, model: 'gemini-4-hydrogen-low', ok: true, durationMs: 3200,
      usage: { inputTokens: 10897, outputTokens: 124, thinkingTokens: 95, cacheReadTokens: 8000, totalTokens: 11021 } });
    await p.pollNow();
    const [row] = await db.sql<{ session_id: string; provider: string; model: string; tokens: string; lane: string; account: string; usd_micros: null;
      incomplete: boolean }[]>`SELECT session_id, provider, model, tokens, lane, account, usd_micros, incomplete FROM ledger WHERE lane = 'gemini-plan'`;
    expect(row).toMatchObject({ session_id: session.id, provider: 'google', model: 'gemini-4-hydrogen-low', lane: 'gemini-plan', account: 'default',
      usd_micros: null, incomplete: false });
    expect(Number(row?.tokens)).toBe(11021);
    expect((await rows()).map((r) => r.window_name)).toEqual(['5h', '7d']); // the read after the call replaced the marker
    await p.stop();
    await out.stop();
    await agyMeter(db.sql).observe([], new Date(0)); // an older observation is dropped whole
    expect(await rows()).toHaveLength(2);
  });

  it('serve starts the agy poller with the lane and hands its step-engine builder the agy engine; without the lane nothing is spawned', async () => {
    await db.sql`DELETE FROM plan_windows WHERE lane = 'gemini-plan'`;
    const built: string[][] = [];
    const stepEngine = (extra: Record<string, { name: string } | undefined>) => {
      built.push(Object.entries(extra).map(([k, e]) => `${k}:${e?.name ?? ''}`));
      return { name: 'none', run: () => Promise.reject(new Error('no model in this test')) };
    };
    const { startServe } = await import('../src/serve.js');
    const dir = fresh('serve');
    const quiet = { debug() {}, info() {}, warn() {}, error() {} };
    const base = { sql: db.sql, env: 'dev' as const, log: quiet, haltSentinel: join(dir, 'HALT'), dataDir: dir, mirrorsDir: join(dir, 'mirrors'),
      knowledgeDir: join(dir, 'knowledge'), stepEngine, leadEngine: { kind: 'fixture', reply: null } as never,
      proxy: { host: '127.0.0.1', port: 0 }, mcp: { host: '127.0.0.1', port: 0 } };
    const served = await startServe({ ...base, agy: { lane: lane(), pollMs: 60_000 } });
    try {
      const end = Date.now() + 10_000;
      while ((await rows()).length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 30));
      expect((await rows()).map((r) => r.window_name)).toEqual(['5h', '7d']);
    } finally {
      await served.stop();
    }
    const record = join(fresh('rec'), 'r.jsonl');
    const s2 = await startServe({ ...base, agy: null });
    await new Promise((r) => setTimeout(r, 200));
    await s2.stop();
    expect(existsSync(record)).toBe(false);
    expect(built).toEqual([['agy:agy'], []]);
  }, 30_000);

  it('a Knowledge reading still running when serve stops has its agy child killed: stop closes what the cockpit started', async () => {
    const { startServe } = await import('../src/serve.js');
    const { createPairingCode } = await import('../src/cockpit/web/auth.js');
    const { liveCount } = await import('../src/core/children.js');
    const dir = fresh('serve-ask');
    const knowledge = join(dir, 'knowledge');
    mkdirSync(knowledge);
    const g = (...a: string[]) => execFileSync('git', ['-C', knowledge, '-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...a]);
    g('init', '-q');
    writeFileSync(join(knowledge, 'MEMORY.md'), '# Memory\n\n## Travel\n- The train leaves on Saturday at 9.\n');
    g('add', '-A');
    g('commit', '-q', '-m', 'seed');
    const free = createServer();
    await new Promise<void>((r) => free.listen(0, '127.0.0.1', () => r()));
    const webPort = (free.address() as AddressInfo).port;
    await new Promise<void>((r) => free.close(() => r()));
    const quiet = { debug() {}, info() {}, warn() {}, error() {} };
    const record = join(fresh('rec'), 'r.jsonl');
    const before = { mode: process.env['AGY_FAKE_MODE'], record: process.env['AGY_FAKE_RECORD'] };
    process.env['AGY_FAKE_MODE'] = 'hang'; // serve's agy engine passes the parent's AGY_* variables to the child
    process.env['AGY_FAKE_RECORD'] = record;
    const served = await startServe({ sql: db.sql, env: 'dev', log: quiet, haltSentinel: join(dir, 'HALT'), dataDir: dir, mirrorsDir: join(dir, 'mirrors'),
      knowledgeDir: knowledge, stepEngine: () => ({ name: 'none', run: () => Promise.reject(new Error('no model in this test')) }),
      leadEngine: { kind: 'fixture', reply: null } as never, proxy: { host: '127.0.0.1', port: 0 }, mcp: { host: '127.0.0.1', port: 0 },
      agy: { lane: lane(), pollMs: 60_000 }, web: { host: '127.0.0.1', port: webPort, push: false } });
    let stopped = false;
    try {
      const origin = `http://127.0.0.1:${webPort}`;
      const { code } = await createPairingCode(db.sql, new Date());
      const paired = await fetch(`${origin}/pair`, { method: 'POST', redirect: 'manual', headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ code, name: 'phone' }) });
      const cookie = /sb_dev=([A-Za-z0-9_-]{43})/.exec(paired.headers.get('set-cookie') ?? '')?.[1] ?? '';
      const [d] = await db.sql<{ csrf_token: string }[]>`SELECT csrf_token FROM web_devices ORDER BY created_at DESC LIMIT 1`;
      const page = await (await fetch(`${origin}/knowledge/ask`, { headers: { Cookie: `sb_dev=${cookie}` } })).text();
      const nonce = /name="nonce" value="([^"]+)"/.exec(page)?.[1] ?? '';
      const asked = await fetch(`${origin}/knowledge/ask`, { method: 'POST', redirect: 'manual',
        headers: { Cookie: `sb_dev=${cookie}`, Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ question: 'When does the train leave?', nonce, _csrf: d?.csrf_token ?? '' }) });
      expect(asked.status).toBe(303);
      const end = Date.now() + 10_000;
      const reading = (): boolean => existsSync(record) && readFileSync(record, 'utf8').split('\n').some((l) => l.includes('stream-json'));
      while (!reading() && Date.now() < end) await new Promise((r) => setTimeout(r, 30));
      expect(reading()).toBe(true); // the hanging agy child of the reading runs
      expect(liveCount()).toBeGreaterThan(0);
      const t0 = Date.now();
      await served.stop();
      stopped = true;
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect(liveCount()).toBe(0);
    } finally {
      if (!stopped) await served.stop();
      if (before.mode === undefined) delete process.env['AGY_FAKE_MODE']; else process.env['AGY_FAKE_MODE'] = before.mode;
      if (before.record === undefined) delete process.env['AGY_FAKE_RECORD']; else process.env['AGY_FAKE_RECORD'] = before.record;
      killAll();
    }
  }, 30_000);

  it('a Writer step refused on the plan, or Google busy there, runs on the key in the same activation; a plan failure that is not a refusal stands', async () => {
    await db.sql`DELETE FROM plan_windows WHERE lane = 'gemini-plan'`;
    const picker = createLanePicker({ sql: db.sql, models: defaultModels(),
      lanes: { claude: [{ lane: 'claude-a', account: 'a' }], codex: [], gemini: { account: 'default' }, geminiPlan: { account: 'default' } } });
    const agy = createAgyStepEngine({ lane: lane(), parentEnv: parentEnv({ AGY_FAKE_MODE: 'signed-out' }) });
    const gemini: StepEngine = { name: 'gemini', run: async () => ({ output: { text: 'from the key' } as never }) };
    const engine = createRoutedEngine({ google: gemini }, undefined, { 'gemini-plan': agy });
    let n = 0;
    const step = (): StepRunSpec => {
      const r = `00000000-0000-7000-8000-${String(++n + 100).padStart(12, '0')}`;
      return { agent: 'writer', runtime: 'step', triggerKind: 'event', triggerRef: r, treeId: r, domain: 'synthetic', manifest: {},
        pick: { route: 'writer', onExhausted: 'throw' } };
    };
    const lanes: (Lane | undefined)[] = [];
    const out = await runStep({ sql: db.sql, gate, picker }, step(), async (a) => {
      lanes.push(a.lane);
      return (await engine.run(spec(), a)).output as JsonObject;
    }, (o) => o as JsonObject);
    expect(out).toEqual({ text: 'from the key' });
    expect(lanes).toEqual(['gemini-plan', 'gemini-api']);
    const failing = createRoutedEngine({ google: gemini }, undefined,
      { 'gemini-plan': createAgyStepEngine({ lane: lane(), parentEnv: parentEnv({ AGY_FAKE_MODE: 'error' }) }) });
    await expect(runStep({ sql: db.sql, gate, picker }, step(), async (a) => (await failing.run(spec(), a)).output as JsonObject, (o) => o as JsonObject))
      .rejects.toBeInstanceOf(StepError);
    // Google busy on the plan (503 UNAVAILABLE, high demand): the same activation runs the draft on the key (D-431).
    const busy: StepEngine = { name: 'agy', run: () => Promise.reject(agyFailure('503 UNAVAILABLE: This model is currently experiencing high demand.')) };
    const overloaded = createRoutedEngine({ google: gemini }, undefined, { 'gemini-plan': busy });
    lanes.length = 0;
    expect(await runStep({ sql: db.sql, gate, picker }, step(), async (a) => {
      lanes.push(a.lane);
      return (await overloaded.run(spec(), a)).output as JsonObject;
    }, (o) => o as JsonObject)).toEqual({ text: 'from the key' });
    expect(lanes).toEqual(['gemini-plan', 'gemini-api']);
  });
});
