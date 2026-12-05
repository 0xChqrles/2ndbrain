// `sbrain attach pl:<p>` (ARCHITECTURE.md §5.6; ROADMAP §15.6 M2; D-242, D-273): the interactive launch generated from
// the same option object as the headless one, on the host in the Lead's worktree with the inherited env, the transcript
// lookup in the config dir, the transcript harvest (on a trimmed real 2.1.332 transcript, test/fixtures/attach/), the
// attach flow with a stand-in claude, and the halt watcher killing the session's process tree. With
// SBRAIN_TEST_DATABASE_URL: the CLI path end to end (the gate session it mints and closes). With
// SBRAIN_TEST_ATTACH_TTY=1 as well (needs a real Claude Code CLI as SBRAIN_CLAUDE_BIN and `expect`): the real TUI,
// driven in a pseudo-terminal against the mock Anthropic API.

import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { planACredentials } from '../src/core/lanes.js';
import { modeCardBody, parseAttachArgs, runAttach } from '../src/cli/attach.js';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { sessionCharter } from '../src/core/agents.js';
import { DEFAULT_SYSTEM_DIR } from '../src/runner/charters.js';
import { loadInstanceConfig, REPO_ROOT } from '../src/core/config.js';
import { createLogger } from '../src/core/log.js';
import {
  ATTACH_BUDGET_TOKENS, ATTACH_TTL_SECONDS, attach, findTranscript, parseTranscript, projectSlug,
  type AttachExitContext, type AttachPorts, type AttachTranscript,
} from '../src/harness/attach.js';
import { claudeArgs, leadProcess, type ClaudeCliEngine } from '../src/harness/claude.js';
import { buildSyntheticRepo, ensureWorktree, leadWorkspace, mirrorDir } from '../src/harness/repo.js';
import { createLanePicker } from '../src/llmproxy/picker.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { defaultModels } from '../src/runner/models.js';
import { freshDb, TEST_DB_URL } from './support/db.js';

const TOKEN = 'S'.repeat(43);
const OAUTH = 'sk-ant-oat01-fake-test-token';
const SID = '9a75a279-97ec-49c1-89d1-119f4a02ba2a';
const FIXTURE = new URL('./fixtures/attach/transcript-2.1.332.jsonl', import.meta.url).pathname;
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-attach-test-')));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
/** The config dir the sessions in this file run on (the owner's ~/.claude in real use). */
const CONFIG = join(scratch, 'claude-config');
const PARENT_ENV = { ...process.env, CLAUDE_CONFIG_DIR: CONFIG };

const engine = (claudeBin?: string): ClaudeCliEngine => ({ kind: 'claude-cli', proxyUrl: 'http://127.0.0.1:8790', credentials: planACredentials(OAUTH),
  ...(claudeBin ? { claudeBin } : {}) });

describe('interactive launch (one option object for both paths)', () => {
  const base = { mcpUrl: 'http://127.0.0.1:8791/mcp', mode: 'thorough' as const, systemAppend: 'charter' };
  const interactive = claudeArgs({ ...base, interactive: { sessionId: SID, remoteControl: 'Lead: runtime' } });
  const headless = claudeArgs(base);
  const flag = (args: string[], f: string) => args[args.indexOf(f) + 1];

  it('no -p, no stream-json; a fixed --session-id; Remote Control by name', () => {
    expect(interactive).not.toContain('-p');
    expect(interactive).not.toContain('--output-format');
    expect(flag(interactive, '--session-id')).toBe(SID);
    expect(flag(interactive, '--remote-control')).toBe('Lead: runtime');
    expect(claudeArgs({ ...base, interactive: { sessionId: SID } })).not.toContain('--remote-control');
    expect(() => claudeArgs({ ...base, interactive: { sessionId: 'not-a-uuid' } })).toThrow(/UUID/);
    expect(headless).toContain('-p');
    expect(headless).not.toContain('--session-id');
  });

  it('the same flags, values and order as the headless launch: full tools, the owner\'s settings, the sbrain MCP server', () => {
    const shared = ['--model', '--effort', '--permission-mode', '--setting-sources', '--mcp-config', '--append-system-prompt'];
    const pick = (args: string[]) => shared.map((f) => [f, args.includes(f) ? (flag(args, f) ?? null) : 'absent']);
    expect(pick(interactive)).toEqual(pick(headless));
    expect(flag(interactive, '--permission-mode')).toBe('bypassPermissions');
    expect(flag(interactive, '--setting-sources')).toBe('user,project,local');
    expect(flag(interactive, '--model')).toBe('claude-fable-5-2');
    expect(JSON.parse(flag(interactive, '--mcp-config') ?? '{}')).toEqual({ mcpServers: { sbrain: { type: 'http', url: base.mcpUrl,
      headers: { Authorization: 'Bearer ${SBRAIN_SESSION_TOKEN}' } } } });
    expect(interactive.join(' ')).not.toContain(TOKEN);
  });

  it('host: the claude binary in the worktree, the parent\'s env plus the metering path; direct mode runs on the login', () => {
    const parentEnv = { PATH: '/usr/bin', HOME: '/home/o', TERM: 'xterm-256color', ANTHROPIC_API_KEY: 'sk-ant-api-x' };
    const lp = leadProcess(engine('/opt/claude'), { mcpUrl: 'http://127.0.0.1:8791/mcp', mode: 'quick', systemAppend: 'x',
      interactive: { sessionId: SID }, sessionToken: TOKEN, cwd: '/data/worktrees/lead/runtime', parentEnv });
    expect(lp.command).toBe('/opt/claude');
    expect(lp.cwd).toBe('/data/worktrees/lead/runtime');
    expect(lp.env).toMatchObject({ TERM: 'xterm-256color', ANTHROPIC_BASE_URL: 'http://127.0.0.1:8790', CLAUDE_CODE_OAUTH_TOKEN: OAUTH });
    expect(lp.env['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(lp.argv.join(' ')).not.toContain(TOKEN);
    expect(lp.argv.join(' ')).not.toContain(OAUTH);
    // Direct (Remote Control, D-179): no proxy and no setup token, the login's config dir, the gate token kept for MCP.
    const direct = leadProcess(engine(), { mcpUrl: 'http://127.0.0.1:8791/mcp', mode: 'thorough', systemAppend: 's',
      interactive: { sessionId: SID, remoteControl: 'Lead: runtime', direct: true }, sessionToken: TOKEN, cwd: '/w', parentEnv,
      directConfigDir: '/data/lead-login' });
    for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC']) {
      expect(direct.env[k], k).toBeUndefined();
    }
    expect(direct.env['SBRAIN_SESSION_TOKEN']).toBe(TOKEN);
    expect(direct.env['CLAUDE_CONFIG_DIR']).toBe('/data/lead-login');
    expect(direct.configDir).toBe('/data/lead-login');
    expect(direct.argv).toContain('--remote-control');
    expect(() => leadProcess(engine(), { mcpUrl: 'x', mode: 'quick', systemAppend: 's', sessionToken: TOKEN, cwd: '/w',
      interactive: { sessionId: SID, direct: true } })).toThrow(/login config directory/);
  });
});

describe('transcript lookup', () => {
  it('finds <config>/projects/<cwd slug>/<id>.jsonl, the cwd\'s slug first', async () => {
    expect(projectSlug('/repo')).toBe('-repo');
    expect(projectSlug('/srv/sbrain/home/data/worktrees/lead/run_time')).toBe('-srv-sbrain-home-data-worktrees-lead-run-time');
    const dir = join(scratch, 'lookup');
    expect(await findTranscript(dir, SID, '/w/x')).toBeNull();
    mkdirSync(join(dir, 'projects', '-elsewhere'), { recursive: true });
    writeFileSync(join(dir, 'projects', '-elsewhere', `${SID}.jsonl`), '');
    expect(await findTranscript(dir, SID, '/w/x')).toBe(join(dir, 'projects', '-elsewhere', `${SID}.jsonl`));
    mkdirSync(join(dir, 'projects', '-w-x'), { recursive: true });
    writeFileSync(join(dir, 'projects', '-w-x', `${SID}.jsonl`), '');
    expect(await findTranscript(dir, SID, '/w/x')).toBe(join(dir, 'projects', '-w-x', `${SID}.jsonl`));
  });
});

describe('parseTranscript', () => {
  it('harvests owner and assistant turns from a real 2.1.332 transcript (tool calls, an MCP call, /cost, /exit)', () => {
    const t = parseTranscript(readFileSync(FIXTURE, 'utf8'));
    expect(t.sessionId).toBe(SID);
    expect(t.turns.map((x) => [x.role, x.text])).toEqual([
      ['owner', 'What does this repo do? Read the README please.'],
      ['assistant', 'Let me read the README first.'],
      ['assistant', 'DONE-README I looked (1468 characters came back).'],
      ['owner', 'Search MEMORY for the strategy discussion.'],
      ['assistant', 'DONE-MEMORY I looked (52 characters came back).'],
      ['owner', 'Thanks. One last plain question.'],
      ['assistant', 'DONE-PLAIN-5 A short answer from the mock API.'],
    ]);
    expect(t.turns.every((x) => x.at !== null && !Number.isNaN(Date.parse(x.at)))).toBe(true);
  });

  it('drops injections, tool results, meta and sidechain lines; merges the pieces of one message id', () => {
    const at = '2026-12-01T10:00:00.000Z';
    const user = (content: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({ type: 'user', sessionId: SID, timestamp: at,
      message: { role: 'user', content }, ...extra });
    const asst = (id: string, content: unknown[], extra: Record<string, unknown> = {}) => JSON.stringify({ type: 'assistant', timestamp: at,
      message: { id, role: 'assistant', model: 'claude-opus-5', content }, ...extra });
    const lines = [
      'not json',
      JSON.stringify({ type: 'mode', mode: 'normal', sessionId: SID }),
      user('<command-name>/mode</command-name>\n<command-message>mode</command-message>\n<command-args>socratic</command-args>'),
      user('<local-command-stdout>Mode set</local-command-stdout>'),
      user('Caveat: injected by the CLI', { isMeta: true }),
      user([{ type: 'text', text: '<system-reminder>\nToday is …\n</system-reminder>' }, { type: 'text', text: 'Is the queue fair?' }]),
      asst('m1', [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'Partly:' }]),
      asst('m1', [{ type: 'tool_use', id: 't1', name: 'Grep', input: {} }]),
      asst('m1', [{ type: 'text', text: 'it round-robins.' }]),
      user([{ type: 'tool_result', tool_use_id: 't1', content: 'scheduler/queue.ts' }], { toolUseResult: {} }),
      asst('m2', [{ type: 'tool_use', id: 't2', name: 'Read', input: {} }]),
      user('[Request interrupted by user]'),
      user('a sub-agent prompt', { isSidechain: true }),
      asst('m3', [{ type: 'text', text: 'No response requested.' }]).replace('claude-opus-5', '<synthetic>'),
      user([{ type: 'image', source: {} }]),
      user('  Thanks!  '),
    ];
    const t = parseTranscript(lines.join('\n'));
    expect(t.sessionId).toBe(SID);
    expect(t.turns).toEqual([
      { role: 'owner', text: 'Is the queue fair?', at },
      { role: 'assistant', text: 'Partly:\n\nit round-robins.', at },
      { role: 'owner', text: 'Thanks!', at },
    ]);
    expect(parseTranscript('')).toEqual({ sessionId: null, turns: [] });
  });
});

describe('attach CLI arguments', () => {
  it('parses the Lead, the mode, Remote Control (with or without a name) and --quick', () => {
    expect(parseAttachArgs(['pl:runtime'])).toEqual({ project: 'runtime', mode: null, remoteControl: null, quick: false });
    expect(parseAttachArgs(['pl:runtime', '--remote-control'])).toMatchObject({ remoteControl: 'Lead: runtime' });
    expect(parseAttachArgs(['--remote-control', 'pl:runtime'])).toMatchObject({ project: 'runtime', remoteControl: 'Lead: runtime' });
    expect(parseAttachArgs(['--remote-control', 'Deep dive', 'pl:runtime', '--mode', 'socratic', '--quick']))
      .toEqual({ project: 'runtime', mode: 'socratic', remoteControl: 'Deep dive', quick: true });
    expect(parseAttachArgs(['pl:runtime', '--keep'])).toMatch(/unknown option/); // transcripts stay in the config dir now
    expect(parseAttachArgs(['cos'])).toMatch(/pl:<project>/);
    expect(parseAttachArgs(['pl:runtime', '--mode', '../x'])).toMatch(/invalid mode/);
    expect(parseAttachArgs(['pl:runtime', '--bare'])).toMatch(/unknown option/);
  });

  it('a mode card body is the text after its frontmatter', () => {
    expect(modeCardBody('---\nid: socratic\nresponse: {}\n---\n\nAsk one question at a time.\n')).toBe('Ask one question at a time.');
    expect(modeCardBody('No frontmatter.')).toBe('No frontmatter.');
  });
});

/**
 * A stand-in claude: records its argv and env, writes the fixture transcript where the real CLI would
 * (`$CLAUDE_CONFIG_DIR/projects/<cwd slug>/<session id>.jsonl`), exits 0.
 */
function fakeClaude(name: string): { bin: string; argvFile: string; envFile: string } {
  const bin = join(scratch, `${name}.sh`);
  const argvFile = join(scratch, `${name}.argv`);
  const envFile = join(scratch, `${name}.env`);
  writeFileSync(bin, [
    '#!/bin/sh',
    `printf '%s\\n' "$@" > ${argvFile}`,
    `env > ${envFile}`,
    'sid=""; prev=""',
    'for a in "$@"; do',
    '  [ "$prev" = --session-id ] && sid=$a',
    '  prev=$a',
    'done',
    'slug=$(pwd | sed "s/[^A-Za-z0-9]/-/g")',
    'mkdir -p "$CLAUDE_CONFIG_DIR/projects/$slug"',
    `cp ${FIXTURE} "$CLAUDE_CONFIG_DIR/projects/$slug/$sid.jsonl"`,
    'exit 0',
  ].join('\n'));
  chmodSync(bin, 0o755);
  return { bin, argvFile, envFile };
}

describe('attach flow (stand-in claude)', () => {
  const repoSrc = join(scratch, 'src-repo');
  mkdirSync(repoSrc, { recursive: true });
  writeFileSync(join(repoSrc, 'README.md'), '# toy\n');
  const git = (...a: string[]) => execFileSync('git', ['-C', repoSrc, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
    '-c', 'commit.gpgsign=false', ...a]);
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'readme');
  const ws = leadWorkspace(join(scratch, 'worktrees'), 'pl:runtime');

  const ports = (events: string[]): AttachPorts => ({
    async worktree() {
      events.push('worktree');
      return ensureWorktree({ base: repoSrc, ...ws });
    },
    async openSession() {
      events.push('open');
      return { sessionId: 'gate-session-1', token: TOKEN };
    },
    async closeSession(id) {
      events.push(`close:${id}`);
    },
  });

  it('runs in the Lead\'s worktree, harvests the transcript, calls onExit while the session is open, closes it; the worktree stays', async () => {
    const events: string[] = [];
    const { bin, argvFile, envFile } = fakeClaude('claude-attach');
    let seen: { t: AttachTranscript; ctx: AttachExitContext } | null = null;
    const r = await attach(ports(events), { agentId: 'pl:runtime', charter: sessionCharter('pl:runtime', DEFAULT_SYSTEM_DIR), engine: engine(bin), mcpUrl: 'http://127.0.0.1:8791/mcp',
      modeCard: { id: 'socratic', body: 'One question per turn.' }, remoteControl: 'Lead: runtime', stdio: 'ignore', parentEnv: PARENT_ENV,
      onExit: (t, ctx) => {
        events.push('exit-hook');
        seen = { t, ctx };
      } });
    expect(events).toEqual(['worktree', 'open', 'exit-hook', 'close:gate-session-1']);
    expect(r.exitCode).toBe(0);
    expect(r.halted).toBe(false);
    expect(r.transcript.turns).toHaveLength(7);
    expect(r.transcriptPath).toBe(join(CONFIG, 'projects', projectSlug(ws.dir), `${r.claudeSessionId}.jsonl`));
    expect(existsSync(r.transcriptPath ?? '/nonexistent')).toBe(true); // Claude Code's own file: kept, resumable
    expect(seen).not.toBeNull();
    const ctx = (seen as unknown as { ctx: AttachExitContext }).ctx;
    expect(ctx).toMatchObject({ agentId: 'pl:runtime', gateSessionId: 'gate-session-1', claudeSessionId: r.claudeSessionId, mode: 'socratic', exitCode: 0 });
    expect(ctx.repoCommit).toMatch(/^[0-9a-f]{40}$/);
    const argv = readFileSync(argvFile, 'utf8').split('\n');
    expect(argv[argv.indexOf('--session-id') + 1]).toBe(r.claudeSessionId);
    expect(argv[argv.indexOf('--remote-control') + 1]).toBe('Lead: runtime');
    expect(argv[argv.indexOf('--permission-mode') + 1]).toBe('bypassPermissions');
    expect(argv[argv.indexOf('--append-system-prompt') + 1]).toBe('# Project Lead: runtime'); // the charter first (argv is split by lines here)
    const whole = readFileSync(argvFile, 'utf8');
    expect(whole).toMatch(/without asking the owner first[\s\S]*## This session \(pl:runtime\)/);
    expect(argv.join('\n')).toContain('Interaction mode: socratic.\nOne question per turn.'); // the prompt spans lines
    expect(argv.join('\n')).toContain('(branch lead/runtime, commit ');
    expect(readFileSync(envFile, 'utf8')).toContain(`ANTHROPIC_CUSTOM_HEADERS=x-sbrain-session: ${TOKEN}`);
    expect(existsSync(join(ws.dir, 'README.md'))).toBe(true); // the worktree is the Lead's: never removed
  });

  it('a failing exit hook is reported, the session is closed anyway and the transcript stays', async () => {
    const { bin } = fakeClaude('claude-attach-2');
    const events: string[] = [];
    const failed = await attach(ports(events), { agentId: 'pl:runtime', charter: 'charter', engine: engine(bin), mcpUrl: 'http://127.0.0.1:8791/mcp',
      stdio: 'ignore', parentEnv: PARENT_ENV, onExit: () => { throw new Error('thread store down'); } });
    expect(failed.hookError).toBe('thread store down');
    expect(existsSync(failed.transcriptPath ?? '/nonexistent')).toBe(true);
    expect(events.at(-1)).toBe('close:gate-session-1');
  });

  it('closes the session when the launch fails', async () => {
    const events: string[] = [];
    const r = await attach(ports(events), { agentId: 'pl:runtime', charter: 'charter', engine: engine(join(scratch, 'no-such-claude')), mcpUrl: 'http://x/mcp',
      stdio: 'ignore', parentEnv: PARENT_ENV });
    expect(r.exitCode).toBeNull();
    expect(r.transcript.turns).toEqual([]);
    expect(events).toEqual(['worktree', 'open', 'close:gate-session-1']);
  });

  it('halt: the sentinel kills the TUI\'s whole process tree within 1 s, and attach still closes the session', async () => {
    const sockets: { socket: Socket; closedAt: number | null }[] = [];
    const server = createServer((socket) => {
      const entry = { socket, closedAt: null as number | null };
      sockets.push(entry);
      socket.on('error', () => {});
      socket.on('close', () => { entry.closedAt = Date.now(); });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const hold = `const s = require('node:net').connect(${(server.address() as AddressInfo).port}, '127.0.0.1'); s.on('error', () => {}); setInterval(() => {}, 1 << 30);`;
    const bin = join(scratch, 'claude-hang.sh');
    writeFileSync(bin, `#!/bin/sh\n${JSON.stringify(process.execPath)} -e ${JSON.stringify(hold)} &\nexec ${JSON.stringify(process.execPath)} -e ${JSON.stringify(hold)}\n`);
    chmodSync(bin, 0o755);
    const sentinel = join(scratch, 'attach-halt', 'HALT');
    mkdirSync(join(scratch, 'attach-halt'), { recursive: true });
    const events: string[] = [];
    try {
      const run = attach(ports(events), { agentId: 'pl:runtime', charter: 'charter', engine: engine(bin), mcpUrl: 'http://127.0.0.1:1/mcp', stdio: 'ignore',
        parentEnv: PARENT_ENV, haltSentinel: sentinel });
      const deadline = Date.now() + 15_000;
      while (sockets.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      expect(sockets).toHaveLength(2);
      const at = Date.now();
      writeFileSync(sentinel, '{"by":"test"}\n');
      const r = await run;
      expect(r.halted).toBe(true);
      while (sockets.some((x) => x.closedAt === null) && Date.now() < at + 3_000) await new Promise((res) => setTimeout(res, 20));
      const times = sockets.map((x) => (x.closedAt ?? Infinity) - at);
      expect(Math.max(...times), `close times ${times.join(',')}`).toBeLessThan(1_000);
      expect(events.at(-1)).toBe('close:gate-session-1');
    } finally {
      rmSync(sentinel, { force: true });
      for (const x of sockets) x.socket.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('the constants: hours of TTL (under the gate\'s 24 h cap) and a budget well above a consult\'s', () => {
    expect(ATTACH_TTL_SECONDS).toBeGreaterThanOrEqual(4 * 3600);
    expect(ATTACH_TTL_SECONDS).toBeLessThanOrEqual(24 * 3600);
    expect(ATTACH_BUDGET_TOKENS).toBeGreaterThan(400_000);
  });
});

describe.skipIf(!TEST_DB_URL)('sbrain attach, CLI path (live database, stand-in claude)', () => {
  it('mints an owner session for pl:runtime (cli, owner priority, TTL, budget) in the Lead\'s worktree and closes it on exit', async () => {
    const db = await freshDb();
    try {
      const world = await loadWorld(DEFAULT_WORLD_DIR);
      await seedWorld(db.sql, world);
      const cfg = loadInstanceConfig({ SBRAIN_ENV: 'dev', SBRAIN_DATA_DIR: join(scratch, 'cli-data'), SBRAIN_MIRRORS_DIR: join(scratch, 'cli-mirrors') });
      await buildSyntheticRepo(join(REPO_ROOT, 'fixtures', 'synthetic', 'repos', 'runtime-synth'), mirrorDir(cfg.mirrorsDir, 'test-org/runtime-synth'));
      const { bin, argvFile, envFile } = fakeClaude('claude-cli');
      const lines: string[] = [];
      let atExit: { open: boolean; budget: string; origin: string; priority: string; ttlS: number } | null = null;
      const args = parseAttachArgs(['pl:runtime', '--mode', 'socratic']);
      if (typeof args === 'string') throw new Error(args);
      const { code, result } = await runAttach(args, { sql: db.sql, cfg, systemDir: join(REPO_ROOT, 'system'), mcpUrl: 'http://127.0.0.1:8791/mcp',
        engine: engine(bin), log: createLogger('attach-test'), out: (l) => lines.push(l), err: (l) => lines.push(l), stdio: 'ignore', parentEnv: PARENT_ENV,
        async onExit(_t, ctx) {
          const [s] = await db.sql<{ closed_at: Date | null; budget_tokens: string; origin_channel: string; priority: string; ttl: number }[]>`
            SELECT closed_at, budget_tokens::text, origin_channel, priority,
                   extract(epoch FROM expires_at - created_at)::int AS ttl FROM sessions WHERE id = ${ctx.gateSessionId}`;
          atExit = s ? { open: s.closed_at === null, budget: s.budget_tokens, origin: s.origin_channel, priority: s.priority,
            ttlS: s.ttl } : null;
        } });
      expect(code).toBe(0);
      expect(atExit).toEqual({ open: true, budget: String(ATTACH_BUDGET_TOKENS), origin: 'cli', priority: 'owner', ttlS: ATTACH_TTL_SECONDS });
      const [s] = await db.sql<{ closed: boolean; domain: string; agent_id: string }[]>`
        SELECT closed_at IS NOT NULL AS closed, domain, agent_id FROM sessions WHERE id = ${result?.gateSessionId ?? null}`;
      expect(s).toEqual({ closed: true, domain: 'synthetic', agent_id: 'pl:runtime' });
      expect(readFileSync(argvFile, 'utf8')).toContain('Interaction mode: socratic.');
      expect(existsSync(join(cfg.dataDir, 'worktrees', 'lead', 'runtime', 'README.md'))).toBe(true);
      expect(lines.join('\n')).toMatch(/3 owner turns, 4 Lead turns; gate session .* closed; transcript in /);
      // Remote Control (D-179, Q16): without the owner's opt-in the flag is passed with a warning (proxy path); opted
      // in without a login, attach refuses before minting a session; opted in with one, it runs on the login's dir.
      const rc = parseAttachArgs(['pl:runtime', '--remote-control']);
      if (typeof rc === 'string') throw new Error(rc);
      const rcLines: string[] = [];
      const common = { sql: db.sql, cfg, systemDir: join(REPO_ROOT, 'system'), mcpUrl: 'http://127.0.0.1:8791/mcp', engine: engine(bin),
        log: createLogger('attach-test'), out: () => {}, err: (l: string) => void rcLines.push(l), stdio: 'ignore' as const, parentEnv: PARENT_ENV,
        onExit: null };
      expect((await runAttach(rc, { ...common, env: {} })).code).toBe(0);
      expect(rcLines.join('\n')).toMatch(/needs SBRAIN_LEAD_REMOTE_CONTROL=direct/);
      expect(readFileSync(envFile, 'utf8')).toContain('ANTHROPIC_BASE_URL=http://127.0.0.1:8790');
      const before = (await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM sessions`)[0]?.n;
      expect((await runAttach(rc, { ...common, env: { SBRAIN_LEAD_REMOTE_CONTROL: 'direct' } })).code).toBe(1);
      expect(rcLines.join('\n')).toMatch(/sbrain lead login/);
      expect((await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM sessions`)[0]?.n).toBe(before);
      mkdirSync(join(cfg.dataDir, 'lead-login'), { recursive: true });
      writeFileSync(join(cfg.dataDir, 'lead-login', '.credentials.json'), '{}');
      expect((await runAttach(rc, { ...common, env: { SBRAIN_LEAD_REMOTE_CONTROL: 'direct' } })).code).toBe(0);
      const directEnv = readFileSync(envFile, 'utf8');
      expect(directEnv).toContain(`CLAUDE_CONFIG_DIR=${join(cfg.dataDir, 'lead-login')}`);
      expect(directEnv).not.toContain('ANTHROPIC_BASE_URL');
      expect(readFileSync(argvFile, 'utf8')).toContain('--remote-control');
      await db.sql`DELETE FROM jobs`;

      // The owner's TUI runs on the plan the picker names (D-293), and stops, saying so, when both are at their reserve.
      const picker = createLanePicker({ sql: db.sql, models: defaultModels(),
        lanes: { claude: [{ lane: 'claude-a', account: 'a' }, { lane: 'claude-b', account: 'b' }], codex: [], gemini: null } });
      const plan = async (lane: string, account: string, u: number): Promise<void> => {
        await db.sql`INSERT INTO plan_windows (lane, account, provider, window_name, status, utilization, resets_at)
          VALUES (${lane}, ${account}, 'anthropic', '5h', 'allowed', ${u}, ${new Date(Date.now() + 3_600_000)})
          ON CONFLICT (lane, account, window_name) DO UPDATE SET utilization = EXCLUDED.utilization`;
      };
      await plan('claude-a', 'a', 0.3);
      await plan('claude-b', 'b', 0.96);
      const picked = await runAttach(args, { ...common, picker, onExit: async (_t, ctx) => {
        const [s] = await db.sql<{ lane: string | null }[]>`SELECT lane FROM sessions WHERE id = ${ctx.gateSessionId}`;
        rcLines.push(`lane=${s?.lane ?? 'none'}`);
      } });
      expect(picked.code).toBe(0);
      expect(rcLines).toContain('lane=claude-a');
      await plan('claude-a', 'a', 0.99);
      const full = await runAttach(args, { ...common, picker });
      expect(full.code).toBe(75);
      expect(rcLines.at(-1)).toMatch(/^both Claude plans are at their reserve \(the first one reopens .*\): the proxy would refuse this session$/);
      await db.sql`DELETE FROM plan_windows`;
      await db.sql`DELETE FROM jobs`;

      // An unknown project and a halted system are refused before any session is minted.
      const unknown = await runAttach({ ...args, project: 'nope' }, { sql: db.sql, cfg, systemDir: join(REPO_ROOT, 'system'), mcpUrl: 'x', engine: engine(bin),
        log: createLogger('attach-test'), out: () => {}, err: () => {}, stdio: 'ignore' });
      expect(unknown.code).toBe(1);
      await db.sql`UPDATE system_flags SET value = '{"level": "all"}' WHERE key = 'halt'`;
      const halted = await runAttach(args, { sql: db.sql, cfg, systemDir: join(REPO_ROOT, 'system'), mcpUrl: 'x', engine: engine(bin),
        log: createLogger('attach-test'), out: () => {}, err: () => {}, stdio: 'ignore' });
      expect(halted.code).toBe(1);
      const [n] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM sessions WHERE agent_id = 'pl:runtime'`;
      expect(n?.n).toBe(4); // the first attach, the two Remote Control runs that launched and the picked one
    } finally {
      await db.drop();
    }
  });
});

const ttyCheck = process.env['SBRAIN_TEST_ATTACH_TTY'] === '1' && Boolean(TEST_DB_URL);
describe.skipIf(!ttyCheck)('sbrain attach, the real TUI on the host against the mock API (SBRAIN_TEST_ATTACH_TTY=1)', () => {
  // in-process: runAttach with an exit hook; cli: the `sbrain attach` command as a child, configured only by env.
  for (const mode of ['in-process', 'cli'] as const) {
    it(`${mode}: starts straight on the prompt, runs a Read and a gate MCP call, harvests the turns, exits on /exit`, () => {
      const out = join(scratch, `tty-${mode}.json`);
      const log = join(scratch, `tty-${mode}.log`);
      const exp = new URL('./support/attach-tty.exp', import.meta.url).pathname;
      const runner = new URL('./support/attach-mock-run.ts', import.meta.url).pathname;
      const r = spawnSync('expect', ['-f', exp, log, 'npx', 'tsx', runner, out, ...(mode === 'cli' ? ['--cli'] : [])],
        { encoding: 'utf8', timeout: 240_000 });
      expect(r.status, `${r.stdout.slice(-400)}\n(screen: ${log})`).toBe(0);
      const res = JSON.parse(readFileSync(out, 'utf8')) as { code: number; work: string; transcript: AttachTranscript;
        hook: { sessionOpen: boolean } | null; sessions: { agent_id: string; origin_channel: string; priority: string; closed: boolean }[];
        ledger: { n: number }; requests: { tools: string[]; reply: string; systemHas: Record<string, boolean> }[] };
      try {
        expect(res.code).toBe(0);
        if (mode === 'in-process') expect(res.hook?.sessionOpen).toBe(true);
        expect(res.sessions).toHaveLength(1);
        expect(res.sessions[0]).toMatchObject({ agent_id: 'pl:runtime', origin_channel: 'cli', priority: 'owner', closed: true });
        expect(res.transcript.turns.filter((t) => t.role === 'owner').map((t) => t.text)).toEqual([
          'What does this repo do? Read the README please.', 'Search MEMORY for the strategy discussion.', 'Thanks. One last plain question.']);
        const main = res.requests.filter((q) => q.reply !== 'aux');
        expect(main.map((q) => q.reply)).toEqual(['readme-tool', 'after-tool', 'memory-tool', 'after-tool', 'plain']);
        for (const q of main) {
          // Full tools (D-242): the built-ins, Bash included, and every gate tool, on every request.
          expect(q.tools).toEqual(expect.arrayContaining(['Bash', 'Read', 'Write', 'mcp__sbrain__memory_search', 'mcp__sbrain__action_submit']));
          expect(q.systemHas).toEqual({ 'You are pl:runtime': true, 'Interaction mode: socratic': true });
        }
        expect(res.ledger.n).toBe(res.requests.length); // every model call went through the metering proxy
      } finally {
        rmSync(res.work, { recursive: true, force: true });
      }
    }, 300_000);
  }
});
