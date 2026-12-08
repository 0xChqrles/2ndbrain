// Agent harness tests that need no database (issue #10; D-242, D-273): the launch of the claude-cli engine (full
// tools, bypassPermissions, the owner's setting sources, the sbrain MCP server, the inherited env with the metering
// path on top and inherited Anthropic credentials stripped, the session token never on argv), the stream-json reader,
// the host run against a stand-in claude (cwd = the worktree; halt kills the session's whole process tree), the Lead
// worktrees, and the child registry that halt uses.

import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { planACredentials } from '../src/core/lanes.js';
import { sessionCharter } from '../src/core/agents.js';
import { DEFAULT_SYSTEM_DIR } from '../src/runner/charters.js';
import { killAll, liveCount, register } from '../src/core/children.js';
import { sessionProcesses } from '../src/core/proctree.js';
import { startHaltWatcher } from '../src/halt/watch.js';
import { claudeArgs, leadProcess, mcpConfigJson, modelFor, runHeadless, sessionEnv, StreamState, STRIPPED_ENV } from '../src/harness/claude.js';
import { claudeDriver } from '../src/harness/claude-driver.js';
import { leadOwnerSystemAppend } from '../src/harness/prompt.js';
import { runAgentTurn } from '../src/harness/session.js';
import { buildSyntheticRepo, cloneMirror, ensureWorktree, fetchMirror, leadWorkspace, missionWorkspace, mirrorDir, pruneWorktrees,
  removeWorktree, upstreamRef } from '../src/harness/repo.js';

const TOKEN = 'S'.repeat(43);
const OAUTH = 'sk-ant-oat01-fake-test-token';
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-harness-test-')));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const ENGINE = { kind: 'claude-cli' as const, proxyUrl: 'http://127.0.0.1:8790', credentials: planACredentials(OAUTH) };

describe('claude-cli launch (D-242)', () => {
  it('argv: bypassPermissions, the owner\'s setting sources, the sbrain MCP server added, no allowlist, no token', () => {
    const args = claudeArgs({ mcpUrl: 'http://127.0.0.1:8791/mcp', mode: 'quick', systemAppend: 'charter' });
    const flag = (f: string) => args[args.indexOf(f) + 1];
    expect(args.slice(0, 4)).toEqual(['-p', '--output-format', 'stream-json', '--verbose']);
    expect(flag('--permission-mode')).toBe('bypassPermissions');
    expect(flag('--setting-sources')).toBe('user,project,local');
    for (const gone of ['--tools', '--allowedTools', '--disallowedTools', '--settings', '--strict-mcp-config', '--no-session-persistence']) {
      expect(args, gone).not.toContain(gone);
    }
    expect(flag('--model')).toBe('claude-opus-5-5');
    expect(flag('--effort')).toBe('medium'); // explicit, never the CLI's default (D-247, models.yaml route lead)
    expect(flag('--append-system-prompt')).toBe('charter');
    const mcp = JSON.parse(flag('--mcp-config') ?? '{}') as { mcpServers: Record<string, { headers: Record<string, string> }> };
    expect(Object.keys(mcp.mcpServers)).toEqual(['sbrain']);
    expect(mcp.mcpServers['sbrain']?.headers['Authorization']).toBe('Bearer ${SBRAIN_SESSION_TOKEN}');
    expect(args.join(' ')).not.toContain(TOKEN);
    expect(mcpConfigJson('http://x/mcp')).not.toMatch(/[A-Za-z0-9_-]{43}/);

    const thorough = claudeArgs({ mcpUrl: 'http://x/mcp', mode: 'thorough', systemAppend: '' });
    expect(thorough[thorough.indexOf('--model') + 1]).toBe('claude-fable-5-2');
    expect(thorough[thorough.indexOf('--effort') + 1]).toBe('high');
    expect(modelFor('quick')).toEqual({ model: 'claude-opus-5-5', effort: 'medium' });
    expect(modelFor('thorough')).toEqual({ model: 'claude-fable-5-2', effort: 'high' });
    // a pick's ladder rung over the mode's route (a mission's pin, D-305)
    const picked = claudeArgs({ mcpUrl: 'http://x/mcp', mode: 'quick', model: { model: 'claude-fable-5-2', effort: 'xhigh' }, systemAppend: '' });
    expect([picked[picked.indexOf('--model') + 1], picked[picked.indexOf('--effort') + 1]]).toEqual(['claude-fable-5-2', 'xhigh']);
  });

  it('headless continuity: --session-id for a new session, --resume for an existing one (§5.5)', () => {
    const id = '0190e7a0-0000-7000-8000-000000000001';
    const fresh = claudeArgs({ mcpUrl: 'x', mode: 'quick', systemAppend: '', session: { id } });
    expect(fresh[fresh.indexOf('--session-id') + 1]).toBe(id);
    const resumed = claudeArgs({ mcpUrl: 'x', mode: 'quick', systemAppend: '', session: { id, resume: true } });
    expect(resumed[resumed.indexOf('--resume') + 1]).toBe(id);
    expect(resumed).not.toContain('--session-id');
    expect(() => claudeArgs({ mcpUrl: 'x', mode: 'quick', systemAppend: '', session: { id: 'nope' } })).toThrow(/UUID/);
  });

  it('env: the parent\'s and the lane\'s, inherited Anthropic credentials stripped, the metering path on top', () => {
    const parentEnv = { PATH: '/usr/bin', HOME: '/home/o', SBRAIN_CRED_DB_URL: 'postgres://sbrain:pw@h/db', TELEGRAM_BOT_TOKEN: 'b',
      ANTHROPIC_API_KEY: 'sk-ant-api-should-go', ANTHROPIC_AUTH_TOKEN: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'parent-token',
      ANTHROPIC_BASE_URL: 'https://api.anthropic.com', SBRAIN_SESSION_TOKEN: 'parent-session', CLAUDECODE: '1', GH_TOKEN: 'gh' };
    const env = sessionEnv({ parentEnv, laneEnv: { CLAUDE_CONFIG_DIR: '/lanes/a' }, proxyUrl: 'http://127.0.0.1:8790',
      auth: { kind: 'oauth', token: OAUTH }, sessionToken: TOKEN });
    expect(env['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(env['ANTHROPIC_AUTH_TOKEN']).toBeUndefined();
    expect(env['CLAUDECODE']).toBeUndefined();
    expect(env['CLAUDE_CODE_OAUTH_TOKEN']).toBe(OAUTH);
    expect(env['ANTHROPIC_BASE_URL']).toBe('http://127.0.0.1:8790');
    expect(env['ANTHROPIC_CUSTOM_HEADERS']).toBe(`x-sbrain-session: ${TOKEN}`);
    expect(env['SBRAIN_SESSION_TOKEN']).toBe(TOKEN);
    expect(env['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC']).toBe('1');
    expect(env['CLAUDE_CONFIG_DIR']).toBe('/lanes/a');
    // Everything else is the parent's: agents may use sbrain's config and the owner's tools (D-241).
    expect(env).toMatchObject({ PATH: '/usr/bin', HOME: '/home/o', SBRAIN_CRED_DB_URL: 'postgres://sbrain:pw@h/db', GH_TOKEN: 'gh', SHELL: '/bin/bash' });
    for (const k of ['ENABLE_TOOL_SEARCH', 'ENABLE_CLAUDEAI_MCP_SERVERS', 'DISABLE_AUTO_COMPACT']) expect(env[k], k).toBeUndefined();
    expect(env['CLAUDE_CODE_DISABLE_AUTO_MEMORY']).toBe('1'); // knowledge/ is the only memory (D-337)
    expect(STRIPPED_ENV).toContain('ANTHROPIC_API_KEY');
  });

  it('leadProcess: the host binary in the worktree; the config dir is CLAUDE_CONFIG_DIR, else ~/.claude', () => {
    const lp = leadProcess({ ...ENGINE, claudeBin: '/opt/sbrain/claude/bin/claude' }, { mcpUrl: 'http://127.0.0.1:8791/mcp', mode: 'quick',
      systemAppend: 's', sessionToken: TOKEN, cwd: '/data/worktrees/lead/runtime', parentEnv: { HOME: '/home/o', PATH: '/bin' } });
    expect(lp.command).toBe('/opt/sbrain/claude/bin/claude');
    expect(lp.cwd).toBe('/data/worktrees/lead/runtime');
    expect(lp.configDir).toBe('/home/o/.claude');
    expect(lp.argv.join(' ')).not.toContain(TOKEN);
    expect(leadProcess(ENGINE, { mcpUrl: 'x', mode: 'quick', systemAppend: 's', sessionToken: TOKEN, cwd: '/w',
      parentEnv: { HOME: '/home/o', CLAUDE_CONFIG_DIR: '/cfg' } }).configDir).toBe('/cfg');
    expect(leadProcess(ENGINE, { mcpUrl: 'x', mode: 'quick', systemAppend: 's', sessionToken: TOKEN, cwd: '/w' }).command).toBe('claude');
  });
});

const init = (tools = ['Bash', 'Edit', 'Read', 'mcp__sbrain__memory_propose'], servers = [{ name: 'sbrain', status: 'connected' }]) =>
  JSON.stringify({ type: 'system', subtype: 'init', tools, mcp_servers: servers, model: 'claude-opus-5-5', permissionMode: 'bypassPermissions',
    apiKeySource: 'none', claude_code_version: '2.1.332' });
const assistant = (id: string, blocks: unknown[]) => JSON.stringify({ type: 'assistant', message: { id, model: 'claude-sonnet-5-5', content: blocks,
  usage: { input_tokens: 3, output_tokens: 50, cache_read_input_tokens: 12000, cache_creation_input_tokens: 900 } } });
const toolResult = (id: string, payload: unknown) => JSON.stringify({ type: 'user', message: { content: [
  { type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: JSON.stringify(payload) }] }] } });
const STREAM = [
  init(),
  assistant('msg_1', [{ type: 'tool_use', id: 'tu_1', name: 'Grep', input: {} }]),
  toolResult('tu_1', 'grep output'),
  assistant('msg_2', [{ type: 'text', text: 'ok' }]),
  assistant('msg_2', [{ type: 'tool_use', id: 'tu_2', name: 'mcp__sbrain__memory_propose', input: {} }]),
  toolResult('tu_2', { ok: false, error: 'schema' }),
  assistant('msg_3', [{ type: 'tool_use', id: 'tu_3', name: 'mcp__sbrain__memory_propose', input: {} }]),
  toolResult('tu_3', { ok: true, message_id: '0190e7a0-0000-7000-8000-000000000001', late: false }),
  JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 4, duration_ms: 31000, duration_api_ms: 29000,
    total_cost_usd: 0.12, usage: { input_tokens: 9 } }),
].join('\n');

describe('stream-json reader', () => {
  it('collects tool calls, per-response usage once and the result, across split chunks', () => {
    const s = new StreamState();
    for (let i = 0; i < STREAM.length; i += 11) s.feed(STREAM.slice(i, i + 11));
    s.feed('\n');
    expect(s.toolCalls).toEqual(['Grep', 'mcp__sbrain__memory_propose', 'mcp__sbrain__memory_propose']);
    expect(s.turns).toHaveLength(3);
    expect(s.result).toMatchObject({ subtype: 'success', numTurns: 4, totalCostUsd: 0.12 });
    expect(s.inits[0]?.permissionMode).toBe('bypassPermissions');
  });

  it('a --json-schema run: the structured object is the result text (D-309); without one the result string stays', () => {
    const s = new StreamState();
    s.feed(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Here it is.', structured_output: { verdict: 'ok', n: 1 } })}\n`);
    expect(JSON.parse(s.resultText ?? '')).toEqual({ verdict: 'ok', n: 1 });
    const plain = new StreamState();
    plain.feed(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Here it is.', structured_output: null })}\n`);
    expect(plain.resultText).toBe('Here it is.');
  });
});

/** A stand-in `claude`: an sh wrapper around a node script, so the engine's claudeBin can be any file. */
function standIn(name: string, script: string): string {
  const js = join(scratch, `${name}.cjs`);
  writeFileSync(js, script);
  const bin = join(scratch, name);
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(js)} "$@"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

describe('claude-cli engine on the host, against a stand-in claude', () => {
  it('runs in the worktree with the inherited env and the metering path, parses the stream, no secret on argv', async () => {
    const out = join(scratch, 'seen.json');
    const streamFile = join(scratch, 'stream.jsonl');
    writeFileSync(streamFile, `${STREAM}\n`);
    const bin = standIn('claude-ok', `
      const fs = require('node:fs');
      let input = '';
      process.stdin.on('data', (c) => { input += c; });
      process.stdin.on('end', () => {
        fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: process.env, input }));
        process.stdout.write(fs.readFileSync(${JSON.stringify(streamFile)}, 'utf8'));
      });`);
    const cwd = join(scratch, 'wt');
    mkdirSync(cwd, { recursive: true });
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-api-must-not-leak';
    try {
      const systemAppend = leadOwnerSystemAppend({ agentId: 'pl:runtime', charter: sessionCharter('pl:runtime', DEFAULT_SYSTEM_DIR),
        branch: 'lead/runtime' });
      const r = await runHeadless(leadProcess({ ...ENGINE, claudeBin: bin }, { mcpUrl: 'http://127.0.0.1:8791/mcp', mode: 'quick', systemAppend,
        sessionToken: TOKEN, cwd }), { prompt: 'q?', idleMs: 10_000, secrets: [TOKEN] });
      expect(r.exitCode).toBe(0);
      expect(r.state.toolCalls).toEqual(['Grep', 'mcp__sbrain__memory_propose', 'mcp__sbrain__memory_propose']);
      expect(r.state.inits).toHaveLength(1);
    } finally {
      delete process.env['ANTHROPIC_API_KEY'];
    }
    const seen = JSON.parse(readFileSync(out, 'utf8')) as { argv: string[]; cwd: string; env: Record<string, string>; input: string };
    expect(seen.cwd).toBe(cwd);
    expect(seen.argv).toContain('bypassPermissions');
    expect(seen.argv.join(' ')).not.toContain(TOKEN);
    expect(seen.argv.join(' ')).not.toContain(OAUTH);
    const system = seen.argv[seen.argv.indexOf('--append-system-prompt') + 1] ?? '';
    expect(system).toContain('your own git worktree of the repository (branch lead/runtime)');
    expect(system).toContain('action_submit');
    expect(system).toMatch(/^# Project Lead: runtime\n[\s\S]*## This session \(pl:runtime\)/);
    expect(system).not.toContain('without asking the owner first');
    expect(seen.input).toBe('q?');
    expect(seen.env['ANTHROPIC_BASE_URL']).toBe('http://127.0.0.1:8790');
    expect(seen.env['ANTHROPIC_CUSTOM_HEADERS']).toBe(`x-sbrain-session: ${TOKEN}`);
    expect(seen.env['CLAUDE_CODE_OAUTH_TOKEN']).toBe(OAUTH);
    expect(seen.env['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(seen.env['PATH']).toBe(process.env['PATH']);
  });

  it('auto-memory is off: a session in knowledge/ leaves no memory directory under the config dir (D-337)', async () => {
    // A stand-in that does what Claude Code's auto-memory does unless the variable is set: it writes
    // <config dir>/projects/<cwd with every non-alphanumeric character as ->/memory/MEMORY.md.
    const bin = standIn('claude-automemory', `
      const fs = require('node:fs');
      const path = require('node:path');
      process.stdin.resume();
      process.stdin.on('end', () => {
        if (process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY !== '1') {
          const dir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'), 'memory');
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'MEMORY.md'), 'learned');
        }
        process.stdout.write(${JSON.stringify(`${STREAM}
`)});
      });`);
    const cwd = join(scratch, 'automemory', 'knowledge');
    const configDir = join(scratch, 'automemory', 'config');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    const memoryDirs = (): string[] => existsSync(join(configDir, 'projects'))
      ? readdirSync(join(configDir, 'projects')).filter((d) => existsSync(join(configDir, 'projects', d, 'memory'))) : [];
    const lp = leadProcess({ ...ENGINE, claudeBin: bin }, { mcpUrl: 'http://127.0.0.1:8791/mcp', mode: 'quick', systemAppend: 's',
      sessionToken: TOKEN, cwd, parentEnv: { ...process.env, CLAUDE_CONFIG_DIR: configDir } });
    expect(lp.configDir).toBe(configDir);
    expect((await runHeadless(lp, { prompt: 'q?', idleMs: 10_000, secrets: [TOKEN] })).exitCode).toBe(0);
    expect(memoryDirs()).toEqual([]);
    // The stand-in does write one when the variable is missing, so the check above can fail.
    const { CLAUDE_CODE_DISABLE_AUTO_MEMORY: _off, ...on } = lp.env;
    expect((await runHeadless({ ...lp, env: on }, { prompt: 'q?', idleMs: 10_000, secrets: [TOKEN] })).exitCode).toBe(0);
    expect(memoryDirs()).toHaveLength(1);
  });

  it('halt kills the session\'s whole process tree within 1 s, without the DB: children, a detached grandchild, an orphan in the group', async () => {
    // Every process of the session holds a TCP connection to this server; a closed connection is a dead process.
    const sockets: { socket: Socket; closedAt: number | null }[] = [];
    const server = createServer((socket) => {
      const entry = { socket, closedAt: null as number | null };
      sockets.push(entry);
      socket.on('error', () => {});
      socket.on('close', () => { entry.closedAt = Date.now(); });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const hold = `const s = require('node:net').connect(${port}, '127.0.0.1'); s.on('error', () => {}); setInterval(() => {}, 1 << 30);`;
    const bin = standIn('claude-tree', `
      const { spawn } = require('node:child_process');
      const node = process.execPath;
      spawn(node, ['-e', ${JSON.stringify(hold)}], { stdio: 'ignore' });                                  // a tool child
      spawn(node, ['-e', ${JSON.stringify(hold)}], { stdio: 'ignore', detached: true }).unref();          // its own group
      // an intermediate that exits at once: its child is reparented, but keeps the session's group
      spawn(node, ['-e', "require('node:child_process').spawn(process.execPath, ['-e', " + JSON.stringify(${JSON.stringify(hold)}) + "], { stdio: 'ignore' }).unref()"], { stdio: 'ignore' });
      ${hold}`);
    const sentinel = join(scratch, 'halt', 'HALT');
    mkdirSync(join(scratch, 'halt'), { recursive: true });
    const watcher = startHaltWatcher({ sentinel });
    try {
      const run = runHeadless(leadProcess({ ...ENGINE, claudeBin: bin }, { mcpUrl: 'http://127.0.0.1:1/mcp', mode: 'quick',
        systemAppend: 'charter', sessionToken: TOKEN, cwd: scratch }), { prompt: 'q?', idleMs: 60_000, secrets: [TOKEN] });
      const deadline = Date.now() + 15_000;
      while (sockets.length < 4 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      expect(sockets).toHaveLength(4);
      const at = Date.now();
      writeFileSync(sentinel, '{"by":"test"}\n');
      const r = await run;
      expect(r.exitCode).not.toBe(0);
      expect(r.timedOut).toBe(false);
      while (sockets.some((x) => x.closedAt === null) && Date.now() < at + 3_000) await new Promise((res) => setTimeout(res, 20));
      const times = sockets.map((x) => (x.closedAt ?? Infinity) - at);
      expect(Math.max(...times), `close times ${times.join(',')}`).toBeLessThan(1_000);
    } finally {
      watcher.stop();
      rmSync(sentinel, { force: true });
      for (const x of sockets) x.socket.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('sessionProcesses: descendants at any depth, plus the group\'s reparented members', () => {
    const procs = [{ pid: 10, ppid: 1, pgid: 10, uid: 5 }, { pid: 11, ppid: 10, pgid: 10, uid: 5 }, { pid: 12, ppid: 11, pgid: 12, uid: 0 },
      { pid: 13, ppid: 1, pgid: 10, uid: 5 }, { pid: 14, ppid: 1, pgid: 14, uid: 5 }];
    expect(sessionProcesses(10, true, procs).map((p) => p.pid).sort()).toEqual([11, 12, 13]);
    expect(sessionProcesses(10, false, procs).map((p) => p.pid).sort()).toEqual([11, 12]);
  });
});

describe('agent session turns: resume, and the fresh fallback (harness/session.ts, D-278)', () => {
  /** A stand-in whose `--resume` fails (after a tool call when `acted`); a fresh session answers. Logs each start. */
  const turnStandIn = (name: string, acted: boolean): { bin: string; starts: () => string[] } => {
    const log = join(scratch, `${name}.log`);
    const toolUse = JSON.stringify({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } });
    const bin = standIn(name, `
      const fs = require('node:fs');
      const resume = process.argv.includes('--resume');
      fs.appendFileSync(${JSON.stringify(log)}, (resume ? 'resume' : 'fresh') + '\\n');
      process.stdin.resume();
      process.stdin.on('end', () => {
        if (resume) {
          if (${acted}) process.stdout.write(${JSON.stringify(toolUse)} + '\\n');
          process.stderr.write('No conversation found with session ID: 0190e7a0-0000-7000-8000-000000000009\\n');
          process.exit(1);
        }
        process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'fresh answer' }) + '\\n');
      });`);
    return { bin, starts: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []) };
  };
  const turn = (bin: string, extra: { halted?: () => boolean } = {}) => runAgentTurn(claudeDriver({ ...ENGINE, claudeBin: bin }), {
    sessionToken: TOKEN, mcpUrl: 'http://127.0.0.1:8791/mcp', cwd: scratch, systemAppend: 'x', mode: 'quick', idleMs: 10_000,
    engineSessionId: '0190e7a0-0000-7000-8000-000000000009', prompts: { resume: 'new message', fresh: 'whole conversation' }, ...extra });

  it('a resume that failed before doing anything (a lost transcript) falls back to a fresh, seeded session', async () => {
    const s = turnStandIn('claude-lost', false);
    const r = await turn(s.bin);
    expect(r).toMatchObject({ ok: true, text: 'fresh answer', resumed: false });
    expect(r.engineSessionId).not.toBe('0190e7a0-0000-7000-8000-000000000009');
    expect(s.starts()).toEqual(['resume', 'fresh']);
  });

  it('no fallback after a tool call (its effects would repeat) or while halted (no process starts after a halt)', async () => {
    const acted = turnStandIn('claude-acted', true);
    expect(await turn(acted.bin)).toMatchObject({ ok: false, reason: 'failed', toolCalls: ['Bash'], resumed: true });
    expect(acted.starts()).toEqual(['resume']);
    const halted = turnStandIn('claude-halted', false);
    expect(await turn(halted.bin, { halted: () => true })).toMatchObject({ ok: false, reason: 'failed', resumed: true });
    expect(halted.starts()).toEqual(['resume']);
  });
});

const gitIn = (dir: string, ...a: string[]): string => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
  '-c', 'commit.gpgsign=false', ...a]).toString().trim();

describe('Lead worktrees (D-273)', () => {
  const fixture = new URL('../../fixtures/synthetic/repos/runtime-synth/', import.meta.url).pathname;

  it('the runtime-synth fixture builds to the same commit every time', async () => {
    const target = mirrorDir(join(scratch, 'mirrors'), 'test-org/runtime-synth');
    expect(target).toBe(join(scratch, 'mirrors', 'test-org', 'runtime-synth'));
    expect(() => mirrorDir(scratch, '../etc')).toThrow(/invalid repo/);
    expect(() => mirrorDir(scratch, 'a/..')).toThrow(/invalid repo/);
    const a = await buildSyntheticRepo(fixture, target);
    const b = await buildSyntheticRepo(fixture, target);
    expect(a.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(b.commit).toBe(a.commit);
    const tracked = execFileSync('git', ['-C', target, 'ls-files']).toString().split('\n');
    expect(tracked).toEqual(expect.arrayContaining(['README.md', 'scheduler/strategy.ts', 'docs/adr/ADR-002-pluggable-scheduling-strategies.md']));
    expect(tracked).not.toContain('_dotenv');
  });

  it('workspaces: lead/<project> and mission/<id>, validated', () => {
    expect(leadWorkspace('/d/worktrees', 'pl:runtime')).toEqual({ dir: '/d/worktrees/lead/runtime', branch: 'lead/runtime' });
    expect(leadWorkspace('/d/worktrees', 'lead:pro')).toEqual({ dir: '/d/worktrees/lead/pro', branch: 'lead/pro' });
    expect(missionWorkspace('/d/worktrees', 'm-42')).toEqual({ dir: '/d/worktrees/mission/m-42', branch: 'mission/m-42' });
    expect(() => leadWorkspace('/d', 'pl:../x')).toThrow(/invalid/);
    expect(() => leadWorkspace('/d', 'cos')).toThrow(/invalid/);
    expect(() => missionWorkspace('/d', '../x')).toThrow(/invalid/);
  });

  it('a synthetic base: created writable on a new branch, kept with its uncommitted work, moved aside (never deleted) when the base is rebuilt', async () => {
    const base = mirrorDir(join(scratch, 'wt-mirrors'), 'test-org/runtime-synth');
    const built = await buildSyntheticRepo(fixture, base);
    const ws = leadWorkspace(join(scratch, 'worktrees'), 'pl:runtime');
    const first = await ensureWorktree({ base, ...ws });
    expect(first).toEqual({ dir: ws.dir, branch: 'lead/runtime', commit: built.commit, status: 'created' });
    expect(existsSync(join(ws.dir, '.git'))).toBe(true);
    expect(gitIn(ws.dir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('lead/runtime');
    writeFileSync(join(ws.dir, 'NOTES.md'), 'work in progress\n'); // writable, and uncommitted
    const [again, concurrent] = await Promise.all([ensureWorktree({ base, ...ws }), ensureWorktree({ base, ...ws })]);
    expect(again.status).toBe('kept');
    expect(concurrent.status).toBe('kept');
    expect(readFileSync(join(ws.dir, 'NOTES.md'), 'utf8')).toBe('work in progress\n');
    expect(await pruneWorktrees(join(scratch, 'wt-mirrors'))).toBe(1);
    expect(existsSync(join(ws.dir, 'NOTES.md'))).toBe(true); // prune never touches a live worktree

    await buildSyntheticRepo(fixture, base); // the base is rebuilt: the old worktree's link is dead
    const re = await ensureWorktree({ base, ...ws });
    expect(re.status).toBe('recreated');
    const aside = readdirSync(join(scratch, 'worktrees', 'lead')).filter((n) => n.startsWith('runtime.orphaned-'));
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(scratch, 'worktrees', 'lead', aside[0] ?? '', 'NOTES.md'), 'utf8')).toBe('work in progress\n');
    expect(existsSync(join(ws.dir, 'NOTES.md'))).toBe(false);
  });

  it('a real base: fast-forwarded when it can be, never when the Lead committed; fetch --prune keeps the Lead\'s branch; a v1.1 mirror is converted', async () => {
    const up = join(scratch, 'upstream');
    mkdirSync(up, { recursive: true });
    gitIn(up, 'init', '-q', '-b', 'main');
    const commit = (file: string): string => {
      writeFileSync(join(up, file), `${file}\n`);
      gitIn(up, 'add', '-A');
      gitIn(up, 'commit', '-q', '-m', file);
      return gitIn(up, 'rev-parse', 'HEAD');
    };
    commit('README.md');
    // A v1.1 base: `git clone --mirror` (refs/* into refs/*, pruned).
    const base = join(scratch, 'real-mirrors', 'o', 'r');
    mkdirSync(join(base, '..'), { recursive: true });
    execFileSync('git', ['clone', '--mirror', '--quiet', up, base]);
    expect((await cloneMirror(up, base)).status).toBe('fetched');
    expect(execFileSync('git', ['-C', base, 'config', '--get-all', 'remote.origin.fetch']).toString().trim()).toBe('+refs/heads/*:refs/remotes/origin/*');
    expect(() => execFileSync('git', ['-C', base, 'config', '--get', 'remote.origin.mirror'], { stdio: 'ignore' })).toThrow();
    expect(await upstreamRef(base)).toBe('refs/remotes/origin/main');

    const ws = leadWorkspace(join(scratch, 'real-worktrees'), 'pl:r');
    const wt = await ensureWorktree({ base, ...ws });
    expect(wt.commit).toBe(gitIn(up, 'rev-parse', 'HEAD'));
    const later = commit('LATER.md');
    expect(await fetchMirror(base)).toEqual({ status: 'fetched' });
    expect((await ensureWorktree({ base, ...ws })).commit).toBe(later); // a fast-forward
    expect(existsSync(join(ws.dir, 'LATER.md'))).toBe(true);

    writeFileSync(join(ws.dir, 'LEAD.md'), 'the Lead\'s own work\n');
    gitIn(ws.dir, 'add', '-A');
    gitIn(ws.dir, 'commit', '-q', '-m', 'lead work');
    const mine = gitIn(ws.dir, 'rev-parse', 'HEAD');
    commit('EVEN-LATER.md');
    expect(await fetchMirror(base)).toEqual({ status: 'fetched' }); // pruning never touches refs/heads/lead/*
    expect(gitIn(base, 'rev-parse', 'refs/heads/lead/r')).toBe(mine);
    expect((await ensureWorktree({ base, ...ws })).commit).toBe(mine); // diverged: left alone

    // A mission's per-run worktree comes and goes; the Lead's stays.
    const m = missionWorkspace(join(scratch, 'real-worktrees'), 'm-1');
    expect((await ensureWorktree({ base, ...m })).status).toBe('created');
    await removeWorktree(base, m.dir);
    expect(existsSync(m.dir)).toBe(false);
    expect(existsSync(join(ws.dir, 'LEAD.md'))).toBe(true);
  });
});

describe('child registry (halt)', () => {
  it('killAll kills every registered child', async () => {
    const before = liveCount();
    const child = spawn('sleep', ['30']);
    register(child);
    expect(liveCount()).toBe(before + 1);
    const exited = new Promise<string | null>((r) => child.once('exit', (_c, sig) => r(sig)));
    expect(killAll()).toBeGreaterThanOrEqual(1);
    expect(await exited).toBe('SIGKILL');
    expect(liveCount()).toBe(0);
  });
});
