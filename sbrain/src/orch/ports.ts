// What orch needs from the other M0 modules (docs/m0-runtime.md). Orch owns the pipeline and its state; these
// interfaces are the only way it reaches a model, a Lead or the owner's phone. Each is injected through
// `OrchDeps` and implemented elsewhere: QReader, WriterStep and RecapStep by the step runner (src/runner/), the agent
// sessions by serve and the harness (src/serve/, src/harness/), the Notifier by the cockpit (src/cockpit/).
// Tests use fakes. Everything an implementation returns is untrusted: orch validates it with the zod schemas in
// src/core/protocol.ts and never branches on free text.

import type { QReadOutput, WriterOutput } from '../core/protocol.js';
import type { ClaudeLane, Lane } from '../core/lanes.js';
import type { StepTarget } from '../runner/engine.js';
import type { Effort } from '../runner/models.js';

/** The session a step runs under: minted by the gate for this one activation; the token meters it at the proxy. */
export interface StepAuth {
  sessionId: string;
  sessionToken: string;
  /** The run's row (runs.id; orch's runStep): a mission's events are keyed on it (mission_events, D-308). */
  runId?: string;
  /** The lane the run was picked onto (sessions.lane; orch's runStep, D-293); absent: no pick (tests, replay). */
  lane?: Lane;
  /** The pick's account on that lane (a codex step runs in that account's CODEX_HOME, plan W3, D-312). */
  account?: string;
  /** The pick's model on that lane (its ladder step); absent: the route's primary. */
  target?: StepTarget;
  /** Reports a model call's usage, summed into the run's `tokens` and `model` (D-293). */
  onUsage?: (u: RunUsage) => void;
}

/** One model call's (or one session's) usage, as the engine reports it: runs.tokens and runs.model (§13.1, plan L12). */
export interface RunUsage {
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  thinkingTokens?: number;
}

// ─────────────────────────────── Q-reader ───────────────────────────────

export interface QReadEvent {
  eventId: string;
  sourceId: string;
  occurredAt: string;
  conversation: { key: string; type: string | null; title: string | null };
  author: { personId: string | null; name: string | null; status: 'active' | 'unverified' | 'archived' | null };
  direction: 'in' | 'out';
  text: string;
  mentionsOwner: boolean;
  /** D-66 badges: forwarded content and attachments are untrusted whoever forwarded them. */
  badges: readonly string[];
  forwarded: { fromName: string | null; date: string } | null;
  attachments: readonly { id: string; name: string | null; mime: string | null; size: number | null; status: string }[];
  /** Earlier live messages from the same local day, oldest first. */
  thread: readonly ThreadMessage[];
}

export interface ThreadMessage {
  eventId: string;
  author: string | null;
  direction: 'in' | 'out' | 'internal';
  occurredAt: string;
  text: string;
  /** An edited version of an earlier message in this list (same message, new text; D-284 (10)). */
  edited?: true;
}

/** The ids the Q-reader may use in `project` and `people` (qreadSchemaFor builds the constrained schema). */
export interface QReadCandidates {
  projects: readonly { id: string; name: string; description: string | null }[];
  people: readonly { id: string; name: string; role: string | null }[];
}

export interface QReader {
  /** One read of a pending conversation burst. Results must cover every event exactly once. */
  classifyBurst?(events: readonly QReadEvent[], candidates: QReadCandidates, auth: StepAuth):
    Promise<{ eventId: string; reading: QReadOutput }[]>;
  classify(event: QReadEvent, candidates: QReadCandidates, auth: StepAuth): Promise<QReadOutput>;
}

// ─────────────────────────────── Writer ───────────────────────────────

/** The Writer's input (plan W3, D-333), built by orch for one `message_draft` call. */
export interface WriterInput {
  /** What the message must say, from the agent: the Writer decides how, never what. */
  brief: string;
  /** The conversation being answered or written in, on the reply day and today, oldest first. */
  conversation: readonly ThreadMessage[];
  /** Who it goes to: their name and their `people/` file in the knowledge repository, when known. */
  recipient: { name: string | null; file: string | null } | null;
  /** The owner's `STYLE.md`, or null when there is none yet. */
  style: string | null;
  /** The owner's own messages in this conversation, oldest first: how the owner writes to these people. */
  owner_messages: readonly { at: string; text: string }[];
  /** A redo: the previous version and what to change. */
  previous: { text: string; feedback: string } | null;
}

export interface WriterStep {
  draft(input: WriterInput, auth: StepAuth): Promise<WriterOutput>;
}

// ─────────────────────────────── Notifier ───────────────────────────────

export type Tier = 'interrupt' | 'decide' | 'brief' | 'silent';

/**
 * `recap` (a thread's recap card), `claim` (one capture that needs its own tap), and the plain kinds written by code
 * (src/orch/notifier.ts): `system` (an alert), `stack` (the header of items a hold released), `collapse` (the old
 * per-window cap's summary line, before D-322), `brief` (the daily brief), and `agent` (an agent's own message to the
 * owner, from the `notify_owner` MCP tool, D-277). `proposal`, `consult_late`, `paused_cases` and `done` are no longer
 * written (D-318, D-330); old rows keep them.
 */
export type NotificationKind = 'recap' | 'claim' | 'system' | 'stack' | 'collapse' | 'brief' | 'agent' | 'send';

export interface NotificationToDeliver {
  /** notifications.id: the cockpit records delivery on this row (delivered_at, telegram_msg_id). */
  id: string;
  proposalId: string | null;
  kind: NotificationKind;
  tier: Tier;
}

export type NotifierResult =
  | { status: 'sent' }
  /** Already delivered (a re-run). */
  | { status: 'already_delivered' }
  /** Nothing to deliver any more (the card was decided or died first): the row becomes `log`. */
  | { status: 'skipped'; reason: string }
  /** No surface is configured (no bot token): the row stays due and undelivered. */
  | { status: 'unavailable' };

export interface Notifier {
  /** Delivers one notification row now; the policy (src/orch/notifier.ts) already decided that it is due. */
  deliver(n: NotificationToDeliver): Promise<NotifierResult>;
}

// ─────────────────────────────── recap (S-chat, §5.7) ───────────────────────────────

export interface RecapInput {
  /** The agent the owner talked to (the main agent or a Project Lead), its project and the conversation's last mode. */
  thread: { agent: string; project: string | null; mode: string };
  /** Every turn, numbered from 1, oldest first. Quote only from these. */
  turns: { seq: number; author: 'owner' | 'agent'; text: string }[];
}

export interface RecapStep {
  capture(input: RecapInput, auth: StepAuth): Promise<import('../core/protocol.js').RecapOutput | import('../core/protocol.js').CaptureOutput>;
}

// ─────────────────────────────── owner turns from the cockpit (M3, #44) ───────────────────────────────

export interface OwnerTurnInput {
  threadId: string;
  /** `pl:<project>`, or an agent without a repository (`main`; D-277, D-325). */
  agentId: string;
  projectId: string | null;
  domain: string;
  /** The turn's own owner session (origin `web`, priority `owner`), opened and closed by orch. */
  sessionToken: string;
  /**
   * Earlier turns, oldest first: those since the thread's last part note (all of them when it has none), for a fresh
   * session's seed.
   */
  history: { author: 'owner' | 'agent'; text: string }[];
  /**
   * The thread's part notes, oldest first (threads.parts, D-345): a fresh session's seed starts with them, then
   * `history`. Empty when the thread never rolled over.
   */
  parts: string[];
  message: string;
  mode: import('../core/modes.js').ModeCard;
  /** L0: the owner's confirmed directives: the live tail at the head of the turn, with the mode card (D-338). */
  directives: string[];
  /** Set on the one redo: what the previous reply got wrong. */
  redo: string | null;
  /**
   * The thread's frozen pack (orch/pack.ts, D-338, D-339): the same bytes on every turn, in the system prompt addition.
   * Null: none (a caller without one).
   */
  pack: { text: string; hash: string } | null;
  /**
   * The `<recalled>` block (orch/recall.ts, D-341): memory found for this message and not yet shown in the thread, after
   * the live tail and before the message; '' when there is none.
   */
  recalled: string;
  freshRecall?: string;
  /**
   * The conversation's engine session (threads.engine_session_id, §5.5): every agent resumes it, so the earlier turns
   * are in its context (D-339); null on the first turn.
   */
  engineSessionId: string | null;
  /**
   * The Claude lane the turn runs on (the pick's, plan L7, L9; D-293); absent: the default plan. `engineSessionId` is
   * only ever one that lives on this lane: orch passes null when the thread's session lives on another one.
   */
  lane?: ClaudeLane;
  /**
   * The owner's Stop (orch/turnlive.ts, D-434): aborted, the turn's session is killed (its whole process tree) and the
   * turn fails; orch then tells the owner it stopped and never runs it again. Absent: no Stop.
   */
  signal?: AbortSignal;
  /** The turn's live view (D-434): the agent's text blocks and tool calls as they happen. Never stored. */
  onEvent?: (e: Exclude<import('./turnlive.js').LiveEvent, { kind: 'done' }>) => void;
}

/** One agent turn of a conversation the owner holds in the web cockpit (`lead.turn`); serve runs it on the host. */
export interface OwnerTurnPort {
  /** The mode card (system/modes/<id>.md). */
  loadMode(id: string): import('../core/modes.js').ModeCard;
  /**
   * The running turns' live views and Stop (orch/turnlive.ts, D-434), shared with the cockpit that shows them: orch
   * starts one per turn. Absent: turns run with no live view and no Stop.
   */
  live?: import('./turnlive.js').TurnLive;
  /**
   * `engineSessionId`: the session to resume next turn (unchanged or absent: keep the thread's). `touched`: the absolute
   * paths the turn's file edits named (harness/driver.ts DriverTurnResult), for its knowledge commit (D-342).
   * `compactions`: the engine compacted the context (D-345), logged and counted in the run's manifest.
   */
  turn(input: OwnerTurnInput): Promise<{ text: string; engineSessionId?: string | null; usage?: RunUsage | null; touched?: string[];
    /** How many times the engine compacted the session's context during the turn (D-345). */
    compactions?: number }>;
  /**
   * The reply is stored: tell the owner (a push; it answers their own message, so it is not a notifier item). `telegram`:
   * a Telegram turn, answered in the chat and topic the owner wrote in (D-279); null: a web cockpit turn.
   */
  replied?(r: { threadId: string; agentId: string; text: string;
    telegram: { chat_id: number; topic_id: number | null; message_id: number } | null }): Promise<void>;
}

// ─────────────────────────────── background agent sessions (heartbeat, missions; plan A8, A9) ───────────────────────────────

/** Why a background agent session runs; the session's system prompt says so (the owner is not in the conversation). */
export type AgentRunPurpose = 'heartbeat' | 'inbound' | 'mission' | 'mission_report' | 'xreview' | 'curator' | 'absorb';

export interface AgentRunInput {
  /**
   * `main` (a heartbeat, an inbound session), `mission` (a mission's own session), `reviewer` (its cross-vendor review),
   * `curator` (the knowledge curator and the absorb pass, in a worktree, D-346, D-349), or the agent a mission reports to.
   */
  agentId: string;
  purpose: AgentRunPurpose;
  /** The run's own session (origin `event`), opened and closed by orch (runStep); the token meters it at the proxy. */
  sessionToken: string;
  /**
   * The working directory: a mission's workspace (missionWorkspace below); null: the agent's own (core/agents.ts
   * agentWorkdir, or a Project Lead's persistent worktree).
   */
  cwd: string | null;
  /** What the session is given: the digest, the brief, or the report, rendered by orch as data. */
  prompt: string;
  /**
   * The engine session to continue (the `engineSessionId` an earlier run() returned, in the same `cwd`, on the same lane
   * or codex account): the curator's follow-up turn on the reports it wrote (D-442). Absent: a fresh session.
   */
  resume?: string;
  /** L0: the owner's confirmed directives: the prompt's live tail (harness/prompt.ts liveTail, D-338). */
  directives: string[];
  /**
   * The session's frozen pack (an inbound session's, orch/pack.ts, D-338): in the system prompt addition, written to
   * `<data>/packs/<key>.md` for the run (removed after it). Absent: none.
   */
  pack?: { key: string; text: string };
  /**
   * An inbound session's `<recalled>` block (orch/recall.ts, D-341): memory found for the item, after the live tail and
   * before the prompt. Absent or '': none.
   */
  recalled?: string;
  /** No progress for this long: the session is reaped as hung (SESSION_IDLE_MS, D-317); absent: no timer. */
  idleMs?: number | undefined;
  /** The job's lease-lost signal: aborted, the session is killed (another attempt may now own the activation). */
  signal?: AbortSignal;
  /** The Claude lane the session runs on (the pick's, D-293); absent: the default plan. */
  lane?: ClaudeLane;
  /**
   * A codex account to run the session on instead of Claude (a mission pinned to codex, D-305): the codex driver in
   * that account's CODEX_HOME, at `model`. With it `lane` is unset.
   */
  codex?: { account: string };
  /** The pick's model and effort (its ladder rung); absent: the engine's quick-mode default (route `lead`). */
  model?: { model: string; effort: Effort };
  /**
   * The session's events as they happen (a mission's, stored in mission_events, D-308): the driver's (harness/driver.ts
   * DriverEvent) and, once after the turn whatever its outcome, the session's `usage` when the engine reported any.
   * Metadata only. A listener that throws is the caller's bug; the port does not guard it.
   */
  onEvent?: (e: AgentRunEvent) => void;
  /**
   * A cross-vendor review (D-309): a driver with a native reviewer (Codex `review/start`) reviews the workspace's changes
   * against `baseBranch` instead of taking `prompt`, which then goes into its instructions; any other driver takes the
   * prompt, which says what to review.
   */
  review?: { baseBranch: string };
  /** The final message's JSON Schema (the Claude reviewer, `--json-schema`, D-309); other drivers ignore it. */
  outputSchema?: Record<string, unknown>;
}

/**
 * A background session's event (harness/driver.ts DriverEvent, the same shapes, plus the session's usage): metadata
 * only, never content (plan M3).
 */
export type AgentRunEvent =
  | { kind: 'started'; model: string }
  | { kind: 'tool_call'; name: string; item?: string; paths?: string[] }
  | { kind: 'rerouted'; from: string; to: string; reason: string }
  | { kind: 'finished'; isError: boolean; status?: string }
  | { kind: 'compacted'; trigger: string; preTokens?: number }
  | { kind: 'usage'; usage: RunUsage };

/** Which driver ran a background session (harness/driver.ts DriverEngine): a mission's report says it (D-305). */
export type AgentRunEngine = 'claude' | 'codex' | 'fixture';

export interface MissionWorkspace {
  kind: 'worktree' | 'scratch';
  dir: string;
  branch: string | null;
  /** HEAD when it was prepared (a worktree), else null. */
  commit: string | null;
}

/**
 * One background session of an agent with full tools (serve: Claude Code on the host, serve/agentrun.ts; the replay and
 * tests: a fake). Its effects go through sbrain's tools (keyed on the run's trigger) or its own (Bash, git); orch never
 * runs one activation twice (orch/missions.ts, orch/heartbeat.ts).
 */
export interface AgentRunPort {
  /** `touched`: the absolute paths the session's file edits named, for an inbound session's knowledge commit (D-342). */
  run(input: AgentRunInput): Promise<{ text: string; engineSessionId: string | null; usage?: RunUsage | null; engine?: AgentRunEngine;
    touched?: string[] }>;
  /**
   * A mission's per-run workspace (ARCHITECTURE §10.4): a worktree of `repo`'s local base on `mission/<id>` when the
   * repository has one, else a scratch directory. Idempotent (a re-run gets the same one); never deleted by sbrain.
   */
  missionWorkspace(missionId: string, repo: string | null): Promise<MissionWorkspace>;
  /** A worktree's HEAD now (the mission's report), or null when it can't be read. */
  head?(dir: string): Promise<string | null>;
  /**
   * The agent's own working directory, held for one run (a Project Lead's leased worktree; core/agents.ts agentWorkdir
   * otherwise). Orch calls it before the run's row exists, so a failure here (a project without a repo, a held lease)
   * is a job retry, not an attempted session (D-282). Absent: run() picks the directory itself when cwd is null.
   */
  prepare?(agentId: string): Promise<{ dir: string; release(): Promise<void> }>;
}
