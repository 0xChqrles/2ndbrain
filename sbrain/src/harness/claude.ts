// The `claude-cli` Lead engine (issue #10; ARCHITECTURE.md §5.2, D-73, D-99, D-113). Runs the unmodified Claude
// Code CLI with exactly Read/Grep/Glob and the sbrain MCP server, on a read-only checkout, with an explicit env:
//   • the child gets only the subscription token, the metering proxy URL, its own session token and the MCP URL;
//     never sbrain's DB URL, config or any other credential (D-113);
//   • the session token is never on argv: the MCP config references `${SBRAIN_SESSION_TOKEN}`, which Claude Code
//     expands from the env (D-99: a token on argv is readable in /proc/<pid>/cmdline);
//   • `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` is load-bearing (S01, S02): no direct api.anthropic.com traffic.
// Isolation: `docker` (macOS dev and Linux; the agent-image container, repo mounted read-only) or `user` (the
// VPS's unprivileged `sbrain-agent` user through sudo; written but UNTESTED in M0).
// leadProcess builds the headless consult and the owner's interactive TUI (`sbrain attach`, ./attach.ts) from one
// option object (LeadLaunchOptions, §5.6), so both get the same flags, env base and container hardening.

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { register } from '../core/children.js';
import { leadSystemAppend, leadUserPrompt, type LeadPromptInput, type LeadMode } from './prompt.js';

/** Built-in tools a Lead may use (§4.2). */
export const LEAD_BUILTIN_TOOLS = ['Read', 'Grep', 'Glob'] as const;
/**
 * Who a Lead session serves: `consult` = a headless callee answering one consult (it holds `consult_reply`);
 * `owner` = the owner's interactive session (`sbrain attach pl:<p>`), which never answers a consult.
 */
export type LeadSessionKind = 'consult' | 'owner';
/** The gate MCP tools each kind of Lead session holds (src/gate/mcp.ts lists a tool only if the session holds its action). */
const LEAD_TOOLS: Readonly<Record<LeadSessionKind, readonly string[]>> = {
  consult: ['consult_reply', 'memory_search', 'memory_get'],
  // The owner's own sessions hold `memory.propose` (D-170): they may propose claims the owner confirms later.
  owner: ['memory_search', 'memory_get', 'memory_propose'],
};
export function leadTools(kind: LeadSessionKind): readonly string[] {
  return LEAD_TOOLS[kind];
}
/** The consult callee's MCP tools (kept for callers that predate leadTools). */
export const LEAD_MCP_TOOLS: readonly string[] = LEAD_TOOLS.consult;
/** Belt and braces on top of `--tools`: never offered even if a CLI default changes (§5.2 disallowedTools). */
export const LEAD_DISALLOWED_TOOLS = ['Bash', 'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task', 'Agent', 'Workflow'] as const;
export const MCP_SERVER = 'sbrain';
export const SESSION_TOKEN_ENV = 'SBRAIN_SESSION_TOKEN';

/** Every tool name the session's model may see: the built-ins plus `mcp__sbrain__<tool>` for the kind's MCP tools. */
export function expectedTools(kind: LeadSessionKind = 'consult'): string[] {
  return [...LEAD_BUILTIN_TOOLS, ...leadTools(kind).map((t) => `mcp__${MCP_SERVER}__${t}`)].sort();
}

export interface DockerIsolation {
  kind: 'docker';
  /** The agent-image (`docker build -t sbrain-agent:dev agent-image`). */
  image: string;
  /** How the container reaches the host's loopback services (default `host.docker.internal`). */
  hostAlias?: string;
  /** Add `--add-host <alias>:host-gateway` (needed on Linux; OrbStack and Docker Desktop resolve it already). */
  addHostGateway?: boolean;
  docker?: string;
  memory?: string;
}

/** UNTESTED in M0: the VPS path (ARCHITECTURE §3.2, D-113), Claude Code as the `sbrain-agent` OS user via sudo. */
export interface UserIsolation {
  kind: 'user';
  user: string;
  claudeBin: string;
  sudo?: string;
}

export interface ClaudeCliEngine {
  kind: 'claude-cli';
  /** The metering proxy (ANTHROPIC_BASE_URL). */
  proxyUrl: string;
  /** The owner's subscription token (CLAUDE_CODE_OAUTH_TOKEN), passed through to the provider (D-101, D-113). */
  oauthToken: string;
  isolation: DockerIsolation | UserIsolation;
  maxOutputTokens?: number;
}

export interface ModelChoice {
  model: string;
  effort: 'high' | null;
}

/**
 * The Lead's model (owner, 2026-12-04, D-237; amends §4.2): Opus 5.5 by default, Fable 5.2 at high effort for thorough
 * work (design, `plan` and `decide` conversations, `attach`, thorough consults). No Sonnet or Haiku on any route.
 */
export const LEAD_MODELS = { quick: 'claude-opus-5-5', thorough: 'claude-fable-5-2' } as const;
export function modelFor(mode: LeadMode): ModelChoice {
  return mode === 'thorough' ? { model: LEAD_MODELS.thorough, effort: 'high' } : { model: LEAD_MODELS.quick, effort: null };
}

/** The MCP config, inline on argv: it holds the URL and an env reference, never the token itself. */
export function mcpConfigJson(mcpUrl: string): string {
  return JSON.stringify({ mcpServers: { [MCP_SERVER]: { type: 'http', url: mcpUrl,
    headers: { Authorization: `Bearer \${${SESSION_TOKEN_ENV}}` } } } });
}

/** Lead settings (§5.2): workflows off, effort capped. Passed as JSON; no secret in it. */
const LEAD_SETTINGS_BASE = { disableWorkflows: true, workflowKeywordTriggerEnabled: false, maxEffortLevel: 'high' } as const;
const LEAD_SETTINGS = JSON.stringify(LEAD_SETTINGS_BASE);
/**
 * The config directory a direct (Remote Control) session holds the owner's full-scope login in (D-179, Q16). The Lead
 * may not read it: Read rules also cover Grep and Glob (absolute-path rule syntax `//`).
 */
export const DIRECT_CONFIG_DENY = ['Read(//session/.claude/**)'] as const;
export function leadSettings(o: { direct?: boolean }): string {
  return o.direct ? JSON.stringify({ ...LEAD_SETTINGS_BASE, permissions: { deny: [...DIRECT_CONFIG_DENY] } }) : LEAD_SETTINGS;
}

/**
 * The one option object every Lead launch is generated from (§5.6: the interactive argv comes from the same options
 * as the headless one). `interactive` absent = headless (`-p`, stream-json on stdout, prompt on stdin, nothing
 * persisted); present = the owner's TUI (`sbrain attach`), which persists its transcript under the given session id.
 */
export interface LeadLaunchOptions {
  /** Default `consult`. Decides the MCP tools in `--allowedTools` (leadTools). */
  kind?: LeadSessionKind;
  mcpUrl: string;
  /** Model choice (§4.2): quick → Sonnet, thorough → Opus at high effort. */
  mode: LeadMode;
  systemAppend: string;
  interactive?: {
    /** `--session-id`: fixes the transcript file name (`<config>/projects/<cwd slug>/<id>.jsonl`). */
    sessionId: string;
    /** `--remote-control <name>`; null or absent: not passed. */
    remoteControl?: string | null;
    /**
     * Direct to Anthropic on the owner's full-scope login (Remote Control, D-179 / Q16): no metering proxy, no
     * subscription token; the login's credentials file is mounted and the Lead is denied Read on its config dir.
     */
    direct?: boolean;
  };
  /** Test only: apply the direct-mode Read deny to any launch (test/remote.test.ts checks the rule against the CLI). */
  denyConfigRead?: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function claudeArgs(o: LeadLaunchOptions): string[] {
  const { model, effort } = modelFor(o.mode);
  const allowed = [...LEAD_BUILTIN_TOOLS, ...leadTools(o.kind ?? 'consult').map((t) => `mcp__${MCP_SERVER}__${t}`)];
  const hardening = [
    '--model', model, ...(effort ? ['--effort', effort] : []),
    '--tools', LEAD_BUILTIN_TOOLS.join(','),
    '--allowedTools', allowed.join(','),
    '--disallowedTools', LEAD_DISALLOWED_TOOLS.join(','),
    '--permission-mode', 'dontAsk',
    '--setting-sources', '',
    '--settings', leadSettings({ direct: o.interactive?.direct === true || o.denyConfigRead === true }),
    '--strict-mcp-config', '--mcp-config', mcpConfigJson(o.mcpUrl),
  ];
  if (!o.interactive) {
    return ['-p', '--output-format', 'stream-json', '--verbose', ...hardening, '--no-session-persistence',
      '--append-system-prompt', o.systemAppend];
  }
  const { sessionId, remoteControl } = o.interactive;
  if (!UUID_RE.test(sessionId)) throw new Error('session id must be a lowercase UUID');
  return [...hardening, '--session-id', sessionId,
    ...(remoteControl ? ['--remote-control', remoteControl] : []),
    '--append-system-prompt', o.systemAppend];
}

/** The explicit env base (§5.2, D-73, D-99). Replaces the parent env: nothing of sbrain's leaks in. */
export function claudeEnv(o: { proxyUrl: string; oauthToken: string; sessionToken: string; home: string; maxOutputTokens?: number;
  /** The owner's TUI: the terminal type it draws for (TERM, plus COLORTERM when set). */
  terminal?: { term: string; colorTerm?: string } }): Record<string, string> {
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: o.home,
    TMPDIR: '/tmp',
    LANG: 'C.UTF-8',
    ...(o.terminal ? { TERM: o.terminal.term, ...(o.terminal.colorTerm ? { COLORTERM: o.terminal.colorTerm } : {}) } : {}),
    CLAUDE_CONFIG_DIR: `${o.home}/.claude`,
    CLAUDE_CODE_OAUTH_TOKEN: o.oauthToken,
    ANTHROPIC_BASE_URL: o.proxyUrl,
    ANTHROPIC_CUSTOM_HEADERS: `x-sbrain-session: ${o.sessionToken}`,
    [SESSION_TOKEN_ENV]: o.sessionToken,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', // load-bearing (S01 §3.3, S02)
    // The interactive TUI otherwise clones github.com/anthropics/claude-plugins-official into the config dir on its
    // first start (seen on 2.1.332 against a mock API); harmless headless, set for both so the env stays one base.
    CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    ENABLE_TOOL_SEARCH: 'false',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_AUTO_COMPACT: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(o.maxOutputTokens ?? 16_000),
    OTEL_SDK_DISABLED: 'true',
  };
}

/** Rewrites a loopback URL so a container reaches the host service. */
export function viaHost(url: string, alias: string): string {
  const u = new URL(url);
  if (['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) u.hostname = alias;
  return u.toString().replace(/\/$/, url.endsWith('/') ? '/' : '');
}

/** Env entries that carry a credential: passed to `docker run` by name only, never as a value on argv. */
export const SECRET_ENV: readonly string[] = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS', SESSION_TOKEN_ENV];

/**
 * `docker run` argv. Secret env values are inherited by name from the docker client's env (`-e NAME`).
 * `tty`: allocate a terminal (`-it`, the owner's TUI). `sessionDir`: a host directory bind-mounted read-write at
 * `/session` instead of the tmpfs, so the transcript outlives the container. `user`: `--user uid:gid` (Linux, so the
 * files the container writes there belong to the host user).
 */
export function dockerArgs(o: { name: string; iso: DockerIsolation; repoDir: string; env: Readonly<Record<string, string>>; cmd: readonly string[];
  tty?: boolean; sessionDir?: string; user?: string; extraMounts?: readonly string[] }): string[] {
  const alias = o.iso.hostAlias ?? 'host.docker.internal';
  return [
    'run', '--rm', o.tty ? '-it' : '-i', '--name', o.name,
    ...(o.user ? ['--user', o.user] : []),
    '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m',
    ...(o.sessionDir ? ['--mount', `type=bind,source=${o.sessionDir},target=/session`]
      : ['--tmpfs', '/session:rw,nosuid,nodev,size=256m,mode=1777']),
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '256', '--memory', o.iso.memory ?? '1g',
    ...(o.iso.addHostGateway ? ['--add-host', `${alias}:host-gateway`] : []),
    '--mount', `type=bind,source=${o.repoDir},target=/repo,readonly`, '-w', '/repo',
    ...(o.extraMounts ?? []).flatMap((m) => ['--mount', m]),
    ...Object.entries(o.env).flatMap(([k, v]) => ['-e', SECRET_ENV.includes(k) ? k : `${k}=${v}`]),
    o.iso.image, 'claude', ...o.cmd,
  ];
}

/** A Lead child process, fully specified: what runClaudeCli and attach spawn. */
export interface LeadProcess {
  command: string;
  argv: string[];
  /** The spawned process's env: the docker client's (daemon access + the secrets it forwards by name), or the child's. */
  env: Record<string, string>;
  cwd: string | undefined;
  /** The env the Claude Code process itself gets (for tests and the record; holds secrets, never log it). */
  childEnv: Record<string, string>;
  /** The claude argv (inside the container on the docker path). */
  claudeArgv: string[];
  containerName: string | null;
  /** How to stop it: `docker kill <name>` on the docker path (killing the client alone leaves the container). */
  dockerBin: string | null;
}

/**
 * Builds the Lead process from one option object, for both the headless consult and the owner's TUI (§5.6): the same
 * env base, the same tool flags, the same container hardening. Loopback URLs are rewritten for the container.
 */
export function leadProcess(engine: ClaudeCliEngine, o: LeadLaunchOptions & {
  sessionToken: string;
  repoDir: string;
  /** Interactive only: the host directory that becomes HOME (`/session` in the container). */
  sessionDir?: string;
  terminal?: { term: string; colorTerm?: string };
  /** docker path, interactive: `--user` (see dockerArgs). */
  user?: string;
  parentEnv?: NodeJS.ProcessEnv;
  /** Contract-test seam only (no user since the contract test was deleted; kept until the step-2 harness rewrite, D-249). */
  mapClaudeArgs?: (args: string[]) => string[];
  mapDockerArgs?: (argv: string[]) => string[];
  /**
   * Direct mode (interactive.direct): the host path of the owner's login credentials (`.credentials.json` written by
   * `sbrain lead login`), mounted read-write at `/session/.claude/.credentials.json` so the CLI can refresh it.
   */
  loginCredentials?: string;
}): LeadProcess {
  const iso = engine.isolation;
  const inDocker = iso.kind === 'docker';
  const alias = inDocker ? (iso.hostAlias ?? 'host.docker.internal') : '';
  const proxyUrl = inDocker ? viaHost(engine.proxyUrl, alias) : engine.proxyUrl;
  const mcpUrl = inDocker ? viaHost(o.mcpUrl, alias) : o.mcpUrl;
  const home = inDocker ? '/session' : (o.sessionDir ?? '/tmp/sbrain-agent-home');
  const childEnv = claudeEnv({ proxyUrl, oauthToken: engine.oauthToken, sessionToken: o.sessionToken, home,
    ...(engine.maxOutputTokens ? { maxOutputTokens: engine.maxOutputTokens } : {}), ...(o.terminal ? { terminal: o.terminal } : {}) });
  const direct = o.interactive?.direct === true;
  if (direct) {
    // Remote Control runs only on a full-scope login talking to api.anthropic.com (D-179): no proxy, no setup token.
    // The gate session token stays: the MCP tools still go through the gate.
    if (!o.loginCredentials || !inDocker) throw new Error('direct mode needs the docker path and the login credentials file');
    delete childEnv['CLAUDE_CODE_OAUTH_TOKEN'];
    delete childEnv['ANTHROPIC_BASE_URL'];
    delete childEnv['ANTHROPIC_CUSTOM_HEADERS'];
    // Remote Control needs Claude Code's feature-flag evaluation, which this variable turns off ("Remote Control
    // requires feature-flag evaluation", 2.1.332). Without a proxy there is nothing for it to keep traffic away from:
    // a direct session talks to Anthropic by design. Telemetry and error reporting stay off.
    delete childEnv['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'];
  }
  const base = claudeArgs({ ...o, mcpUrl });
  const claudeArgv = o.mapClaudeArgs ? o.mapClaudeArgs(base) : base;
  if (iso.kind === 'docker') {
    const containerName = `sbrain-lead-${randomBytes(6).toString('hex')}`;
    // The docker client needs its own PATH/HOME/DOCKER_* to reach the daemon; it also carries the secret values,
    // which `-e NAME` copies into the container without putting them on argv.
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(o.parentEnv ?? process.env)) if (v !== undefined && (k === 'PATH' || k === 'HOME' || k.startsWith('DOCKER_'))) env[k] = v;
    for (const k of SECRET_ENV) if (childEnv[k] !== undefined) env[k] = childEnv[k];
    const built = dockerArgs({ name: containerName, iso, repoDir: o.repoDir, env: childEnv, cmd: claudeArgv,
      tty: o.interactive !== undefined, ...(o.sessionDir ? { sessionDir: o.sessionDir } : {}), ...(o.user ? { user: o.user } : {}),
      ...(direct && o.loginCredentials ? { extraMounts: [`type=bind,source=${o.loginCredentials},target=/session/.claude/.credentials.json`] } : {}) });
    const argv = o.mapDockerArgs ? o.mapDockerArgs(built) : built;
    return { command: iso.docker ?? 'docker', argv, env, cwd: undefined, childEnv, claudeArgv, containerName, dockerBin: iso.docker ?? 'docker' };
  }
  // UNTESTED: sudo keeps only the listed variables; the values never appear on argv.
  return { command: iso.sudo ?? 'sudo', argv: ['-n', '-u', iso.user, `--preserve-env=${Object.keys(childEnv).join(',')}`, '--', iso.claudeBin, ...claudeArgv],
    env: childEnv, cwd: o.repoDir, childEnv, claudeArgv, containerName: null, dockerBin: null };
}

// ─────────────────────────────── stream-json ───────────────────────────────

export interface InitInfo {
  tools: string[];
  mcpServers: { name: string; status: string }[];
  model: string;
  permissionMode: string;
  apiKeySource: string;
  version: string;
}

export interface ResultInfo {
  subtype: string;
  isError: boolean;
  numTurns: number;
  durationMs: number;
  durationApiMs: number;
  totalCostUsd: number | null;
  usage: Record<string, unknown> | null;
  modelUsage: Record<string, unknown> | null;
}

export interface TurnUsage {
  model: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

/** Incremental reader of `--output-format stream-json`: collects init, tool calls, the consult reply and the result. */
export class StreamState {
  inits: InitInfo[] = [];
  toolCalls: string[] = [];
  turns: TurnUsage[] = [];
  replyMessageId: string | null = null;
  replyErrors: string[] = [];
  result: ResultInfo | null = null;
  /** The final assistant text of a print-mode run (the `result` line), for owner chat turns. */
  resultText: string | null = null;
  #replyToolIds = new Set<string>();
  #turnIndex = new Map<string, number>();
  #buf = '';
  readonly #onLine: ((line: string) => void) | undefined;

  constructor(onLine?: (line: string) => void) {
    this.#onLine = onLine;
  }

  feed(chunk: string): void {
    this.#buf += chunk;
    let nl: number;
    while ((nl = this.#buf.indexOf('\n')) >= 0) {
      const line = this.#buf.slice(0, nl).trim();
      this.#buf = this.#buf.slice(nl + 1);
      if (line) {
        this.#onLine?.(line);
        this.line(line);
      }
    }
  }

  line(text: string): void {
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = m['type'];
    if (type === 'system' && m['subtype'] === 'init') {
      const servers = Array.isArray(m['mcp_servers']) ? (m['mcp_servers'] as { name?: unknown; status?: unknown }[]) : [];
      this.inits.push({
        tools: Array.isArray(m['tools']) ? (m['tools'] as unknown[]).map(String) : [],
        mcpServers: servers.map((s) => ({ name: String(s.name), status: String(s.status) })),
        model: String(m['model'] ?? ''),
        permissionMode: String(m['permissionMode'] ?? ''),
        apiKeySource: String(m['apiKeySource'] ?? ''),
        version: String(m['claude_code_version'] ?? ''),
      });
    } else if (type === 'assistant') {
      const msg = (m['message'] ?? {}) as { id?: unknown; model?: unknown; content?: unknown; usage?: Record<string, unknown> };
      // One API response can arrive as several assistant lines (one per content block): one turn per message id,
      // merged by max per field. These counts are the CLI's view (output can be partial, S05); the proxy ledger is
      // the authority for metering.
      if (typeof msg.id === 'string' && msg.usage) {
        const u = msg.usage;
        const n = (k: string): number => (typeof u[k] === 'number' ? (u[k] as number) : 0);
        const turn: TurnUsage = { model: typeof msg.model === 'string' ? msg.model : null, input_tokens: n('input_tokens'),
          output_tokens: n('output_tokens'), cache_read_input_tokens: n('cache_read_input_tokens'),
          cache_creation_input_tokens: n('cache_creation_input_tokens') };
        const i = this.#turnIndex.get(msg.id);
        const prev = i === undefined ? undefined : this.turns[i];
        if (i === undefined || !prev) {
          this.#turnIndex.set(msg.id, this.turns.length);
          this.turns.push(turn);
        } else {
          this.turns[i] = { model: prev.model ?? turn.model, input_tokens: Math.max(prev.input_tokens, turn.input_tokens),
            output_tokens: Math.max(prev.output_tokens, turn.output_tokens),
            cache_read_input_tokens: Math.max(prev.cache_read_input_tokens, turn.cache_read_input_tokens),
            cache_creation_input_tokens: Math.max(prev.cache_creation_input_tokens, turn.cache_creation_input_tokens) };
        }
      }
      for (const b of Array.isArray(msg.content) ? (msg.content as Record<string, unknown>[]) : []) {
        if (b['type'] !== 'tool_use') continue;
        const name = String(b['name']);
        this.toolCalls.push(name);
        if (name === `mcp__${MCP_SERVER}__consult_reply`) this.#replyToolIds.add(String(b['id']));
      }
    } else if (type === 'user') {
      const msg = (m['message'] ?? {}) as { content?: unknown };
      for (const b of Array.isArray(msg.content) ? (msg.content as Record<string, unknown>[]) : []) {
        if (b['type'] !== 'tool_result' || !this.#replyToolIds.has(String(b['tool_use_id']))) continue;
        const payload = toolResultJson(b['content']);
        const id = payload?.['message_id'];
        if (payload?.['ok'] === true && typeof id === 'string') this.replyMessageId = id;
        else this.replyErrors.push(String(payload?.['error'] ?? 'unparseable'));
      }
    } else if (type === 'result') {
      if (typeof m['result'] === 'string') this.resultText = m['result'];
      const num = (k: string): number => (typeof m[k] === 'number' ? (m[k] as number) : 0);
      this.result = {
        subtype: String(m['subtype'] ?? ''), isError: m['is_error'] === true, numTurns: num('num_turns'),
        durationMs: num('duration_ms'), durationApiMs: num('duration_api_ms'),
        totalCostUsd: typeof m['total_cost_usd'] === 'number' ? (m['total_cost_usd'] as number) : null,
        usage: (m['usage'] as Record<string, unknown> | undefined) ?? null,
        modelUsage: (m['modelUsage'] as Record<string, unknown> | undefined) ?? null,
      };
    }
  }

  /** D-99 contract assertion, on every init: exactly the configured tools and exactly the sbrain server. */
  contractViolation(kind: LeadSessionKind = 'consult'): string | null {
    const want = expectedTools(kind).join(',');
    for (const init of this.inits) {
      const got = [...init.tools].sort().join(',');
      if (got !== want) return `tools: ${got}`;
      if (init.mcpServers.length !== 1 || init.mcpServers[0]?.name !== MCP_SERVER) {
        return `mcp_servers: ${init.mcpServers.map((s) => s.name).join(',')}`;
      }
      if (init.permissionMode !== 'dontAsk') return `permissionMode: ${init.permissionMode}`;
    }
    return null;
  }
}

function toolResultJson(content: unknown): Record<string, unknown> | null {
  const text = typeof content === 'string' ? content
    : Array.isArray(content) ? (content as { type?: unknown; text?: unknown }[]).filter((c) => c.type === 'text').map((c) => String(c.text)).join('')
      : '';
  try {
    const v = JSON.parse(text) as unknown;
    return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// ─────────────────────────────── run ───────────────────────────────

export interface ClaudeRunInput extends LeadPromptInput {
  sessionToken: string;
  mcpUrl: string;
  repoDir: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Seam of the deleted harness contract test (D-249: kept until the step-2 harness rewrite); production never sets it. */
  contractTestSeam?: ContractTestSeam;
}

/**
 * Hooks the harness contract test (D-99, deleted by D-249) used to run the production launcher with a positive control
 * and a DNS sinkhole. Kept until the step-2 harness rewrite removes it (D-249). Every field defaults to production
 * behaviour; nothing in src/ sets this.
 */
export interface ContractTestSeam {
  /** Rewrites the `claude` argv (the positive control re-enables setting sources and project MCP servers). */
  mapClaudeArgs?: (args: string[]) => string[];
  /** Rewrites the full `docker run` argv (adds `--dns <sinkhole>`; reads the container name). Docker path only. */
  mapDockerArgs?: (argv: string[]) => string[];
  /** false: don't kill the child on a contract violation (the positive control expects one). Default true. */
  enforceContract?: boolean;
  /** Every raw stream-json line on stdout. */
  onLine?: (line: string) => void;
}

export interface ClaudeRunOutcome {
  state: StreamState;
  exitCode: number | null;
  timedOut: boolean;
  violation: string | null;
  stderrTail: string;
  containerName: string | null;
}

export async function runClaudeCli(engine: ClaudeCliEngine, i: ClaudeRunInput): Promise<ClaudeRunOutcome> {
  const seam = i.contractTestSeam;
  const lp = leadProcess(engine, { kind: 'consult', mcpUrl: i.mcpUrl, mode: i.mode, systemAppend: leadSystemAppend(i),
    sessionToken: i.sessionToken, repoDir: i.repoDir,
    ...(seam?.mapClaudeArgs ? { mapClaudeArgs: seam.mapClaudeArgs } : {}), ...(seam?.mapDockerArgs ? { mapDockerArgs: seam.mapDockerArgs } : {}) });
  const { containerName } = lp;
  const proc: ChildProcess = spawn(lp.command, lp.argv, { env: lp.env, ...(lp.cwd ? { cwd: lp.cwd } : {}), stdio: ['pipe', 'pipe', 'pipe'] });
  const stop = (): void => {
    if (containerName && lp.dockerBin) spawn(lp.dockerBin, ['kill', containerName], { stdio: 'ignore' }).on('error', () => {});
    proc.kill('SIGKILL');
  };
  register({ kill: stop, once: (e, l) => proc.once(e, l) });

  const state = new StreamState(seam?.onLine);
  const enforce = seam?.enforceContract ?? true;
  let violation: string | null = null;
  let timedOut = false;
  let stderr = '';
  proc.stdout?.setEncoding('utf8');
  proc.stdout?.on('data', (c: string) => {
    state.feed(c);
    if (violation === null && (violation = state.contractViolation()) !== null && enforce) stop();
  });
  proc.stderr?.setEncoding('utf8');
  proc.stderr?.on('data', (c: string) => {
    stderr = (stderr + c).slice(-4000);
  });
  proc.stdin?.end(leadUserPrompt(i));

  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, i.timeoutMs);
  const onAbort = (): void => stop();
  i.signal?.addEventListener('abort', onAbort, { once: true });
  const exitCode = await new Promise<number | null>((resolve) => {
    proc.once('error', () => resolve(null));
    proc.once('close', (code) => resolve(code));
  });
  clearTimeout(timer);
  i.signal?.removeEventListener('abort', onAbort);
  return { state, exitCode, timedOut, violation, stderrTail: redact(stderr, [engine.oauthToken, i.sessionToken]), containerName };
}

function redact(text: string, secrets: readonly string[]): string {
  return secrets.reduce((t, s) => (s.length >= 8 ? t.split(s).join('[redacted]') : t), text);
}
