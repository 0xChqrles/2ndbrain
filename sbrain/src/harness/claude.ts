// The `claude-cli` agent engine (ARCHITECTURE.md §5.2; D-242, plan A1–A3, D-273). Runs the unmodified Claude Code CLI
// on the host as the current user (the `sbrain` sudoer on the VPS, the owner's own user in dev) with every tool:
//   • `--permission-mode bypassPermissions` and `--setting-sources user,project,local`: the owner's settings, skills,
//     CLAUDE.md and MCP servers apply; the sbrain MCP server is added with `--mcp-config` (not strict);
//   • cwd = the agent's writable workdir (a Lead's persistent git worktree, ./repo.ts);
//   • env = the parent's env, then the lane's, minus inherited Anthropic credentials (D-243), plus the metering path:
//     the lane's one credential (CLAUDE_CODE_OAUTH_TOKEN on a plan, ANTHROPIC_API_KEY on claude-api, never both;
//     D-288), ANTHROPIC_BASE_URL = the metering proxy and the `x-sbrain-session` header (D-104, D-122);
//   • the session token stays off argv: the MCP config references `${SBRAIN_SESSION_TOKEN}`, which Claude Code expands
//     from the env (argv is world-readable in /proc; free hygiene, not a control).
// Headless sessions lead their own process group, and halt kills the whole tree, sudo children included
// (core/proctree.ts). leadProcess builds the headless runs and the owner's TUI (`sbrain attach`, ./attach.ts) from
// one option object (§5.6). Agent sessions reach this file through the Claude driver (./claude-driver.ts, plan M1).

import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { register } from '../core/children.js';
import { claudeAuthEnv, resolveClaudeAuth, type ClaudeAuth, type ClaudeCredentials, type ClaudeLane } from '../core/lanes.js';
import { killTree } from '../core/proctree.js';
import { claudeRoute, defaultModels, type Effort, type Models } from '../runner/models.js';
import type { DriverEvent, SessionUsage } from './driver.js';
import type { LeadMode } from './prompt.js';

export const MCP_SERVER = 'sbrain';
export const SESSION_TOKEN_ENV = 'SBRAIN_SESSION_TOKEN';

export interface ClaudeCliEngine {
  kind: 'claude-cli';
  /** The metering proxy (ANTHROPIC_BASE_URL). */
  proxyUrl: string;
  /** The configured Claude lanes' credentials (core/lanes.ts), passed through to the provider (D-101, D-243). */
  credentials: ClaudeCredentials;
  /** The lane this engine's sessions run on (the pick's, plan L4); absent: the first configured plan (D-289). */
  lane?: ClaudeLane;
  /** The Claude Code binary: SBRAIN_CLAUDE_BIN, default `claude` on the PATH. */
  claudeBin?: string;
  /** The lane's env (§12, step 4), e.g. its CLAUDE_CONFIG_DIR: over the parent's env, under the metering variables. */
  laneEnv?: Readonly<Record<string, string>>;
  /** The route table (`<systemDir>/models.yaml`, D-285); unset: the repo's. */
  models?: Models;
}

export interface ModelChoice {
  model: string;
  effort: Effort;
}

/**
 * The Lead's model (owner, 2026-12-04, D-237, D-247; amends §4.2), from system/models.yaml: route `lead` (Opus 5.5 at
 * medium effort) by default, `lead_thorough` (Fable 5.2 at high effort) for thorough work (design, `plan` and `decide`
 * conversations, `attach`). The effort is always passed, so no session runs at the CLI's default.
 */
export function modelFor(mode: LeadMode, models: Models = defaultModels()): ModelChoice {
  return claudeRoute(models, mode === 'thorough' ? 'lead_thorough' : 'lead');
}

/** The MCP config, inline on argv: it holds the URL and an env reference, never the token itself. */
export function mcpConfigJson(mcpUrl: string): string {
  return JSON.stringify({ mcpServers: { [MCP_SERVER]: { type: 'http', url: mcpUrl,
    headers: { Authorization: `Bearer \${${SESSION_TOKEN_ENV}}` } } } });
}

/**
 * The one option object every agent launch is generated from (§5.6: the interactive argv comes from the same options
 * as the headless one). `interactive` absent = headless (`-p`, stream-json on stdout, prompt on stdin); present = the
 * owner's TUI (`sbrain attach`). Both persist their transcript in the config dir (resumable, §5.5).
 */
export interface LeadLaunchOptions {
  mcpUrl: string;
  /** Model choice (§4.2, models.yaml): quick → route `lead` (Opus, medium), thorough → `lead_thorough` (Fable, high). */
  mode: LeadMode;
  /** A pick's model and effort over `mode`'s route (a mission's ladder rung, D-305). */
  model?: ModelChoice;
  systemAppend: string;
  /**
   * Headless only: the file holding `systemAppend` (written by the caller, harness/claude-driver.ts), passed as
   * `--append-system-prompt-file` instead of the text on argv (D-338): a frozen pack has no size cap, and Linux refuses
   * one argument over 128 KiB. Absent: `--append-system-prompt <text>`.
   */
  systemAppendFile?: string;
  /** Headless continuity (§5.5): start a session under this id, or resume it. Absent: a new session the CLI names. */
  session?: { id: string; resume?: boolean };
  /**
   * Headless only: `--json-schema`, the final message's JSON Schema (the Claude reviewer of a Codex mission, D-309); the
   * stream's `result` then carries the object (`structured_output`). Absent: not passed (the argv is unchanged).
   */
  jsonSchema?: Record<string, unknown>;
  interactive?: {
    /** `--session-id`: fixes the transcript file name (`<config>/projects/<cwd slug>/<id>.jsonl`). */
    sessionId: string;
    /** `--remote-control <name>`; null or absent: not passed. */
    remoteControl?: string | null;
    /**
     * Direct to Anthropic on the owner's full-scope login (Remote Control, D-179 / Q16): no metering proxy, no
     * subscription token; the CLI runs on the login's config directory (`sbrain lead login`).
     */
    direct?: boolean;
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function claudeArgs(o: LeadLaunchOptions, models?: Models): string[] {
  const { model, effort } = o.model ?? modelFor(o.mode, models);
  const common = [
    '--model', model, '--effort', effort,
    '--permission-mode', 'bypassPermissions',
    '--setting-sources', 'user,project,local',
    '--mcp-config', mcpConfigJson(o.mcpUrl),
  ];
  if (!o.interactive) {
    if (o.session && !UUID_RE.test(o.session.id)) throw new Error('session id must be a lowercase UUID');
    const continuity = o.session ? [o.session.resume ? '--resume' : '--session-id', o.session.id] : [];
    const schema = o.jsonSchema ? ['--json-schema', JSON.stringify(o.jsonSchema)] : [];
    const system = o.systemAppendFile ? ['--append-system-prompt-file', o.systemAppendFile] : ['--append-system-prompt', o.systemAppend];
    return ['-p', '--output-format', 'stream-json', '--verbose', ...common, ...continuity, ...schema, ...system];
  }
  const { sessionId, remoteControl } = o.interactive;
  if (!UUID_RE.test(sessionId)) throw new Error('session id must be a lowercase UUID');
  return [...common, '--session-id', sessionId,
    ...(remoteControl ? ['--remote-control', remoteControl] : []),
    '--append-system-prompt', o.systemAppend];
}

/**
 * Inherited variables a session must not keep: another Anthropic credential or endpoint would bill an API key or skip
 * the metering proxy (D-243), a parent session's token would mislabel the ledger, and Claude Code's own markers would
 * make the CLI believe it runs nested inside another session.
 */
export const STRIPPED_ENV: readonly string[] = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', SESSION_TOKEN_ENV, 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SSE_PORT'];

/**
 * The session's env (§5.2 `env: { ...process.env, ...lane.env }`), with the metering path on top. `auth` is the lane's
 * one credential (D-288): CLAUDE_CODE_OAUTH_TOKEN for a plan, ANTHROPIC_API_KEY for claude-api, never both; the
 * parent's and laneEnv's copies of either are dropped.
 */
export function sessionEnv(o: { parentEnv: NodeJS.ProcessEnv; laneEnv?: Readonly<Record<string, string>> | undefined;
  proxyUrl: string; auth: ClaudeAuth; sessionToken: string }): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(o.parentEnv)) if (v !== undefined && !STRIPPED_ENV.includes(k)) env[k] = v;
  for (const [k, v] of Object.entries(o.laneEnv ?? {})) if (!STRIPPED_ENV.includes(k)) env[k] = v;
  env['SHELL'] ??= '/bin/bash'; // the Bash tool needs one; systemd units set none
  return {
    ...env,
    ...claudeAuthEnv(o.auth),
    ANTHROPIC_BASE_URL: o.proxyUrl,
    ANTHROPIC_CUSTOM_HEADERS: `x-sbrain-session: ${o.sessionToken}`,
    [SESSION_TOKEN_ENV]: o.sessionToken,
    // Every model call goes through the metering proxy (S01 §3.3, S02): no telemetry, error reporting or flag calls
    // to other Anthropic endpoints. The CLI stays at its pinned version.
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    // `knowledge/` is the agents' only memory (D-337): Claude Code's auto-memory would land in the config dir, outside
    // the repository, neither exported nor backed up.
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  };
}

/** A session process, fully specified: what runHeadless and attach spawn. */
export interface LeadProcess {
  command: string;
  argv: string[];
  /** The session's env (holds secrets: never log it). */
  env: Record<string, string>;
  cwd: string;
  /** Where Claude Code keeps this session's config and transcripts: CLAUDE_CONFIG_DIR, else `~/.claude`. */
  configDir: string;
}

/** Builds a session from one option object, for headless runs and the owner's TUI alike (§5.6). */
export function leadProcess(engine: ClaudeCliEngine, o: LeadLaunchOptions & {
  sessionToken: string;
  /** The session's working directory (a Lead's worktree). */
  cwd: string;
  parentEnv?: NodeJS.ProcessEnv;
  /** Direct mode (interactive.direct): the config directory of the owner's full-scope login (`sbrain lead login`). */
  directConfigDir?: string;
}): LeadProcess {
  const lane = resolveClaudeAuth(engine.credentials, engine.lane);
  if (lane === null) throw new Error(engine.lane ? `lane ${engine.lane} is not configured` : 'no Claude lane configured');
  const env = sessionEnv({ parentEnv: o.parentEnv ?? process.env, laneEnv: engine.laneEnv, proxyUrl: engine.proxyUrl,
    auth: lane.auth, sessionToken: o.sessionToken });
  if (o.interactive?.direct === true) {
    // Remote Control runs only on a full-scope login talking to api.anthropic.com (D-179): no proxy, no setup token,
    // and it needs Claude Code's feature-flag evaluation. The gate session token stays: MCP tools go through the gate.
    if (!o.directConfigDir) throw new Error('direct mode needs the login config directory (sbrain lead login)');
    for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC']) delete env[k];
    env['CLAUDE_CONFIG_DIR'] = o.directConfigDir;
  }
  const configDir = env['CLAUDE_CONFIG_DIR'] || join(env['HOME'] || homedir(), '.claude');
  return { command: engine.claudeBin ?? 'claude', argv: claudeArgs(o, engine.models), env, cwd: o.cwd, configDir };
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
  /** The provider's (or the metering proxy's) HTTP status of a failed run (`api_error_status`); null otherwise. */
  apiErrorStatus: number | null;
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

/**
 * Incremental reader of `--output-format stream-json`: collects init, tool calls and the result, and reports init, each
 * tool call (with its label), each text block of the main conversation, each text delta (`stream_event` lines, with
 * `--include-partial-messages`) and the result as driver events (./driver.ts) when given `onEvent`. A subagent's lines
 * (a non-null `parent_tool_use_id`) give no text: the live view shows the session's own words. Shapes observed on Claude
 * Code 2.1.352 (`stream_event` → `event.type` `content_block_delta`, `event.delta` `{type: 'text_delta', text}`, then the
 * whole `assistant` message; one `result` line per user line in `--input-format stream-json`, its `usage` that
 * turn's) [UNVERIFIED: the pinned 2.1.332 is assumed to print the same].
 */
export class StreamState {
  inits: InitInfo[] = [];
  toolCalls: string[] = [];
  /** The files the run's Edit, Write and NotebookEdit calls named, as given (D-342): the turn's knowledge commit. */
  touched: string[] = [];
  turns: TurnUsage[] = [];
  result: ResultInfo | null = null;
  /**
   * How many times Claude Code compacted the session's context in this run (D-345): a `system` line of subtype
   * `compact_boundary` [UNVERIFIED: the stream-json line of the pinned CLI]. The rollover (orch/rollover.ts) should
   * make it never happen; each one is logged and counted in the run's manifest.
   */
  compactions = 0;
  /** The final assistant text of a print-mode run (the `result` line), for owner chat turns. */
  resultText: string | null = null;
  #turnIndex = new Map<string, number>();
  #buf = '';
  readonly #onLine: ((line: string) => void) | undefined;
  readonly #onEvent: ((e: DriverEvent) => void) | undefined;

  constructor(onLine?: (line: string) => void, onEvent?: (e: DriverEvent) => void) {
    this.#onLine = onLine;
    this.#onEvent = onEvent;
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
      this.#onEvent?.({ kind: 'started', model: String(m['model'] ?? '') });
    } else if (type === 'system' && m['subtype'] === 'compact_boundary') {
      const meta = (m['compact_metadata'] ?? {}) as { trigger?: unknown; pre_tokens?: unknown };
      this.compactions += 1;
      this.#onEvent?.({ kind: 'compacted', trigger: typeof meta.trigger === 'string' ? meta.trigger : 'unknown',
        ...(typeof meta.pre_tokens === 'number' ? { preTokens: meta.pre_tokens } : {}) });
    } else if (type === 'stream_event') {
      const ev = (m['event'] ?? {}) as { type?: unknown; delta?: { type?: unknown; text?: unknown } };
      if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string'
        && ev.delta.text !== '' && !nested(m)) this.#onEvent?.({ kind: 'delta', text: ev.delta.text });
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
        if (b['type'] === 'text' && typeof b['text'] === 'string' && b['text'].trim() !== '' && !nested(m)) {
          this.#onEvent?.({ kind: 'text', text: b['text'] });
          continue;
        }
        if (b['type'] !== 'tool_use') continue;
        const name = String(b['name']);
        this.toolCalls.push(name);
        const paths = editedPaths(name, b['input']);
        for (const p of paths) if (!this.touched.includes(p)) this.touched.push(p);
        const label = toolLabel(name, b['input']);
        this.#onEvent?.({ kind: 'tool_call', name, item: 'tool_use', ...(paths.length > 0 ? { paths } : {}),
          ...(label !== undefined ? { label } : {}) });
      }
    } else if (type === 'result') {
      if (typeof m['result'] === 'string') this.resultText = m['result'];
      // a run with --json-schema (D-309): the object the CLI validated, as the final message [UNVERIFIED live: that the
      // stream-json result line carries it as `--output-format json` does, claude-cli.ts]
      const structured = m['structured_output'];
      if (structured !== null && typeof structured === 'object') this.resultText = JSON.stringify(structured);
      const num = (k: string): number => (typeof m[k] === 'number' ? (m[k] as number) : 0);
      this.result = {
        subtype: String(m['subtype'] ?? ''), isError: m['is_error'] === true,
        apiErrorStatus: typeof m['api_error_status'] === 'number' ? (m['api_error_status'] as number) : null, numTurns: num('num_turns'),
        durationMs: num('duration_ms'), durationApiMs: num('duration_api_ms'),
        totalCostUsd: typeof m['total_cost_usd'] === 'number' ? (m['total_cost_usd'] as number) : null,
        usage: (m['usage'] as Record<string, unknown> | undefined) ?? null,
        modelUsage: (m['modelUsage'] as Record<string, unknown> | undefined) ?? null,
      };
      this.#onEvent?.({ kind: 'finished', isError: this.result.isError, ...(this.result.subtype ? { status: this.result.subtype } : {}) });
    }
  }

}

/** A line of a subagent's conversation (the Task tool's), not the session's own. */
const nested = (m: Record<string, unknown>): boolean => typeof m['parent_tool_use_id'] === 'string';

/** The longest label the live view gets (one line). */
export const TOOL_LABEL_MAX = 200;

/** The input field that says what a Claude Code tool call is about (D-434), shown after the tool's name. */
const LABEL_FIELDS: Readonly<Record<string, string>> = { Read: 'file_path', Edit: 'file_path', MultiEdit: 'file_path',
  Write: 'file_path', NotebookEdit: 'notebook_path', Glob: 'pattern', Grep: 'pattern', WebFetch: 'url', WebSearch: 'query' };

/**
 * What a tool call is about, for the owner's live view of a turn (D-434): the Bash or Task call's own description, a
 * file tool's path or a search's pattern after the tool's name, an MCP tool's name without its server
 * (sbrain's own in plain words, SBRAIN_LABELS). One line, at most TOOL_LABEL_MAX characters; undefined when the
 * call says nothing more than its name.
 */
export function toolLabel(name: string, input: unknown): string | undefined {
  const field = (k: string): string | null => {
    const v = input !== null && typeof input === 'object' ? (input as Record<string, unknown>)[k] : undefined;
    return typeof v === 'string' && v.trim() !== '' ? v : null;
  };
  const line = (t: string): string => {
    const one = t.replace(/\s+/g, ' ').trim();
    return one.length > TOOL_LABEL_MAX ? `${one.slice(0, TOOL_LABEL_MAX - 1)}…` : one;
  };
  const sep = name.startsWith('mcp__') ? name.indexOf('__', 'mcp__'.length) : -1;
  if (sep > 0 && sep + 2 < name.length) {
    const tool = name.slice(sep + 2);
    const said = name.startsWith('mcp__sbrain__') ? SBRAIN_LABELS[tool] : undefined;
    if (said === undefined) return line(tool);
    const about = field('from') ?? field('query') ?? field('subject') ?? field('conversation');
    return line(about === null ? said : `${said}: ${about}`);
  }
  if (name === 'Bash' || name === 'Task' || name === 'Agent') {
    const d = field('description');
    return d === null ? undefined : line(d);
  }
  const k = LABEL_FIELDS[name];
  const v = k === undefined ? null : field(k);
  return v === null ? undefined : line(`${name} ${v}`);
}

/** sbrain's own tools in the owner's words (the live thread page, D-434). */
const SBRAIN_LABELS: Readonly<Record<string, string>> = { message_find: 'Looking up messages', about_owner: 'Reading about you', memory_search: 'Searching the memory',
  memory_get: 'Reading a message and its thread', memory_state: 'Checking where things stand', memory_propose: 'Noting something to remember',
  message_draft: 'Writing a draft', message_send: 'Handing over the draft', action_submit: 'Taking an action', mission_start: 'Starting a mission',
  notify_owner: 'Leaving a note', handoff: 'Handing the work over' };

/** Claude Code's file-editing tools and the input field that names the file (D-342). */
const EDIT_TOOLS: Readonly<Record<string, string>> = { Edit: 'file_path', MultiEdit: 'file_path', Write: 'file_path',
  NotebookEdit: 'notebook_path' };

/** The file a tool_use block edits, or none (any other tool, or an input without the path). */
export function editedPaths(name: string, input: unknown): string[] {
  const field = EDIT_TOOLS[name];
  if (field === undefined || input === null || typeof input !== 'object') return [];
  const p = (input as Record<string, unknown>)[field];
  return typeof p === 'string' && p !== '' ? [p] : [];
}

export type { SessionUsage } from './driver.js';

/** The sum over a run's API responses (the CLI's view; the proxy ledger stays the metering authority); null: none. */
export function sessionUsage(state: StreamState): SessionUsage | null {
  return turnsUsage(state.turns);
}

/** sessionUsage over the per-response usage a run collected (LeadResult.turns). */
export function turnsUsage(turns: readonly TurnUsage[]): SessionUsage | null {
  if (turns.length === 0) return null;
  return turns.reduce<SessionUsage>((a, t) => ({ model: t.model ?? a.model, inputTokens: a.inputTokens + t.input_tokens,
    outputTokens: a.outputTokens + t.output_tokens, cacheReadTokens: a.cacheReadTokens + t.cache_read_input_tokens,
    cacheWriteTokens: a.cacheWriteTokens + t.cache_creation_input_tokens }),
  { model: null, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
}

// ─────────────────────────────── run ───────────────────────────────

export interface HeadlessOutcome {
  state: StreamState;
  exitCode: number | null;
  timedOut: boolean;
  /** The last stderr bytes, secrets redacted. */
  stderrTail: string;
}

/** After the root exits, how long its stdout and stderr may stay open (a leftover holding them) before they are cut. */
export const STDIO_DRAIN_MS = 2_000;

/**
 * Runs one headless session: the prompt on stdin, stream-json read from stdout. The child leads its own process group
 * and is registered for halt; a halt, the idle timer (no output for `idleMs`, D-317) or the signal kills its whole tree
 * (core/proctree.ts). When the root
 * exits, whatever is left in its group (a `cmd &` from the Bash tool) is killed too: a session's processes end with
 * it, so no later halt has to find them (D-274). The run resolves on the root's exit plus at most STDIO_DRAIN_MS, even
 * if a process outside the group still holds the pipes.
 */
export async function runHeadless(lp: LeadProcess, o: { prompt: string; idleMs?: number | undefined; signal?: AbortSignal | undefined;
  secrets: readonly string[]; onLine?: (line: string) => void; onEvent?: ((e: DriverEvent) => void) | undefined }): Promise<HeadlessOutcome> {
  const proc = spawn(lp.command, lp.argv, { env: lp.env, cwd: lp.cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  const pid = proc.pid;
  const exited = (): boolean => proc.exitCode !== null || proc.signalCode !== null;
  const stop = (): void => {
    if (pid !== undefined) killTree(pid, { group: true, exited: exited() });
  };
  if (pid !== undefined) {
    register({
      get exitCode() { return proc.exitCode; },
      get signalCode() { return proc.signalCode; },
      get tree() { return { pid, group: true, exited: exited() }; },
      kill: () => { stop(); return true; },
      once: (e, l) => proc.once(e, l),
    });
  }
  const state = new StreamState(o.onLine, o.onEvent);
  let timedOut = false;
  let stderr = '';
  // The idle timer (D-317): restarted by every byte the session writes; it fires only on a session silent for idleMs.
  let timer: NodeJS.Timeout | undefined;
  const arm = (): void => {
    if (o.idleMs === undefined) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (exited()) return;
      timedOut = true;
      stop();
    }, o.idleMs);
  };
  proc.stdout?.setEncoding('utf8');
  proc.stdout?.on('data', (c: string) => { arm(); state.feed(c); });
  proc.stderr?.setEncoding('utf8');
  proc.stderr?.on('data', (c: string) => { arm(); stderr = (stderr + c).slice(-4000); });
  proc.stdin?.on('error', () => {}); // a child that exits before reading its prompt
  proc.stdin?.end(o.prompt);
  arm();
  const onAbort = (): void => stop();
  o.signal?.addEventListener('abort', onAbort, { once: true });
  let drain: NodeJS.Timeout | undefined;
  const exitCode = await new Promise<number | null>((resolve) => {
    proc.once('error', () => resolve(null));
    proc.once('exit', (code) => {
      clearTimeout(timer);
      stop(); // the leftovers in the session's group
      drain = setTimeout(() => {
        proc.stdout?.destroy();
        proc.stderr?.destroy();
        resolve(code);
      }, STDIO_DRAIN_MS);
    });
    proc.once('close', (code) => resolve(code));
  });
  clearTimeout(drain);
  clearTimeout(timer);
  o.signal?.removeEventListener('abort', onAbort);
  return { state, exitCode, timedOut, stderrTail: redact(stderr, o.secrets) };
}

export function redact(text: string, secrets: readonly string[]): string {
  return secrets.reduce((t, s) => (s.length >= 8 ? t.split(s).join('[redacted]') : t), text);
}
