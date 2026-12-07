// What orch needs from the other M0 modules (docs/m0-runtime.md). Orch owns the pipeline and its state; these
// interfaces are the only way it reaches a model, a Lead or the owner's phone. Each is injected through
// `OrchDeps` and implemented elsewhere: QReader, CosStep and WriterStep by the step runner (src/runner/), the
// LeadConsulter by the gate + Lead harness (src/gate/, src/harness/), the Notifier by the cockpit (src/cockpit/).
// Tests use fakes. Everything an implementation returns is untrusted: orch validates it with the zod schemas in
// src/core/protocol.ts and never branches on free text.

import type { ConsultRequest, CosCaseOutput, ContentSpec, QReadOutput, WriterOutput } from '../core/protocol.js';
import type { JsonObject } from '../core/hash.js';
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
  /** Earlier messages of the thread, oldest first (at most 10). */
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
  classify(event: QReadEvent, candidates: QReadCandidates, auth: StepAuth): Promise<QReadOutput>;
}

// ─────────────────────────────── Lead consult ───────────────────────────────

export interface ConsultInput {
  caseId: string;
  treeId: string;
  domain: string;
  /** The Lead to consult, e.g. 'pl:runtime'. */
  leadAgent: string;
  /** The case's project (a Project Lead works in its repo); null for an agent without one. */
  projectId: string | null;
  /** The CoS session the consult is made on behalf of (agent_messages.from_session). */
  fromSessionId: string;
  request: ConsultRequest;
  /** Orch stops waiting at this instant (the S-async hold). */
  deadline: Date;
  signal: AbortSignal;
  /** The Claude lane the Lead runs on (the pick's; the callee session carries it); absent: the default plan. */
  lane?: ClaudeLane;
  /** Reports the Lead session's usage (the run's tokens). */
  onUsage?: (u: RunUsage) => void;
}

export type ConsultOutcome =
  /** `reply` is the Lead's ConsultReply as the gate stored it; orch passes it to the CoS and never branches on it. */
  | { status: 'answered'; reply: JsonObject; messageId: string | null }
  | { status: 'timed_out' }
  | { status: 'failed'; reason: string };

export interface LeadConsulter {
  /** Opens the Lead session, writes the consult request, runs the Lead and returns its reply. */
  consult(input: ConsultInput): Promise<ConsultOutcome>;
}

// ─────────────────────────────── CoS case step ───────────────────────────────

export interface CosCaseInput {
  caseId: string;
  revision: number;
  domain: string;
  project: { id: string; name: string; lead: string | null; repo: string | null } | null;
  sender: { personId: string | null; name: string | null; status: string | null; stakeholder: boolean };
  ask: { text: string; quote: string; dueText: string | null };
  /**
   * The case's current time, from the gate clock, in the owner's time zone ("Tue 2026-12-01 10:02 Europe/Paris";
   * D-238). Without it the model fell back on the date Claude Code injects, the wall clock, not the case's.
   */
  now: string;
  /** Resolved by deadline.ts; null when there is none. `deadlineUnparsed` holds due text that didn't resolve. */
  deadline: string | null;
  deadlineUnparsed: string | null;
  respondBy: string | null;
  thread: readonly ThreadMessage[];
  consult:
    | { status: 'none'; skippedReason: string | null }
    | { status: 'answered'; reply: JsonObject }
    | { status: 'timed_out' };
  /** Set on a recheck: why the previous card died (newer message, expired approval). */
  recheck: { previousProposal: string; reason: string } | null;
  /** The repo `github.issue.create` would target, or null when no GitHub executor is configured. */
  githubRepo: string | null;
}

export interface CosStep {
  caseStep(input: CosCaseInput, auth: StepAuth): Promise<CosCaseOutput>;
}

// ─────────────────────────────── Writer ───────────────────────────────

export interface WriterInput {
  caseId: string;
  revision: number;
  spec: ContentSpec;
  thread: readonly ThreadMessage[];
  /** Who the message goes to (the case's sender), so the Writer speaks to them rather than about them. */
  recipient?: { name: string | null } | null;
  /**
   * For the draft check only (core/containment.ts), never part of what the Writer is shown: the names of known
   * people (a name the draft uses must come from spec ∪ thread or be the recipient's)…
   */
  people?: readonly string[];
  /** …and the dates orch resolved for the case (`YYYY-MM-DD`, optionally `THH:MM` owner-local wall time). */
  dates?: readonly string[];
}

export interface WriterStep {
  draft(input: WriterInput, auth: StepAuth): Promise<WriterOutput>;
}

// ─────────────────────────────── Notifier ───────────────────────────────

export type Tier = 'interrupt' | 'decide' | 'brief' | 'silent';

/**
 * `proposal` (an action card), `recap` (a thread's recap card), `claim` (one capture that needs its own tap), and the
 * plain kinds written by code (src/orch/notifier.ts): `system` (an alert), `consult_late` (a Lead answered after the
 * CoS went on without it), `stack` (the header of items a hold released), `collapse` (the per-window cap's summary
 * line), `brief` (the daily brief), `paused_cases` (cases a halt left paused, to restart) and `done` (what an
 * auto-executed proposal did, D-258; it carries its proposal id but is a plain line, not a card), and `agent` (an
 * agent's own message to the owner, from the `notify_owner` MCP tool, D-277).
 */
export type NotificationKind = 'proposal' | 'recap' | 'claim' | 'system' | 'consult_late' | 'stack' | 'collapse' | 'brief'
  | 'paused_cases' | 'done' | 'agent';

export interface NotificationToDeliver {
  /** notifications.id: the cockpit records delivery on this row (delivered_at, telegram_msg_id). */
  id: string;
  proposalId: string | null;
  caseId: string | null;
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
  /** The Lead the owner talked to, its project and the conversation's last mode. */
  thread: { agent: string; project: string | null; mode: string };
  /** Every turn, numbered from 1, oldest first. Quote only from these. */
  turns: { seq: number; author: 'owner' | 'agent'; text: string }[];
}

export interface RecapStep {
  capture(input: RecapInput, auth: StepAuth): Promise<import('../core/protocol.js').CaptureOutput>;
}

// ─────────────────────────────── owner turns from the cockpit (M3, #44) ───────────────────────────────

export interface OwnerTurnInput {
  threadId: string;
  /** `pl:<project>`, or an agent without a repository (`cos`, `lead:pro`, `lead:perso`; D-277). */
  agentId: string;
  projectId: string | null;
  domain: string;
  /** The turn's own owner session (origin `web`, priority `owner`), opened and closed by orch. */
  sessionToken: string;
  /** Earlier turns, oldest first, then the owner's new message. */
  history: { author: 'owner' | 'agent'; text: string }[];
  message: string;
  mode: import('../core/modes.js').ModeCard;
  /** L0: the owner's confirmed directives. */
  directives: string[];
  /** Set on the one redo: what the previous reply got wrong. */
  redo: string | null;
  /**
   * The conversation's engine session (threads.engine_session_id, §5.5): an agent without a repository resumes it, so
   * the earlier turns are in its context; null on the first turn. A Project Lead's turn is a fresh activation.
   */
  engineSessionId: string | null;
  /**
   * The Claude lane the turn runs on (the pick's, plan L7, L9; D-293); absent: the default plan. `engineSessionId` is
   * only ever one that lives on this lane: orch passes null when the thread's session lives on another one.
   */
  lane?: ClaudeLane;
}

/** One agent turn of a conversation the owner holds in the web cockpit (`lead.turn`); serve runs it on the host. */
export interface OwnerTurnPort {
  /** The mode card (system/modes/<id>.md). */
  loadMode(id: string): import('../core/modes.js').ModeCard;
  /** `engineSessionId`: the session to resume next turn (unchanged or absent: keep the thread's). */
  turn(input: OwnerTurnInput): Promise<{ text: string; engineSessionId?: string | null; usage?: RunUsage | null }>;
  /**
   * The reply is stored: tell the owner (a push; it answers their own message, so it is not a notifier item). `telegram`:
   * a Telegram turn, answered in the chat and topic the owner wrote in (D-279); null: a web cockpit turn.
   */
  replied?(r: { threadId: string; agentId: string; text: string;
    telegram: { chat_id: number; topic_id: number | null; message_id: number } | null }): Promise<void>;
}

// ─────────────────────────────── background agent sessions (heartbeat, missions; plan A8, A9) ───────────────────────────────

/** Why a background agent session runs; the session's system prompt says so (the owner is not in the conversation). */
export type AgentRunPurpose = 'heartbeat' | 'mission' | 'mission_report' | 'xreview';

export interface AgentRunInput {
  /** `cos` (a heartbeat), `mission` (a mission's own session), `reviewer` (its cross-vendor review), or the agent a mission reports to. */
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
  /** L0: the owner's confirmed directives. */
  directives: string[];
  timeoutMs: number;
  /** The job's lease-lost signal: aborted, the session is killed (another attempt may now own the activation). */
  signal?: AbortSignal;
  /** The Claude lane the session runs on (the pick's, D-293); absent: the default plan. */
  lane?: ClaudeLane;
  /**
   * A codex account to run the session on instead of Claude (a mission pinned to codex, D-305): the codex driver in
   * that account's CODEX_HOME, at `model`. With it `lane` is unset. `slot`: one of the account's session slots taken at
   * the pick (D-307), which the session opens on (harness/codex/driver.ts CodexSlot fits).
   */
  codex?: { account: string; slot?: CodexSlotHandle };
  /** The pick's model and effort (its ladder rung); absent: the engine's quick-mode default (route `lead`). */
  model?: { model: string; effort: Effort };
  /** The session's token budget (sessions.budget_tokens): the codex driver's soft cap (plan C8; Claude's is the proxy's). */
  budgetTokens?: number;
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
  | { kind: 'tool_call'; name: string; item?: string }
  | { kind: 'rerouted'; from: string; to: string; reason: string }
  | { kind: 'finished'; isError: boolean; status?: string }
  | { kind: 'usage'; usage: RunUsage };

/** A codex session slot held for a run (harness/codex/driver.ts CodexSlot; D-307): counted against the account's cap. */
export interface CodexSlotHandle {
  readonly account: string;
  readonly held: boolean;
  release(): void;
}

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
 * One background session of an agent with full tools (serve: Claude Code on the host, harness/turn.ts; the replay and
 * tests: a fake). Its effects go through sbrain's tools (keyed on the run's trigger) or its own (Bash, git); orch never
 * runs one activation twice (orch/missions.ts, orch/heartbeat.ts).
 */
export interface AgentRunPort {
  run(input: AgentRunInput): Promise<{ text: string; engineSessionId: string | null; usage?: RunUsage | null; engine?: AgentRunEngine }>;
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
