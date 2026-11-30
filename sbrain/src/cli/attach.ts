// `sbrain attach pl:<project>`: the CLI side of the owner's interactive Lead session (ARCHITECTURE.md §5.6; the
// harness is src/harness/attach.ts). This process is sbrain: it holds the DB and mints the gate session; the
// container gets only what claude-cli consults get (the subscription token, the proxy URL, its session token and the
// MCP URL; D-113). `sbrain serve` must be running: the Lead reaches the metering proxy and the gate MCP endpoint on
// the addresses serve listens on (serviceAddresses, src/core/config.ts).
//
//   attach pl:<project> [--mode <m>] [--remote-control [name]] [--quick] [--keep]

import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { InstanceConfig } from '../core/config.js';
import type { Sql } from '../core/db.js';
import type { Logger } from '../core/log.js';
import { gateRegistry } from '../gate/actions.js';
import { closeSession, isHalted, openSession, type GateDeps } from '../gate/gateway.js';
import { ATTACH_BUDGET_TOKENS, ATTACH_TTL_SECONDS, attach, remoteControlName, type AttachExitHook, type AttachResult,
} from '../harness/attach.js';
import type { ClaudeCliEngine } from '../harness/claude.js';
import { fetchMirror, mirrorDir, prepareRepo } from '../harness/repo.js';
import { l0Directives } from '../gate/claims.js';
import { listProjects } from '../orch/projects.js';
import { appendMessage, enqueueThreadClose, openThread } from '../orch/threads.js';

export const ATTACH_USAGE = `usage: sbrain attach pl:<project> [--mode <m>] [--remote-control [name]] [--quick] [--keep]
  an interactive Claude Code session with the project's Lead, in its container, on a read-only checkout
  --mode <m>              append the interaction mode card system/modes/<m>.md to the system prompt
  --remote-control [name] start the session with Remote Control (default name "Lead: <project>")
  --quick                 Sonnet instead of Opus at high effort
  --keep                  keep the session directory (the Claude Code transcript) after exit`;

export interface AttachArgs {
  project: string;
  mode: string | null;
  remoteControl: string | null;
  quick: boolean;
  keep: boolean;
}

/** Parses the arguments; a string is a usage error. `--remote-control` takes the next argument as its name unless it is an option or `pl:…`. */
export function parseAttachArgs(argv: readonly string[]): AttachArgs | string {
  let target: string | null = null;
  let mode: string | null = null;
  let remoteControl: string | null = null;
  let quick = false;
  let keep = false;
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
    else if (a === '--keep') keep = true;
    else if (a.startsWith('-')) return `unknown option ${a}`;
    else if (target === null) target = a;
    else return `unexpected argument ${a}`;
  }
  const m = /^pl:([a-z0-9][a-z0-9_-]{0,31})$/.exec(target ?? '');
  if (!m?.[1]) return 'attach needs a Lead: pl:<project>';
  if (mode !== null && !/^[a-z][a-z0-9-]{0,31}$/.test(mode)) return 'invalid mode name';
  if (remoteControl !== null && remoteControl.length > 100) return 'the Remote Control name is too long';
  return { project: m[1], mode, remoteControl: remoteControl === '' ? remoteControlName(m[1]) : remoteControl, quick, keep };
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
  /** Tests: no terminal, a stand-in docker. */
  stdio?: 'inherit' | 'ignore';
  dockerUser?: string | null;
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
  let direct: { credentials: string; account: Record<string, unknown> | null } | null = null;
  if (args.remoteControl !== null) {
    const credentials = leadLoginCredentials(d.cfg.dataDir);
    if ((d.env ?? process.env)['SBRAIN_LEAD_REMOTE_CONTROL'] !== 'direct') {
      d.err('note: Remote Control needs SBRAIN_LEAD_REMOTE_CONTROL=direct (Q16): without it Claude Code ignores --remote-control '
        + 'while the Lead goes through the metering proxy');
    } else if (!existsSync(credentials)) {
      d.err('Remote Control needs the owner\'s login: run `sbrain lead login` first');
      return { code: 1, result: null };
    } else {
      // The login's account record (organization), which Remote Control checks; never shown to the Lead (Read denied).
      let account: Record<string, unknown> | null = null;
      try {
        const cfg = JSON.parse(await readFile(join(leadLoginDir(d.cfg.dataDir), '.claude.json'), 'utf8')) as { oauthAccount?: Record<string, unknown> };
        account = cfg.oauthAccount ?? null;
      } catch { /* no account record: Remote Control may refuse ("unable to determine your organization") */ }
      direct = { credentials, account };
      d.err('Remote Control: this session talks to Anthropic directly on your login (no per-session budget or ledger rows)');
    }
  }
  const directives = (await l0Directives(sql, { domain: project.domain, projectId: project.id })).map((x) => x.text);
  const onExit = d.onExit === undefined ? threadExitHook(sql, { domain: project.domain, projectId: project.id,
    surface: args.remoteControl !== null ? 'remote' : 'attach' }) : d.onExit;
  const workDir = join(d.cfg.dataDir, 'attach');
  await mkdir(workDir, { recursive: true, mode: 0o700 });
  const mirror = mirrorDir(d.cfg.mirrorsDir, project.repo);
  const result = await attach({
    async checkout() {
      const f = await fetchMirror(mirror, { timeoutMs: 15_000 });
      if (f.status === 'failed') log.warn('mirror fetch failed; using the mirror as it is', { project: project.id, reason: f.reason ?? null });
      return prepareRepo({ source: mirror, parentDir: workDir });
    },
    async openSession() {
      const s = await openSession(sql, gate, { agentId, domain: project.domain, originChannel: 'cli', priority: 'owner',
        ttlSeconds: ATTACH_TTL_SECONDS, budgetTokens: ATTACH_BUDGET_TOKENS });
      return { sessionId: s.id, token: s.token };
    },
    closeSession: (id) => closeSession(sql, id),
  }, {
    agentId, engine: d.engine, mcpUrl: d.mcpUrl, workDir, model: args.quick ? 'quick' : 'thorough', modeCard,
    remoteControl: args.remoteControl, direct, keep: args.keep, log, directives, ...(onExit ? { onExit } : {}),
    ...(d.stdio ? { stdio: d.stdio } : {}), ...(d.dockerUser !== undefined ? { dockerUser: d.dockerUser } : {}),
  });
  const owner = result.transcript.turns.filter((t) => t.role === 'owner').length;
  d.out(`attach ended (exit ${result.exitCode ?? 'signal'}): ${owner} owner turns, ${result.transcript.turns.length - owner} Lead turns`
    + `; gate session ${result.gateSessionId} closed${result.sessionDir ? `; transcript kept in ${result.sessionDir}` : ''}`);
  if (result.hookError) d.err(`exit hook failed: ${result.hookError}`);
  return { code: result.exitCode === 0 && !result.hookError ? 0 : 1, result };
}

/**
 * The default exit hook: the transcript's turns become a thread (owner turns as the owner typed them, the Lead's as
 * its replies), closed and handed to serve's `thread.close` (captures → recap card in Telegram). Owner turns come from
 * the CLI's own JSONL record: the Lead has no tool that writes it (Read/Grep/Glob only), which is what the host-side
 * pty record guarded against in §5.6 (D-180).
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
 * `sbrain lead login`: the owner logs in to Claude once (`claude auth login`, interactive, in the agent image) into a
 * dedicated config directory (0700) that only direct-mode attach sessions mount, and only its credentials file
 * (D-179). Never mounted into consult, chat or task containers.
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
  const image = process.env['SBRAIN_AGENT_IMAGE'] ?? 'sbrain-agent:dev';
  const user = process.platform === 'linux' && process.getuid && process.getgid ? ['--user', `${process.getuid()}:${process.getgid()}`] : [];
  const code = await new Promise<number>((resolve) => {
    // `-t` only with a real terminal: without one, `claude auth login` prints the sign-in URL and reads the code from
    // stdin ("Paste code here"), which still works.
    const p = spawn('docker', ['run', '--rm', process.stdin.isTTY ? '-it' : '-i', ...user, '--read-only', '--tmpfs', '/tmp:rw', '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges', '--mount', `type=bind,source=${dir},target=/login`,
      '-e', 'HOME=/login', '-e', 'CLAUDE_CONFIG_DIR=/login', '-e', 'DISABLE_AUTOUPDATER=1', '-w', '/tmp',
      image, 'claude', 'auth', 'login'], { stdio: 'inherit' });
    p.once('error', () => resolve(1));
    p.once('close', (c) => resolve(c ?? 1));
  });
  const credentials = leadLoginCredentials(cfg.dataDir);
  if (code !== 0 || !existsSync(credentials)) {
    process.stderr.write(`login did not complete (exit ${code}); no credentials at ${credentials}\n`);
    return 1;
  }
  await chmod(credentials, 0o600);
  process.stdout.write(`logged in; credentials at ${credentials} (0600). Enable with SBRAIN_LEAD_REMOTE_CONTROL=direct, then `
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
  let oauthToken: string | null = await readCredential('claude-oauth-token', cfg, env).catch(() => null);
  if (!oauthToken && cfg.env === 'dev') oauthToken = env['CLAUDE_CODE_OAUTH_TOKEN'] ?? null;
  if (!oauthToken) {
    process.stderr.write('no Claude subscription token (credential claude-oauth-token; CLAUDE_CODE_OAUTH_TOKEN in dev)\n');
    return 78;
  }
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
    const { code } = await runAttach(args, {
      sql, cfg, systemDir: systemDirPath(cfg), mcpUrl: addr.mcpUrl, haltSentinel: haltSentinelPath(env), log,
      engine: { kind: 'claude-cli', proxyUrl: addr.proxyUrl, oauthToken,
        isolation: { kind: 'docker', image: env['SBRAIN_AGENT_IMAGE'] ?? 'sbrain-agent:dev',
          ...(env['SBRAIN_DOCKER_HOST_GATEWAY'] === '1' ? { addHostGateway: true } : {}) } },
      out: (l) => process.stdout.write(`${l}\n`), err: (l) => process.stderr.write(`${l}\n`),
    });
    return code;
  } finally {
    await sql.end({ timeout: 2 });
  }
}
