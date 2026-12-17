// The warm tool-less Claude process (harness/warm.ts, D-428), against a stand-in that stays alive and answers each
// stream-json user line (test/support/fake-claude-stream.mjs): turns in one process with their deltas in order, the
// failure classes of the step engine, the halt's kill of the whole group within a second, and the launch hygiene (the
// token never on argv, one Anthropic credential in the env, never `--bare`).

import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { killAll } from '../src/core/children.js';
import { createWarmSpawn, userLine, warmArgs, warmFailure, warmToolArgs, type WarmEngine, type WarmStep } from '../src/harness/warm.js';
import { StepError } from '../src/runner/engine.js';

const FAKE = fileURLToPath(new URL('./support/fake-claude-stream.mjs', import.meta.url));
const A = 'sk-ant-oat01-fake-plan-a-0000';
const B = 'sk-ant-oat01-fake-plan-b-0000';
const KEY = 'sk-ant-api03-fake-console-key';
const TOKEN = 'G'.repeat(43);
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-warm-test-')));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const spawnWarm = (env: Record<string, string> = {}, o: { idleMs?: number; command?: string[]; session?: { cwd: string; mcpUrl: string } } = {}) => createWarmSpawn({
  proxyUrl: 'http://127.0.0.1:8790', command: o.command ?? [process.execPath, FAKE], extraEnv: env,
  ...(o.idleMs !== undefined ? { idleMs: o.idleMs } : {}),
  credentials: { 'claude-a': { kind: 'oauth', token: A }, 'claude-b': { kind: 'oauth', token: B }, 'claude-api': { kind: 'apikey', key: KEY } },
})({ systemPrompt: 'You answer as the owner.', lane: 'claude-b', model: 'claude-opus-5-5', effort: 'medium',
  gateSession: '0190e7a0-0000-7000-8000-0000000000aa', gateToken: TOKEN, ...(o.session ? { session: o.session } : {}) });

const open: WarmEngine[] = [];
afterEach(async () => {
  for (const w of open.splice(0)) await w.close();
});
async function warm(env: Record<string, string> = {}, o: { idleMs?: number; session?: { cwd: string; mcpUrl: string } } = {}): Promise<WarmEngine> {
  const w = await spawnWarm(env, o);
  open.push(w);
  return w;
}
const stepError = async (p: Promise<unknown>): Promise<StepError> => {
  const err = await p.then(() => null, (e: unknown) => e);
  if (!(err instanceof StepError)) throw new Error(`expected a StepError, got ${String(err)}`);
  return err;
};
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('warm Claude process (D-428)', () => {
  it('two turns in one process: the deltas in order, each turn\'s text and usage', async () => {
    const record = join(scratch, 'two.json');
    const w = await warm({ FAKE_STREAM_RECORD: record });
    const d1: string[] = [];
    const d2: string[] = [];
    // Both asked at once: the second waits for the first (one turn at a time).
    const [one, two] = await Promise.all([w.turn('hello there', (s) => d1.push(s)), w.turn('and again', (s) => d2.push(s))]);
    expect(d1).toEqual(['echo ', '1: ', 'hello ', 'there']);
    expect(d2.join('')).toBe('echo 2: and again');
    expect(one).toEqual({ text: 'echo 1: hello there', usage: { model: 'claude-opus-5-5', inputTokens: 1, outputTokens: 3,
      cacheReadTokens: 10, cacheWriteTokens: 100, thinkingTokens: 1 } });
    expect(two.usage).toMatchObject({ inputTokens: 2, cacheWriteTokens: 200 }); // that turn's, not the process's sum
    expect(w.alive).toBe(true);
    const { cwd } = JSON.parse(readFileSync(record, 'utf8')) as { cwd: string };
    expect(existsSync(cwd)).toBe(true);
    await w.close();
    expect(w.alive).toBe(false);
    expect(existsSync(cwd)).toBe(false); // the temp cwd and HOME go with the process
    await expect(stepError(w.turn('late', () => {}))).resolves.toMatchObject({ code: 'engine' });
  });

  it('without partial messages the whole text block is the one delta', async () => {
    const w = await warm({ FAKE_STREAM_MODE: 'nopartial' });
    const d: string[] = [];
    expect((await w.turn('q', (s) => d.push(s))).text).toBe('echo 1: q');
    expect(d).toEqual(['echo 1: q']);
  });

  it('a delta listener that throws does not break the turn (a closed response)', async () => {
    const w = await warm();
    expect((await w.turn('q', () => { throw new Error('closed'); })).text).toBe('echo 1: q');
    expect((await w.turn('r', () => {})).text).toBe('echo 2: r');
  });

  it('a sbrain_plan_shed result is code shed; the halt refusal is halted; any other error upstream', async () => {
    const shed = await warm({ FAKE_STREAM_MODE: 'shed' });
    expect(await stepError(shed.turn('q', () => {}))).toMatchObject({ code: 'shed', status: 402 });
    expect(shed.alive).toBe(true); // the caller closes it and asks the next lane
    const halted = await warm({ FAKE_STREAM_MODE: 'halted' });
    expect(await stepError(halted.turn('q', () => {}))).toMatchObject({ code: 'halted' });
    expect(warmFailure('success', 429, 'rate limited')).toMatchObject({ code: 'shed', status: 429 });
    expect(warmFailure('success', null, 'Claude AI usage limit reached')).toMatchObject({ code: 'shed' });
    expect(warmFailure('error_during_execution', 500, 'overloaded')).toMatchObject({ code: 'upstream', status: 500 });
  });

  it('a process that dies fails its turn with its stderr redacted, and takes no more turns', async () => {
    const w = await warm({ FAKE_STREAM_MODE: 'die' });
    const err = await stepError(w.turn('q', () => {}));
    expect(err.code).toBe('engine');
    expect(err.message).toContain('exited 3');
    expect(err.message).toContain('[redacted]');
    expect(err.message).not.toContain(B);
    expect(w.alive).toBe(false);
    expect(await stepError(w.turn('again', () => {}))).toMatchObject({ code: 'engine' });
  });

  it('a turn with no progress for idleMs is reaped as hung (D-317); no timer runs between turns', async () => {
    const w = await warm({ FAKE_STREAM_MODE: 'hang' }, { idleMs: 300 });
    await new Promise((r) => setTimeout(r, 500)); // idle between turns: still alive
    expect(w.alive).toBe(true);
    expect(await stepError(w.turn('q', () => {}))).toMatchObject({ code: 'timeout' });
    expect(w.alive).toBe(false);
  });

  it('halt: killAll leaves no pid of the process or its group within 1 s, and the running turn fails', async () => {
    const pids = join(scratch, 'pids.json');
    const w = await warm({ FAKE_STREAM_MODE: 'hang', FAKE_STREAM_PIDS: pids });
    const pending = w.turn('q', () => {});
    for (let i = 0; i < 100 && !existsSync(pids); i++) await new Promise((r) => setTimeout(r, 20));
    const { pid, child } = JSON.parse(readFileSync(pids, 'utf8')) as { pid: number; child: number };
    expect(alive(pid) && alive(child)).toBe(true);
    const t0 = Date.now();
    expect(killAll()).toBeGreaterThanOrEqual(1);
    expect(await stepError(pending)).toMatchObject({ code: 'killed' });
    for (let i = 0; i < 50 && (alive(pid) || alive(child)); i++) await new Promise((r) => setTimeout(r, 20));
    expect(alive(pid)).toBe(false);
    expect(alive(child)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(w.alive).toBe(false);
  });

  it('launch hygiene: the token never on argv, exactly one Anthropic credential in the env, never --bare', async () => {
    const record = join(scratch, 'env.json');
    const w = await warm({ FAKE_STREAM_RECORD: record });
    await w.turn('q', () => {});
    const r = JSON.parse(readFileSync(record, 'utf8')) as { argv: string[]; env: Record<string, string>; cwd: string };
    expect(r.argv).toEqual(warmArgs('claude-opus-5-5', 'medium', 'You answer as the owner.'));
    expect(r.argv).not.toContain('--bare');
    for (const secret of [TOKEN, A, B, KEY]) expect(r.argv.join(' ')).not.toContain(secret);
    const creds = Object.keys(r.env).filter((k) => ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'].includes(k));
    expect(creds).toEqual(['CLAUDE_CODE_OAUTH_TOKEN']);
    expect(r.env['CLAUDE_CODE_OAUTH_TOKEN']).toBe(B); // the lane's own token
    expect(r.env['ANTHROPIC_BASE_URL']).toBe('http://127.0.0.1:8790');
    expect(r.env['ANTHROPIC_CUSTOM_HEADERS']).toBe(`x-sbrain-session: ${TOKEN}`);
    expect(r.env['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC']).toBe('1');
    expect(r.env['HOME']).not.toBe(process.env['HOME']);
    expect(r.env['CLAUDECODE']).toBeUndefined();
    // an empty temp directory as cwd, its sibling as HOME and the config dir
    expect(r.env['HOME']).toMatch(/sbrain-warm-[^/]+\/home$/);
    expect(r.env['CLAUDE_CONFIG_DIR']).toBe(join(r.env['HOME'] ?? '', '.claude'));
    expect(r.cwd).toMatch(/sbrain-warm-[^/]+\/cwd$/);
    expect(userLine('hi')).toBe('{"type":"user","message":{"role":"user","content":[{"type":"text","text":"hi"}]}}\n');
  });

  it('with every tool (D-438): the Lead sessions\' launch in the given working copy, the prompt appended from a file, the token off argv', async () => {
    const record = join(scratch, 'tools.json');
    const cwd = realpathSync(mkdtempSync(join(scratch, 'worktree-')));
    const w = await warm({ FAKE_STREAM_RECORD: record }, { session: { cwd, mcpUrl: 'http://127.0.0.1:8791/mcp' } });
    await w.turn('q', () => {});
    const r = JSON.parse(readFileSync(record, 'utf8')) as { argv: string[]; env: Record<string, string>; cwd: string };
    const file = r.argv[r.argv.indexOf('--append-system-prompt-file') + 1] ?? '';
    expect(r.argv).toEqual(warmToolArgs('claude-opus-5-5', 'medium', 'http://127.0.0.1:8791/mcp', file));
    expect(r.argv).toEqual(expect.arrayContaining(['--permission-mode', 'bypassPermissions', '--setting-sources', 'user,project,local',
      '--no-session-persistence']));
    expect(r.argv).not.toContain('--tools');
    expect(r.argv).not.toContain('--bare');
    expect(r.argv).not.toContain('--system-prompt');
    expect(readFileSync(file, 'utf8')).toBe('You answer as the owner.');
    const mcp = JSON.parse(r.argv[r.argv.indexOf('--mcp-config') + 1] ?? '{}') as { mcpServers: Record<string, { url: string; headers: Record<string, string> }> };
    expect(mcp.mcpServers['sbrain']).toEqual({ type: 'http', url: 'http://127.0.0.1:8791/mcp', headers: { Authorization: 'Bearer ${SBRAIN_SESSION_TOKEN}' } });
    for (const secret of [TOKEN, A, B, KEY]) expect(r.argv.join(' ')).not.toContain(secret);
    expect(r.cwd).toBe(cwd);
    expect(r.env['HOME']).toBe(process.env['HOME']); // the owner's settings, skills and hooks apply
    expect(r.env['SBRAIN_SESSION_TOKEN']).toBe(TOKEN);
    expect(r.env['ENABLE_TOOL_SEARCH']).toBe('false'); // the MCP tools up front: no search round trip before a check
    expect(r.env['CLAUDE_CODE_OAUTH_TOKEN']).toBe(B);
    expect(Object.keys(r.env).filter((k) => ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'].includes(k)))
      .toEqual(['CLAUDE_CODE_OAUTH_TOKEN']);
    expect(r.env['ANTHROPIC_BASE_URL']).toBe('http://127.0.0.1:8790');
    expect(r.env['CLAUDECODE']).toBeUndefined();
    await w.close();
    expect(existsSync(file)).toBe(false); // the prompt file goes with the process
    expect(existsSync(cwd)).toBe(true); // the working copy stays
  });

  it('a turn with a tool call: the sentence and the answer stream, the step is reported, the result is the last message', async () => {
    const w = await warm({ FAKE_STREAM_MODE: 'tool' });
    const d: string[] = [];
    const steps: WarmStep[] = [];
    const r = await w.turn('q', (s) => d.push(s), (s) => steps.push(s));
    expect(r.text).toBe('echo 1: q');
    expect(d).toEqual(['Known: little; checking the docs.', 'echo 1: q']);
    expect(steps).toHaveLength(1);
    expect(steps[0]?.name).toBe('Read');
    expect(steps[0]?.label).toMatch(/^Read .*\/README\.md$/);
  });

  it('a binary that cannot start fails the spawn, leaving nothing behind', async () => {
    await expect(stepError(spawnWarm({}, { command: [join(scratch, 'no-such-claude')] }))).resolves.toMatchObject({ code: 'engine' });
  });
});
