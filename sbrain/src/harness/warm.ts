// A warm Claude process (D-428, D-438): one `claude -p` kept running with its stdin open, so a quick answer pays neither
// the process start nor the system prompt's first send; each turn is one user line in, the answer streamed back as
// text deltas and tool steps, then its `result` line. The unmodified Claude Code binary on the plan's own token,
// through the metering proxy. Two launches:
//   • with every tool (`session` given, D-438, what /quick runs): the Lead sessions' launch (harness/claude.ts
//     sessionEnv and claudeArgs' common part): `--permission-mode bypassPermissions`, `--setting-sources
//     user,project,local` (the owner's settings, skills, hooks, CLAUDE.md and MCP servers apply), the gate's MCP
//     endpoint with `--mcp-config` (the bearer from the env, never on argv), cwd = the session's working copy (a
//     worktree of the project, or knowledge/), the parent's env and HOME, the MCP tools loaded up front
//     (ENABLE_TOOL_SEARCH=false: no search round trip before a check); the system prompt is Claude Code's own plus
//     ours, appended from a file (`--append-system-prompt-file`: a project context runs to 100 KB, over Linux's 128 KiB
//     per argument with the charter); `--no-session-persistence`: no transcript is kept;
//   • tool-less (no `session`, the first quick answers, kept until the owner has tried the other): `--tools ''`, no
//     settings, no MCP, our system prompt only (`--system-prompt`), an empty temp directory as cwd and HOME, the env
//     built from scratch by claudeEnv (runner/claude-cli.ts, D-99, spike S02). Never `--bare`, under which Claude Code
//     reads no OAuth token.
// Both: `--input-format stream-json --output-format stream-json --verbose --include-partial-messages` (user lines in,
// every event out, text deltas included: harness/claude.ts StreamState reads them); the proxy URL, the gate session's
// `x-sbrain-session` header and the lane's one credential in the env only; the process leads its own group and is
// registered with core/children.ts as a tree, so a halt kills it with everything it started (a Bash tool's children
// included) within the second, without the DB (ACTIONS §9.8).
// `--system-prompt-snapshot` is on by default: the system prompt is sent as recorded on the first request, so a new
// context needs a new process (the caller replaces it). Silence between turns is normal: no timer runs then. Inside a
// turn a process that shows no progress for STEP_IDLE_MS is reaped as hung (D-317), never a limit on work.
// A failed turn says why, by the step engine's rules (claude-cli.ts parseClaudeResult): `halted` (the proxy's halt
// refusal), `shed` (the lane is refused: the proxy's `sbrain_plan_shed`, a 429, Claude Code's usage limit; the caller
// may ask the next lane), `upstream` (any other error); the process dying fails its turn as `killed`, `timeout` or
// `engine`. Event shapes observed on Claude Code 2.1.352 [UNVERIFIED on the pinned 2.1.332]: harness/claude.ts.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { register } from '../core/children.js';
import { claudeSecrets, resolveClaudeAuth, type ClaudeCredentials, type ClaudeLane } from '../core/lanes.js';
import { killTree } from '../core/proctree.js';
import type { RunUsage } from '../orch/ports.js';
import { claudeEnv } from '../runner/claude-cli.js';
import { PROXY_HALTED, PROXY_SHED_TYPES, STEP_IDLE_MS, StepError } from '../runner/engine.js';
import { mcpConfigJson, redact, sessionEnv, STDIO_DRAIN_MS, StreamState } from './claude.js';

export interface WarmEngine {
  /**
   * One turn, after the previous one (they queue): `text` as the user's message; `onDelta` gets the session's own text
   * as it streams, `onStep` each tool call it makes (its name and harness/claude.ts toolLabel's label). Resolves with
   * the final message's text (the `result` line). Rejects with a StepError (`halted`, `shed`, `upstream`, `killed`,
   * `timeout`, `engine`).
   */
  turn(text: string, onDelta: (s: string) => void, onStep?: (s: WarmStep) => void): Promise<{ text: string; usage: RunUsage }>;
  /** The process runs and was not closed: it can take a turn. */
  readonly alive: boolean;
  /** Ends the process (its whole group) and frees its directory; a running turn fails. */
  close(): Promise<void>;
}

/** A tool call of a turn, as it starts. */
export interface WarmStep {
  name: string;
  label?: string;
}

/** A session with every tool: where it works and the gate's MCP endpoint. */
export interface WarmSession {
  /** The working directory (a worktree of the project, or knowledge/). */
  cwd: string;
  /** The gate's MCP endpoint (the sbrain tools), its bearer the gate token. */
  mcpUrl: string;
}

/**
 * Starts a warm process on `lane` at `model` and `effort` (the pick's), metered on the gate session `gateSession` whose
 * token is `gateToken` (never on argv). With `session`: every tool, in `session.cwd`, `systemPrompt` appended to Claude
 * Code's own; without: tool-less, `systemPrompt` as its whole system prompt.
 */
export type WarmSpawn = (o: { systemPrompt: string; lane: ClaudeLane; model: string; effort: string; gateSession: string;
  gateToken: string; session?: WarmSession }) => Promise<WarmEngine>;

export interface WarmClaudeOptions {
  /** The metering proxy's base URL (ANTHROPIC_BASE_URL). */
  proxyUrl: string;
  /** The configured Claude lanes' credentials (core/lanes.ts): the lane's one goes to the child's env only. */
  credentials: ClaudeCredentials;
  /** The binary, or a command with leading arguments (tests run a node script). Default `claude`. */
  command?: string | readonly string[];
  /** No output for this long inside a turn: the process is reaped as hung (D-317). Default STEP_IDLE_MS. */
  idleMs?: number;
  /** PATH for the child. Default: the parent's PATH. */
  path?: string;
  /** Extra variables for the child (tests only). */
  extraEnv?: Readonly<Record<string, string>>;
}

/** The warm process's argv after the binary (the system prompt last). */
export function warmArgs(model: string, effort: string, systemPrompt: string): string[] {
  return ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--tools', '', '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence',
    '--model', model, ...(effort ? ['--effort', effort] : []), '--system-prompt', systemPrompt];
}

/** The argv of a warm process with every tool, after the binary (D-438). */
export function warmToolArgs(model: string, effort: string, mcpUrl: string, systemFile: string): string[] {
  return ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--model', model, ...(effort ? ['--effort', effort] : []), '--permission-mode', 'bypassPermissions',
    '--setting-sources', 'user,project,local', '--mcp-config', mcpConfigJson(mcpUrl), '--no-session-persistence',
    '--append-system-prompt-file', systemFile];
}

/** One user message as a stream-json input line (the shape observed on 2.1.352). */
export function userLine(text: string): string {
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } })}\n`;
}

export function createWarmSpawn(opts: WarmClaudeOptions): WarmSpawn {
  return async (o) => {
    const dir = mkdtempSync(join(tmpdir(), 'sbrain-warm-'));
    try {
      const secrets = [...claudeSecrets(opts.credentials), o.gateToken];
      let w: WarmClaude;
      if (o.session !== undefined) {
        // Every tool, in the session's working copy, on the parent's env and HOME (the owner's settings apply).
        const auth = resolveClaudeAuth(opts.credentials, o.lane);
        if (auth === null) throw new StepError('engine', `lane ${o.lane} is not configured`);
        if (/[\r\n]/.test(o.gateToken)) throw new StepError('engine', 'invalid session token');
        const systemFile = join(dir, 'system.md');
        writeFileSync(systemFile, o.systemPrompt, { mode: 0o600 });
        const parentEnv = { ...process.env, ...(opts.path !== undefined ? { PATH: opts.path } : {}) };
        // ENABLE_TOOL_SEARCH=false: the MCP tools' definitions are in the prompt from the start (cached with it), so a
        // check costs no tool-search round trip first (measured: about 1.6 s before the first memory_search).
        const env = { ...sessionEnv({ parentEnv, proxyUrl: opts.proxyUrl, auth: auth.auth, sessionToken: o.gateToken }),
          ENABLE_TOOL_SEARCH: 'false', ...opts.extraEnv };
        w = new WarmClaude({ ...opts, dir, cwd: o.session.cwd, env, args: warmToolArgs(o.model, o.effort, o.session.mcpUrl, systemFile),
          model: o.model, secrets });
      } else {
        const cwd = join(dir, 'cwd');
        const home = join(dir, 'home');
        mkdirSync(cwd);
        mkdirSync(home);
        const env = claudeEnv(opts, { sessionToken: o.gateToken, lane: o.lane }, home);
        w = new WarmClaude({ ...opts, dir, cwd, env, args: warmArgs(o.model, o.effort, o.systemPrompt), model: o.model, secrets });
      }
      await w.started;
      return w;
    } catch (err) {
      rmSync(dir, { recursive: true, force: true });
      throw err;
    }
  };
}

const n = (u: Record<string, unknown>, k: string): number => {
  const v = u[k];
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
};

/** A failed result line as a StepError, by the step engine's rules (runner/claude-cli.ts parseClaudeResult). */
export function warmFailure(subtype: string, status: number | null, text: string): StepError {
  if (text.includes(PROXY_HALTED)) return new StepError('halted', 'claude: halted', status);
  if (PROXY_SHED_TYPES.some((t) => text.includes(t)) || status === 429 || (status === null && /usage limit/i.test(text))) {
    return new StepError('shed', `claude: lane refused${status !== null ? ` (HTTP ${status})` : ''}`, status);
  }
  return new StepError('upstream', `claude: ${subtype || 'error'}${status !== null ? ` (HTTP ${status})` : ''}`, status);
}

interface Pending {
  onDelta: (s: string) => void;
  onStep: ((s: WarmStep) => void) | undefined;
  /** A delta arrived: the whole text blocks that follow are not sent again. */
  streamed: boolean;
  resolve: (r: { text: string; usage: RunUsage }) => void;
  reject: (e: Error) => void;
}

class WarmClaude implements WarmEngine {
  readonly started: Promise<void>;
  readonly #proc: ChildProcessWithoutNullStreams;
  readonly #dir: string;
  readonly #model: string;
  readonly #idleMs: number;
  readonly #secrets: readonly string[];
  readonly #state: StreamState;
  readonly #exited: Promise<void>;
  #current: Pending | null = null;
  #chain: Promise<unknown> = Promise.resolve();
  #closed = false;
  #timedOut = false;
  #timer: NodeJS.Timeout | undefined;
  #stderr = '';

  constructor(o: WarmClaudeOptions & { dir: string; cwd: string; env: Record<string, string>; args: string[]; model: string;
    secrets: readonly string[] }) {
    this.#dir = o.dir;
    this.#model = o.model;
    this.#idleMs = o.idleMs ?? STEP_IDLE_MS;
    this.#secrets = o.secrets;
    const command = typeof o.command === 'string' ? [o.command] : (o.command ?? ['claude']);
    const [bin, ...lead] = command;
    if (bin === undefined) throw new StepError('engine', 'empty command');
    const proc = spawn(bin, [...lead, ...o.args], { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    this.#proc = proc;
    const pid = proc.pid;
    if (pid !== undefined) {
      register({
        get exitCode() { return proc.exitCode; },
        get signalCode() { return proc.signalCode; },
        get tree() { return { pid, group: true, exited: proc.exitCode !== null || proc.signalCode !== null }; },
        kill: () => { this.#kill(); return true; },
        once: (e, l) => proc.once(e, l),
      });
    }
    this.started = new Promise((resolve, reject) => {
      proc.once('spawn', () => resolve());
      proc.once('error', (e) => reject(new StepError('engine', `cannot start ${bin}: ${e.message}`)));
    });
    this.started.catch(() => {}); // a spawn error is the caller's (createWarmSpawn awaits it)
    // A listener that throws is the caller's bug (a closed response): it must not take serve down from a stdout handler.
    const deliver = (cur: Pending, text: string): void => {
      try {
        cur.onDelta(text);
      } catch {
        // the turn goes on; its text is in the result
      }
    };
    const step = (cur: Pending, s: WarmStep): void => {
      try {
        cur.onStep?.(s);
      } catch {
        // the same: a step not shown changes nothing
      }
    };
    this.#state = new StreamState(undefined, (e) => {
      const cur = this.#current;
      if (cur === null) return;
      if (e.kind === 'delta') {
        cur.streamed = true;
        deliver(cur, e.text);
      } else if (e.kind === 'text' && !cur.streamed) {
        deliver(cur, e.text); // no partial messages came: the whole block, once
      } else if (e.kind === 'tool_call') {
        step(cur, { name: e.name, ...(e.label !== undefined ? { label: e.label } : {}) });
      } else if (e.kind === 'finished') {
        this.#settle();
      }
    });
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (c: string) => { this.#arm(); this.#state.feed(c); });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (c: string) => { this.#arm(); this.#stderr = (this.#stderr + c).slice(-4000); });
    proc.stdin.on('error', () => {}); // a process that died: its turn fails on the exit
    // Ended once its output is read to the end ('close'), so a result line written just before the exit still settles
    // its turn; at most STDIO_DRAIN_MS after the exit if something outside the group still holds the pipes.
    this.#exited = new Promise((resolve) => {
      let drain: NodeJS.Timeout | undefined;
      let done = false;
      const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (done) return;
        done = true;
        clearTimeout(drain);
        this.#gone(code, signal);
        resolve();
      };
      proc.once('error', () => finish(null, null));
      proc.once('exit', (code, signal) => {
        this.#kill(); // the leftovers in its group
        drain = setTimeout(() => {
          proc.stdout.destroy();
          proc.stderr.destroy();
          finish(code, signal);
        }, STDIO_DRAIN_MS);
      });
      proc.once('close', (code, signal) => finish(code, signal));
    });
  }

  get alive(): boolean {
    return !this.#closed && this.#proc.exitCode === null && this.#proc.signalCode === null;
  }

  turn(text: string, onDelta: (s: string) => void, onStep?: (s: WarmStep) => void): Promise<{ text: string; usage: RunUsage }> {
    const run = (): Promise<{ text: string; usage: RunUsage }> => new Promise((resolve, reject) => {
      if (!this.alive) {
        reject(new StepError('engine', 'claude: the warm process is gone'));
        return;
      }
      this.#current = { onDelta, onStep, streamed: false, resolve, reject };
      this.#arm();
      this.#proc.stdin.write(userLine(text));
    });
    const p = this.#chain.then(run, run);
    this.#chain = p.catch(() => {});
    return p;
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#proc.stdin.end();
    this.#kill();
    await this.#exited;
  }

  #kill(): void {
    const pid = this.#proc.pid;
    if (pid !== undefined) killTree(pid, { group: true, exited: this.#proc.exitCode !== null || this.#proc.signalCode !== null });
  }

  /** The idle timer of the running turn (D-317): restarted by every byte; none between turns. */
  #arm(): void {
    clearTimeout(this.#timer);
    if (this.#current === null) return;
    this.#timer = setTimeout(() => {
      if (this.#current === null) return;
      this.#timedOut = true;
      this.#kill();
    }, this.#idleMs);
  }

  /** The running turn's `result` line arrived. */
  #settle(): void {
    const cur = this.#current;
    const r = this.#state.result;
    if (cur === null || r === null) return;
    this.#current = null;
    clearTimeout(this.#timer);
    const text = this.#state.resultText ?? '';
    if (r.isError || r.subtype !== 'success') {
      cur.reject(warmFailure(r.subtype, r.apiErrorStatus, text));
      return;
    }
    const u = r.usage ?? {};
    const details = (u['output_tokens_details'] ?? {}) as Record<string, unknown>;
    const model = Object.keys(r.modelUsage ?? {})[0] ?? this.#state.inits.at(-1)?.model ?? this.#model;
    cur.resolve({ text, usage: { model: model || this.#model, inputTokens: n(u, 'input_tokens'), outputTokens: n(u, 'output_tokens'),
      cacheReadTokens: n(u, 'cache_read_input_tokens'), cacheWriteTokens: n(u, 'cache_creation_input_tokens'),
      thinkingTokens: n(details, 'thinking_tokens') } });
  }

  /** The process ended: whatever it left in its group is killed, a running turn fails, its directory goes. */
  #gone(code: number | null, signal: NodeJS.Signals | null): void {
    clearTimeout(this.#timer);
    this.#kill();
    const cur = this.#current;
    this.#current = null;
    if (cur !== null) {
      const tail = redact(this.#stderr.trim().split('\n').slice(-3).join(' | '), this.#secrets).slice(0, 300);
      cur.reject(this.#timedOut ? new StepError('timeout', 'claude: timed out')
        : this.#closed ? new StepError('engine', 'claude: the warm process was closed')
          : signal !== null ? new StepError('killed', `claude: killed by ${signal}`)
            : new StepError('engine', `claude: exited ${code ?? 'null'}${tail ? ` (${tail})` : ''}`));
    }
    rmSync(this.#dir, { recursive: true, force: true });
  }
}
