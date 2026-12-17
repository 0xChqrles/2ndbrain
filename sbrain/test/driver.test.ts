// The CodingAgentDriver seam (plan step 4 M1, commit 8). First the no-behaviour-change pins, written against the code
// before the extraction and kept since: the exact argv and env every Claude session launch builds (leadProcess, pure,
// with a fixed parent env), and the argv, stdin and env each spawning path hands a stand-in `claude` (a
// one-off Lead turn, an agent turn resumed and seeded fresh, a background run through serve's AgentRunPort). Then the
// seam itself: the Claude driver's session continuity, events, usage and interrupt; the fixture driver; driverFor.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { liveCount } from '../src/core/children.js';
import { sessionCharter } from '../src/core/agents.js';
import type { Sql } from '../src/core/db.js';
import { claudeDriver } from '../src/harness/claude-driver.js';
import { leadProcess, sessionEnv, STDIO_DRAIN_MS, type ClaudeCliEngine, type LeadLaunchOptions } from '../src/harness/claude.js';
import type { DriverEvent, DriverOpen } from '../src/harness/driver.js';
import { fixtureDriver } from '../src/harness/fixture.js';
import { driverFor, runOneTurn } from '../src/harness/driver.js';
import { backgroundSystemAppend } from '../src/harness/prompt.js';
import { runAgentTurn } from '../src/harness/session.js';
import { DEFAULT_SYSTEM_DIR } from '../src/runner/charters.js';
import { createAgentRunPort } from '../src/serve/agentrun.js';

const TOKEN = 'S'.repeat(43);
const A = 'sk-ant-oat01-fake-plan-a';
const B = 'sk-ant-oat01-fake-plan-b';
const KEY = 'sk-ant-api03-fake-console-key';
const SID = '0190e7a0-0000-7000-8000-00000000000a';
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-driver-test-')));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const ENGINE: ClaudeCliEngine = { kind: 'claude-cli', proxyUrl: 'http://127.0.0.1:8790',
  credentials: { 'claude-a': { kind: 'oauth', token: A }, 'claude-b': { kind: 'oauth', token: B }, 'claude-api': { kind: 'apikey', key: KEY } } };
const PARENT = { PATH: '/usr/bin', HOME: '/home/o', LANG: 'C.UTF-8', GH_TOKEN: 'gh', ANTHROPIC_API_KEY: 'sk-ant-api-parent',
  CLAUDE_CODE_OAUTH_TOKEN: 'parent-token', CLAUDECODE: '1', SBRAIN_SESSION_TOKEN: 'parent-session' };
const BASE: LeadLaunchOptions = { mcpUrl: 'http://127.0.0.1:8791/mcp', mode: 'quick', systemAppend: 'the system append' };

describe('Claude launch snapshots (no behaviour change, plan M1)', () => {
  const launch = (engine: ClaudeCliEngine, o: Partial<LeadLaunchOptions> & { directConfigDir?: string } = {}) =>
    leadProcess(engine, { ...BASE, ...o, sessionToken: TOKEN, cwd: '/data/worktrees/lead/runtime', parentEnv: PARENT });

  it('argv, env, cwd and config dir of every launch shape', () => {
    expect({
      once: launch(ENGINE),
      fresh: launch(ENGINE, { session: { id: SID } }),
      resume: launch(ENGINE, { session: { id: SID, resume: true } }),
      thorough: launch(ENGINE, { mode: 'thorough', session: { id: SID } }),
      // A thread's frozen pack (D-338): the system addition from a file, never on argv.
      packFile: launch(ENGINE, { session: { id: SID, resume: true }, systemAppendFile: '/data/packs/thread.md' }),
      planB: launch({ ...ENGINE, lane: 'claude-b', laneEnv: { CLAUDE_CONFIG_DIR: '/lanes/claude' } }),
      api: launch({ ...ENGINE, lane: 'claude-api', claudeBin: '/opt/sbrain/claude/bin/claude' }),
      interactive: launch(ENGINE, { interactive: { sessionId: SID, remoteControl: 'lead-runtime' } }),
      direct: launch(ENGINE, { interactive: { sessionId: SID, direct: true }, directConfigDir: '/home/o/.sbrain-lead-login' }),
    }).toMatchSnapshot();
  });
});

/** A stand-in `claude` that logs each start (argv, cwd, stdin, env) and answers with a result line (`result`, last). */
function recorder(name: string, lines: readonly string[] = [],
  result: Record<string, unknown> = { type: 'result', subtype: 'success', is_error: false, result: 'the answer' }): { bin: string; starts: () => { argv: string[]; cwd: string; input: string; env: Record<string, string> }[] } {
  const log = join(scratch, `${name}.jsonl`);
  const js = join(scratch, `${name}.cjs`);
  writeFileSync(js, `
    const fs = require('node:fs');
    let input = '';
    process.stdin.on('data', (c) => { input += c; });
    process.stdin.on('end', () => {
      fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), input, env: process.env }) + '\\n');
      for (const l of ${JSON.stringify(lines)}) process.stdout.write(l + '\\n');
      process.stdout.write(JSON.stringify({ type: 'assistant', message: { id: 'm1', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'hi' }],
        usage: { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 11, cache_creation_input_tokens: 13 } } }) + '\\n');
      process.stdout.write(${JSON.stringify(JSON.stringify(result))} + '\\n');
    });`);
  const bin = join(scratch, name);
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(js)} "$@"\n`);
  chmodSync(bin, 0o755);
  return { bin, starts: () => readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as never) };
}

const UUID_G = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const norm = (s: string): string => s.split(scratch).join('<scratch>').replace(UUID_G, '<uuid>');
/** What the sh wrapper itself may add or change in the env it hands on. */
const SHELL_VARS = new Set(['PWD', 'OLDPWD', 'SHLVL', '_']);

describe('spawned Claude sessions: argv, stdin and env unchanged (plan M1)', () => {
  it('a one-off Lead turn, a resumed and a fresh agent turn, a background run', async () => {
    const r = recorder('claude-record');
    const engine: ClaudeCliEngine = { ...ENGINE, claudeBin: r.bin };
    const cwd = join(scratch, 'wt');
    mkdirSync(cwd, { recursive: true });
    const common = { sessionToken: TOKEN, mcpUrl: 'http://127.0.0.1:8791/mcp', cwd, timeoutMs: 10_000 };

    // A one-off session (codex steps use the shape; the Claude one keeps its launch snapshot).
    const { engineSessionId: _none, ...once } = await runOneTurn(claudeDriver(engine), { start: { kind: 'once' }, ...common,
      mode: 'thorough', systemAppend: 'lead owner append' }, 'the chat so far', {});
    expect(once).toMatchObject({ ok: true, text: 'the answer', toolCalls: [] });
    const resumed = await runAgentTurn(claudeDriver(engine), { ...common, mode: 'quick', systemAppend: 'agent append', engineSessionId: SID,
      prompts: { resume: 'the new message', fresh: 'the whole conversation' } });
    expect(resumed).toMatchObject({ ok: true, engineSessionId: SID, resumed: true });
    const fresh = await runAgentTurn(claudeDriver({ ...engine, lane: 'claude-b' }), { ...common, mode: 'quick', systemAppend: 'agent append',
      engineSessionId: null, prompts: { resume: 'the new message', fresh: 'the whole conversation' } });
    expect(fresh).toMatchObject({ ok: true, resumed: false, usage: { model: 'claude-opus-5-5', inputTokens: 5, outputTokens: 7 } });
    expect(fresh.engineSessionId).toMatch(UUID_G);
    const port = createAgentRunPort({ sql: {} as Sql, engine, mcpUrl: common.mcpUrl, mirrorsDir: join(scratch, 'mirrors'),
      worktreesDir: join(scratch, 'worktrees'), knowledgeDir: join(scratch, 'knowledge'), dataDir: scratch, systemDir: DEFAULT_SYSTEM_DIR });
    const bg = await port.run({ agentId: 'main', purpose: 'heartbeat', sessionToken: TOKEN, cwd, prompt: 'the digest', directives: ['be brief'],
      idleMs: 10_000, lane: 'claude-api' });
    expect(bg).toEqual({ text: 'the answer', engineSessionId: expect.stringMatching(UUID_G) as unknown, engine: 'claude',
      usage: { model: 'claude-opus-5-5', inputTokens: 5, outputTokens: 7, cacheReadTokens: 11, cacheWriteTokens: 13 } });

    const starts = r.starts();
    expect(starts).toHaveLength(4);
    // The background run's system prompt is the charter's (it changes with system/): checked by value, then masked.
    const bgArgv = starts[3]?.argv ?? [];
    const sys = bgArgv.indexOf('--append-system-prompt') + 1;
    expect(bgArgv[sys]).toBe(backgroundSystemAppend({ agentId: 'main', charter: sessionCharter('main', DEFAULT_SYSTEM_DIR), workdir: cwd,
      purpose: 'heartbeat' }));
    bgArgv[sys] = '<background system append>';
    expect(starts.map((s) => ({ argv: s.argv.map(norm), cwd: norm(s.cwd), input: norm(s.input) }))).toMatchSnapshot();
    // Each process got exactly the env sessionEnv builds for its lane from this process's env.
    const lanes = [A, A, B, KEY];
    starts.forEach((s, n) => {
      const lane = lanes[n] ?? '';
      const want = sessionEnv({ parentEnv: process.env, proxyUrl: ENGINE.proxyUrl, sessionToken: TOKEN,
        auth: lane === KEY ? { kind: 'apikey', key: KEY } : { kind: 'oauth', token: lane } });
      const got = Object.fromEntries(Object.entries(s.env).filter(([k]) => !SHELL_VARS.has(k)));
      const wanted = Object.fromEntries(Object.entries(want).filter(([k]) => !SHELL_VARS.has(k)));
      expect(got, `start ${n}`).toEqual(wanted);
    });
  });
});

const OPEN: Omit<DriverOpen, 'start' | 'cwd'> = { sessionToken: TOKEN, mcpUrl: 'http://127.0.0.1:8791/mcp', mode: 'quick', systemAppend: 'sys' };
const continuity = (argv: readonly string[]): string[] => {
  const i = argv.findIndex((a) => a === '--session-id' || a === '--resume');
  return i < 0 ? [] : [argv[i] ?? '', argv[i + 1] ?? ''];
};

describe('the Claude driver (plan M1)', () => {
  const lines = [
    JSON.stringify({ type: 'system', subtype: 'init', tools: ['Bash'], mcp_servers: [], model: 'claude-opus-5-5', permissionMode: 'bypassPermissions',
      apiKeySource: 'none', claude_code_version: '2.1.332' }),
    JSON.stringify({ type: 'assistant', message: { id: 'm0', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } }),
  ];

  it('a fresh session: --session-id, then --resume of the same id; events per turn; usage summed over the turns', async () => {
    const r = recorder('claude-fresh', lines);
    const s = await claudeDriver({ ...ENGINE, claudeBin: r.bin }).open({ ...OPEN, cwd: scratch, start: { kind: 'fresh' } });
    expect(s.engine).toBe('claude');
    expect(s.engineSessionId).toMatch(UUID_G);
    expect(s.usage()).toBeNull();
    const events: DriverEvent[] = [];
    const one = await s.turn('first', { idleMs: 10_000, onEvent: (e) => events.push(e) });
    expect(one).toMatchObject({ ok: true, text: 'the answer', toolCalls: ['Bash'], usage: { inputTokens: 5, outputTokens: 7 } });
    expect(events).toEqual([{ kind: 'started', model: 'claude-opus-5-5' }, { kind: 'tool_call', name: 'Bash', item: 'tool_use' },
      { kind: 'text', text: 'hi' }, { kind: 'finished', isError: false, status: 'success' }]); // text: the live view's (D-434)
    expect(await s.turn('second', { idleMs: 10_000 })).toMatchObject({ ok: true, usage: { inputTokens: 5 } });
    expect(s.usage()).toEqual({ model: 'claude-opus-5-5', inputTokens: 10, outputTokens: 14, cacheReadTokens: 22, cacheWriteTokens: 26 });
    await s.close();
    const starts = r.starts();
    expect(starts.map((x) => continuity(x.argv))).toEqual([['--session-id', s.engineSessionId], ['--resume', s.engineSessionId]]);
    expect(starts.map((x) => x.input)).toEqual(['first', 'second']);
  });

  it('a 300 KiB pack launches: the system addition goes through a file written whole, byte-identical every turn (D-338)', async () => {
    const r = recorder('claude-pack', lines);
    const file = join(scratch, 'packs', 'thread-1.md');
    const pack = `<memory_pack>\n${'é memory line\n'.repeat(300 * 1024 / 14)}</memory_pack>`;
    expect(Buffer.byteLength(pack)).toBeGreaterThan(300 * 1024);
    for (const resume of [false, true]) {
      const t = await runAgentTurn(claudeDriver({ ...ENGINE, claudeBin: r.bin }), { sessionToken: TOKEN, mcpUrl: OPEN.mcpUrl, cwd: scratch,
        mode: 'quick', systemAppend: pack, systemAppendFile: file, engineSessionId: resume ? SID : null, prompts: { resume: 'next', fresh: 'first' } });
      expect(t).toMatchObject({ ok: true });
      expect(readFileSync(file, 'utf8')).toBe(pack);
    }
    for (const s of r.starts()) {
      expect(s.argv.slice(s.argv.indexOf('--append-system-prompt-file'), s.argv.indexOf('--append-system-prompt-file') + 2))
        .toEqual(['--append-system-prompt-file', file]);
      expect(s.argv).not.toContain('--append-system-prompt');
      expect(Math.max(...s.argv.map((a) => Buffer.byteLength(a)))).toBeLessThan(4096);
    }
  });

  it('a fresh session whose turn never reached Claude Code keeps --session-id; a missing binary does too (D-298)', async () => {
    // A stand-in that dies at startup on its first start (no stream line, so no transcript), then answers.
    const log = join(scratch, 'claude-dies.jsonl');
    const js = join(scratch, 'claude-dies.cjs');
    writeFileSync(js, `
      const fs = require('node:fs');
      const first = !fs.existsSync(${JSON.stringify(log)});
      fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2) }) + '\\n');
      if (first) process.exit(1);
      process.stdin.resume();
      process.stdin.on('end', () => {
        for (const l of ${JSON.stringify(lines)}) process.stdout.write(l + '\\n');
        process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'the answer' }) + '\\n');
      });`);
    const bin = join(scratch, 'claude-dies');
    writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(js)} "$@"\n`);
    chmodSync(bin, 0o755);
    const s = await claudeDriver({ ...ENGINE, claudeBin: bin }).open({ ...OPEN, cwd: scratch, start: { kind: 'fresh' } });
    expect(await s.turn('one', { idleMs: 10_000 })).toMatchObject({ ok: false, reason: 'failed' });
    expect(await s.turn('two', { idleMs: 10_000 })).toMatchObject({ ok: true, text: 'the answer' });
    expect(await s.turn('three', { idleMs: 10_000 })).toMatchObject({ ok: true });
    await s.close();
    const argvs = readFileSync(log, 'utf8').trim().split('\n').map((l) => (JSON.parse(l) as { argv: string[] }).argv);
    expect(argvs.map(continuity)).toEqual([['--session-id', s.engineSessionId], ['--session-id', s.engineSessionId], ['--resume', s.engineSessionId]]);

    // A spawn error (the binary not there yet) resolves the turn as failed without a process: the next turn, once the
    // binary exists, still names the session with --session-id.
    const gone = await claudeDriver({ ...ENGINE, claudeBin: join(scratch, 'claude-late') }).open({ ...OPEN, cwd: scratch, start: { kind: 'fresh' } });
    expect(await gone.turn('one', { idleMs: 10_000 })).toMatchObject({ ok: false, reason: 'failed', detail: 'exit null' });
    const late = recorder('claude-late', lines);
    expect(await gone.turn('two', { idleMs: 10_000 })).toMatchObject({ ok: true });
    await gone.close();
    expect(late.starts().map((x) => continuity(x.argv))).toEqual([['--session-id', gone.engineSessionId]]);
  });

  it('a resume passes --resume from the first turn; a one-off passes neither and takes one turn', async () => {
    const r = recorder('claude-resume');
    const d = claudeDriver({ ...ENGINE, claudeBin: r.bin });
    const resumed = await d.open({ ...OPEN, cwd: scratch, start: { kind: 'resume', id: SID } });
    expect(resumed.engineSessionId).toBe(SID);
    await resumed.turn('again', { idleMs: 10_000 });
    const once = await d.open({ ...OPEN, cwd: scratch, start: { kind: 'once' }, systemAppend: () => 'built at open' });
    expect(once.engineSessionId).toBeNull();
    await once.turn('only', { idleMs: 10_000 });
    await expect(once.turn('twice', { idleMs: 10_000 })).rejects.toThrow(/one turn/);
    const starts = r.starts();
    expect(starts.map((x) => continuity(x.argv))).toEqual([['--resume', SID], []]);
    expect(starts[1]?.argv[(starts[1]?.argv.indexOf('--append-system-prompt') ?? 0) + 1]).toBe('built at open');
  });

  it('an output schema is passed as --json-schema; the structured result is the turn\'s text; no review of its own (D-309)', async () => {
    const answer = { verdict: 'concerns', summary: 'One edge case.', findings: [] };
    const r = recorder('claude-schema', [], { type: 'result', subtype: 'success', is_error: false, result: 'prose', structured_output: answer });
    const schema = { type: 'object', properties: { verdict: { type: 'string' } } };
    const s = await claudeDriver({ ...ENGINE, claudeBin: r.bin }).open({ ...OPEN, cwd: scratch, start: { kind: 'once' }, outputSchema: schema });
    expect(s.review).toBeUndefined(); // a review on Claude is an ordinary turn with the prompt (runOneTurn)
    // the result line's structured_output, not its prose, is the turn's text (parseXreviewAnswer reads it)
    expect(await s.turn('review it', { idleMs: 10_000 })).toMatchObject({ ok: true, text: JSON.stringify(answer) });
    const argv = r.starts()[0]?.argv ?? [];
    expect(argv[argv.indexOf('--json-schema') + 1]).toBe(JSON.stringify(schema));
    expect(argv.indexOf('--json-schema')).toBeLessThan(argv.indexOf('--append-system-prompt'));
    const plain = recorder('claude-no-schema');
    await (await claudeDriver({ ...ENGINE, claudeBin: plain.bin }).open({ ...OPEN, cwd: scratch, start: { kind: 'once' } })).turn('x', { idleMs: 10_000 });
    expect(plain.starts()[0]?.argv).not.toContain('--json-schema');
  });

  it('open fails on a lane that is not configured, before any process starts', async () => {
    const r = recorder('claude-nolane');
    const d = claudeDriver({ ...ENGINE, credentials: { 'claude-a': { kind: 'oauth', token: A } }, lane: 'claude-b', claudeBin: r.bin });
    await expect(d.open({ ...OPEN, cwd: scratch, start: { kind: 'fresh' } })).rejects.toThrow(/lane claude-b is not configured/);
    await expect(claudeDriver({ ...ENGINE, claudeBin: r.bin }).open({ ...OPEN, cwd: scratch, start: { kind: 'resume', id: 'not-a-uuid' } }))
      .rejects.toThrow(/UUID/);
    expect(existsSync(join(scratch, 'claude-nolane.jsonl'))).toBe(false);
  });

  it('interrupt() stops the running turn and its process tree; the turn resolves as failed, not a timeout', async () => {
    const js = join(scratch, 'claude-hang.cjs');
    const pidFile = join(scratch, 'claude-hang.pid');
    writeFileSync(js, `
      const { spawn } = require('node:child_process');
      const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore' });
      require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
      setInterval(() => {}, 1 << 30);`);
    const bin = join(scratch, 'claude-hang');
    writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(js)} "$@"\n`);
    chmodSync(bin, 0o755);
    const before = liveCount();
    const s = await claudeDriver({ ...ENGINE, claudeBin: bin }).open({ ...OPEN, cwd: scratch, start: { kind: 'fresh' } });
    const run = s.turn('hang', { idleMs: 60_000 });
    const deadline = Date.now() + 10_000;
    while (!existsSync(pidFile) && Date.now() < deadline) await new Promise((res) => setTimeout(res, 20));
    const child = Number(readFileSync(pidFile, 'utf8'));
    const at = Date.now();
    s.interrupt();
    const out = await run;
    expect(out).toMatchObject({ ok: false, reason: 'failed' });
    expect(Date.now() - at).toBeLessThan(STDIO_DRAIN_MS + 1_000);
    const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
    while (alive(child) && Date.now() < at + 2_000) await new Promise((res) => setTimeout(res, 20));
    expect(alive(child)).toBe(false);
    expect(liveCount()).toBe(before);
    s.interrupt(); // idle: a no-op
    await s.close();
  });
});

describe('the fixture driver and driverFor (plan M1)', () => {
  it('answers each turn with the scripted reply, given who runs, where and the prompt; no session, no usage', async () => {
    const d = fixtureDriver({ kind: 'fixture', agentRunReply: (c) => `${c.agentId}/${c.purpose}/${c.cwd}/${c.prompt}` });
    expect(d.engine).toBe('fixture');
    const s = await d.open({ ...OPEN, cwd: '/w', start: { kind: 'fresh' }, who: { agentId: 'mission', purpose: 'mission' },
      systemAppend: () => { throw new Error('the fixture reads no charter'); } });
    const events: DriverEvent[] = [];
    expect(await s.turn('do it', { idleMs: 1000, onEvent: (e) => events.push(e) })).toMatchObject({ ok: true, text: 'mission/mission//w/do it', toolCalls: [] });
    expect(events).toEqual([{ kind: 'finished', isError: false }]);
    expect([s.engineSessionId, s.usage()]).toEqual([null, null]);
    await s.close();
    await expect(fixtureDriver({ kind: 'fixture' }).open({ ...OPEN, cwd: '/w', start: { kind: 'fresh' }, who: { agentId: 'main', purpose: 'heartbeat' } }))
      .rejects.toThrow(/claude-cli/);
    await expect(d.open({ ...OPEN, cwd: '/w', start: { kind: 'once' } })).rejects.toThrow(/claude-cli/);
  });

  it('driverFor: the engine\'s driver, on the pick\'s lane', async () => {
    expect(driverFor({ kind: 'fixture' }, 'claude-b').engine).toBe('fixture');
    const r = recorder('claude-lane');
    const d = driverFor({ ...ENGINE, claudeBin: r.bin }, 'claude-b');
    expect(d.engine).toBe('claude');
    const s = await d.open({ ...OPEN, cwd: scratch, start: { kind: 'once' } });
    await s.turn('x', { idleMs: 10_000 });
    expect(r.starts()[0]?.env['CLAUDE_CODE_OAUTH_TOKEN']).toBe(B);
  });
});
