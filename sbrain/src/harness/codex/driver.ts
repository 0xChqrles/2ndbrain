// The Codex driver (plan step 4 C1, C3–C6, C8, D-301; ARCHITECTURE §10.3, §12.1): Codex sessions behind the
// CodingAgentDriver seam (../driver.ts), on the pinned `codex` CLI (deploy/codex/, plan C10) and the ChatGPT login of
// one codex account (CODEX_HOME = <dataDir>/codex/<account>, plan C9).
//   • Process: one `codex app-server` stdio child per session (never the managed daemon, which self-updates, C1),
//     leading its own process group and registered in core/children.ts: a halt SIGKILLs its whole tree within a second,
//     without the DB (core/proctree.ts), its Bash children and their setsid grandchildren included (C5). Closing the
//     session ends its stdin (the server exits 0), then kills what is left in its group, as runHeadless does (D-274).
//   • Env: an allowlist (codexEnv: PATH, HOME, SHELL, LANG, … what git in a worktree needs, CODEX_HOME,
//     SBRAIN_SESSION_TOKEN), never the parent's env: no Claude, Anthropic, Gemini or Google variable and no OpenAI or
//     Codex API key reaches the child (D-243; the account bills its ChatGPT plan, C4). Zero-tolerance test.
//   • Thread: `thread/start` (`fresh`; `once` is ephemeral) or `thread/resume <id>`, with `approvalPolicy: 'never'`,
//     sandbox `danger-full-access` (D-239), the system addition as `developerInstructions`, and the sbrain MCP server
//     as thread config `mcp_servers.sbrain` (streamable HTTP, `bearer_token_env_var = SBRAIN_SESSION_TOKEN`: the token
//     stays in the env, never in a frame or on argv) [UNVERIFIED live]. Server requests get ../codex/answers.ts.
//   • Model: the engine's rung (codexRung: models.yaml's codex rung of the route, gpt-6.2-sol at medium for missions,
//     high for the review, C6), one of CODEX_MODELS, checked against the account's `model/list` when the session opens.
//     `model/rerouted` is logged as a floor event and reported as a `rerouted` driver event.
//   • Turn: `turn/start`, then the notifications until `turn/completed`: the final agent message, the tool calls
//     (`mcp__<server>__<tool>`, `shell`, `apply_patch`, …), the turn's usage from `thread/tokenUsage/updated` deltas.
//     A timeout, the caller's signal, interrupt() or the session budget (C8, a soft cap) sends `turn/interrupt`; an
//     interrupt that does not land within INTERRUPT_GRACE_MS kills the tree. A session already at its budget starts
//     no turn. `turn/start` is never re-sent (C5): a stop while it is pending waits for its answer (the turn it names
//     is then interrupted); an answer lost for REQUEST_TIMEOUT_MS is read back with `thread/turns/list`, and the turn
//     the server started is followed; when the read shows no new turn or fails, the app-server is killed, so a turn the
//     read missed cannot run unseen, and the turn's state is reported unknown (D-302). A lost connection ends the
//     session, the turn's state unknown.
//   • Review (plan M4, D-309): review() sends `review/start` (target `baseBranch`, delivery inline) on the session's
//     thread instead of `turn/start`, under the same rules (never re-sent, read back when its answer is lost, the
//     budget, interrupt); the reply is the `exitedReviewMode` item's review text. The thread config sets
//     `model_reasoning_effort` to the rung's effort, since `review/start` takes no effort of its own [UNVERIFIED live:
//     that review mode honours it].
//   • Metering (plan C7, C8, C9, D-303): each turn that reported tokens goes to `engine.onTurnUsage` (serve: one
//     `ledger` row, lane `codex`, written by llmproxy/codex.ts), each `account/rateLimits/updated` to
//     `engine.onRateLimits` (the poller merges it into plan_windows). At most `maxSessions` (default 2) sessions per
//     account are open in this process: one more is refused before any process starts. A caller that must not lose
//     the race for the last slot (a mission, between its pick and its open) takes it first with `takeCodexSlot` and
//     hands it in as `engine.slot`; the session then owns it and close() releases it (D-307).
//   • Step mode (plan W3, D-312): the codex step engine (runner/codex.ts) opens a `once` session with `sandbox:
//     'read-only'`, no sbrain MCP server (`mcp: false`) and the step's JSON Schema as turn/start's `outputSchema`; a
//     failed turn reports Codex's error class (`codexErrorInfo`, e.g. `usageLimitExceeded`) as `errorInfo`.

import { spawn, type ChildProcess } from 'node:child_process';
import { register } from '../../core/children.js';
import type { Logger } from '../../core/log.js';
import { killTree } from '../../core/proctree.js';
import { modelRoute, type Effort, type Models } from '../../runner/models.js';
import { MCP_SERVER, redact, SESSION_TOKEN_ENV } from '../claude.js';
import type { CodingAgentDriver, DriverEvent, DriverOpen, DriverReviewTarget, DriverSession, DriverTurnOptions, DriverTurnResult,
  SessionUsage } from '../driver.js';
import { autoAnswers } from './answers.js';
import type { ModelListResponse } from './protocol/index.js';
import type { JsonValue } from './protocol/serde_json/JsonValue.js';
import type { CodexErrorInfo } from './protocol/v2/CodexErrorInfo.js';
import type { RateLimitSnapshot } from './protocol/v2/RateLimitSnapshot.js';
import type { ThreadItem } from './protocol/v2/ThreadItem.js';
import type { TokenUsageBreakdown } from './protocol/v2/TokenUsageBreakdown.js';
import type { Turn } from './protocol/v2/Turn.js';
import { CodexRpc, RpcError, type CodexNotification } from './rpc.js';

/** The Codex models sbrain runs (plan C6, owner D-237/D-247: no mini models); the account's model/list must offer it. */
export const CODEX_MODELS: readonly string[] = ['gpt-6.2-sol', 'gpt-6.2-astra'];
/** How long each request of the open (initialize, model/list, thread/start) and `turn/start` may take. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** After `turn/interrupt`, how long the turn may take to end before its tree is killed. */
export const INTERRUPT_GRACE_MS = 5_000;
/** After the session's stdin is ended, how long the app-server may take to exit before its tree is killed. */
export const CLOSE_GRACE_MS = 2_000;
const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms).unref(); });
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** Concurrent sessions per codex account in one process (plan C9; core/lanes.ts SBRAIN_CODEX_MAX_SESSIONS). */
export const CODEX_MAX_SESSIONS = 2;

/** One turn's tokens, for the ledger (plan C8): the change in the thread's cumulative totals over the turn. */
export interface CodexTurnUsage {
  account: string;
  /** The session's gate token: the ledger row's session is the one it hashes to. Never logged. */
  sessionToken: string;
  threadId: string | null;
  turnId: string | null;
  /** The model that served (after a `model/rerouted`, the new one). */
  model: string;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** false when the turn did not complete (interrupted, failed, killed, its state unknown). */
  completed: boolean;
}

export interface CodexEngine {
  kind: 'codex';
  /** The codex account (core/lanes.ts CodexLaneConfig.account): a config label. */
  account: string;
  /** Its CODEX_HOME (`<dataDir>/codex/<account>`, signed in with `codex login --device-auth`). */
  home: string;
  /** The Codex CLI: SBRAIN_CODEX_BIN, default `codex` on the PATH (the pinned deploy/codex/ binary on the VPS). */
  codexBin?: string;
  /** The rung's model and reasoning effort (codexRung). */
  model: string;
  effort: Effort;
  /** What a worktree needs beyond the allowlist (codexEnv; filtered by the same D-243 rule). */
  extraEnv?: Readonly<Record<string, string>>;
  /** The env the allowlist reads from; default process.env. */
  parentEnv?: NodeJS.ProcessEnv;
  log?: Logger;
  /** Each `account/rateLimits/updated` during a turn (the poller merges them into plan_windows, plan C7). */
  onRateLimits?: (account: string, r: RateLimitSnapshot) => void;
  /**
   * Each turn that reported tokens, once it has ended (serve: one ledger row, plan C8). Awaited before the turn
   * returns; a failure is logged, never the turn's.
   */
  onTurnUsage?: (u: CodexTurnUsage) => Promise<void> | void;
  /** Concurrent sessions on this account in this process; default CODEX_MAX_SESSIONS. */
  maxSessions?: number;
  /**
   * A slot already taken on this account (`takeCodexSlot`, D-307): the session opens on it with no cap check of its
   * own, and releases it on close. Ignored when it is released, already used, or for another account.
   */
  slot?: CodexSlot;
  /** Test hooks: shorter waits than the defaults above. */
  timeouts?: { requestMs?: number; interruptGraceMs?: number; closeGraceMs?: number };
  /** The thread's sandbox: `danger-full-access` (default, D-239) for sessions; the codex step engine's is `read-only` (plan W3). */
  sandbox?: 'read-only' | 'danger-full-access';
  /** false: no sbrain MCP server in the thread config (the codex step engine: a step has no sbrain tools, plan W3). Default true. */
  mcp?: boolean;
}

/** A route's codex rung in models.yaml (plan C6): `{lane: codex, model: openai/<id>, effort}`. Throws when it has none. */
export function codexRung(models: Models, route: string): { model: string; effort: Effort } {
  const step = modelRoute(models, route).ladder.find((s) => s.lane === 'codex');
  if (step === undefined || step.provider !== 'openai' || step.effort === undefined) {
    throw new Error(`route ${route} has no codex rung with an OpenAI model and an effort`);
  }
  return { model: step.model, effort: step.effort };
}

// ─────────────────────────────── env ───────────────────────────────

/** Variables copied from the parent when set: the shell, the locale, and what git and gh need in a worktree. */
export const CODEX_ENV_ALLOW: readonly string[] = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TERM', 'TMPDIR',
  'TZ', 'SSH_AUTH_SOCK', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'GH_TOKEN', 'GITHUB_TOKEN'];
/** Prefixes copied from the parent: the locale categories and git's own variables. */
export const CODEX_ENV_ALLOW_PREFIXES: readonly string[] = ['LC_', 'GIT_'];

/**
 * Names that never reach a codex child (D-243): another vendor's credential or endpoint in a third-party harness, or
 * an OpenAI/Codex API key that would bill the API instead of the account's ChatGPT plan (C4); sbrain's own dev
 * credentials (`SBRAIN_CRED_*`) hold Claude tokens.
 */
export function forbiddenInCodexEnv(name: string): boolean {
  return /^(CLAUDE|ANTHROPIC|GEMINI|GOOGLE)_/.test(name) || name === 'CLAUDECODE' || name === 'OPENAI_API_KEY'
    || name === 'CODEX_API_KEY' || name.startsWith('SBRAIN_CRED_');
}

/**
 * The env of any codex child sbrain starts (a session's app-server, the poller's, `sbrain codex login|status`): the
 * allowlist from the parent, the extras, then CODEX_HOME. Same D-243 rule for every one.
 */
export function codexHomeEnv(o: { parentEnv: NodeJS.ProcessEnv; home: string; extraEnv?: Readonly<Record<string, string>> | undefined })
  : Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(o.parentEnv)) {
    if (v === undefined || forbiddenInCodexEnv(k)) continue;
    if (CODEX_ENV_ALLOW.includes(k) || CODEX_ENV_ALLOW_PREFIXES.some((p) => k.startsWith(p))) env[k] = v;
  }
  for (const [k, v] of Object.entries(o.extraEnv ?? {})) if (!forbiddenInCodexEnv(k)) env[k] = v;
  env['SHELL'] ??= '/bin/bash'; // the shell tool needs one; systemd units set none
  env['PATH'] ??= '/usr/local/bin:/usr/bin:/bin';
  return { ...env, CODEX_HOME: o.home };
}

/** The codex child's env: the allowlist from the parent, the engine's extras, then CODEX_HOME and the session token. */
export function codexEnv(o: { parentEnv: NodeJS.ProcessEnv; home: string; sessionToken: string;
  extraEnv?: Readonly<Record<string, string>> | undefined }): Record<string, string> {
  return { ...codexHomeEnv(o), [SESSION_TOKEN_ENV]: o.sessionToken };
}

/**
 * Spawns `<bin> app-server` on stdio, leading its own process group, registered in core/children.ts with its tree: a
 * halt SIGKILLs it and everything under it within a second, without the DB (C5). The session and the poller use it.
 */
export function spawnAppServer(bin: string, env: Record<string, string>, cwd: string): ChildProcess {
  const child = spawn(bin, ['app-server'], { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  const pid = child.pid;
  if (pid !== undefined) {
    const exited = (): boolean => child.exitCode !== null || child.signalCode !== null;
    register({
      get exitCode() { return child.exitCode; },
      get signalCode() { return child.signalCode; },
      get tree() { return { pid, group: true, exited: exited() }; },
      kill: () => { killTree(pid, { group: true, exited: exited() }); return true; },
      once: (e, l) => child.once(e, l),
    });
  }
  return child;
}

/** Ends an app-server: its stdin closed (it exits 0), up to `graceMs` for it to exit, then what is left in its group. */
export async function endAppServer(child: ChildProcess, rpc: CodexRpc, graceMs: number, reason: string): Promise<void> {
  rpc.close(reason);
  const exited = (): boolean => child.exitCode !== null || child.signalCode !== null;
  if (child.pid !== undefined && !exited()) {
    await Promise.race([new Promise<void>((r) => child.once('exit', () => r())), sleep(graceMs)]);
  }
  if (child.pid !== undefined) killTree(child.pid, { group: true, exited: exited() }); // what is left in its group (D-274)
}

/** Sessions open per codex account in this process (the per-account cap, plan C9). */
const openSessions = new Map<string, number>();

/** How many session slots are taken on a codex account in this process (the picker's and the tests' view of the cap). */
export function codexSessionsOpen(account: string): number {
  return openSessions.get(account) ?? 0;
}

/** One of a codex account's session slots in this process (D-307). release() is idempotent. */
export interface CodexSlot {
  readonly account: string;
  readonly held: boolean;
  release(): void;
}

/** Slots a session has opened on (each is used once). */
const usedSlots = new WeakSet<CodexSlot>();

/**
 * Takes one of the account's `max` session slots now, or null when all are taken. Synchronous: two callers never both
 * get the last slot. Counted by codexSessionsOpen (so the picker's busy rule sees it) until released.
 */
export function takeCodexSlot(account: string, max: number): CodexSlot | null {
  const open = codexSessionsOpen(account);
  if (open >= max) return null;
  openSessions.set(account, open + 1);
  let held = true;
  return {
    account,
    get held() { return held; },
    release() {
      if (!held) return;
      held = false;
      openSessions.set(account, Math.max(0, codexSessionsOpen(account) - 1));
    },
  };
}

/** The thread config that adds the sbrain MCP server (plan C3): the URL and the env variable holding the bearer. */
export function mcpThreadConfig(mcpUrl: string): Record<string, { url: string; bearer_token_env_var: string }> {
  return { [`mcp_servers.${MCP_SERVER}`]: { url: mcpUrl, bearer_token_env_var: SESSION_TOKEN_ENV } };
}

// ─────────────────────────────── usage ───────────────────────────────

const ZERO: TokenUsageBreakdown = { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0,
  reasoningOutputTokens: 0 };

interface Tokens { input: number; cached: number; cacheWrite: number; output: number; total: number }
const noTokens = (): Tokens => ({ input: 0, cached: 0, cacheWrite: 0, output: 0, total: 0 });
const addTokens = (a: Tokens, b: Tokens): void => {
  a.input += b.input;
  a.cached += b.cached;
  a.cacheWrite += b.cacheWrite;
  a.output += b.output;
  a.total += b.total;
};
const asUsage = (t: Tokens, model: string): SessionUsage => ({ model, inputTokens: Math.max(0, t.input - t.cached), outputTokens: t.output,
  cacheReadTokens: t.cached, cacheWriteTokens: t.cacheWrite });

// ─────────────────────────────── items ───────────────────────────────

/** A tool call's name in the result and events (Claude's MCP naming for MCP tools), null for an item that is not one. */
export function toolName(item: ThreadItem): string | null {
  switch (item.type) {
    case 'mcpToolCall': return `mcp__${item.server}__${item.tool}`;
    case 'commandExecution': return 'shell';
    case 'fileChange': return 'apply_patch';
    case 'dynamicToolCall': return item.tool;
    case 'webSearch': return 'web_search';
    case 'imageGeneration': return 'image_generation';
    case 'collabAgentToolCall': return 'collab_agent';
    default: return null;
  }
}

type StopWhy = 'timeout' | 'interrupted' | 'budget';

/** Codex's error class (`codexErrorInfo`: a name, or a one-key object such as `{httpConnectionFailed: …}`), null when none. */
export function codexErrorKind(info: CodexErrorInfo | null | undefined): string | null {
  if (info === null || info === undefined) return null;
  if (typeof info === 'string') return info;
  return Object.keys(info)[0] ?? null;
}

/** How a turn is started: `turn/start` with a prompt, or `review/start` (D-309); either answers with the turn. */
interface TurnStarter {
  method: 'turn/start' | 'review/start';
  send(threadId: string): Promise<{ turn: Turn }>;
}

/** One running turn: what its notifications said so far. */
class TurnRun {
  turnId: string | null = null;
  /** Notifications for this thread that came before turn/start's answer named the turn. */
  readonly early: CodexNotification[] = [];
  readonly toolCalls: string[] = [];
  readonly #seenItems = new Set<string>();
  text: string | null = null;
  finalText: string | null = null;
  /** A review turn's result: the `exitedReviewMode` item's text (D-309). */
  reviewText: string | null = null;
  error: string | null = null;
  /** The failure's Codex error class (codexErrorKind), from the turn's error or a final `error` notification. */
  errorInfo: string | null = null;
  completed: Turn | null = null;
  readonly usage = noTokens();
  stop: StopWhy | null = null;
  readonly done: Promise<void>;
  readonly stopped: Promise<void>;
  #resolveDone!: () => void;
  #resolveStopped!: () => void;
  readonly onEvent: ((e: DriverEvent) => void) | undefined;

  constructor(onEvent: ((e: DriverEvent) => void) | undefined) {
    this.onEvent = onEvent;
    this.done = new Promise((r) => { this.#resolveDone = r; });
    this.stopped = new Promise((r) => { this.#resolveStopped = r; });
  }

  requestStop(why: StopWhy): void {
    if (this.stop !== null || this.completed !== null) return;
    this.stop = why;
    this.#resolveStopped();
  }

  item(item: ThreadItem, phase: 'started' | 'completed'): void {
    const name = toolName(item);
    if (name !== null && !this.#seenItems.has(item.id)) {
      this.#seenItems.add(item.id);
      this.toolCalls.push(name);
      this.onEvent?.({ kind: 'tool_call', name, item: item.type });
    }
    if (phase === 'completed' && item.type === 'exitedReviewMode' && item.review.trim() !== '') this.reviewText = item.review;
    if (phase === 'completed' && item.type === 'agentMessage' && item.text.trim() !== '') {
      this.text = item.text;
      if (item.phase === 'final_answer') this.finalText = item.text;
    }
  }

  complete(turn: Turn): void {
    if (this.completed !== null) return;
    for (const it of turn.items) this.item(it, 'completed'); // a turn read from thread/turns/list, or items never notified
    if (turn.error !== null) {
      this.error ??= turn.error.message;
      this.errorInfo ??= codexErrorKind(turn.error.codexErrorInfo);
    }
    this.completed = turn;
    this.onEvent?.({ kind: 'finished', isError: turn.status !== 'completed', status: turn.status });
    this.#resolveDone();
  }

  reply(): string {
    return (this.reviewText ?? this.finalText ?? this.text ?? '').trim();
  }
}


export function codexDriver(engine: CodexEngine): CodingAgentDriver {
  return { engine: 'codex', open: (o) => CodexSession.open(engine, o) };
}

class CodexSession implements DriverSession {
  readonly engine = 'codex' as const;
  readonly #engine: CodexEngine;
  readonly #slot: CodexSlot;
  readonly #o: DriverOpen;
  readonly #child: ChildProcess;
  readonly #rpc: CodexRpc;
  readonly #requestMs: number;
  readonly #graceMs: number;
  #stderr = '';
  #threadId: string | null = null;
  #model: string;
  /** thread/resume failed (the thread is gone): every turn fails at once with no tool call, as a lost transcript (D-278). */
  #resumeError: string | null = null;
  /** Turn ids that existed before a turn/start sbrain sent: the reconcile read tells a new turn from them. */
  readonly #knownTurns = new Set<string>();
  /** The thread's cumulative usage at the last `thread/tokenUsage/updated`; null on a resumed thread until the first. */
  #lastTotal: TokenUsageBreakdown | null = null;
  readonly #used = noTokens();
  #reported = false;
  #turnsTaken = 0;
  #run: TurnRun | null = null;
  #running: Promise<DriverTurnResult> | null = null;
  #dead: string | null = null;
  #closed = false;

  private constructor(engine: CodexEngine, slot: CodexSlot, o: DriverOpen, child: ChildProcess) {
    this.#engine = engine;
    this.#slot = slot;
    this.#o = o;
    this.#child = child;
    this.#model = engine.model;
    this.#requestMs = engine.timeouts?.requestMs ?? REQUEST_TIMEOUT_MS;
    this.#graceMs = engine.timeouts?.interruptGraceMs ?? INTERRUPT_GRACE_MS;
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (c: string) => { this.#stderr = (this.#stderr + c).slice(-4000); });
    this.#rpc = CodexRpc.overChild(child, { onNotification: (n) => this.#onNotification(n), serverRequests: autoAnswers,
      ...(engine.log ? { log: engine.log } : {}) });
    void this.#rpc.done.then((reason) => { this.#dead ??= reason; });
  }

  static async open(engine: CodexEngine, o: DriverOpen): Promise<CodexSession> {
    if (!CODEX_MODELS.includes(engine.model)) throw new Error(`codex model ${engine.model} is not one sbrain runs (${CODEX_MODELS.join(', ')})`);
    const max = engine.maxSessions ?? CODEX_MAX_SESSIONS;
    const given = engine.slot;
    let slot: CodexSlot;
    if (given !== undefined && given.account === engine.account && given.held && !usedSlots.has(given)) slot = given;
    else {
      const taken = takeCodexSlot(engine.account, max);
      if (taken === null) {
        throw new Error(`codex account ${engine.account} has ${codexSessionsOpen(engine.account)} sessions open, its cap (${max}): no session started`);
      }
      slot = taken;
    }
    usedSlots.add(slot); // released once, by close()
    let child: ChildProcess;
    let systemAppend: string;
    try {
      systemAppend = typeof o.systemAppend === 'function' ? o.systemAppend() : o.systemAppend;
      const env = codexEnv({ parentEnv: engine.parentEnv ?? process.env, home: engine.home, sessionToken: o.sessionToken, extraEnv: engine.extraEnv });
      child = spawnAppServer(engine.codexBin ?? 'codex', env, o.cwd);
    } catch (e) {
      slot.release();
      throw e;
    }
    const s = new CodexSession(engine, slot, { ...o, systemAppend }, child);
    try {
      await s.#start(systemAppend);
    } catch (e) {
      await s.close();
      throw new Error(`codex app-server (${engine.account}): ${message(e)}${s.#stderrTail()}`);
    }
    return s;
  }

  get engineSessionId(): string | null {
    return this.#o.start.kind === 'once' ? null : this.#threadId ?? (this.#o.start.kind === 'resume' ? this.#o.start.id : null);
  }

  async #start(developerInstructions: string): Promise<void> {
    const rpc = this.#rpc;
    const t = { timeoutMs: this.#requestMs };
    await rpc.initialize({ name: 'sbrain', title: null, version: '0' }, t);
    const offered: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const r: ModelListResponse = await rpc.request('model/list', cursor === null ? {} : { cursor }, t);
      for (const m of r.data) offered.push(m.id, m.model);
      cursor = r.nextCursor;
      if (cursor === null) break;
    }
    if (!offered.includes(this.#engine.model)) {
      throw new Error(`model ${this.#engine.model} is not in the account's model/list (${[...new Set(offered)].join(', ') || 'none'})`);
    }
    const common = { model: this.#engine.model, cwd: this.#o.cwd, approvalPolicy: 'never' as const,
      sandbox: this.#engine.sandbox ?? 'danger-full-access',
      config: { ...(this.#engine.mcp === false ? {} : mcpThreadConfig(this.#o.mcpUrl)), model_reasoning_effort: this.#engine.effort },
      developerInstructions };
    const start = this.#o.start;
    if (start.kind !== 'resume') {
      const r = await rpc.request('thread/start', { ...common, ephemeral: start.kind === 'once' }, t);
      this.#threadId = r.thread.id;
      this.#model = r.model || this.#model;
      this.#lastTotal = ZERO; // a new thread starts from nothing
      this.#engine.log?.info('codex_session_opened', { account: this.#engine.account, model: this.#model, start: start.kind });
      return;
    }
    try {
      const r = await rpc.request('thread/resume', { ...common, threadId: start.id, excludeTurns: true }, t);
      this.#threadId = r.thread.id;
      this.#model = r.model || this.#model;
    } catch (e) {
      if (!(e instanceof RpcError)) throw e;
      this.#resumeError = `thread/resume refused: ${e.message}`; // the thread is gone: the first turn reports it, does nothing
      this.#engine.log?.info('codex_resume_refused', { account: this.#engine.account, code: e.code });
      return;
    }
    // The newest turn before ours: a later reconcile read must not take it for one this session started.
    const last = await rpc.request('thread/turns/list', { threadId: this.#threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' }, t);
    for (const turn of last.data) {
      this.#knownTurns.add(turn.id);
      if (turn.status !== 'completed') this.#engine.log?.info('codex_resumed_after_unfinished_turn', { account: this.#engine.account, status: turn.status });
    }
    this.#engine.log?.info('codex_session_opened', { account: this.#engine.account, model: this.#model, start: 'resume' });
  }

  async turn(prompt: string, t: DriverTurnOptions): Promise<DriverTurnResult> {
    return this.#take({ method: 'turn/start', send: (threadId) => this.#rpc.request('turn/start', { threadId,
      input: [{ type: 'text', text: prompt, text_elements: [] }], model: this.#engine.model, effort: this.#engine.effort,
      // the step's JSON Schema constrains the final message (the codex step engine, plan W3)
      ...(this.#o.outputSchema !== undefined ? { outputSchema: this.#o.outputSchema as JsonValue } : {}) },
    { timeoutMs: this.#requestMs }) }, t);
  }

  /** A review turn (D-309): `review/start` on this thread, the changes against `baseBranch`, delivered inline. */
  async review(target: DriverReviewTarget, t: DriverTurnOptions): Promise<DriverTurnResult> {
    return this.#take({ method: 'review/start', send: (threadId) => this.#rpc.request('review/start', { threadId,
      target: { type: 'baseBranch', branch: target.baseBranch }, delivery: 'inline' }, { timeoutMs: this.#requestMs }) }, t);
  }

  async #take(starter: TurnStarter, t: DriverTurnOptions): Promise<DriverTurnResult> {
    if (this.#running !== null) throw new Error('a turn is already running in this session');
    if (this.#o.start.kind === 'once' && this.#turnsTaken > 0) throw new Error('a one-off session takes one turn');
    this.#turnsTaken += 1;
    const run = new TurnRun(t.onEvent);
    this.#run = run;
    this.#running = this.#drive(run, starter, t);
    try {
      const r = await this.#running;
      await this.#meter(run);
      return r;
    } finally {
      this.#run = null;
      this.#running = null;
    }
  }

  async #drive(run: TurnRun, starter: TurnStarter, t: DriverTurnOptions): Promise<DriverTurnResult> {
    const sent = starter.method;
    const started = Date.now();
    const fail = (reason: 'timeout' | 'no_reply' | 'failed', detail: string): DriverTurnResult =>
      ({ ok: false, reason, detail, durationMs: Date.now() - started, toolCalls: [...run.toolCalls], ...this.#turnUsage(run),
        ...(run.errorInfo !== null ? { errorInfo: run.errorInfo } : {}) });
    if (this.#resumeError !== null) return fail('failed', this.#resumeError);
    if (this.#dead !== null || this.#threadId === null) return fail('failed', `the codex session has ended: ${this.#dead ?? 'no thread'}`);
    const budget = this.#o.budgetTokens;
    if (budget !== undefined && this.#used.total >= budget) {
      // Over the soft cap already (an earlier turn crossed it): no new model response (C8).
      return fail('failed', `session budget reached (${this.#used.total} of ${budget} tokens): turn not started`);
    }
    const threadId = this.#threadId;
    const timer = setTimeout(() => run.requestStop('timeout'), t.timeoutMs);
    const onAbort = (): void => run.requestStop('interrupted');
    if (t.signal?.aborted === true) run.requestStop('interrupted');
    t.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      if (run.stop !== null) return fail('failed', 'interrupted before the turn started');
      // turn/start (or review/start), at most once. A stop while it is pending does not cancel the wait: the server may
      // be starting the turn, so its answer (the turn id to interrupt) is awaited for the full request timeout (D-302).
      try {
        const r = await starter.send(threadId);
        this.#adopt(run, r.turn.id);
      } catch (e) {
        if (e instanceof RpcError) return fail('failed', `${sent} refused: ${e.message}`); // the server did not take it
        if (this.#rpc.closed) {
          return fail('failed', `the app-server connection ended before ${sent} was answered (${this.#dead ?? message(e)}); `
            + `whether the turn started is unknown; not re-sent${this.#stderrTail()}`);
        }
        // The answer is lost, not the request: read what the server did instead of sending it again (C5).
        const unknown = (why: string): DriverTurnResult => {
          // The read can miss a turn the server is still registering [UNVERIFIED: when Codex lists a new turn]: kill the
          // app-server so no turn runs unseen, and say the state is unknown rather than that none started.
          this.#kill(`${sent} went unanswered: ${why}; app-server killed`);
          const detail = `${sent} went unanswered (${message(e)}) and ${why}: whether the turn started is unknown; `
            + 'app-server killed; not re-sent';
          return fail(run.stop === 'timeout' ? 'timeout' : 'failed', run.stop === null ? detail : `${run.stop}: ${detail}`);
        };
        let newest: Turn | null;
        try {
          const l = await this.#rpc.request('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'full' },
            { timeoutMs: this.#requestMs });
          newest = l.data.find((x) => !this.#knownTurns.has(x.id)) ?? null;
        } catch (re) {
          if (this.#rpc.closed) {
            return fail('failed', `${sent} went unanswered (${message(e)}) and the connection ended (${this.#dead ?? message(re)}): `
              + "the turn's state is unknown; not re-sent");
          }
          return unknown(`thread/turns/list failed (${message(re)})`);
        }
        this.#engine.log?.info('codex_turn_start_reconciled', { account: this.#engine.account, found: newest !== null, status: newest?.status ?? null });
        if (newest === null) return unknown('thread/turns/list shows no new turn');
        this.#adopt(run, newest.id);
        if (newest.status !== 'inProgress') run.complete(newest);
      }
      await Promise.race([run.done, run.stopped, this.#rpc.done]);
      if (run.completed === null && run.stop !== null && !this.#rpc.closed) {
        const turnId = run.turnId;
        if (turnId !== null) this.#rpc.request('turn/interrupt', { threadId, turnId }, { timeoutMs: this.#graceMs }).catch(() => undefined);
        await Promise.race([run.done, this.#rpc.done, sleep(this.#graceMs)]);
        if (run.completed === null && !this.#rpc.closed) {
          this.#engine.log?.warn('codex_interrupt_not_honoured', { account: this.#engine.account, graceMs: this.#graceMs });
          this.#kill('the turn did not stop after turn/interrupt: app-server killed');
        }
      }
      const c = run.completed;
      const text = run.reply();
      if (c?.status === 'completed' && text !== '') {
        return { ok: true, text, toolCalls: [...run.toolCalls], durationMs: Date.now() - started, ...this.#turnUsage(run) };
      }
      if (run.stop === 'timeout') return fail('timeout', 'timeout');
      if (run.stop === 'budget') return fail('failed', `session budget reached (${this.#used.total} of ${this.#o.budgetTokens} tokens): turn interrupted`);
      if (run.stop === 'interrupted') return fail('failed', 'interrupted');
      if (c === null) return fail('failed', `the app-server connection ended during the turn (${this.#dead ?? 'closed'})${this.#stderrTail()}`);
      if (c.status === 'completed') return fail('no_reply', 'the turn completed with no agent message');
      return fail('failed', `turn ${c.status}${run.error !== null ? `: ${run.error.slice(0, 300)}` : ''}`);
    } finally {
      clearTimeout(timer);
      t.signal?.removeEventListener('abort', onAbort);
    }
  }

  #adopt(run: TurnRun, turnId: string): void {
    run.turnId = turnId;
    this.#knownTurns.add(turnId);
    for (const n of run.early.splice(0)) this.#onTurnNotification(run, n);
  }

  /** The turn's tokens to `onTurnUsage` (one ledger row per turn, plan C8); nothing when the turn reported none. */
  async #meter(run: TurnRun): Promise<void> {
    const u = run.usage;
    const hook = this.#engine.onTurnUsage;
    if (hook === undefined || (u.total === 0 && u.input === 0 && u.output === 0)) return;
    try {
      await hook({ account: this.#engine.account, sessionToken: this.#o.sessionToken, threadId: this.#threadId, turnId: run.turnId,
        model: this.#model, inputTokens: u.input, cachedInputTokens: u.cached, cacheWriteInputTokens: u.cacheWrite, outputTokens: u.output,
        totalTokens: u.total, completed: run.completed?.status === 'completed' });
    } catch (e) {
      this.#engine.log?.warn('codex_turn_usage_not_recorded', { account: this.#engine.account, error: message(e).slice(0, 200) });
    }
  }

  #turnUsage(run: TurnRun): { usage?: SessionUsage } {
    return run.usage.total === 0 && run.usage.input === 0 && run.usage.output === 0 ? {} : { usage: asUsage(run.usage, this.#model) };
  }

  #onNotification(n: CodexNotification): void {
    if (n.method === 'account/rateLimits/updated') {
      try {
        this.#engine.onRateLimits?.(this.#engine.account, n.params.rateLimits);
      } catch (e) {
        this.#engine.log?.warn('codex_rate_limits_handler_threw', { error: message(e) });
      }
      return;
    }
    const params = n.params as { threadId?: unknown };
    if (params.threadId !== this.#threadId) return;
    if (n.method === 'thread/tokenUsage/updated') return this.#onUsage(n.params.tokenUsage.total, n.params.tokenUsage.last);
    if (n.method === 'model/rerouted') {
      const { fromModel, toModel, reason } = n.params;
      this.#engine.log?.warn('codex_model_rerouted', { account: this.#engine.account, from: fromModel, to: toModel, reason, floor: true });
      this.#model = toModel;
      this.#run?.onEvent?.({ kind: 'rerouted', from: fromModel, to: toModel, reason });
      return;
    }
    const run = this.#run;
    if (run === null) return;
    if (run.turnId === null) {
      run.early.push(n);
      return;
    }
    this.#onTurnNotification(run, n);
  }

  #onTurnNotification(run: TurnRun, n: CodexNotification): void {
    switch (n.method) {
      case 'turn/started':
        if (n.params.turn.id === run.turnId) run.onEvent?.({ kind: 'started', model: this.#model });
        return;
      case 'item/started':
      case 'item/completed':
        if (n.params.turnId === run.turnId) run.item(n.params.item, n.method === 'item/started' ? 'started' : 'completed');
        return;
      case 'error':
        if (n.params.turnId === run.turnId && !n.params.willRetry) {
          run.error = n.params.error.message;
          run.errorInfo = codexErrorKind(n.params.error.codexErrorInfo) ?? run.errorInfo;
        }
        return;
      case 'turn/completed':
        if (n.params.turn.id === run.turnId) run.complete(n.params.turn);
        return;
      default:
        return;
    }
  }

  /**
   * One `thread/tokenUsage/updated`: the change in the thread's cumulative total since the last one (a repeat adds
   * nothing); on a resumed thread the first one counts its `last` (the total holds earlier sessions) [ASSUMPTION: one
   * update per model response, `last` that response]. Over the session budget, the running turn is interrupted (C8).
   */
  #onUsage(total: TokenUsageBreakdown, last: TokenUsageBreakdown): void {
    const prev = this.#lastTotal;
    if (prev !== null && total.totalTokens === prev.totalTokens && total.outputTokens === prev.outputTokens) return;
    const d = prev === null || total.totalTokens < prev.totalTokens ? last : {
      totalTokens: total.totalTokens - prev.totalTokens, inputTokens: total.inputTokens - prev.inputTokens,
      cachedInputTokens: total.cachedInputTokens - prev.cachedInputTokens, cacheWriteInputTokens: total.cacheWriteInputTokens - prev.cacheWriteInputTokens,
      outputTokens: total.outputTokens - prev.outputTokens, reasoningOutputTokens: total.reasoningOutputTokens - prev.reasoningOutputTokens };
    this.#lastTotal = total;
    const delta: Tokens = { input: Math.max(0, d.inputTokens), cached: Math.max(0, d.cachedInputTokens), cacheWrite: Math.max(0, d.cacheWriteInputTokens),
      output: Math.max(0, d.outputTokens), total: Math.max(0, d.totalTokens) };
    this.#reported = true;
    addTokens(this.#used, delta);
    const run = this.#run;
    if (run !== null) addTokens(run.usage, delta);
    const budget = this.#o.budgetTokens;
    if (run !== null && budget !== undefined && this.#used.total >= budget) {
      this.#engine.log?.info('codex_session_budget_reached', { account: this.#engine.account, used: this.#used.total, budget });
      run.requestStop('budget');
    }
  }

  #stderrTail(): string {
    const tail = redact(this.#stderr, [this.#o.sessionToken]).trim().slice(-300);
    return tail === '' ? '' : ` (stderr: ${tail})`;
  }

  #kill(reason: string): void {
    const pid = this.#child.pid;
    if (pid !== undefined) killTree(pid, { group: true, exited: this.#child.exitCode !== null || this.#child.signalCode !== null });
    this.#dead ??= reason;
    this.#rpc.close(reason);
  }

  interrupt(): void {
    this.#run?.requestStop('interrupted');
  }

  usage(): SessionUsage | null {
    return this.#reported ? asUsage(this.#used, this.#model) : null;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.interrupt();
      if (this.#running !== null) await this.#running.catch(() => undefined);
      // ends the server's stdin (it exits 0), then kills what is left in its group
      await endAppServer(this.#child, this.#rpc, this.#engine.timeouts?.closeGraceMs ?? CLOSE_GRACE_MS, 'session closed by sbrain');
    } finally {
      this.#slot.release();
    }
  }
}
