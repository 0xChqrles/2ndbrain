// The Claude Code plug's commands (D-439; harness/plug.ts, harness/remote.ts):
//
//   project connect <project> [--dir <checkout>]   write the plug for a project (default checkout: a worktree of its
//                        mirror at <data>/worktrees/plug/<project>, branch plug/<project>)
//   mcp [--project <p>]  the stdio MCP bridge a CLI starts once per session (its user-scope server `sbrain`). With no
//                        project: the owner's messages only (find, D-448), for Claude Code, Codex, opencode and agy
//   hook session-start [--project <p>] | hook prompt   the SessionStart and UserPromptSubmit hooks (stdin: the hook's JSON)
//   remote <project> [--setup]   the Remote Control server of a connected project, kept running
//                        (sbrain-remote@<project>.service); --setup runs it once in the terminal for Claude Code's questions
//
// The project of `mcp` and `hook`: --project, else SBRAIN_PROJECT (the settings file sets it), else the connected
// project whose checkout holds the working directory.

import { join } from 'node:path';
import type { Sql } from '../core/db.js';
import type { Logger } from '../core/log.js';
import type { GateDeps } from '../gate/gateway.js';
import { connectProject, contextDirFor, FIND_INSTRUCTIONS, FIND_TOOLS, noteBridge, plugCheckoutDir, plugStateDir, projectOfDir, readRegistry, readTurn, recordTurn,
  removePlugContexts, runBridge, sessionStart, sweepBridges, turnActivation, type BuiltContext, type ConnectResult,
} from '../harness/plug.js';

export const CONNECT_USAGE = `usage: sbrain project connect <project> [--dir <checkout>]
  plug the project into Claude Code (D-439): its sessions get the project context (a SessionStart hook writes
  CLAUDE.local.md), the sbrain MCP tools (memory, messages, drafts) and two skills, without changing a file its
  repository tracks. Default checkout: a worktree of its mirror at <data dir>/worktrees/plug/<project>.
  Then: sudo systemctl enable --now sbrain-remote@<project> (deploy/README.md)`;

/** How a hook or the bridge runs this same sbrain: node, its loader flags (tsx in dev) and the entry file. */
export function sbrainCommand(): string[] {
  const flags: string[] = [];
  const argv = process.execArgv;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (a === '--eval' || a === '-e' || a === '--print' || a === '-p') { i++; continue; }
    if ((a === '--require' || a === '-r' || a === '--import' || a === '--loader') && argv[i + 1] !== undefined) {
      flags.push(a, argv[++i] ?? '');
      continue;
    }
    if (a.startsWith('--require=') || a.startsWith('--import=') || a.startsWith('--loader=')) flags.push(a);
  }
  return [process.execPath, ...flags, process.argv[1] ?? 'sbrain'];
}

function flag(argv: readonly string[], name: string): { value: string | null; rest: string[] } | string {
  const rest: string[] = [];
  let value: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (a === name) {
      const v = argv[++i];
      if (v === undefined || v === '') return `${name} needs a value`;
      value = v;
    } else rest.push(a);
  }
  return { value, rest };
}

async function readStdin(): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as unknown;
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function projectOf(given: string | null, dataDir: string): Promise<string | null> {
  return given ?? (process.env['SBRAIN_PROJECT'] || null) ?? await projectOfDir(dataDir, process.cwd());
}

// ─────────────────────────────── project connect ───────────────────────────────

export interface ConnectDeps {
  sql: Sql;
  dataDir: string;
  mirrorsDir: string;
  systemDir: string;
  /** The sessions' config directory (default: `sbrain lead login`'s). */
  configDir: string;
  claudeBin: string;
  command: readonly string[];
  out: (line: string) => void;
  err: (line: string) => void;
  log?: Logger;
}

export async function runConnect(argv: readonly string[], d: ConnectDeps): Promise<number> {
  const f = flag(argv, '--dir');
  if (typeof f === 'string' || f.rest.length !== 1 || (f.rest[0] ?? '').startsWith('-')) {
    d.err(typeof f === 'string' ? `${f}\n${CONNECT_USAGE}` : CONNECT_USAGE);
    return 64;
  }
  const project = f.rest[0] ?? '';
  const { listProjects, ProjectName } = await import('../orch/projects.js');
  if (!ProjectName.safeParse(project).success) {
    d.err(`invalid project name ${project}`);
    return 64;
  }
  let checkout = f.value;
  if (checkout === null) {
    const [p] = await listProjects(d.sql, project);
    if (!p?.repo) {
      d.err(`no project ${project} with a repo (sbrain project add), or give its checkout with --dir`);
      return 1;
    }
    const { ensureWorktree, mirrorDir } = await import('../harness/repo.js');
    const w = await ensureWorktree({ base: mirrorDir(d.mirrorsDir, p.repo), dir: plugCheckoutDir(d.dataDir, project),
      branch: `plug/${project}`, ...(d.log ? { log: d.log } : {}) });
    checkout = w.dir;
  }
  let r: ConnectResult;
  try {
    r = await connectProject({ project, checkout, dataDir: d.dataDir, configDir: d.configDir, command: d.command,
      skillsDir: join(d.systemDir, 'skills'), claudeBin: d.claudeBin });
  } catch (err) {
    d.err(`connect: ${err instanceof Error ? err.message.slice(0, 300) : 'failed'}`);
    return 1;
  }
  d.out(`connected ${project}: sessions start in ${r.checkout}`);
  d.out(`  settings (hooks, SBRAIN_PROJECT): ${r.settings}`);
  d.out(`  skills: ${r.skills.join(', ')}`);
  d.out(`  ignored by git: ${r.exclude}`);
  d.out(`  MCP server sbrain (user scope): ${r.mcp}`);
  d.out(`next: sudo systemctl enable --now sbrain-remote@${project} (the first time: deploy/README.md, "Projects in the Claude app")`);
  return 0;
}

export async function runConnectCommand(argv: readonly string[], log: Logger): Promise<number> {
  if (argv.length === 0 || argv[0] === 'help' || argv[0] === '--help') {
    process.stdout.write(`${CONNECT_USAGE}\n`);
    return argv.length === 0 ? 64 : 0;
  }
  const { loadInstanceConfig, readCredential, systemDirPath } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const { leadLoginDir } = await import('./attach.js');
  const cfg = loadInstanceConfig();
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_deploy', max: 2 });
  try {
    return await runConnect(argv, { sql, dataDir: cfg.dataDir, mirrorsDir: cfg.mirrorsDir, systemDir: systemDirPath(cfg),
      configDir: process.env['SBRAIN_PLUG_CONFIG_DIR'] || leadLoginDir(cfg.dataDir),
      claudeBin: process.env['SBRAIN_CLAUDE_BIN'] ?? 'claude', command: sbrainCommand(), log,
      out: (l) => process.stdout.write(`${l}\n`), err: (l) => process.stderr.write(`${l}\n`) });
  } finally {
    await sql.end();
  }
}

// ─────────────────────────────── mcp ───────────────────────────────

/** The gate session a project's bridge runs under: its Lead's (the main agent's when it has none), the owner's priority. */
export async function openPlugSession(sql: Sql, gate: GateDeps, project: string | null): Promise<{ sessionId: string; token: string }> {
  const { listProjects, leadAgentId } = await import('../orch/projects.js');
  const { openSession } = await import('../gate/gateway.js');
  const [p] = project === null ? [] : await listProjects(sql, project);
  const lead = project === null ? 'main' : p?.lead ?? leadAgentId(project);
  const [a] = await sql<{ status: string }[]>`SELECT status FROM agents WHERE id = ${lead}`;
  const agentId = a?.status === 'active' ? lead : 'main';
  const s = await openSession(sql, gate, { agentId, domain: p?.domain ?? 'work', originChannel: 'cli', priority: 'owner' });
  return { sessionId: s.id, token: s.token };
}

export async function runMcpCommand(argv: readonly string[], log: Logger): Promise<number> {
  const f = flag(argv, '--project');
  if (typeof f === 'string' || f.rest.length > 0) {
    process.stderr.write('usage: sbrain mcp [--project <project>]   (a CLI starts it: a stdio MCP server; no project: the owner\'s messages)\n');
    return 64;
  }
  const { loadInstanceConfig, readCredential, serviceAddresses } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const { gateRegistry } = await import('../gate/actions.js');
  const { closeSession } = await import('../gate/gateway.js');
  const { haltSentinelPath } = await import('../halt/sentinel.js');
  const cfg = loadInstanceConfig();
  const project = await projectOf(f.value, cfg.dataDir);
  const stateDir = plugStateDir(cfg.dataDir);
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_gate', max: 1 });
  const gate: GateDeps = { registry: gateRegistry(), timeZone: 'UTC', haltSentinel: haltSentinelPath() };
  const claudePid = process.ppid;
  const envSession = process.env['CLAUDE_CODE_SESSION_ID'] || null;
  let note: string | null = null;
  // Claude Code ends its stdio servers with SIGINT; a parent that died leaves us under init: both end the input.
  const end = (): void => { process.stdin.destroy(); };
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(s, end);
  const orphan = setInterval(() => { if (process.ppid !== claudePid) end(); }, 1_000);
  orphan.unref();
  try {
    await sweepBridges(stateDir, (id) => closeSession(sql, id)).catch(() => 0);
    const r = await runBridge({
      input: process.stdin, output: process.stdout, gateUrl: serviceAddresses().mcpUrl, log,
      ...(project === null ? { offer: { tools: FIND_TOOLS, instructions: FIND_INSTRUCTIONS } } : {}),
      open: async () => {
        const s = await openPlugSession(sql, gate, project);
        note = await noteBridge(stateDir, s.sessionId, process.pid);
        log.info('plug bridge: gate session open', { project, session: s.sessionId });
        return s;
      },
      close: (id) => closeSession(sql, id),
      activation: async () => {
        const t = await readTurn(stateDir, { pid: claudePid, session: envSession });
        return t ? turnActivation(t) : null;
      },
    });
    log.info('plug bridge: closed', { project, session: r.sessionId, requests: r.requests });
    return 0;
  } finally {
    clearInterval(orphan);
    if (note) await import('node:fs/promises').then((fs) => fs.rm(note ?? '', { force: true }));
    await sql.end({ timeout: 2 });
  }
}

// ─────────────────────────────── hooks ───────────────────────────────

export interface ContextBuildDeps {
  sql: Sql;
  knowledgeDir: string | null;
  mirrorsDir: string | null;
  timeZone: string;
  now: () => Date;
}

export async function buildForSession(d: ContextBuildDeps, project: string): Promise<BuiltContext> {
  const { buildProjectContext } = await import('../orch/context.js');
  const c = await buildProjectContext({ sql: d.sql, knowledgeDir: d.knowledgeDir, mirrorsDir: d.mirrorsDir, now: d.now(),
    timeZone: d.timeZone }, project);
  return { project: c.project, text: c.text, hash: c.hash, parts: c.parts };
}

export async function runHookCommand(argv: readonly string[], log: Logger): Promise<number> {
  const [which, ...rest] = argv;
  const f = flag(rest, '--project');
  if ((which !== 'session-start' && which !== 'prompt') || typeof f === 'string' || f.rest.length > 0) {
    process.stderr.write('usage: sbrain hook session-start [--project <p>] | hook prompt   (Claude Code runs them; stdin: the hook\'s JSON)\n');
    return 64;
  }
  const input = await readStdin();
  const { loadInstanceConfig } = await import('../core/config.js');
  const cfg = loadInstanceConfig();
  const stateDir = plugStateDir(cfg.dataDir);
  const envSession = process.env['CLAUDE_CODE_SESSION_ID'] || null;
  if (which === 'prompt') {
    // The turn only: this runs before every owner message, so it reads no database.
    await recordTurn(stateDir, input, { pid: process.ppid, envSession });
    return 0;
  }
  await recordTurn(stateDir, input, { pid: process.ppid, envSession, start: true });
  const project = await projectOf(f.value, cfg.dataDir);
  if (project === null) {
    process.stderr.write('sbrain hook: no project\n');
    return 0; // a hook that fails must not stop the session
  }
  const { readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const { haltSentinelPath, sentinelPresent } = await import('../halt/sentinel.js');
  const { loadOwnerSettings } = await import('../orch/support.js');
  const sentinel = haltSentinelPath();
  if (sentinelPresent(sentinel)) {
    process.stderr.write('sbrain is halted: no project context\n');
    return 0;
  }
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_gate', max: 2 });
  try {
    const { timeZone } = await loadOwnerSettings(sql, { gate: { registry: undefined as never, timeZone: process.env['SBRAIN_TIME_ZONE'] ?? 'UTC' } });
    const cwd = typeof input['cwd'] === 'string' && input['cwd'] !== '' ? input['cwd'] : process.cwd();
    const r = await sessionStart(input, { stateDir, log, halted: () => sentinelPresent(sentinel), dir: await contextDirFor(cfg.dataDir, project, cwd),
      build: () => buildForSession({ sql, knowledgeDir: cfg.knowledgeDir, mirrorsDir: cfg.mirrorsDir, timeZone, now: () => new Date() }, project) });
    if (r.stdout !== '') process.stdout.write(`${r.stdout}\n`);
    log.info('plug hook: session start', { project, source: typeof input['source'] === 'string' ? input['source'] : null,
      file: r.file !== null, delta: r.delta });
    return 0;
  } finally {
    await sql.end({ timeout: 2 });
  }
}

// ─────────────────────────────── remote ───────────────────────────────

export async function runRemoteCommand(argv: readonly string[], log: Logger): Promise<number> {
  const setup = argv.includes('--setup');
  const args = argv.filter((a) => a !== '--setup');
  if (args.length !== 1 || (args[0] ?? '').startsWith('-')) {
    process.stderr.write('usage: sbrain remote <project> [--setup]   the Remote Control server of a connected project '
      + '(sbrain-remote@<project>.service); --setup: once, in a terminal, to answer Claude Code\'s trust and enable questions\n');
    return 64;
  }
  const project = args[0] ?? '';
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { haltSentinelPath, sentinelPresent } = await import('../halt/sentinel.js');
  const { leadLoggedIn, leadLoginDir } = await import('./attach.js');
  const { superviseRemote } = await import('../harness/remote.js');
  const cfg = loadInstanceConfig();
  const entry = (await readRegistry(cfg.dataDir))[project];
  if (!entry) {
    process.stderr.write(`project ${project} is not connected: sbrain project connect ${project}\n`);
    return 78; // EX_CONFIG: the unit does not restart it (RestartPreventExitStatus)
  }
  const configDir = process.env['SBRAIN_PLUG_CONFIG_DIR'] || leadLoginDir(cfg.dataDir);
  if (!process.env['SBRAIN_PLUG_CONFIG_DIR'] && !(await leadLoggedIn(cfg.dataDir))) {
    process.stderr.write('Remote Control needs the owner\'s Claude login: sbrain lead login\n');
    return 78;
  }
  const claudeBin = process.env['SBRAIN_CLAUDE_BIN'] ?? 'claude';
  if (setup) {
    // The same launch in the owner's terminal, once: Claude Code asks to trust the checkout and to enable Remote Control.
    // It is supervised as the unit's is (a halt kills its tree, a forget restarts it), but never started again.
    if (sentinelPresent(haltSentinelPath())) {
      process.stderr.write('sbrain is halted (sbrain resume --confirm)\n');
      return 75;
    }
    process.stderr.write(`answer y to the trust and enable questions, check the server registers, then Ctrl-C and run: `
      + `sudo systemctl enable --now sbrain-remote@${project}\n`);
  }
  // Forgets, when the database is there (a halt needs none of it).
  let sql: Sql | null = null;
  try {
    const { createPool } = await import('../core/db.js');
    sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_gate', max: 1 });
  } catch {
    sql = null;
  }
  const { lastForget } = await import('../gate/forget.js');
  const sup = superviseRemote({ project, checkout: entry.checkout, settingsFile: entry.settings, configDir,
    claudeBin, sentinel: haltSentinelPath(), log, terminal: setup,
    ...(sql ? { forgetSeq: () => lastForget(sql as Sql) } : {}),
    onForget: async () => { await removePlugContexts(cfg.dataDir); },
    knowledgeHead: async () => (await import('../orch/quick.js')).knowledgeHead(cfg.knowledgeDir) });
  const stop = (): void => sup.stop();
  // In the terminal the server reads Ctrl-C itself (it shares the terminal's process group): this process outlives it.
  if (setup) process.on('SIGINT', () => {});
  for (const s of setup ? ['SIGTERM', 'SIGHUP'] as const : ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(s, stop);
  await sup.done;
  await sql?.end({ timeout: 2 });
  return setup ? sup.exitCode() ?? 0 : 0;
}
