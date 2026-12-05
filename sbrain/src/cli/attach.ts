// `sbrain attach pl:<project>`: the CLI side of the owner's interactive Lead session (ARCHITECTURE.md §5.6; the
// harness is src/harness/attach.ts). This process holds the DB, mints the gate session, prepares the Lead's worktree
// and watches the halt sentinel while the session runs (D-273). `sbrain serve` must be running: the Lead reaches the
// metering proxy and the gate MCP endpoint on the addresses serve listens on (serviceAddresses, src/core/config.ts).
//
//   attach pl:<project> [--mode <m>] [--remote-control [name]] [--quick]

import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionCharter } from '../core/agents.js';
import type { InstanceConfig } from '../core/config.js';
import type { Sql } from '../core/db.js';
import type { Logger } from '../core/log.js';
import { gateRegistry } from '../gate/actions.js';
import { closeSession, isHalted, openSession, type GateDeps } from '../gate/gateway.js';
import { ATTACH_BUDGET_TOKENS, ATTACH_TTL_SECONDS, attach, remoteControlName, type AttachExitHook, type AttachResult,
} from '../harness/attach.js';
import type { ClaudeCliEngine } from '../harness/claude.js';
import { fetchMirror, leadWorkspace, leaseLeadWorktree, mirrorDir } from '../harness/repo.js';
import { l0Directives } from '../gate/claims.js';
import { isClaudeLane, type ClaudeLane } from '../core/lanes.js';
import { exhaustedText, type LanePicker } from '../llmproxy/picker.js';
import { listProjects } from '../orch/projects.js';
import { appendMessage, enqueueThreadClose, openThread } from '../orch/threads.js';

/** How long attach waits for a consult or turn running in the Lead's worktree before taking a side one [ASSUMPTION]. */
const ATTACH_LEASE_WAIT_MS = 30_000;

export const ATTACH_USAGE = `usage: sbrain attach pl:<project> [--mode <m>] [--remote-control [name]] [--quick]
  an interactive Claude Code session with the project's Lead: full tools, in its own writable worktree
  --mode <m>              append the interaction mode card system/modes/<m>.md to the system prompt
  --remote-control [name] start the session with Remote Control (default name "Lead: <project>")
  --quick                 Opus instead of Fable at high effort`;

export interface AttachArgs {
  project: string;
  mode: string | null;
  remoteControl: string | null;
  quick: boolean;
}

/** Parses the arguments; a string is a usage error. `--remote-control` takes the next argument as its name unless it is an option or `pl:…`. */
export function parseAttachArgs(argv: readonly string[]): AttachArgs | string {
  let target: string | null = null;
  let mode: string | null = null;
  let remoteControl: string | null = null;
  let quick = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (a === '--mode') {
      const v = argv[++i];
      if (v === undefined) return '--mode needs a value';
      mode = v;
    } else if (a === '--remote-control' || a === '--rc') {
      const next = argv[i + 1];
      remoteControl = next !== undefined && !next.startsWith('-') && !next.startsWith('pl:') ? (i++, next) : '';
    } else if (a.startsWith('--remote-control=')) {
      remoteControl = a.slice('--remote-control='.length);
    } else if (a === '--quick') quick = true;
    else if (a.startsWith('-')) return `unknown option ${a}`;
    else if (target === null) target = a;
    else return `unexpected argument ${a}`;
  }
  const m = /^pl:([a-z0-9][a-z0-9_-]{0,31})$/.exec(target ?? '');
  if (!m?.[1]) return 'attach needs a Lead: pl:<project>';
  if (mode !== null && !/^[a-z][a-z0-9-]{0,31}$/.test(mode)) return 'invalid mode name';
  if (remoteControl !== null && remoteControl.length > 100) return 'the Remote Control name is too long';
  return { project: m[1], mode, remoteControl: remoteControl === '' ? remoteControlName(m[1]) : remoteControl, quick };
}

/** A mode card's body: the text after its YAML frontmatter (the machine parts are the validator's, §5.7). */
export function modeCardBody(text: string): string {
  const m = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text);
  return (m ? text.slice(m[0].length) : text).trim();
}

export interface AttachCommandDeps {
  sql: Sql;
  cfg: InstanceConfig;
  /** Absolute system dir (modes are read from `<systemDir>/modes/<m>.md`). */
  systemDir: string;
  engine: ClaudeCliEngine;
  mcpUrl: string;
  haltSentinel?: string;
  log: Logger;
  out: (line: string) => void;
  err: (line: string) => void;
  /**
   * Called with the harvested transcript before the session closes. Default (`threadExitHook`): store it as a thread
   * (surface `attach`, or `remote` with Remote Control) and queue `thread.close`, so serve makes the recap card.
   */
  onExit?: AttachExitHook | null;
  /** The environment the opt-ins are read from (default process.env). */
  env?: NodeJS.ProcessEnv;
  /** Tests: no terminal, a stand-in claude. */
  stdio?: 'inherit' | 'ignore';
  /** The session's parent env (default process.env). */
  parentEnv?: NodeJS.ProcessEnv;
  /**
   * The lane picker over the plans (D-293): the session runs on the plan it names, and attach says so and stops when
   * both are at their reserve (plan L7). Absent (tests): the default plan.
   */
  picker?: LanePicker | null;
}

export async function runAttach(args: AttachArgs, d: AttachCommandDeps): Promise<{ code: number; result: AttachResult | null }> {
  const { sql, log } = d;
  const agentId = `pl:${args.project}`;
  const [project] = await listProjects(sql, args.project);
  if (!project?.repo) {
    d.err(`no project ${args.project} with a repo (sbrain project add, or sim seed for the synthetic world)`);
    return { code: 1, result: null };
  }
  if (project.lead !== null && project.lead !== agentId) {
    d.err(`project ${args.project}'s Lead is ${project.lead}, not ${agentId}`);
    return { code: 1, result: null };
  }
  const gate: GateDeps = { registry: gateRegistry(), timeZone: 'UTC', ...(d.haltSentinel ? { haltSentinel: d.haltSentinel } : {}) };
  if (await isHalted(sql, gate)) {
    d.err('sbrain is halted (sbrain resume --confirm)');
    return { code: 1, result: null };
  }
  let modeCard: { id: string; body: string } | null = null;
  if (args.mode !== null) {
    const text = await readFile(join(d.systemDir, 'modes', `${args.mode}.md`), 'utf8').catch(() => null);
    if (text === null) {
      d.err(`no mode card system/modes/${args.mode}.md`);
      return { code: 64, result: null };
    }
    modeCard = { id: args.mode, body: modeCardBody(text) };
  }
  // Remote Control (D-179, Q16): Claude Code 2.1.332 enables it only on a full-scope login talking to
  // api.anthropic.com, so it means skipping the metering proxy. That is the owner's call: SBRAIN_LEAD_REMOTE_CONTROL=direct
  // plus a login made with `sbrain lead login`. Otherwise the flag is passed and the CLI ignores it.
  let direct: { configDir: string } | null = null;
  if (args.remoteControl !== null) {
    if ((d.env ?? process.env)['SBRAIN_LEAD_REMOTE_CONTROL'] !== 'direct') {
      d.err('note: Remote Control needs SBRAIN_LEAD_REMOTE_CONTROL=direct (Q16): without it Claude Code ignores --remote-control '
        + 'while the Lead goes through the metering proxy');
    } else if (!(await leadLoggedIn(d.cfg.dataDir))) {
      d.err('Remote Control needs the owner\'s login: run `sbrain lead login` first');
      return { code: 1, result: null };
    } else {
      // The session runs on the login's config directory, which holds its credentials and account record (D-179).
      direct = { configDir: leadLoginDir(d.cfg.dataDir) };
      d.err('Remote Control: this session talks to Anthropic directly on your login (no per-session budget or ledger rows)');
    }
  }
  let charter: string;
  try {
    charter = sessionCharter(agentId, d.systemDir);
  } catch (err) {
    d.err(err instanceof Error ? err.message : String(err));
    return { code: 1, result: null };
  }
  // The plan (plan L7, D-293): the owner's TUI runs on the plans only, the one the picker names for its model's route. A
  // direct (Remote Control) session runs on the owner's own login, outside the plans and the proxy: no pick.
  let lane: ClaudeLane | undefined;
  if (d.picker && direct === null) {
    const pick = await d.picker.pick({ route: args.quick ? 'lead' : 'lead_thorough', priority: 'owner', only: ['claude-plans'], harness: 'claude' });
    if (pick.kind === 'queue') {
      d.err(`both Claude plans are at their reserve (${exhaustedText(pick.until)}): the proxy would refuse this session`);
      return { code: 75, result: null }; // EX_TEMPFAIL
    }
    if (isClaudeLane(pick.lane)) lane = pick.lane;
  }
  const engine: ClaudeCliEngine = lane ? { ...d.engine, lane } : d.engine;
  const directives = (await l0Directives(sql, { domain: project.domain, projectId: project.id })).map((x) => x.text);
  const onExit = d.onExit === undefined ? threadExitHook(sql, { domain: project.domain, projectId: project.id,
    surface: args.remoteControl !== null ? 'remote' : 'attach' }) : d.onExit;
  const mirror = mirrorDir(d.cfg.mirrorsDir, project.repo);
  const result = await attach({
    async worktree() {
      const f = await fetchMirror(mirror, { timeoutMs: 15_000 });
      if (f.status === 'failed') log.warn('mirror fetch failed; using the mirror as it is', { project: project.id, reason: f.reason ?? null });
      // Held for the whole session; a consult or turn running in it gets a while to finish first (D-274).
      const repo = await leaseLeadWorktree({ base: mirror, ...leadWorkspace(join(d.cfg.dataDir, 'worktrees'), agentId), log,
        waitMs: ATTACH_LEASE_WAIT_MS });
      if (repo.side) d.err(`the Lead is busy in another session: this one works in a side worktree on ${repo.branch}`);
      return repo;
    },
    async openSession() {
      const s = await openSession(sql, gate, { agentId, domain: project.domain, originChannel: 'cli', priority: 'owner',
        ttlSeconds: ATTACH_TTL_SECONDS, budgetTokens: ATTACH_BUDGET_TOKENS, lane: lane ?? null });
      return { sessionId: s.id, token: s.token };
    },
    closeSession: (id) => closeSession(sql, id),
  }, {
    agentId, charter, engine, mcpUrl: d.mcpUrl, model: args.quick ? 'quick' : 'thorough', modeCard,
    remoteControl: args.remoteControl, direct, log, directives, ...(onExit ? { onExit } : {}),
    ...(d.haltSentinel ? { haltSentinel: d.haltSentinel } : {}),
    ...(d.stdio ? { stdio: d.stdio } : {}), ...(d.parentEnv ? { parentEnv: d.parentEnv } : {}),
  });
  const owner = result.transcript.turns.filter((t) => t.role === 'owner').length;
  d.out(`attach ended (exit ${result.exitCode ?? 'signal'}${result.halted ? ', halted' : ''}): ${owner} owner turns, `
    + `${result.transcript.turns.length - owner} Lead turns; gate session ${result.gateSessionId} closed`
    + `${result.transcriptPath ? `; transcript in ${result.transcriptPath}` : ''}`);
  if (result.hookError) d.err(`exit hook failed: ${result.hookError}`);
  return { code: result.exitCode === 0 && !result.hookError ? 0 : 1, result };
}

/**
 * The default exit hook: the transcript's turns become a thread (owner turns as the owner typed them, the Lead's as
 * its replies), closed and handed to serve's `thread.close` (captures → recap card in Telegram). Owner turns come from
 * the CLI's own JSONL record. With full tools the Lead could write that file too, so its provenance rests on the
 * Lead, not on a tool limit (D-180's guarantee is withdrawn with D-239, D-273).
 */
export function threadExitHook(sql: Sql, o: { domain: string; projectId: string; surface: 'attach' | 'remote' }): AttachExitHook {
  return async (transcript, ctx) => {
    if (!transcript.turns.some((t) => t.role === 'owner')) return;
    const threadId = await openThread(sql, { agentId: ctx.agentId, surface: o.surface, mode: ctx.mode ?? 'discuss',
      domain: o.domain, projectId: o.projectId });
    for (const t of transcript.turns) {
      if (t.text.trim() === '') continue;
      await appendMessage(sql, threadId, { author: t.role === 'owner' ? 'owner' : 'agent', text: t.text,
        at: t.at === null ? null : new Date(t.at), mode: ctx.mode ?? null });
    }
    await enqueueThreadClose(sql, threadId);
  };
}

/** Where `sbrain lead login` keeps the owner's full-scope Claude login for direct (Remote Control) sessions. */
export function leadLoginDir(dataDir: string): string {
  return join(dataDir, 'lead-login');
}
export function leadLoginCredentials(dataDir: string): string {
  return join(leadLoginDir(dataDir), '.credentials.json');
}

/**
 * Whether `sbrain lead login` completed: the credentials file (Linux), or the login's account record in the config
 * dir's global config (macOS keeps the credentials in the Keychain) [UNVERIFIED on 2.1.332 for macOS].
 */
export async function leadLoggedIn(dataDir: string): Promise<boolean> {
  if (existsSync(leadLoginCredentials(dataDir))) return true;
  try {
    const cfg = JSON.parse(await readFile(join(leadLoginDir(dataDir), '.claude.json'), 'utf8')) as { oauthAccount?: unknown };
    return cfg.oauthAccount !== undefined && cfg.oauthAccount !== null;
  } catch {
    return false;
  }
}

/**
 * `sbrain lead login`: the owner logs in to Claude once (`claude auth login`, interactive, the host's CLI) into a
 * dedicated config directory (0700) that direct-mode attach sessions run on (D-179). Consults and chats never use it.
 */
export async function runLeadLogin(argv: readonly string[]): Promise<number> {
  if (argv.length > 0) {
    process.stderr.write('usage: sbrain lead login\n');
    return 64;
  }
  const { loadInstanceConfig } = await import('../core/config.js');
  const { chmod } = await import('node:fs/promises');
  const { spawn } = await import('node:child_process');
  const cfg = loadInstanceConfig(process.env);
  const dir = leadLoginDir(cfg.dataDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CONFIG_DIR: dir, DISABLE_AUTOUPDATER: '1' };
  for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL']) delete env[k];
  const code = await new Promise<number>((resolve) => {
    // Without a terminal, `claude auth login` prints the sign-in URL and reads the code from stdin ("Paste code here").
    const p = spawn(process.env['SBRAIN_CLAUDE_BIN'] ?? 'claude', ['auth', 'login'], { stdio: 'inherit', env });
    p.once('error', () => resolve(1));
    p.once('close', (c) => resolve(c ?? 1));
  });
  if (code !== 0 || !(await leadLoggedIn(cfg.dataDir))) {
    process.stderr.write(`login did not complete (exit ${code}); no login in ${dir}\n`);
    return 1;
  }
  const credentials = leadLoginCredentials(cfg.dataDir);
  if (existsSync(credentials)) await chmod(credentials, 0o600);
  process.stdout.write(`logged in (config directory ${dir}). Enable with SBRAIN_LEAD_REMOTE_CONTROL=direct, then `
    + '`sbrain attach pl:<project> --remote-control`.\n');
  return 0;
}

/** `sbrain attach …` from the command line: config, credentials, the pool, a reachability check of serve. */
export async function runAttachCommand(argv: readonly string[], log: Logger): Promise<number> {
  const args = parseAttachArgs(argv);
  if (typeof args === 'string') {
    process.stderr.write(`${args}\n${ATTACH_USAGE}\n`);
    return 64;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write('attach needs a terminal (stdin and stdout)\n');
    return 64;
  }
  const { loadInstanceConfig, readCredential, serviceAddresses, systemDirPath } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const { haltSentinelPath } = await import('../halt/sentinel.js');
  const env = process.env;
  const cfg = loadInstanceConfig(env);
  // The Lead's two session routes of this instance's models.yaml (D-286): a bad file stops here.
  let models: import('../runner/models.js').Models;
  try {
    models = (await import('../runner/models.js')).loadCheckedModels(systemDirPath(cfg), { sessions: true });
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return 78;
  }
  // The owner's sessions run on the plans only (plan L7), on the plan the picker names (D-293).
  const { claudeCredentials, loadLanes, NO_CLAUDE_PLAN, poolLanes, CLAUDE_PLAN_LANES } = await import('../core/lanes.js');
  const lanes = await loadLanes(cfg, env);
  const credentials = claudeCredentials(lanes, { plansOnly: true });
  if (Object.keys(credentials).length === 0) {
    process.stderr.write(`${NO_CLAUDE_PLAN}\n`);
    return 78;
  }
  const { parseShedPolicy } = await import('../llmproxy/usage.js');
  const shed = parseShedPolicy(env['SBRAIN_PLAN_SHED']);
  if (shed === null) {
    process.stderr.write('SBRAIN_PLAN_SHED must look like event=0.95,owner=0.95,mission=0.90\n');
    return 78;
  }
  const pool = poolLanes(lanes);
  const addr = serviceAddresses(env);
  for (const url of [addr.proxyUrl, addr.mcpUrl]) {
    // Any HTTP answer will do (the MCP endpoint says 401 without a token); a refused connection means no serve.
    const up = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(3_000) }).then(() => true, () => false);
    if (!up) {
      process.stderr.write(`sbrain serve is not reachable at ${url} (scripts/dev up)\n`);
      return 69; // EX_UNAVAILABLE
    }
  }
  const sql = createPool({ url: await readCredential('db-url', cfg, env), role: 'sbrain_deploy', max: 2 });
  try {
    const { createLanePicker } = await import('../llmproxy/picker.js');
    const picker = createLanePicker({ sql, models, policy: shed,
      lanes: { claude: pool.claude.filter((c) => CLAUDE_PLAN_LANES.includes(c.lane)), codex: [], gemini: null } });
    const { code } = await runAttach(args, {
      sql, cfg, systemDir: systemDirPath(cfg), mcpUrl: addr.mcpUrl, haltSentinel: haltSentinelPath(env), log, picker,
      engine: { kind: 'claude-cli', proxyUrl: addr.proxyUrl, credentials, claudeBin: env['SBRAIN_CLAUDE_BIN'] ?? 'claude', models },
      out: (l) => process.stdout.write(`${l}\n`), err: (l) => process.stderr.write(`${l}\n`),
    });
    return code;
  } finally {
    await sql.end({ timeout: 2 });
  }
}
