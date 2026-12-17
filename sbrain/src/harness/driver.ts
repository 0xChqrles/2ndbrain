// The coding-agent driver seam (plan step 4 M1, D-297; ARCHITECTURE §5.2, §10.2): what an agent session needs from an
// engine, so the callers that run sessions (serve's AgentRunPort: missions, their reports, the heartbeat; owner
// turns resumed through harness/session.ts) do not know which engine runs them. One driver per engine:
//   • `claude` (./claude-driver.ts): the Claude Code CLI on the host, one `claude -p` process per turn, continuity by
//     transcript id (`--session-id` on the first turn, `--resume` after); the launch is ./claude.ts leadProcess,
//     unchanged by the extraction (test/driver.test.ts pins argv, stdin and env);
//   • `fixture` (./fixture.ts fixtureDriver): no model, the engine's scripted background reply (CI, replay);
//   • `codex` (./codex/driver.ts): one `codex app-server` stdio child per session, a Codex thread per session, a turn
//     per `turn/start` (plan C1, C3–C6, D-301); ChatGPT login under the account's CODEX_HOME, never an API key.
// A session is opened (`start`: a one-off the engine names, a new session sbrain keeps, or a resume of a kept one),
// takes turns, can be interrupted, reports events and usage, and is closed. A driver never re-sends a turn on its own:
// a turn that failed, timed out or was interrupted is the caller's to judge (a resume that did nothing may be seeded
// fresh, harness/session.ts; nothing else is re-run, D-281). Halt is the engine's: every process a driver starts is
// registered in core/children.ts and its tree is killed within a second, without the DB.
// The owner's TUI (./attach.ts) stays on Claude's own launch: it runs interactively, and its threads resume Claude
// transcripts (plan L7).

import { resolve } from 'node:path';
import type { ClaudeLane } from '../core/lanes.js';
import type { Effort } from '../runner/models.js';
import { claudeDriver } from './claude-driver.js';
import type { ClaudeCliEngine } from './claude.js';
import { fixtureDriver, type FixtureEngine } from './fixture.js';
import type { LeadMode } from './prompt.js';

export type { ClaudeCliEngine } from './claude.js';
export type { FixtureEngine } from './fixture.js';

/** serve's configured agent engine: Claude Code on the host, or the scripted fixture (CI, replay). */
export type LeadEngine = ClaudeCliEngine | FixtureEngine;

/** The agent-session driver of serve's configured engine (plan M1), on `lane` when the pick named one (D-293). */
export function driverFor(engine: LeadEngine, lane?: ClaudeLane): CodingAgentDriver {
  if (engine.kind === 'fixture') return fixtureDriver(engine);
  return claudeDriver(lane ? { ...engine, lane } : engine);
}

export type DriverEngine = 'claude' | 'codex' | 'fixture';

/**
 * How a session starts. `once`: a one-off the engine names and sbrain never resumes (a Lead's owner turn seeded with
 * the conversation); `fresh`: a new session under an id the driver returns (engineSessionId), so a later activation can
 * resume it; `resume`: continue the engine session `id` (threads.engine_session_id).
 */
export type DriverStart = { kind: 'once' } | { kind: 'fresh' } | { kind: 'resume'; id: string };

export interface DriverOpen {
  start: DriverStart;
  /** The session's gate token (sessions.token): the MCP bearer and the metering proxy's attribution. Never on argv. */
  sessionToken: string;
  /** The gate's MCP endpoint (the sbrain tools). */
  mcpUrl: string;
  /** The working directory, the same on every turn of a session (Claude keys its transcripts by it). */
  cwd: string;
  /** The model choice for the session's route (quick → `lead`, thorough → `lead_thorough`; system/models.yaml). */
  mode: LeadMode;
  /**
   * The pick's model and effort, over `mode`'s (a mission's ladder rung, D-305). Claude passes them as `--model` and
   * `--effort`; the codex driver runs its engine's model and ignores this. Absent: `mode`'s route.
   */
  model?: { model: string; effort: Effort };
  /** The system prompt's addition (charter, run card, frozen pack); a function is called once, when the session opens. */
  systemAppend: string | (() => string);
  /**
   * Where the Claude driver writes `systemAppend` and passes it from (`--append-system-prompt-file`, D-338): a thread's
   * `<data>/packs/<thread id>.md`, rewritten with the same bytes each turn. Codex takes the text as its developer
   * instructions and the fixture reads neither. Absent: the text goes on argv.
   */
  systemAppendFile?: string;
  /** Who runs and why (a background run's agent and purpose): the fixture driver's scripted reply reads them. */
  who?: { agentId: string; purpose: string };
  /**
   * A JSON Schema the session's final message must follow: Claude passes it as `--json-schema` (the Claude reviewer of
   * a Codex mission, D-309) and its final message is then the JSON object; Codex as turn/start's `outputSchema` (the
   * codex step engine, plan W3, D-312). The fixture driver ignores it.
   */
  outputSchema?: Record<string, unknown>;
}

/**
 * What a native review reviews (Codex `review/start`, D-309): the changes of the session's working directory against
 * `baseBranch` (a branch name or a commit; Codex diffs from their merge base with HEAD).
 */
export interface DriverReviewTarget {
  baseBranch: string;
}

/**
 * What a turn reports while it runs. `item`: the engine's item type for the call (Claude `tool_use`; Codex
 * `commandExecution`, `mcpToolCall`, `fileChange`, …). `paths`: the files a file-editing call names (Claude's Edit,
 * Write and NotebookEdit; Codex's `fileChange`), as the engine gave them (D-342). `label`: what the call is about, for
 * the owner's live view of a turn (D-434): the Bash call's description, the file a file tool names, an MCP tool's own
 * name (harness/claude.ts toolLabel); absent: nothing better than `name`. `status`: how the turn ended in the engine's
 * words (Codex's turn status, Claude's result subtype).
 * `text` and `delta` carry content, the assistant's own words: `text` a whole text block of the main conversation,
 * `delta` a piece of one as it streams (only with `--include-partial-messages`, the warm process, harness/warm.ts; the
 * whole block still follows as `text`). They feed the owner's live view and the quick answers (D-428, D-434) and are
 * never stored: a mission's events (mission_events, plan M3, D-308) keep metadata only (serve/agentrun.ts drops them).
 */
export type DriverEvent =
  | { kind: 'started'; model: string }
  | { kind: 'tool_call'; name: string; item?: string; paths?: string[]; label?: string }
  | { kind: 'text'; text: string }
  | { kind: 'delta'; text: string }
  /** The engine served the turn with another model than asked (Codex `model/rerouted`): a floor event (plan C6). */
  | { kind: 'rerouted'; from: string; to: string; reason: string }
  /** The engine compacted the session's context (Claude's `compact_boundary`, D-345): `trigger` auto or manual. */
  | { kind: 'compacted'; trigger: string; preTokens?: number }
  | { kind: 'finished'; isError: boolean; status?: string };

/** A session's usage as the engine reported it (orch's RunUsage: runs.tokens and runs.model, plan L12, D-293). */
export interface SessionUsage {
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/**
 * `usage`: what this turn used, as the engine reported it (the proxy ledger stays the metering authority). `touched`:
 * the absolute paths the turn's file-editing calls named (resolved against the session's cwd), for the per-turn
 * knowledge commit (D-342); absent: none, or an engine that reports none (edits through the shell are not in it).
 */
export type DriverTurnResult =
  | { ok: true; text: string; toolCalls: string[]; durationMs: number; usage?: SessionUsage; touched?: string[];
      /** How many times the engine compacted the context during the turn (D-345); absent: none seen. */
      compactions?: number }
  /** `toolCalls`: what the turn did before it failed (a resume that failed after acting is not re-run, ./session.ts). */
  | { ok: false; reason: 'timeout' | 'no_reply' | 'failed'; detail: string; durationMs: number; toolCalls: string[]; usage?: SessionUsage;
      touched?: string[]; compactions?: number;
      /** The engine's error class when it gave one (Codex `codexErrorInfo`, e.g. `usageLimitExceeded`; D-312). */
      errorInfo?: string };

/**
 * How long an agent session (a mission, an owner turn, a heartbeat wake, a review) may show no progress
 * before it is reaped as hung (D-317): no output line, no engine event for this long. Never a limit on total work: a
 * session that keeps producing output runs until it is done.
 */
export const SESSION_IDLE_MS = 30 * 60_000;

export interface DriverTurnOptions {
  /**
   * Reaps the turn as hung (result `timeout`) after this long with no progress from the engine (an output line, an
   * event); every sign of progress restarts the clock. Absent: no timer at all (D-317).
   */
  idleMs?: number | undefined;
  /** Aborted: the turn is stopped as by interrupt() (a job's lost lease, a caller's abort). */
  signal?: AbortSignal | undefined;
  onEvent?: (e: DriverEvent) => void;
}

export interface DriverSession {
  readonly engine: DriverEngine;
  /** The engine's session id (Claude: the transcript id), known once opened; null for a one-off or an engine that keeps none. */
  readonly engineSessionId: string | null;
  /** One turn: the prompt in, the engine's final message out. One at a time; never re-sent by the driver. */
  turn(prompt: string, o: DriverTurnOptions): Promise<DriverTurnResult>;
  /**
   * One review turn with the engine's own reviewer (Codex `review/start` inline, D-309), in place of a prompt: the
   * final text is the review. Same rules as turn(). Absent: the engine has none (a review is then an ordinary turn).
   */
  review?(target: DriverReviewTarget, o: DriverTurnOptions): Promise<DriverTurnResult>;
  /** Stops the running turn (Claude: kills its process tree); the turn then resolves as failed. A no-op when idle. */
  interrupt(): void;
  /** What the session's turns used so far; null when the engine reported nothing. */
  usage(): SessionUsage | null;
  /** Ends the session: interrupts a running turn and frees what the session holds. */
  close(): Promise<void>;
}

export interface CodingAgentDriver {
  readonly engine: DriverEngine;
  /** Opens a session; may throw (a lane that is not configured, a fixture with no scripted reply) before any turn runs. */
  open(o: DriverOpen): Promise<DriverSession>;
}

/** The distinct paths `raw` names, made absolute against `cwd` (a turn's `touched`). */
export function touchedPaths(cwd: string, raw: Iterable<string>): string[] {
  return [...new Set([...raw].filter((p) => p !== '').map((p) => resolve(cwd, p)))];
}

/**
 * One turn in a session opened for it, then closed: a one-shot activation (a background run, a Lead's owner turn).
 * With `review`, a session whose engine has a native reviewer runs that instead of the prompt (D-309); any other
 * session takes the prompt, which then carries the review's instructions itself.
 */
export async function runOneTurn(driver: CodingAgentDriver, open: DriverOpen, prompt: string, o: DriverTurnOptions,
  review?: DriverReviewTarget): Promise<DriverTurnResult & { engineSessionId: string | null }> {
  const s = await driver.open(open);
  try {
    const r = review !== undefined && s.review !== undefined ? await s.review(review, o) : await s.turn(prompt, o);
    return { ...r, engineSessionId: s.engineSessionId };
  } finally {
    await s.close();
  }
}
