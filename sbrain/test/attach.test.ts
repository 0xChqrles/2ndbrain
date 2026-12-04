// `sbrain attach pl:<p>` (ARCHITECTURE.md §5.6; ROADMAP §15.6 M2): the interactive launch generated from the same
// option object as the headless consult, the owner session's tool set, what the container may hold (D-113), the
// first-run config, the transcript harvest (on a trimmed real 2.1.332 transcript, test/fixtures/attach/), and the
// attach flow with a stand-in docker. With SBRAIN_TEST_DATABASE_URL: the CLI path end to end (the gate session it
// mints and closes). With SBRAIN_TEST_ATTACH_TTY=1 as well (needs Docker, the sbrain-agent:dev image and `expect`):
// the real TUI in the container, driven in a pseudo-terminal against the mock Anthropic API.

import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { modeCardBody, parseAttachArgs, runAttach } from '../src/cli/attach.js';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { loadInstanceConfig, REPO_ROOT } from '../src/core/config.js';
import { createLogger } from '../src/core/log.js';
import { MCP_TOOLS } from '../src/gate/mcp.js';
import {
  ATTACH_BUDGET_TOKENS, ATTACH_TTL_SECONDS, attach, createSessionDir, findTranscript, firstRunConfig, parseTranscript,
  type AttachExitContext, type AttachPorts, type AttachTranscript,
} from '../src/harness/attach.js';
import { claudeArgs, expectedTools, leadProcess, leadTools, SECRET_ENV, StreamState, type ClaudeCliEngine } from '../src/harness/claude.js';
import { buildSyntheticRepo, mirrorDir, prepareRepo, type PreparedRepo } from '../src/harness/repo.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { freshDb, TEST_DB_URL } from './support/db.js';

const TOKEN = 'S'.repeat(43);
const OAUTH = 'sk-ant-oat01-fake-test-token';
const SID = '9a75a279-97ec-49c1-89d1-119f4a02ba2a';
const FIXTURE = new URL('./fixtures/attach/transcript-2.1.332.jsonl', import.meta.url).pathname;
const scratch = mkdtempSync(join(tmpdir(), 'sbrain-attach-test-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const engine = (docker?: string): ClaudeCliEngine => ({ kind: 'claude-cli', proxyUrl: 'http://127.0.0.1:8790', oauthToken: OAUTH,
  isolation: { kind: 'docker', image: 'sbrain-agent:dev', ...(docker ? { docker } : {}) } });

describe('owner session tools', () => {
  it('leadTools is a function of the session kind; the owner never holds consult_reply', () => {
    expect(leadTools('consult')).toEqual(['consult_reply', 'memory_search', 'memory_get']);
    expect(leadTools('owner')).toEqual(['memory_search', 'memory_get', 'memory_propose']);
    for (const t of [...leadTools('consult'), ...leadTools('owner')]) expect(MCP_TOOLS as readonly string[]).toContain(t);
    expect(expectedTools('owner')).toEqual(['Glob', 'Grep', 'Read', 'mcp__sbrain__memory_get', 'mcp__sbrain__memory_propose',
      'mcp__sbrain__memory_search']);
    expect(expectedTools()).toEqual(expectedTools('consult'));
  });

  it('the contract check follows the kind', () => {
    const init = (tools: string[]) => JSON.stringify({ type: 'system', subtype: 'init', tools, mcp_servers: [{ name: 'sbrain', status: 'connected' }],
      permissionMode: 'dontAsk' });
    const owner = new StreamState();
    owner.feed(`${init(expectedTools('owner'))}\n`);
    expect(owner.contractViolation('owner')).toBeNull();
    expect(owner.contractViolation('consult')).toMatch(/^tools:/);
    const consult = new StreamState();
    consult.feed(`${init(expectedTools('consult'))}\n`);
    expect(consult.contractViolation('owner')).toMatch(/consult_reply/);
  });
});

describe('interactive launch (one option object for both paths)', () => {
  const base = { mcpUrl: 'http://127.0.0.1:8791/mcp', mode: 'thorough' as const, systemAppend: 'charter' };
  const interactive = claudeArgs({ ...base, kind: 'owner', interactive: { sessionId: SID, remoteControl: 'Lead: runtime' } });
  const headless = claudeArgs({ ...base, kind: 'owner' });
  const flag = (args: string[], f: string) => args[args.indexOf(f) + 1];

  it('no -p, no stream-json, no --no-session-persistence; a fixed --session-id; Remote Control by name', () => {
    expect(interactive).not.toContain('-p');
    expect(interactive).not.toContain('--output-format');
    expect(interactive).not.toContain('--no-session-persistence');
    expect(flag(interactive, '--session-id')).toBe(SID);
    expect(flag(interactive, '--remote-control')).toBe('Lead: runtime');
    expect(claudeArgs({ ...base, interactive: { sessionId: SID } })).not.toContain('--remote-control');
    expect(() => claudeArgs({ ...base, interactive: { sessionId: 'not-a-uuid' } })).toThrow(/UUID/);
    expect(headless).toContain('-p');
    expect(headless).toContain('--no-session-persistence');
    expect(headless).not.toContain('--session-id');
  });

  it('the same hardening flags, values and order as the headless launch', () => {
    const hardening = ['--model', '--effort', '--tools', '--allowedTools', '--disallowedTools', '--permission-mode', '--setting-sources',
      '--settings', '--strict-mcp-config', '--mcp-config', '--append-system-prompt'];
    const pick = (args: string[]) => hardening.map((f) => [f, args.includes(f) ? (flag(args, f) ?? null) : 'absent']);
    expect(pick(interactive)).toEqual(pick(headless));
    expect(flag(interactive, '--tools')).toBe('Read,Grep,Glob');
    expect(flag(interactive, '--allowedTools')?.split(',').sort()).toEqual(expectedTools('owner'));
    expect(flag(interactive, '--permission-mode')).toBe('dontAsk');
    expect(flag(interactive, '--setting-sources')).toBe('');
    expect(flag(interactive, '--model')).toBe('claude-fable-5-2');
    expect(JSON.parse(flag(interactive, '--mcp-config') ?? '{}')).toEqual({ mcpServers: { sbrain: { type: 'http', url: base.mcpUrl,
      headers: { Authorization: 'Bearer ${SBRAIN_SESSION_TOKEN}' } } } });
    expect(interactive.join(' ')).not.toContain(TOKEN);
  });

  it('docker: a TTY, the session dir at /session, secrets by name, and nothing of sbrain\'s (D-113)', () => {
    // The parent process is sbrain: it has the DB URL, the bot token and the Gemini key. None may reach the container.
    const parentEnv = { PATH: '/usr/bin', HOME: '/home/o', DOCKER_HOST: 'unix:///x.sock', SBRAIN_CRED_DB_URL: 'postgres://sbrain:pw@h/db',
      SBRAIN_DATABASE_URL: 'postgres://sbrain:pw@h/db', DATABASE_URL: 'postgres://x', TELEGRAM_BOT_TOKEN: '123:bot-secret',
      GEMINI_API_KEY: 'gemini-secret', SBRAIN_CRED_GEMINI_API_KEY: 'gemini-secret' };
    const lp = leadProcess(engine(), { kind: 'owner', mcpUrl: 'http://127.0.0.1:8791/mcp', mode: 'quick', systemAppend: 'x',
      interactive: { sessionId: SID }, sessionToken: TOKEN, repoDir: '/tmp/r/repo', sessionDir: '/tmp/s/session-1',
      terminal: { term: 'xterm-256color' }, user: '1000:1000', parentEnv });
    const argv = lp.argv;
    expect(argv.slice(0, 3)).toEqual(['run', '--rm', '-it']);
    expect(argv).toContain('type=bind,source=/tmp/s/session-1,target=/session');
    expect(argv.join(' ')).not.toContain('/session:rw'); // no tmpfs /session
    expect(argv).toContain('type=bind,source=/tmp/r/repo,target=/repo,readonly');
    expect(argv).toEqual(expect.arrayContaining(['--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--user', '1000:1000']));
    expect(argv).toContain('ANTHROPIC_BASE_URL=http://host.docker.internal:8790');
    expect(argv).toContain('TERM=xterm-256color');
    expect(argv).toContain('CLAUDE_CONFIG_DIR=/session/.claude');
    expect(argv.slice(argv.indexOf('sbrain-agent:dev'), argv.indexOf('sbrain-agent:dev') + 2)).toEqual(['sbrain-agent:dev', 'claude']);
    const byName = argv.flatMap((a, i) => (argv[i - 1] === '-e' && /^[A-Z_]+$/.test(a) ? [a] : []));
    expect(byName.sort()).toEqual([...SECRET_ENV].sort());
    const everything = [argv.join('\n'), JSON.stringify(lp.childEnv), JSON.stringify(lp.env)].join('\n');
    for (const bad of ['postgres://', 'bot-secret', 'gemini-secret', 'DATABASE_URL', 'TELEGRAM', 'GEMINI']) expect(everything).not.toContain(bad);
    expect(argv.join(' ')).not.toContain(TOKEN);
    expect(argv.join(' ')).not.toContain(OAUTH);
    // The docker client: daemon access plus the secrets it forwards by name, nothing else.
    expect(Object.keys(lp.env).sort()).toEqual(['DOCKER_HOST', 'HOME', 'PATH', ...SECRET_ENV].sort());
  });
});

describe('first-run config', () => {
  it('pre-answers onboarding, the theme, the /repo trust dialog and the marketplace clone', async () => {
    const c = firstRunConfig();
    expect(c).toMatchObject({ hasCompletedOnboarding: true, theme: 'dark', officialMarketplaceAutoInstalled: true,
      projects: { '/repo': { hasTrustDialogAccepted: true } } });
    const dir = await createSessionDir(join(scratch, 'attach'));
    expect(JSON.parse(readFileSync(join(dir, '.claude', '.claude.json'), 'utf8'))).toEqual(c);
    expect(await findTranscript(dir, SID)).toBeNull();
    mkdirSync(join(dir, '.claude', 'projects', '-repo'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'projects', '-repo', `${SID}.jsonl`), '');
    expect(await findTranscript(dir, SID)).toBe(join(dir, '.claude', 'projects', '-repo', `${SID}.jsonl`));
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
  it('parses the Lead, the mode, Remote Control (with or without a name), --quick and --keep', () => {
    expect(parseAttachArgs(['pl:runtime'])).toEqual({ project: 'runtime', mode: null, remoteControl: null, quick: false, keep: false });
    expect(parseAttachArgs(['pl:runtime', '--remote-control'])).toMatchObject({ remoteControl: 'Lead: runtime' });
    expect(parseAttachArgs(['--remote-control', 'pl:runtime'])).toMatchObject({ project: 'runtime', remoteControl: 'Lead: runtime' });
    expect(parseAttachArgs(['--remote-control', 'Deep dive', 'pl:runtime', '--mode', 'socratic', '--quick', '--keep']))
      .toEqual({ project: 'runtime', mode: 'socratic', remoteControl: 'Deep dive', quick: true, keep: true });
    expect(parseAttachArgs(['cos'])).toMatch(/pl:<project>/);
    expect(parseAttachArgs(['pl:runtime', '--mode', '../x'])).toMatch(/invalid mode/);
    expect(parseAttachArgs(['pl:runtime', '--bare'])).toMatch(/unknown option/);
  });

  it('a mode card body is the text after its frontmatter', () => {
    expect(modeCardBody('---\nid: socratic\nresponse: {}\n---\n\nAsk one question at a time.\n')).toBe('Ask one question at a time.');
    expect(modeCardBody('No frontmatter.')).toBe('No frontmatter.');
  });
});

/** A stand-in docker: records its argv, writes the fixture transcript where the real CLI would, exits 0. */
function fakeDocker(name: string): { bin: string; argvFile: string } {
  const bin = join(scratch, `${name}.sh`);
  const argvFile = join(scratch, `${name}.argv`);
  writeFileSync(bin, [
    '#!/bin/sh',
    '[ "$1" = kill ] && exit 0',
    `printf '%s\\n' "$@" > ${argvFile}`,
    'sess=""; sid=""; prev=""',
    'for a in "$@"; do',
    '  case "$a" in type=bind,source=*,target=/session) sess=${a#type=bind,source=}; sess=${sess%,target=/session};; esac',
    '  [ "$prev" = --session-id ] && sid=$a',
    '  prev=$a',
    'done',
    'mkdir -p "$sess/.claude/projects/-repo"',
    `cp ${FIXTURE} "$sess/.claude/projects/-repo/$sid.jsonl"`,
    'exit 0',
  ].join('\n'));
  chmodSync(bin, 0o755);
  return { bin, argvFile };
}

describe('attach flow (stand-in docker)', () => {
  const repoSrc = join(scratch, 'src-repo');
  mkdirSync(repoSrc, { recursive: true });
  writeFileSync(join(repoSrc, 'README.md'), '# toy\n');
  const git = (...a: string[]) => execFileSync('git', ['-C', repoSrc, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
    '-c', 'commit.gpgsign=false', ...a]);
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'readme');

  const ports = (events: string[]): AttachPorts & { repos: PreparedRepo[] } => {
    const repos: PreparedRepo[] = [];
    return {
      repos,
      async checkout() {
        events.push('checkout');
        const r = await prepareRepo({ source: repoSrc, parentDir: scratch });
        repos.push(r);
        return r;
      },
      async openSession() {
        events.push('open');
        return { sessionId: 'gate-session-1', token: TOKEN };
      },
      async closeSession(id) {
        events.push(`close:${id}`);
      },
    };
  };

  it('harvests the transcript, calls onExit while the session is open, closes it and removes the session dir', async () => {
    const events: string[] = [];
    const p = ports(events);
    const { bin, argvFile } = fakeDocker('docker-attach');
    let seen: { t: AttachTranscript; ctx: AttachExitContext } | null = null;
    const r = await attach(p, { agentId: 'pl:runtime', engine: engine(bin), mcpUrl: 'http://127.0.0.1:8791/mcp', workDir: join(scratch, 'work'),
      modeCard: { id: 'socratic', body: 'One question per turn.' }, remoteControl: 'Lead: runtime', stdio: 'ignore', dockerUser: null,
      onExit: (t, ctx) => {
        events.push('exit-hook');
        seen = { t, ctx };
      } });
    expect(events).toEqual(['checkout', 'open', 'exit-hook', 'close:gate-session-1']);
    expect(r.exitCode).toBe(0);
    expect(r.transcript.turns).toHaveLength(7);
    expect(r.sessionDir).toBeNull();
    expect(seen).not.toBeNull();
    const ctx = (seen as unknown as { ctx: AttachExitContext }).ctx;
    expect(ctx).toMatchObject({ agentId: 'pl:runtime', gateSessionId: 'gate-session-1', claudeSessionId: r.claudeSessionId, mode: 'socratic', exitCode: 0 });
    expect(ctx.repoCommit).toMatch(/^[0-9a-f]{40}$/);
    const argv = readFileSync(argvFile, 'utf8').split('\n');
    expect(argv[argv.indexOf('--session-id') + 1]).toBe(r.claudeSessionId);
    expect(argv[argv.indexOf('--remote-control') + 1]).toBe('Lead: runtime');
    expect(argv[argv.indexOf('--append-system-prompt') + 1]).toMatch(/^You are pl:runtime, the Project Lead/);
    expect(argv.join('\n')).toContain('Interaction mode: socratic.\nOne question per turn.'); // the prompt spans lines
    expect(argv).toContain('-it');
    expect(argv).not.toContain('--user');
    const sessionMount = argv.find((a) => a.endsWith(',target=/session')) ?? '';
    expect(existsSync(sessionMount.replace(/^type=bind,source=/, '').replace(/,target=\/session$/, ''))).toBe(false);
    expect(existsSync(p.repos[0]?.dir ?? '/nonexistent')).toBe(false); // the checkout is gone too
  });

  it('keeps the session dir with keep, and when the exit hook fails (the transcript is the only copy)', async () => {
    const { bin } = fakeDocker('docker-attach-2');
    const kept = await attach(ports([]), { agentId: 'pl:runtime', engine: engine(bin), mcpUrl: 'http://127.0.0.1:8791/mcp',
      workDir: join(scratch, 'work'), keep: true, stdio: 'ignore', dockerUser: null });
    expect(kept.sessionDir).not.toBeNull();
    expect(existsSync(join(kept.sessionDir ?? '', '.claude', 'projects', '-repo', `${kept.claudeSessionId}.jsonl`))).toBe(true);
    const events: string[] = [];
    const failed = await attach(ports(events), { agentId: 'pl:runtime', engine: engine(bin), mcpUrl: 'http://127.0.0.1:8791/mcp',
      workDir: join(scratch, 'work'), stdio: 'ignore', dockerUser: null, onExit: () => { throw new Error('thread store down'); } });
    expect(failed.hookError).toBe('thread store down');
    expect(failed.sessionDir).not.toBeNull();
    expect(events.at(-1)).toBe('close:gate-session-1'); // the session is closed anyway
  });

  it('closes the session and cleans up when the launch fails', async () => {
    const events: string[] = [];
    const r = await attach(ports(events), { agentId: 'pl:runtime', engine: engine(join(scratch, 'no-such-docker')), mcpUrl: 'http://x/mcp',
      workDir: join(scratch, 'work'), stdio: 'ignore', dockerUser: null });
    expect(r.exitCode).toBeNull();
    expect(r.transcript.turns).toEqual([]);
    expect(events).toEqual(['checkout', 'open', 'close:gate-session-1']);
  });

  it('the constants: hours of TTL (under the gate\'s 24 h cap) and a budget well above a consult\'s', () => {
    expect(ATTACH_TTL_SECONDS).toBeGreaterThanOrEqual(4 * 3600);
    expect(ATTACH_TTL_SECONDS).toBeLessThanOrEqual(24 * 3600);
    expect(ATTACH_BUDGET_TOKENS).toBeGreaterThan(400_000);
  });
});

describe.skipIf(!TEST_DB_URL)('sbrain attach, CLI path (live database, stand-in docker)', () => {
  it('mints an owner session for pl:runtime (cli, owner priority, TTL, budget, memory.propose only) and closes it on exit', async () => {
    const db = await freshDb();
    try {
      const world = await loadWorld(DEFAULT_WORLD_DIR);
      await seedWorld(db.sql, world);
      const cfg = loadInstanceConfig({ SBRAIN_ENV: 'dev', SBRAIN_DATA_DIR: join(scratch, 'cli-data'), SBRAIN_MIRRORS_DIR: join(scratch, 'cli-mirrors') });
      await buildSyntheticRepo(join(REPO_ROOT, 'fixtures', 'synthetic', 'repos', 'runtime-synth'), mirrorDir(cfg.mirrorsDir, 'test-org/runtime-synth'));
      const { bin, argvFile } = fakeDocker('docker-cli');
      const lines: string[] = [];
      let atExit: { open: boolean; budget: string; origin: string; priority: string; actions: string[]; ttlS: number } | null = null;
      const args = parseAttachArgs(['pl:runtime', '--mode', 'socratic']);
      if (typeof args === 'string') throw new Error(args);
      const { code, result } = await runAttach(args, { sql: db.sql, cfg, systemDir: join(REPO_ROOT, 'system'), mcpUrl: 'http://127.0.0.1:8791/mcp',
        engine: engine(bin), log: createLogger('attach-test'), out: (l) => lines.push(l), err: (l) => lines.push(l), stdio: 'ignore', dockerUser: null,
        async onExit(_t, ctx) {
          const [s] = await db.sql<{ closed_at: Date | null; budget_tokens: string; origin_channel: string; priority: string; allowed_actions: string[]; ttl: number }[]>`
            SELECT closed_at, budget_tokens::text, origin_channel, priority, allowed_actions,
                   extract(epoch FROM expires_at - created_at)::int AS ttl FROM sessions WHERE id = ${ctx.gateSessionId}`;
          atExit = s ? { open: s.closed_at === null, budget: s.budget_tokens, origin: s.origin_channel, priority: s.priority,
            actions: s.allowed_actions, ttlS: s.ttl } : null;
        } });
      expect(code).toBe(0);
      expect(atExit).toEqual({ open: true, budget: String(ATTACH_BUDGET_TOKENS), origin: 'cli', priority: 'owner', actions: ['memory.propose'], ttlS: ATTACH_TTL_SECONDS });
      const [s] = await db.sql<{ closed: boolean; domain: string; agent_id: string }[]>`
        SELECT closed_at IS NOT NULL AS closed, domain, agent_id FROM sessions WHERE id = ${result?.gateSessionId ?? null}`;
      expect(s).toEqual({ closed: true, domain: 'synthetic', agent_id: 'pl:runtime' });
      const argv = readFileSync(argvFile, 'utf8');
      expect(argv).toContain('Interaction mode: socratic.');
      expect(argv).not.toMatch(/postgres:\/\//);
      expect(lines.join('\n')).toMatch(/3 owner turns, 4 Lead turns; gate session .* closed/);
      // Remote Control (D-179, Q16): without the owner's opt-in the flag is passed with a warning (proxy path, no login
      // mounted); opted in without a login, attach refuses before minting a session; opted in with one, it goes direct.
      const rc = parseAttachArgs(['pl:runtime', '--remote-control']);
      if (typeof rc === 'string') throw new Error(rc);
      const rcLines: string[] = [];
      const common = { sql: db.sql, cfg, systemDir: join(REPO_ROOT, 'system'), mcpUrl: 'http://127.0.0.1:8791/mcp', engine: engine(bin),
        log: createLogger('attach-test'), out: () => {}, err: (l: string) => void rcLines.push(l), stdio: 'ignore' as const, dockerUser: null, onExit: null };
      expect((await runAttach(rc, { ...common, env: {} })).code).toBe(0);
      expect(rcLines.join('\n')).toMatch(/needs SBRAIN_LEAD_REMOTE_CONTROL=direct/);
      expect(readFileSync(argvFile, 'utf8')).toContain('ANTHROPIC_BASE_URL');
      expect(readFileSync(argvFile, 'utf8')).not.toContain('.credentials.json');
      const before = (await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM sessions`)[0]?.n;
      expect((await runAttach(rc, { ...common, env: { SBRAIN_LEAD_REMOTE_CONTROL: 'direct' } })).code).toBe(1);
      expect(rcLines.join('\n')).toMatch(/sbrain lead login/);
      expect((await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM sessions`)[0]?.n).toBe(before);
      mkdirSync(join(cfg.dataDir, 'lead-login'), { recursive: true });
      writeFileSync(join(cfg.dataDir, 'lead-login', '.credentials.json'), '{}');
      expect((await runAttach(rc, { ...common, env: { SBRAIN_LEAD_REMOTE_CONTROL: 'direct' } })).code).toBe(0);
      const direct = readFileSync(argvFile, 'utf8');
      expect(direct).toContain('target=/session/.claude/.credentials.json');
      expect(direct).not.toContain('ANTHROPIC_BASE_URL');
      expect(direct).toContain('--remote-control');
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
      expect(n?.n).toBe(3); // the first attach and the two Remote Control runs that launched
    } finally {
      await db.drop();
    }
  });
});

const ttyCheck = process.env['SBRAIN_TEST_ATTACH_TTY'] === '1' && Boolean(TEST_DB_URL);
describe.skipIf(!ttyCheck)('sbrain attach, the real TUI in the container against the mock API (SBRAIN_TEST_ATTACH_TTY=1)', () => {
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
          expect([...q.tools].sort()).toEqual(expectedTools('owner')); // what the model was offered, on every request
          expect(q.systemHas).toEqual({ 'You are pl:runtime': true, 'Interaction mode: socratic': true });
        }
        expect(res.ledger.n).toBe(res.requests.length); // every model call went through the metering proxy
      } finally {
        rmSync(res.work, { recursive: true, force: true });
      }
    }, 300_000);
  }
});
