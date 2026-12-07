// The Codex driver (plan step 4 commit 10; C1, C3–C6, C8; D-301), against the fake app-server only (never a real
// account): a stand-in `codex` (test/support/codex-app-server-fake.ts writeFakeCodexBin) records the argv, cwd and env
// the driver spawned it with and every frame it received. Covered: the session and thread shape (approvals never,
// danger-full-access, developerInstructions, the sbrain MCP server through thread config with the token left in the
// env), the allowlisted env (zero tolerance for another vendor's credential, D-243), the model check against
// model/list, turns (reply, tool calls, events, usage deltas), server requests answered, resume and a gone thread,
// timeouts, interrupts and the session budget ending in `turn/interrupt` (and refusing a turn once reached),
// `turn/start` never re-sent (a stop while it is pending waits for its answer; a lost answer is read back with
// thread/turns/list, a resumed thread's earlier turns never taken for it, and the app-server killed when the read shows
// no new turn, D-302), failed and reply-less turns, a lost connection, `model/rerouted`, close (also mid-turn), and
// halt killing the app-server and a setsid grandchild within a second.

import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { killAll, liveCount } from '../src/core/children.js';
import type { Logger, LogFields } from '../src/core/log.js';
import {
  CODEX_ENV_ALLOW, CODEX_MODELS, codexDriver, codexEnv, codexRung, forbiddenInCodexEnv, mcpThreadConfig, type CodexEngine,
} from '../src/harness/codex/driver.js';
import type { DriverEvent, DriverOpen } from '../src/harness/driver.js';
import { runOneTurn } from '../src/harness/driver.js';
import { defaultModels } from '../src/runner/models.js';
import { writeFakeCodexBin, type FakeScript } from './support/codex-app-server-fake.js';

const TOKEN = 'T'.repeat(43);
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-codex-driver-')));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const HOME = join(scratch, 'codex-home');
const MCP = 'http://127.0.0.1:8791/mcp';
const OPEN: DriverOpen = { start: { kind: 'fresh' }, sessionToken: TOKEN, mcpUrl: MCP, cwd: scratch, mode: 'quick', systemAppend: 'the charter' };

/** A parent env holding every kind of variable a codex child must not get (D-243), plus the ones it needs. */
const POISON: Record<string, string> = {
  CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-poison', CLAUDE_CONFIG_DIR: '/poison/claude', CLAUDECODE: 'claudecode-poison', ANTHROPIC_API_KEY: 'sk-ant-api03-poison',
  ANTHROPIC_BASE_URL: 'http://poison', GEMINI_API_KEY: 'gemini-poison', GOOGLE_API_KEY: 'google-poison',
  GOOGLE_APPLICATION_CREDENTIALS: '/poison/gcp.json', OPENAI_API_KEY: 'sk-openai-poison', CODEX_API_KEY: 'codex-poison',
  SBRAIN_CRED_CLAUDE_OAUTH_TOKEN_B: 'sk-ant-oat01-poison-b', SBRAIN_DATABASE_URL: 'postgres://poison', NODE_OPTIONS: '--poison',
  AWS_SECRET_ACCESS_KEY: 'aws-poison', SBRAIN_SESSION_TOKEN: 'parent-session-poison', CODEX_HOME: '/poison/codex',
};
const PARENT: NodeJS.ProcessEnv = { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: '/home/o', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
  GIT_AUTHOR_NAME: 'sbrain', GH_TOKEN: 'gh-token', ...POISON };
const FORBIDDEN_NAME = /^(CLAUDE|ANTHROPIC|GEMINI|GOOGLE)_|^CLAUDECODE$|^OPENAI_API_KEY$|^CODEX_API_KEY$/;

function engine(bin: string, o: Partial<CodexEngine> = {}): CodexEngine {
  return { kind: 'codex', account: 'main', home: HOME, codexBin: bin, model: 'gpt-6.2-sol', effort: 'medium', parentEnv: PARENT,
    timeouts: { requestMs: 5_000, interruptGraceMs: 1_000, closeGraceMs: 2_000 }, ...o };
}

let n = 0;
function fake(script: FakeScript = {}): ReturnType<typeof writeFakeCodexBin> & { received: () => Record<string, unknown>[] } {
  const f = writeFakeCodexBin(scratch, `codex-${++n}`, script);
  return { ...f, received: () => (existsSync(f.frames) ? readFileSync(f.frames, 'utf8').trim().split('\n').filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>) : []) };
}
const methods = (frames: Record<string, unknown>[]): unknown[] => frames.map((f) => f['method'] ?? 'response');
const sent = (frames: Record<string, unknown>[], m: string): Record<string, unknown>[] => frames.filter((f) => f['method'] === m);
const params = (f: Record<string, unknown> | undefined): Record<string, unknown> => (f?.['params'] ?? {}) as Record<string, unknown>;
const envOf = (file: string): Record<string, string> => Object.fromEntries(readFileSync(file, 'utf8').trim().split('\n')
  .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const reap = (...pids: number[]): void => {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // gone
    }
  }
};
const pidIn = (file: string): number => Number(readFileSync(file, 'utf8'));
const hasPid = (file: string) => (): boolean => existsSync(file) && readFileSync(file, 'utf8') !== '';
async function until(cond: () => boolean, ms = 10_000): Promise<number> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
  return Date.now();
}
function memLog(): Logger & { lines: { level: string; msg: string; fields: LogFields | undefined }[] } {
  const lines: { level: string; msg: string; fields: LogFields | undefined }[] = [];
  const at = (level: string) => (msg: string, fields?: LogFields): void => { lines.push({ level, msg, fields }); };
  return { lines, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}

describe('the codex child env (C4, D-243: zero tolerance)', () => {
  it('carries the allowlist, CODEX_HOME and the session token, and nothing of another vendor', () => {
    const env = codexEnv({ parentEnv: PARENT, home: HOME, sessionToken: TOKEN,
      extraEnv: { GIT_SSH_COMMAND: 'ssh -i key', ANTHROPIC_AUTH_TOKEN: 'extra-poison', GEMINI_MODEL: 'x', OPENAI_API_KEY: 'extra-poison' } });
    expect(env).toEqual({ PATH: PARENT['PATH'], HOME: '/home/o', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', GIT_AUTHOR_NAME: 'sbrain', GH_TOKEN: 'gh-token',
      GIT_SSH_COMMAND: 'ssh -i key', SHELL: '/bin/bash', CODEX_HOME: HOME, SBRAIN_SESSION_TOKEN: TOKEN });
    for (const [k, v] of Object.entries(env)) {
      expect(k).not.toMatch(FORBIDDEN_NAME);
      expect(Object.values(POISON).some((p) => v.includes(p)), k).toBe(false);
    }
  });

  it('no forbidden name gets through, whatever the parent or the extras hold (property)', () => {
    const forbidden = fc.oneof(fc.constantFrom('CLAUDE_', 'ANTHROPIC_', 'GEMINI_', 'GOOGLE_', 'SBRAIN_CRED_').chain((p) =>
      fc.stringMatching(/^[A-Z0-9_]{0,12}$/).map((s) => p + s)), fc.constantFrom('OPENAI_API_KEY', 'CODEX_API_KEY', 'CLAUDECODE'));
    const any = fc.oneof(forbidden, fc.constantFrom(...CODEX_ENV_ALLOW), fc.stringMatching(/^(LC|GIT)_[A-Z]{1,8}$/), fc.stringMatching(/^[A-Z][A-Z0-9_]{0,15}$/));
    fc.assert(fc.property(fc.dictionary(any, fc.string()), fc.dictionary(any, fc.string()), (parent, extra) => {
      const env = codexEnv({ parentEnv: parent, home: HOME, sessionToken: TOKEN, extraEnv: extra });
      return Object.keys(env).every((k) => !FORBIDDEN_NAME.test(k) && !k.startsWith('SBRAIN_CRED_') && !forbiddenInCodexEnv(k))
        && env['CODEX_HOME'] === HOME && env['SBRAIN_SESSION_TOKEN'] === TOKEN;
    }), { numRuns: 300 });
  });

  it('the spawned app-server gets exactly that env, with argv `app-server` in the session cwd', async () => {
    const f = fake();
    const r = await runOneTurn(codexDriver(engine(f.bin)), OPEN, 'hello', { timeoutMs: 10_000 });
    expect(r.ok).toBe(true);
    const env = envOf(f.env);
    for (const k of ['PWD', 'SHLVL', '_', 'OLDPWD']) delete env[k]; // the stand-in's own shell adds these
    expect(env).toEqual(codexEnv({ parentEnv: PARENT, home: HOME, sessionToken: TOKEN }));
    expect(Object.keys(env).filter((k) => FORBIDDEN_NAME.test(k))).toEqual([]);
    expect(readFileSync(f.argv, 'utf8').trim().split('\n')).toEqual([scratch, 'app-server']);
  }, 30_000);
});

describe('sessions and turns', () => {
  it('a fresh session: thread shape, a turn with tool calls, events and usage; a second turn sums usage', async () => {
    const f = fake({ tools: ['sbrain/memory_search', 'docs/lookup'], reply: 'all done', usage: { input: 1200, cachedInput: 800, output: 90 } });
    const log = memLog();
    const s = await codexDriver(engine(f.bin, { log })).open({ ...OPEN, systemAppend: () => 'charter from a function', budgetTokens: 1_000_000 });
    expect(liveCount()).toBeGreaterThan(0);
    expect(s.engine).toBe('codex');
    expect(s.engineSessionId).toMatch(/^thread-/);
    const events: DriverEvent[] = [];
    const r = await s.turn('do the thing', { timeoutMs: 10_000, onEvent: (e) => events.push(e) });
    expect(r).toMatchObject({ ok: true, text: 'all done', toolCalls: ['mcp__sbrain__memory_search', 'mcp__docs__lookup'],
      usage: { model: 'gpt-6.2-sol', inputTokens: 400, cacheReadTokens: 800, outputTokens: 90, cacheWriteTokens: 0 } });
    expect(events).toEqual([{ kind: 'started', model: 'gpt-6.2-sol' }, { kind: 'tool_call', name: 'mcp__sbrain__memory_search', item: 'mcpToolCall' },
      { kind: 'tool_call', name: 'mcp__docs__lookup', item: 'mcpToolCall' }, { kind: 'finished', isError: false, status: 'completed' }]);
    const r2 = await s.turn('again', { timeoutMs: 10_000 });
    expect(r2).toMatchObject({ ok: true, usage: { inputTokens: 400, cacheReadTokens: 800, outputTokens: 90 } }); // the delta, not the thread total
    expect(s.usage()).toEqual({ model: 'gpt-6.2-sol', inputTokens: 800, cacheReadTokens: 1600, outputTokens: 180, cacheWriteTokens: 0 });
    await s.close();
    const frames = f.received();
    expect(methods(frames)).toEqual(['initialize', 'initialized', 'model/list', 'thread/start', 'turn/start', 'turn/start']);
    expect(params(frames[0])).toMatchObject({ clientInfo: { name: 'sbrain' }, capabilities: { experimentalApi: false } });
    expect(params(sent(frames, 'thread/start')[0])).toEqual({ model: 'gpt-6.2-sol', cwd: scratch, approvalPolicy: 'never',
      sandbox: 'danger-full-access', developerInstructions: 'charter from a function', ephemeral: false,
      config: { 'mcp_servers.sbrain': { url: MCP, bearer_token_env_var: 'SBRAIN_SESSION_TOKEN' }, model_reasoning_effort: 'medium' } });
    expect(params(sent(frames, 'turn/start')[0])).toEqual({ threadId: s.engineSessionId, model: 'gpt-6.2-sol', effort: 'medium',
      input: [{ type: 'text', text: 'do the thing', text_elements: [] }] });
    expect(JSON.stringify(frames)).not.toContain(TOKEN); // the bearer stays in the env
    expect(log.lines.find((l) => l.msg === 'codex_session_opened')?.fields).toEqual({ account: 'main', model: 'gpt-6.2-sol', start: 'fresh' });
  }, 30_000);

  it('closing ends the app-server (stdin closed, exit 0) and frees its halt registration', async () => {
    const f = fake();
    const before = liveCount();
    const s = await codexDriver(engine(f.bin)).open(OPEN);
    expect(liveCount()).toBe(before + 1);
    await s.close();
    await until(() => liveCount() === before);
    expect(await s.turn('after close', { timeoutMs: 1_000 })).toMatchObject({ ok: false, reason: 'failed', toolCalls: [] });
  }, 30_000);

  it('closing during a running turn interrupts it, then ends the app-server', async () => {
    const f = fake({ hang: true });
    const before = liveCount();
    const s = await codexDriver(engine(f.bin)).open(OPEN);
    const p = s.turn('long', { timeoutMs: 60_000 });
    await until(() => sent(f.received(), 'turn/start').length === 1);
    await new Promise((r) => setTimeout(r, 100));
    const t0 = Date.now();
    await s.close();
    expect(Date.now() - t0).toBeLessThan(2_500);
    expect(await p).toMatchObject({ ok: false, reason: 'failed', detail: 'interrupted' });
    expect(sent(f.received(), 'turn/interrupt')).toHaveLength(1);
    await until(() => liveCount() === before, 3_000);
  }, 30_000);

  it('a failed turn reports its final error, not a retried one; a turn with no agent message is no_reply', async () => {
    const failed = fake({ errors: [{ message: 'stream disconnected; retrying', willRetry: true }], failWith: 'usage limit reached' });
    const events: DriverEvent[] = [];
    const r = await runOneTurn(codexDriver(engine(failed.bin)), OPEN, 'go', { timeoutMs: 10_000, onEvent: (e) => events.push(e) });
    expect(r).toMatchObject({ ok: false, reason: 'failed', detail: 'turn failed: usage limit reached' });
    expect(events).toContainEqual({ kind: 'finished', isError: true, status: 'failed' });
    const silent = fake({ noReply: true, tools: ['memory_search'] });
    expect(await runOneTurn(codexDriver(engine(silent.bin)), OPEN, 'go', { timeoutMs: 10_000 }))
      .toMatchObject({ ok: false, reason: 'no_reply', detail: 'the turn completed with no agent message', toolCalls: ['mcp__sbrain__memory_search'] });
  }, 30_000);

  it('a review (D-309): review/start inline against the base, never turn/start; the reply is the exitedReviewMode text', async () => {
    const f = fake({ review: '[P1] strategy.ts: the guard is inverted.', tools: ['sbrain/memory_search'], usage: { input: 500, output: 40 }, reply: 'not this' });
    const events: DriverEvent[] = [];
    const r = await runOneTurn(codexDriver(engine(f.bin, { effort: 'high' })), { ...OPEN, systemAppend: 'review instructions' }, 'the prompt',
      { timeoutMs: 10_000, onEvent: (e) => events.push(e) }, { baseBranch: 'abc123def456' });
    expect(r).toMatchObject({ ok: true, text: '[P1] strategy.ts: the guard is inverted.', toolCalls: ['mcp__sbrain__memory_search'],
      usage: { inputTokens: 500, outputTokens: 40 } });
    expect(events.at(-1)).toEqual({ kind: 'finished', isError: false, status: 'completed' });
    const frames = f.received();
    expect(methods(frames)).toEqual(['initialize', 'initialized', 'model/list', 'thread/start', 'review/start']);
    expect(params(sent(frames, 'review/start')[0])).toEqual({ threadId: expect.any(String), target: { type: 'baseBranch', branch: 'abc123def456' },
      delivery: 'inline' });
    // review/start takes no effort: the thread's config carries the rung's (here the review's high)
    expect(params(sent(frames, 'thread/start')[0])).toMatchObject({ developerInstructions: 'review instructions',
      config: { model_reasoning_effort: 'high' } });
    expect(JSON.stringify(frames)).not.toContain('the prompt');
    // a refused review/start is a failed turn with nothing re-sent; a review that fails reports it
    const failed = fake({ failWith: 'usage limit reached' });
    expect(await runOneTurn(codexDriver(engine(failed.bin)), OPEN, 'p', { timeoutMs: 10_000 }, { baseBranch: 'abc' }))
      .toMatchObject({ ok: false, reason: 'failed', detail: 'turn failed: usage limit reached' });
    const lost = fake({ dropReply: ['review/start'] });
    const l = await runOneTurn(codexDriver(engine(lost.bin, { timeouts: { requestMs: 2_000 } })), OPEN, 'p', { timeoutMs: 10_000 }, { baseBranch: 'abc' });
    expect(l).toMatchObject({ ok: true, text: 'no issues found' }); // the answer lost, the turn read back and followed (D-302)
    expect(sent(lost.received(), 'review/start')).toHaveLength(1);
  }, 30_000);

  it('a one-off session is ephemeral, names no session and takes one turn', async () => {
    const f = fake();
    const s = await codexDriver(engine(f.bin)).open({ ...OPEN, start: { kind: 'once' } });
    expect(s.engineSessionId).toBeNull();
    expect((await s.turn('one', { timeoutMs: 10_000 })).ok).toBe(true);
    await expect(s.turn('two', { timeoutMs: 10_000 })).rejects.toThrow('a one-off session takes one turn');
    await s.close();
    expect(params(sent(f.received(), 'thread/start')[0])['ephemeral']).toBe(true);
  }, 30_000);

  it('server requests are auto-answered; an unknown one is refused, so the turn goes on', async () => {
    const f = fake({ serverRequests: [
      { method: 'item/commandExecution/requestApproval', params: { threadId: 't', turnId: 'u', itemId: 'i' } },
      { method: 'mcpServer/elicitation/request', params: {} },
      { method: 'item/tool/requestUserInput', params: {} },
      { method: 'item/tool/call', params: {} },
    ] });
    const r = await runOneTurn(codexDriver(engine(f.bin)), OPEN, 'go', { timeoutMs: 10_000 });
    expect(r.ok).toBe(true);
    const answers = JSON.parse((r.ok ? r.text : '').replace(/^done /, '')) as unknown[];
    expect(answers).toEqual([{ result: { decision: 'acceptForSession' } }, { result: { action: 'decline', content: null, _meta: null } },
      { result: { answers: {} } }, { error: { code: -32600, message: 'sbrain does not handle item/tool/call' } }]);
  }, 30_000);

  it('the model must be one sbrain runs and one the account offers (model/list)', async () => {
    const before = liveCount();
    await expect(codexDriver(engine(fake().bin, { model: 'gpt-6.2-mini' })).open(OPEN)).rejects.toThrow(/not one sbrain runs/);
    expect(liveCount()).toBe(before); // refused before any process
    const f = fake({ models: ['gpt-6.2-astra'] });
    await expect(codexDriver(engine(f.bin)).open(OPEN)).rejects.toThrow(/gpt-6\.2-sol is not in the account's model\/list \(gpt-6\.2-astra\)/);
    await until(() => liveCount() === before);
    expect(methods(f.received())).not.toContain('thread/start');
    const astra = await runOneTurn(codexDriver(engine(f.bin, { model: 'gpt-6.2-astra', effort: 'high' })), OPEN, 'go', { timeoutMs: 10_000 });
    expect(astra).toMatchObject({ ok: true, usage: { model: 'gpt-6.2-astra' } });
    expect(CODEX_MODELS).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra']);
  }, 30_000);

  it('the rungs come from models.yaml: sol at medium for missions, high for the review', () => {
    expect(codexRung(defaultModels(), 'mission')).toEqual({ model: 'gpt-6.2-sol', effort: 'medium' });
    expect(codexRung(defaultModels(), 'review')).toEqual({ model: 'gpt-6.2-sol', effort: 'high' });
    expect(() => codexRung(defaultModels(), 'lead')).toThrow(/no codex rung/);
    expect(mcpThreadConfig(MCP)).toEqual({ 'mcp_servers.sbrain': { url: MCP, bearer_token_env_var: 'SBRAIN_SESSION_TOKEN' } });
  });

  it('a missing binary fails the open', async () => {
    await expect(codexDriver(engine(join(scratch, 'no-such-codex'))).open(OPEN)).rejects.toThrow(/codex app-server \(main\): .*ENOENT/);
  });
});

describe('resume', () => {
  it('resumes a kept thread; a thread that is gone fails the turn with no tool call (a lost transcript, D-278)', async () => {
    const f = fake({ knownThreads: ['thread-kept'] });
    const s = await codexDriver(engine(f.bin)).open({ ...OPEN, start: { kind: 'resume', id: 'thread-kept' } });
    expect(s.engineSessionId).toBe('thread-kept');
    expect(await s.turn('next message', { timeoutMs: 10_000 })).toMatchObject({ ok: true });
    await s.close();
    const frames = f.received();
    expect(methods(frames)).toEqual(['initialize', 'initialized', 'model/list', 'thread/resume', 'thread/turns/list', 'turn/start']);
    expect(params(sent(frames, 'thread/resume')[0])).toMatchObject({ threadId: 'thread-kept', excludeTurns: true, approvalPolicy: 'never',
      sandbox: 'danger-full-access', developerInstructions: 'the charter' });

    const gone = await runOneTurn(codexDriver(engine(f.bin)), { ...OPEN, start: { kind: 'resume', id: 'thread-gone' } }, 'hi', { timeoutMs: 10_000 });
    expect(gone).toMatchObject({ ok: false, reason: 'failed', toolCalls: [], engineSessionId: 'thread-gone' });
    expect(!gone.ok && gone.detail).toMatch(/^thread\/resume refused: .*no rollout found/);
  }, 30_000);

  it('a resumed thread\'s earlier turn is never taken for a lost turn/start (the open seeds it)', async () => {
    const f = fake({ history: { 'thread-old': { replies: ['old answer'] } }, ignore: ['turn/start'] });
    const r = await runOneTurn(codexDriver(engine(f.bin, { timeouts: { requestMs: 500 } })),
      { ...OPEN, start: { kind: 'resume', id: 'thread-old' } }, 'go', { timeoutMs: 10_000 });
    expect(r).toMatchObject({ ok: false, reason: 'failed', toolCalls: [] });
    expect(!r.ok && r.detail).toMatch(/shows no new turn: whether the turn started is unknown/);
    expect(JSON.stringify(r)).not.toContain('old answer');
    expect(sent(f.received(), 'turn/start')).toHaveLength(1);
  }, 30_000);

  it('a resumed thread counts only this session\'s tokens, not the total it carries', async () => {
    const f = fake({ history: { 'thread-big': { replies: ['earlier'], total: { input: 1_900_000, output: 100_000 } } },
      usage: { input: 100, output: 10 } });
    const s = await codexDriver(engine(f.bin)).open({ ...OPEN, start: { kind: 'resume', id: 'thread-big' }, budgetTokens: 1_000_000 });
    const r = await s.turn('next', { timeoutMs: 10_000 });
    expect(r).toMatchObject({ ok: true, usage: { inputTokens: 100, outputTokens: 10 } });
    expect(s.usage()).toMatchObject({ inputTokens: 100, outputTokens: 10 });
    const r2 = await s.turn('again', { timeoutMs: 10_000 });
    expect(r2).toMatchObject({ ok: true, usage: { inputTokens: 100, outputTokens: 10 } });
    expect(s.usage()).toMatchObject({ inputTokens: 200, outputTokens: 20 });
    await s.close();
  }, 30_000);
});

describe('stopping a turn (C5, C8): turn/interrupt, never a second turn/start', () => {
  it('a timeout interrupts the turn; the session takes another turn', async () => {
    const f = fake({ hang: true });
    const s = await codexDriver(engine(f.bin)).open(OPEN);
    const r = await s.turn('long', { timeoutMs: 300 });
    expect(r).toMatchObject({ ok: false, reason: 'timeout' });
    await s.close();
    expect(sent(f.received(), 'turn/start')).toHaveLength(1);
    expect(params(sent(f.received(), 'turn/interrupt')[0])).toMatchObject({ threadId: s.engineSessionId });
  }, 30_000);

  it('interrupt() and the caller\'s signal stop the turn as failed', async () => {
    const f = fake({ hang: true, tools: ['shell'] });
    const s = await codexDriver(engine(f.bin)).open(OPEN);
    const p = s.turn('long', { timeoutMs: 30_000 });
    await until(() => sent(f.received(), 'turn/start').length === 1);
    await new Promise((r) => setTimeout(r, 100));
    s.interrupt();
    expect(await p).toMatchObject({ ok: false, reason: 'failed', detail: 'interrupted', toolCalls: ['mcp__sbrain__shell'] });
    const ctl = new AbortController();
    const q = s.turn('again', { timeoutMs: 30_000, signal: ctl.signal });
    await until(() => sent(f.received(), 'turn/start').length === 2);
    ctl.abort();
    expect(await q).toMatchObject({ ok: false, reason: 'failed', detail: 'interrupted' });
    await s.close();
    expect(sent(f.received(), 'turn/interrupt')).toHaveLength(2);
  }, 30_000);

  it('an interrupt the server ignores: the tree is killed after the grace; the session has ended', async () => {
    // A wedged server: it ignores turn/interrupt and stays up when its stdin ends; its tool child is in a session of its own.
    const pidFile = join(scratch, 'wedged.pid');
    const childPidFile = join(scratch, 'wedged-tool.pid');
    const f = fake({ hang: true, ignore: ['turn/interrupt'], wedged: true, pidFile,
      toolChild: { code: 'setInterval(() => {}, 1 << 30)', pidFile: childPidFile } });
    const s = await codexDriver(engine(f.bin, { timeouts: { requestMs: 5_000, interruptGraceMs: 300 } })).open(OPEN);
    let server = 0;
    let tool = 0;
    try {
      const t0 = Date.now();
      const p = s.turn('long', { timeoutMs: 1_000 });
      await until(hasPid(childPidFile));
      server = pidIn(pidFile);
      tool = pidIn(childPidFile);
      expect(alive(server) && alive(tool)).toBe(true);
      expect(await p).toMatchObject({ ok: false, reason: 'timeout' });
      expect(Date.now() - t0).toBeLessThan(3_000);
      await until(() => !alive(server) && !alive(tool), 1_000); // killed by the driver, before close()
      expect(await s.turn('next', { timeoutMs: 1_000 })).toMatchObject({ ok: false, reason: 'failed' });
      await s.close();
      expect(sent(f.received(), 'turn/start')).toHaveLength(1);
    } finally {
      reap(server, tool);
    }
  }, 30_000);

  it('the session budget interrupts the turn once the reported tokens reach it (soft cap)', async () => {
    const f = fake({ hang: true, usageEarly: true, usage: { input: 900, output: 100 } });
    const log = memLog();
    const r = await runOneTurn(codexDriver(engine(f.bin, { log })), { ...OPEN, budgetTokens: 500 }, 'big', { timeoutMs: 10_000 });
    expect(r).toMatchObject({ ok: false, reason: 'failed', detail: 'session budget reached (1000 of 500 tokens): turn interrupted',
      usage: { inputTokens: 900, outputTokens: 100 } });
    expect(sent(f.received(), 'turn/interrupt')).toHaveLength(1);
    expect(log.lines.some((l) => l.msg === 'codex_session_budget_reached')).toBe(true);
  }, 30_000);

  it('the budget is the session\'s: a later turn that crosses it is interrupted; once reached, no turn starts', async () => {
    const f = fake({ hangFromTurn: 2, usageEarly: true, usage: { input: 270, output: 30 } });
    const s = await codexDriver(engine(f.bin)).open({ ...OPEN, budgetTokens: 500 });
    expect(await s.turn('one', { timeoutMs: 10_000 })).toMatchObject({ ok: true, usage: { inputTokens: 270, outputTokens: 30 } });
    expect(await s.turn('two', { timeoutMs: 10_000 })).toMatchObject({ ok: false, reason: 'failed',
      detail: 'session budget reached (600 of 500 tokens): turn interrupted', usage: { inputTokens: 270, outputTokens: 30 } });
    expect(await s.turn('three', { timeoutMs: 10_000 })).toMatchObject({ ok: false, reason: 'failed', toolCalls: [],
      detail: 'session budget reached (600 of 500 tokens): turn not started' });
    await s.close();
    expect(sent(f.received(), 'turn/start')).toHaveLength(2);
    expect(sent(f.received(), 'turn/interrupt')).toHaveLength(1);
  }, 30_000);

  it('a turn that completes over the budget succeeds; the next one does not start', async () => {
    const f = fake({ usage: { input: 900, output: 100 } }); // reported at the turn's end, with its reply
    const s = await codexDriver(engine(f.bin)).open({ ...OPEN, budgetTokens: 500 });
    expect(await s.turn('one', { timeoutMs: 10_000 })).toMatchObject({ ok: true });
    expect(await s.turn('two', { timeoutMs: 10_000 })).toMatchObject({ ok: false, reason: 'failed',
      detail: 'session budget reached (1000 of 500 tokens): turn not started' });
    await s.close();
    expect(sent(f.received(), 'turn/start')).toHaveLength(1);
  }, 30_000);

  it('a lost turn/start answer is read back with thread/turns/list and the started turn followed, not re-sent', async () => {
    const f = fake({ dropReply: ['turn/start'], reply: 'finished anyway' });
    const log = memLog();
    const r = await runOneTurn(codexDriver(engine(f.bin, { log, timeouts: { requestMs: 500 } })), OPEN, 'go', { timeoutMs: 10_000 });
    expect(r).toMatchObject({ ok: true, text: 'finished anyway' });
    const frames = f.received();
    expect(sent(frames, 'turn/start')).toHaveLength(1);
    expect(params(sent(frames, 'thread/turns/list')[0])).toMatchObject({ limit: 1, sortDirection: 'desc' });
    expect(log.lines.find((l) => l.msg === 'codex_turn_start_reconciled')?.fields).toMatchObject({ found: true });
  }, 30_000);

  it('a turn/start left unanswered with no new turn listed: state unknown, the app-server killed, not re-sent', async () => {
    const pidFile = join(scratch, 'unanswered.pid');
    const f = fake({ ignore: ['turn/start'], wedged: true, pidFile });
    const s = await codexDriver(engine(f.bin, { timeouts: { requestMs: 500 } })).open(OPEN);
    const server = pidIn(pidFile);
    try {
      const r = await s.turn('go', { timeoutMs: 10_000 });
      expect(r).toMatchObject({ ok: false, reason: 'failed', toolCalls: [] });
      expect(!r.ok && r.detail).toMatch(/^turn\/start went unanswered \(.*\) and thread\/turns\/list shows no new turn: whether the turn started is unknown; app-server killed; not re-sent$/);
      await until(() => !alive(server), 1_000); // a turn the read missed cannot run unseen
      expect(await s.turn('again', { timeoutMs: 1_000 })).toMatchObject({ ok: false, reason: 'failed' });
      await s.close();
      expect(sent(f.received(), 'turn/start')).toHaveLength(1);
    } finally {
      reap(server);
    }
  }, 30_000);

  it('the turn timeout while turn/start is unanswered: reported as a timeout, the state unknown', async () => {
    const f = fake({ ignore: ['turn/start'] });
    const r = await runOneTurn(codexDriver(engine(f.bin, { timeouts: { requestMs: 500 } })), OPEN, 'go', { timeoutMs: 100 });
    expect(r).toMatchObject({ ok: false, reason: 'timeout', toolCalls: [] });
    expect(!r.ok && r.detail).toMatch(/^timeout: turn\/start went unanswered .*whether the turn started is unknown; app-server killed; not re-sent$/);
    expect(sent(f.received(), 'turn/start')).toHaveLength(1);
  }, 30_000);

  it('a stop while turn/start is still being taken waits for its answer, then interrupts the turn it names', async () => {
    const f = fake({ hang: true, slowTurnStart: 400 }); // the turn is listed and answered only 400 ms after turn/start
    const s = await codexDriver(engine(f.bin)).open(OPEN);
    const p = s.turn('go', { timeoutMs: 30_000 });
    await until(() => sent(f.received(), 'turn/start').length === 1);
    s.interrupt();
    expect(await p).toMatchObject({ ok: false, reason: 'failed', detail: 'interrupted' });
    const frames = f.received();
    expect(sent(frames, 'turn/interrupt')).toHaveLength(1);
    expect(params(sent(frames, 'turn/interrupt')[0])['turnId']).toMatch(/^turn-/);
    expect(sent(frames, 'thread/turns/list')).toHaveLength(0);
    const ctl = new AbortController();
    const q = s.turn('again', { timeoutMs: 30_000, signal: ctl.signal }); // the session is still up
    await until(() => sent(f.received(), 'turn/start').length === 2);
    ctl.abort();
    expect(await q).toMatchObject({ ok: false, reason: 'failed', detail: 'interrupted' });
    await s.close();
    expect(sent(f.received(), 'turn/start')).toHaveLength(2);
    expect(sent(f.received(), 'turn/interrupt')).toHaveLength(2);
  }, 30_000);

  it('the app-server dying during turn/start: the turn\'s state is unknown, nothing re-sent, the session has ended', async () => {
    const f = fake({ exitOn: { method: 'turn/start', code: 3 } });
    const s = await codexDriver(engine(f.bin)).open(OPEN);
    const r = await s.turn('go', { timeoutMs: 10_000 });
    expect(r).toMatchObject({ ok: false, reason: 'failed' });
    expect(!r.ok && r.detail).toMatch(/app-server exited \(code 3\).*unknown; not re-sent/);
    expect(await s.turn('again', { timeoutMs: 1_000 })).toMatchObject({ ok: false, reason: 'failed' });
    await s.close();
    expect(sent(f.received(), 'turn/start')).toHaveLength(1);
  }, 30_000);
});

describe('floor events (C6)', () => {
  it('model/rerouted is logged as a floor event, reported as an event, and the usage names the model that served', async () => {
    const f = fake({ reroute: { from: 'gpt-6.2-sol', to: 'gpt-6.2-sol-safe' } });
    const log = memLog();
    const events: DriverEvent[] = [];
    const r = await runOneTurn(codexDriver(engine(f.bin, { log })), OPEN, 'go', { timeoutMs: 10_000, onEvent: (e) => events.push(e) });
    expect(r).toMatchObject({ ok: true, usage: { model: 'gpt-6.2-sol-safe' } });
    expect(events).toContainEqual({ kind: 'rerouted', from: 'gpt-6.2-sol', to: 'gpt-6.2-sol-safe', reason: 'highRiskCyberActivity' });
    expect(log.lines.find((l) => l.msg === 'codex_model_rerouted')).toMatchObject({ level: 'warn',
      fields: { account: 'main', from: 'gpt-6.2-sol', to: 'gpt-6.2-sol-safe', floor: true } });
  }, 30_000);

  it('rate limits seen during a turn reach onRateLimits with the account', async () => {
    const rateLimits = { limitId: 'codex', limitName: null, normalModelSlug: null, primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: null },
      secondary: null, credits: null, individualLimit: null, spendControlReached: null, planType: 'plus' as const, rateLimitReachedType: null };
    const f = fake({ rateLimits: { ordinaryUsageAllowed: true, rateLimitsByLimitId: null, rateLimitResetCredits: null, accountId: null,
      rateLimitUpsell: null, rateLimits } });
    const seen: unknown[] = [];
    await runOneTurn(codexDriver(engine(f.bin, { onRateLimits: (a, r) => seen.push([a, r.primary?.usedPercent]) })), OPEN, 'go', { timeoutMs: 10_000 });
    expect(seen).toEqual([['main', 30]]);
  }, 30_000);
});

describe('halt (C5): the app-server and its setsid grandchild die within a second, without the DB', () => {
  it('killAll SIGKILLs the session tree; the running turn ends as failed', async () => {
    const pidFile = join(scratch, 'grandchild.pid');
    const f = fake({ hang: true, toolChild: { code: 'setInterval(() => {}, 1 << 30)', pidFile } });
    const s = await codexDriver(engine(f.bin)).open(OPEN);
    const p = s.turn('long', { timeoutMs: 60_000 });
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '');
    const grandchild = Number(readFileSync(pidFile, 'utf8'));
    expect(alive(grandchild)).toBe(true);
    const t0 = Date.now();
    expect(killAll()).toBeGreaterThan(0);
    const dead = await until(() => !alive(grandchild), 2_000);
    expect(dead - t0).toBeLessThan(1_000);
    expect(await p).toMatchObject({ ok: false, reason: 'failed' });
    await s.close();
    expect(sent(f.received(), 'turn/start')).toHaveLength(1);
  }, 30_000);
});
