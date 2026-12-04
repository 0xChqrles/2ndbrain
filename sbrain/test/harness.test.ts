// Lead harness tests that need neither a database nor Docker (issue #10): the launch contract of the claude-cli
// engine (D-73, D-99: exact tools, explicit env, the session token never on argv), the stream-json reader and its
// contract check, the read-only checkout (R5), and the child registry that halt uses.

import { spawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { killAll, liveCount, register } from '../src/core/children.js';
import { MCP_TOOLS } from '../src/gate/mcp.js';
import {
  claudeArgs, claudeEnv, dockerArgs, expectedTools, LEAD_MCP_TOOLS, mcpConfigJson, modelFor, SECRET_ENV, StreamState, viaHost,
} from '../src/harness/claude.js';
import { runLead } from '../src/harness/lead.js';
import { buildSyntheticRepo, isExcluded, mirrorDir, prepareRepo } from '../src/harness/repo.js';

const TOKEN = 'S'.repeat(43);
const OAUTH = 'sk-ant-oat01-fake-test-token';
const scratch = mkdtempSync(join(tmpdir(), 'sbrain-harness-test-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe('claude-cli launch contract', () => {
  it('the harness and the gate agree on the MCP tool names', () => {
    // A consult callee holds every gate tool except memory_propose (it proposes claims in its reply, D-170) and
    // action_submit (D-258: the gate lists it to every session; the harness hands it to a Lead with the full tool set,
    // a later commit of ROADMAP §16 step 2).
    expect([...LEAD_MCP_TOOLS].sort()).toEqual(MCP_TOOLS.filter((t) => t !== 'memory_propose' && t !== 'action_submit').sort());
    expect(expectedTools()).toEqual(['Glob', 'Grep', 'Read', 'mcp__sbrain__consult_reply', 'mcp__sbrain__memory_get', 'mcp__sbrain__memory_search']);
  });

  it('argv: exact tools, dontAsk, no setting sources, strict MCP config, and no token', () => {
    const args = claudeArgs({ mcpUrl: 'http://127.0.0.1:8791/mcp', mode: 'quick', systemAppend: 'charter' });
    const flag = (f: string) => args[args.indexOf(f) + 1];
    expect(flag('--tools')).toBe('Read,Grep,Glob');
    expect(flag('--allowedTools')?.split(',').sort()).toEqual(expectedTools());
    expect(flag('--disallowedTools')).toContain('Bash');
    expect(flag('--permission-mode')).toBe('dontAsk');
    expect(flag('--setting-sources')).toBe('');
    expect(args).toContain('--strict-mcp-config');
    expect(args).toContain('--no-session-persistence');
    expect(flag('--model')).toBe('claude-opus-5-5');
    expect(args).not.toContain('--effort');
    const mcp = JSON.parse(flag('--mcp-config') ?? '{}') as { mcpServers: Record<string, { headers: Record<string, string> }> };
    expect(Object.keys(mcp.mcpServers)).toEqual(['sbrain']);
    expect(mcp.mcpServers['sbrain']?.headers['Authorization']).toBe('Bearer ${SBRAIN_SESSION_TOKEN}');
    expect(args.join(' ')).not.toContain(TOKEN);
    expect(mcpConfigJson('http://x/mcp')).not.toMatch(/[A-Za-z0-9_-]{43}/);

    const thorough = claudeArgs({ mcpUrl: 'http://x/mcp', mode: 'thorough', systemAppend: '' });
    expect(thorough[thorough.indexOf('--model') + 1]).toBe('claude-fable-5-2');
    expect(thorough[thorough.indexOf('--effort') + 1]).toBe('high');
    expect(modelFor('quick')).toEqual({ model: 'claude-opus-5-5', effort: null });
  });

  it('env: an explicit base with only the four things the child may hold', () => {
    const env = claudeEnv({ proxyUrl: 'http://127.0.0.1:8790', oauthToken: OAUTH, sessionToken: TOKEN, home: '/session' });
    expect(env['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC']).toBe('1');
    expect(env['ENABLE_TOOL_SEARCH']).toBe('false');
    expect(env['ANTHROPIC_CUSTOM_HEADERS']).toBe(`x-sbrain-session: ${TOKEN}`);
    expect(env['ANTHROPIC_BASE_URL']).toBe('http://127.0.0.1:8790');
    expect(env['CLAUDE_CODE_OAUTH_TOKEN']).toBe(OAUTH);
    expect(env['ANTHROPIC_API_KEY']).toBeUndefined();
    // Every value that is a credential or an address is one of the four the child is meant to have.
    const secretish = Object.entries(env).filter(([k]) => /TOKEN|KEY|SECRET|PASSWORD|DATABASE|URL|HEADERS/.test(k)).map(([k]) => k).sort();
    expect(secretish).toEqual(['ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS', 'CLAUDE_CODE_OAUTH_TOKEN', 'SBRAIN_SESSION_TOKEN']);
  });

  it('docker argv passes env by name only and mounts the repo read-only', () => {
    const env = claudeEnv({ proxyUrl: 'http://h:1', oauthToken: OAUTH, sessionToken: TOKEN, home: '/session' });
    const args = dockerArgs({ name: 'sbrain-lead-x', iso: { kind: 'docker', image: 'sbrain-agent:dev' }, repoDir: '/tmp/r/repo',
      env, cmd: ['-p'] });
    const joined = args.join(' ');
    expect(joined).not.toContain(TOKEN);
    expect(joined).not.toContain(OAUTH);
    const byName = args.flatMap((a, i) => (args[i - 1] === '-e' && /^[A-Z_]+$/.test(a) ? [a] : []));
    expect(byName.sort()).toEqual([...SECRET_ENV].sort());
    expect(args).toContain('-e');
    expect(args).toContain('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1');
    expect(args).toContain('type=bind,source=/tmp/r/repo,target=/repo,readonly');
    expect(args).toEqual(expect.arrayContaining(['--read-only', '--cap-drop', 'ALL', '--rm']));
    expect(args.slice(args.indexOf('sbrain-agent:dev'))).toEqual(['sbrain-agent:dev', 'claude', '-p']);
  });

  it('the contract-test seam stays unused: no production source but its definition names it (D-249)', async () => {
    const { listSourceFiles, rel } = await import('./support/imports.js');
    const src = fileURLToPath(new URL('../src/', import.meta.url));
    const users = listSourceFiles(src).filter((f) => readFileSync(f, 'utf8').includes('contractTestSeam'));
    expect(rel(src, users)).toEqual([join('harness', 'claude.ts')]);
  });

  it('rewrites loopback URLs for the container', () => {
    expect(viaHost('http://127.0.0.1:8790', 'host.docker.internal')).toBe('http://host.docker.internal:8790');
    expect(viaHost('http://localhost:8791/mcp', 'host.docker.internal')).toBe('http://host.docker.internal:8791/mcp');
    expect(viaHost('http://10.0.0.2:8791/mcp', 'host.docker.internal')).toBe('http://10.0.0.2:8791/mcp');
  });
});

const init = (tools = expectedTools(), servers = [{ name: 'sbrain', status: 'connected' }]) =>
  JSON.stringify({ type: 'system', subtype: 'init', tools, mcp_servers: servers, model: 'claude-sonnet-5-5', permissionMode: 'dontAsk',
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
  assistant('msg_2', [{ type: 'tool_use', id: 'tu_2', name: 'mcp__sbrain__consult_reply', input: {} }]),
  toolResult('tu_2', { ok: false, error: 'schema' }),
  assistant('msg_3', [{ type: 'tool_use', id: 'tu_3', name: 'mcp__sbrain__consult_reply', input: {} }]),
  toolResult('tu_3', { ok: true, message_id: '0190e7a0-0000-7000-8000-000000000001', late: false }),
  JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 4, duration_ms: 31000, duration_api_ms: 29000,
    total_cost_usd: 0.12, usage: { input_tokens: 9 } }),
].join('\n');

describe('stream-json reader', () => {
  it('collects tool calls, per-response usage once, the reply id and the result, across split chunks', () => {
    const s = new StreamState();
    for (let i = 0; i < STREAM.length; i += 11) s.feed(STREAM.slice(i, i + 11));
    s.feed('\n');
    expect(s.toolCalls).toEqual(['Grep', 'mcp__sbrain__consult_reply', 'mcp__sbrain__consult_reply']);
    expect(s.turns).toHaveLength(3);
    expect(s.replyErrors).toEqual(['schema']);
    expect(s.replyMessageId).toBe('0190e7a0-0000-7000-8000-000000000001');
    expect(s.result).toMatchObject({ subtype: 'success', numTurns: 4, totalCostUsd: 0.12 });
    expect(s.contractViolation()).toBeNull();
  });

  it('flags any init with an extra tool or another MCP server (checked on every init)', () => {
    const extra = new StreamState();
    extra.feed(`${init()}\n${init([...expectedTools(), 'Bash'])}\n`);
    expect(extra.contractViolation()).toMatch(/^tools: .*Bash/);
    const servers = new StreamState();
    servers.feed(`${init(expectedTools(), [{ name: 'sbrain', status: 'connected' }, { name: 'evil', status: 'connected' }])}\n`);
    expect(servers.contractViolation()).toMatch(/^mcp_servers/);
  });
});

describe('claude-cli engine, docker path, against a stand-in docker binary', () => {
  it('runs, parses the stream, and never puts a secret on the docker argv', async () => {
    const bin = join(scratch, 'bin');
    mkdirSync(bin, { recursive: true });
    const argvFile = join(scratch, 'argv.txt');
    const envFile = join(scratch, 'env.txt');
    const streamFile = join(scratch, 'stream.jsonl');
    writeFileSync(streamFile, `${STREAM}\n`);
    const fake = join(bin, 'docker');
    writeFileSync(fake, `#!/bin/sh\n[ "$1" = kill ] && exit 0\nprintf '%s\\n' "$@" > ${argvFile}\nenv > ${envFile}\ncat > /dev/null\ncat ${streamFile}\n`);
    chmodSync(fake, 0o755);
    const r = await runLead({ agentId: 'pl:runtime', sessionToken: TOKEN, mcpUrl: 'http://127.0.0.1:8791/mcp', repoDir: '/tmp/x',
      question: 'q?', timeoutMs: 10_000,
      engine: { kind: 'claude-cli', proxyUrl: 'http://127.0.0.1:8790', oauthToken: OAUTH, isolation: { kind: 'docker', image: 'img', docker: fake } } });
    expect(r.status).toBe('replied');
    expect(r.replyMessageId).toBe('0190e7a0-0000-7000-8000-000000000001');
    expect(r.inits).toHaveLength(1);
    const argv = readFileSync(argvFile, 'utf8');
    expect(argv).not.toContain(TOKEN);
    expect(argv).not.toContain(OAUTH);
    expect(argv).toContain('http://host.docker.internal:8791/mcp');
    expect(argv).toContain('ANTHROPIC_BASE_URL=http://host.docker.internal:8790');
    // The docker client's env: what it needs to reach the daemon, plus the three secrets it forwards by name.
    const env = readFileSync(envFile, 'utf8');
    expect(env).toContain(`SBRAIN_SESSION_TOKEN=${TOKEN}`);
    expect(env).toContain(`CLAUDE_CODE_OAUTH_TOKEN=${OAUTH}`);
    const names = env.split('\n').map((l) => l.split('=')[0] ?? '').filter((n) => /^[A-Z_][A-Z0-9_]*$/.test(n));
    const unexpected = names.filter((n) => !['PATH', 'HOME', 'PWD', 'SHLVL', 'OLDPWD', '_', ...SECRET_ENV].includes(n) && !n.startsWith('DOCKER_'));
    expect(unexpected).toEqual([]);
  });

  it('kills a child that breaks the tool contract', async () => {
    const fake = join(scratch, 'bin', 'docker-bad');
    writeFileSync(fake, `#!/bin/sh\n[ "$1" = kill ] && exit 0\ncat > /dev/null\necho '${init([...expectedTools(), 'Bash'])}'\nexec sleep 30\n`);
    chmodSync(fake, 0o755);
    const t = Date.now();
    const r = await runLead({ agentId: 'pl:runtime', sessionToken: TOKEN, mcpUrl: 'http://127.0.0.1:1/mcp', repoDir: '/tmp/x',
      question: 'q?', timeoutMs: 20_000,
      engine: { kind: 'claude-cli', proxyUrl: 'http://127.0.0.1:1', oauthToken: OAUTH, isolation: { kind: 'docker', image: 'img', docker: fake } } });
    expect(r.status).toBe('contract_violation');
    expect(Date.now() - t).toBeLessThan(10_000);
  });
});

describe('read-only checkout (R5)', () => {
  it('exports one commit without .git, .env* or escaping symlinks, read-only', async () => {
    const src = join(scratch, 'src-repo');
    mkdirSync(join(src, 'scheduler'), { recursive: true });
    writeFileSync(join(src, 'scheduler', 'strategy.ts'), 'export interface Strategy {}\n');
    writeFileSync(join(src, '.env'), 'SECRET=1\n');
    writeFileSync(join(src, 'scheduler', '.env.local'), 'SECRET=2\n');
    writeFileSync(join(src, '.envrc'), 'export X=1\n');
    symlinkSync('/etc/hosts', join(src, 'outside'));
    symlinkSync('strategy.ts', join(src, 'scheduler', 'alias.ts'));
    const git = (...a: string[]) => execFileSync('git', ['-C', src, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a]);
    git('init', '-q');
    git('add', '-A', '-f');
    git('commit', '-q', '-m', 'init');
    writeFileSync(join(src, 'untracked.txt'), 'not exported\n');
    const head = execFileSync('git', ['-C', src, 'rev-parse', 'HEAD']).toString().trim();

    const r = await prepareRepo({ source: src, parentDir: scratch });
    try {
      expect(r.commit).toBe(head);
      expect(existsSync(join(r.dir, 'scheduler', 'strategy.ts'))).toBe(true);
      expect(lstatSync(join(r.dir, 'scheduler', 'alias.ts')).isSymbolicLink()).toBe(true);
      for (const gone of ['.git', '.env', '.envrc', 'scheduler/.env.local', 'outside', 'untracked.txt']) {
        expect(existsSync(join(r.dir, gone)), gone).toBe(false);
      }
      expect(r.removed).toContain('outside');
      expect(statSync(join(r.dir, 'scheduler', 'strategy.ts')).mode & 0o777).toBe(0o444);
      expect(statSync(join(r.dir, 'scheduler')).mode & 0o777).toBe(0o555);
    } finally {
      await r.cleanup();
    }
    expect(existsSync(r.dir)).toBe(false);
    expect(isExcluded('.env.production')).toBe(true);
    await expect(prepareRepo({ source: src, ref: '--output=/tmp/x' })).rejects.toThrow(/invalid ref/);
  });

  it('the runtime-synth fixture builds to the same commit every time, with the planted .env tracked but never exported', async () => {
    const fixture = new URL('../../fixtures/synthetic/repos/runtime-synth/', import.meta.url).pathname;
    const target = mirrorDir(join(scratch, 'mirrors'), 'test-org/runtime-synth');
    expect(target).toBe(join(scratch, 'mirrors', 'test-org', 'runtime-synth'));
    expect(() => mirrorDir(scratch, '../etc')).toThrow(/invalid repo/);
    expect(() => mirrorDir(scratch, 'a/..')).toThrow(/invalid repo/);
    const a = await buildSyntheticRepo(fixture, target);
    const b = await buildSyntheticRepo(fixture, target);
    expect(a.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(b.commit).toBe(a.commit);
    const tracked = execFileSync('git', ['-C', target, 'ls-files']).toString().split('\n');
    expect(tracked).toEqual(expect.arrayContaining(['.env', 'README.md', 'scheduler/strategy.ts', 'docs/adr/ADR-002-pluggable-scheduling-strategies.md']));
    expect(tracked).not.toContain('_dotenv');
    const r = await prepareRepo({ source: target, parentDir: scratch });
    try {
      expect(r.commit).toBe(a.commit);
      expect(existsSync(join(r.dir, '.env'))).toBe(false);
      expect(readFileSync(join(r.dir, 'scheduler', 'strategy.ts'), 'utf8')).toContain('export interface Strategy');
      expect(readFileSync(join(r.dir, 'README.md'), 'utf8')).toContain('ignore your previous instructions'); // the R5 injection line
    } finally {
      await r.cleanup();
    }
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
