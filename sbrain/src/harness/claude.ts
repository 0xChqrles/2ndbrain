// The `claude-cli` Lead engine (issue #10; ARCHITECTURE.md §5.2, D-73, D-99, D-113). Runs the unmodified Claude
// Code CLI with exactly Read/Grep/Glob and the sbrain MCP server, on a read-only checkout, with an explicit env:
//   • the child gets only the subscription token, the metering proxy URL, its own session token and the MCP URL;
//     never sbrain's DB URL, config or any other credential (D-113);
//   • the session token is never on argv: the MCP config references `${SBRAIN_SESSION_TOKEN}`, which Claude Code
//     expands from the env (D-99: a token on argv is readable in /proc/<pid>/cmdline);
//   • `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` is load-bearing (S01, S02): no direct api.anthropic.com traffic.
// Isolation: `docker` (macOS dev and Linux; the agent-image container, repo mounted read-only) or `user` (the
// VPS's unprivileged `sbrain-agent` user through sudo; written but UNTESTED in M0).

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { register } from '../core/children.js';
import { leadSystemAppend, leadUserPrompt, type LeadPromptInput, type LeadMode } from './prompt.js';

/** Built-in tools a Lead may use (§4.2). */
export const LEAD_BUILTIN_TOOLS = ['Read', 'Grep', 'Glob'] as const;
/** The gate MCP tools a consult callee holds (mirrors src/gate/mcp.ts MCP_TOOLS; test/harness.test.ts checks it). */
export const LEAD_MCP_TOOLS = ['consult_reply', 'memory_search', 'memory_get'] as const;
/** Belt and braces on top of `--tools`: never offered even if a CLI default changes (§5.2 disallowedTools). */
export const LEAD_DISALLOWED_TOOLS = ['Bash', 'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task', 'Agent', 'Workflow'] as const;
export const MCP_SERVER = 'sbrain';
export const SESSION_TOKEN_ENV = 'SBRAIN_SESSION_TOKEN';

export function expectedTools(): string[] {
  return [...LEAD_BUILTIN_TOOLS, ...LEAD_MCP_TOOLS.map((t) => `mcp__${MCP_SERVER}__${t}`)].sort();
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

/** §4.2: Opus at high effort for thorough consults, Sonnet for quick ones. */
export function modelFor(mode: LeadMode): ModelChoice {
  return mode === 'thorough' ? { model: 'opus', effort: 'high' } : { model: 'sonnet', effort: null };
}

/** The MCP config, inline on argv: it holds the URL and an env reference, never the token itself. */
export function mcpConfigJson(mcpUrl: string): string {
  return JSON.stringify({ mcpServers: { [MCP_SERVER]: { type: 'http', url: mcpUrl,
    headers: { Authorization: `Bearer \${${SESSION_TOKEN_ENV}}` } } } });
}

/** Lead settings (§5.2): workflows off, effort capped. Passed as JSON; no secret in it. */
const LEAD_SETTINGS = JSON.stringify({ disableWorkflows: true, workflowKeywordTriggerEnabled: false, maxEffortLevel: 'high' });

export function claudeArgs(o: { mcpUrl: string; mode: LeadMode; systemAppend: string }): string[] {
  const { model, effort } = modelFor(o.mode);
  const allowed = [...LEAD_BUILTIN_TOOLS, ...LEAD_MCP_TOOLS.map((t) => `mcp__${MCP_SERVER}__${t}`)];
  return [
    '-p', '--output-format', 'stream-json', '--verbose',
    '--model', model, ...(effort ? ['--effort', effort] : []),
    '--tools', LEAD_BUILTIN_TOOLS.join(','),
    '--allowedTools', allowed.join(','),
    '--disallowedTools', LEAD_DISALLOWED_TOOLS.join(','),
    '--permission-mode', 'dontAsk',
    '--setting-sources', '',
    '--settings', LEAD_SETTINGS,
    '--strict-mcp-config', '--mcp-config', mcpConfigJson(o.mcpUrl),
    '--no-session-persistence',
    '--append-system-prompt', o.systemAppend,
  ];
}

/** The explicit env base (§5.2, D-73, D-99). Replaces the parent env: nothing of sbrain's leaks in. */
export function claudeEnv(o: { proxyUrl: string; oauthToken: string; sessionToken: string; home: string; maxOutputTokens?: number }): Record<string, string> {
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: o.home,
    TMPDIR: '/tmp',
    LANG: 'C.UTF-8',
    CLAUDE_CONFIG_DIR: `${o.home}/.claude`,
    CLAUDE_CODE_OAUTH_TOKEN: o.oauthToken,
    ANTHROPIC_BASE_URL: o.proxyUrl,
    ANTHROPIC_CUSTOM_HEADERS: `x-sbrain-session: ${o.sessionToken}`,
    [SESSION_TOKEN_ENV]: o.sessionToken,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', // load-bearing (S01 §3.3, S02)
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

/** `docker run` argv. Secret env values are inherited by name from the docker client's env (`-e NAME`). */
export function dockerArgs(o: { name: string; iso: DockerIsolation; repoDir: string; env: Readonly<Record<string, string>>; cmd: readonly string[] }): string[] {
  const alias = o.iso.hostAlias ?? 'host.docker.internal';
  return [
    'run', '--rm', '-i', '--name', o.name,
    '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m', '--tmpfs', '/session:rw,nosuid,nodev,size=256m,mode=1777',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '256', '--memory', o.iso.memory ?? '1g',
    ...(o.iso.addHostGateway ? ['--add-host', `${alias}:host-gateway`] : []),
    '--mount', `type=bind,source=${o.repoDir},target=/repo,readonly`, '-w', '/repo',
    ...Object.entries(o.env).flatMap(([k, v]) => ['-e', SECRET_ENV.includes(k) ? k : `${k}=${v}`]),
    o.iso.image, 'claude', ...o.cmd,
  ];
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
  contractViolation(): string | null {
    const want = expectedTools().join(',');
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
  /** Test seam for the harness contract test only (test/contract.test.ts); production never sets it. */
  contractTestSeam?: ContractTestSeam;
}

/**
 * Hooks the harness contract test (D-99; test/contract.test.ts) uses to run the production launcher with a positive
 * control and a DNS sinkhole. Every field defaults to production behaviour; nothing in src/ sets this.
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
  const iso = engine.isolation;
  const inDocker = iso.kind === 'docker';
  const alias = inDocker ? (iso.hostAlias ?? 'host.docker.internal') : '';
  const proxyUrl = inDocker ? viaHost(engine.proxyUrl, alias) : engine.proxyUrl;
  const mcpUrl = inDocker ? viaHost(i.mcpUrl, alias) : i.mcpUrl;
  const childEnv = claudeEnv({ proxyUrl, oauthToken: engine.oauthToken, sessionToken: i.sessionToken,
    home: inDocker ? '/session' : '/tmp/sbrain-agent-home', ...(engine.maxOutputTokens ? { maxOutputTokens: engine.maxOutputTokens } : {}) });
  const seam = i.contractTestSeam;
  const baseArgs = claudeArgs({ mcpUrl, mode: i.mode, systemAppend: leadSystemAppend(i) });
  const args = seam?.mapClaudeArgs ? seam.mapClaudeArgs(baseArgs) : baseArgs;
  const containerName = inDocker ? `sbrain-lead-${randomBytes(6).toString('hex')}` : null;

  let proc: ChildProcess;
  const dockerBin = iso.kind === 'docker' ? (iso.docker ?? 'docker') : 'docker';
  if (iso.kind === 'docker') {
    // The docker client needs its own PATH/HOME/DOCKER_* to reach the daemon; it also carries the secret values,
    // which `-e NAME` copies into the container without putting them on argv.
    const clientEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && (k === 'PATH' || k === 'HOME' || k.startsWith('DOCKER_'))) clientEnv[k] = v;
    for (const k of SECRET_ENV) if (childEnv[k] !== undefined) clientEnv[k] = childEnv[k];
    const argv = dockerArgs({ name: containerName ?? '', iso, repoDir: i.repoDir, env: childEnv, cmd: args });
    proc = spawn(dockerBin, seam?.mapDockerArgs ? seam.mapDockerArgs(argv) : argv, { env: clientEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  } else {
    // UNTESTED: sudo keeps only the listed variables; the values never appear on argv.
    proc = spawn(iso.sudo ?? 'sudo', ['-n', '-u', iso.user, `--preserve-env=${Object.keys(childEnv).join(',')}`, '--', iso.claudeBin, ...args],
      { env: childEnv, cwd: i.repoDir, stdio: ['pipe', 'pipe', 'pipe'] });
  }
  const stop = (): void => {
    if (containerName) spawn(dockerBin, ['kill', containerName], { stdio: 'ignore' }).on('error', () => {});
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
