// Inter-agent protocol schemas. The full set (Proposal, MissionBrief, MissionReport, RunSpec/RunResult) lands with
// the units that use them (ORGANIZATION.md §6.2). Versioned with `v: 1`. zod only: the runner imports this file, so
// it must never reach the DB driver.

import { z } from 'zod';

export const Ref = z.object({
  kind: z.enum(['event', 'claim', 'doc', 'code', 'run', 'action']),
  id: z.string().min(1).max(300),
});
export type Ref = z.infer<typeof Ref>;

export const ConsultRequest = z.object({
  v: z.literal(1),
  question: z.string().max(2000),
  why: z.string().max(300), // what decision it unblocks
  // `errand` hands a piece of work over to the callee, `status` asks where something stands (ORGANIZATION §6.2, D-277).
  want: z.enum(['feasibility', 'facts', 'options', 'risk_check', 'review', 'estimate', 'mission_brief', 'errand', 'status']),
  mode: z.enum(['quick', 'thorough']),
  context_refs: z.array(Ref).max(20), // refs only; the callee re-reads under ITS grants
});
export type ConsultRequest = z.infer<typeof ConsultRequest>;

/**
 * A consult answer (ORGANIZATION.md §6.2), as the gate stores it in `agent_messages.body` of the `consult.reply` row.
 * M0 subset (D-137): `proposed_claims` are taken by the gate as claims (M2, D-170; not stored here) and
 * `mission_brief_id` waits for P2;
 * `blockers`, `assumptions` and `touched_components` default to empty so a quick consult can omit them.
 * `related_work` is FILLED BY THE GATE (P1, deterministic search); whatever the agent sends there is discarded.
 */
export const ConsultReply = z.object({
  v: z.literal(1),
  answer: z.string().min(1).max(1500),
  verdict: z.enum(['feasible', 'feasible_with_risks', 'infeasible', 'unclear', 'needs_owner', 'out_of_scope']),
  confidence: z.number().min(0).max(1),
  est_effort: z.enum(['hours', '1d', '2-3d', '1w+', 'unknown']).optional(),
  blockers: z.array(z.string().max(200)).max(10).default([]),
  risks: z.array(z.string().max(200)).max(10),
  assumptions: z.array(z.string().max(200)).max(10).default([]),
  touched_components: z.array(z.string().max(200)).max(10).default([]),
  // Citation rule (§5.3): `code` = `path:start-end` at the mounted commit, `doc` = a path, `event` = an event id.
  citations: z.array(Ref).min(1).max(20),
  related_work: z.array(Ref).max(10).default([]),
  needs_owner: z.string().max(300).nullable().default(null),
});
export type ConsultReply = z.infer<typeof ConsultReply>;

// ─────────────────────────────── claims an agent proposes (MEMORY.md §8.4, D-67) ───────────────────────────────

/** Kinds an agent may propose. Commitments come only from the gate (bound claims) or orch (observed owner ones). */
export const AGENT_CLAIM_KINDS = ['fact', 'preference', 'directive', 'assumption', 'decision', 'question', 'risk',
  'procedure', 'learning', 'note', 'correction'] as const;

export const ClaimEvidenceInput = z.union([
  z.strictObject({ event_id: z.uuid(), quote: z.string().min(1).max(1000).optional() }),
  z.strictObject({ doc_path: z.string().min(1).max(500), doc_rev: z.string().max(80).optional(),
    quote: z.string().min(1).max(1000).optional() }),
]);
export type ClaimEvidenceInput = z.infer<typeof ClaimEvidenceInput>;

/** What an agent may send (`memory_propose`, ConsultReply.proposed_claims). Status and origin are the gate's. */
export const ClaimDraft = z.strictObject({
  kind: z.enum(AGENT_CLAIM_KINDS),
  text: z.string().min(1).max(1000),
  status: z.enum(['proposed', 'inferred']).optional(),
  evidence: z.array(ClaimEvidenceInput).max(10).optional(),
  confidence: z.number().min(0).max(1).optional(),
  /** One of this agent's own open proposals that the new claim replaces. */
  supersedes: z.uuid().optional(),
});
export type ClaimDraft = z.infer<typeof ClaimDraft>;

/**
 * What a Lead sends to the `consult_reply` MCP tool: the reply without the fields the gate stamps, plus up to 5
 * `proposed_claims` (M2, D-170). The gate stores the claims as `proposed` (never in the reply body, so the CoS's
 * input stays the reply alone).
 */
export const ConsultReplyInput = ConsultReply.omit({ v: true, related_work: true })
  .extend({ proposed_claims: z.array(ClaimDraft).max(5).optional() });
export type ConsultReplyInput = z.input<typeof ConsultReplyInput>;

// ─────────────────────────────── Q-reader (step `qreader`, §7.6) ───────────────────────────────
// The model reads one item and returns what it says, with verbatim quotes. It never produces a date (due_text is
// resolved by orch's deadline.ts) and never decides who the ask is for (orch computes the addressee). Orch drops
// every item whose quote is not a substring of the item's text.

export const QReadKind = z.enum(['request', 'question', 'fyi', 'decision', 'commitment_by_owner', 'commitment_to_owner',
  'scheduling', 'social', 'noise', 'unknown']);
export const QReadTopic = z.enum(['technical', 'scheduling', 'admin', 'social', 'other']);

const Quote = z.string().min(1).max(1000);

export const QReadAsk = z.object({
  text: z.string().min(1).max(200),
  /** A verbatim span of the item: the ask itself, or for an implicit ask the sentence that supports it. */
  quote: Quote,
  explicitness: z.enum(['explicit', 'implicit']),
  addressee_hint: z.enum(['owner', 'group', 'other']),
  /** The deadline as written ("by Friday", "d'ici demain"), or null. */
  due_text: z.string().min(1).max(100).nullable(),
});
export type QReadAsk = z.infer<typeof QReadAsk>;

export const QReadCommitment = z.object({
  who: z.enum(['owner', 'other']),
  to_owner: z.boolean(),
  text: z.string().min(1).max(200),
  due_text: z.string().min(1).max(100).nullable(),
  quote: Quote,
});
export type QReadCommitment = z.infer<typeof QReadCommitment>;

export const QReadOutput = z.object({
  v: z.literal(1),
  kind: QReadKind,
  topic: QReadTopic, // drives the forced-consult rule
  /** One of the candidate project ids, or null. */
  project: z.string().max(100).nullable(),
  project_confidence: z.number().min(0).max(1),
  /** Candidate person ids the item is about. */
  people: z.array(z.string().max(100)).max(20),
  asks: z.array(QReadAsk).max(10),
  commitments: z.array(QReadCommitment).max(10),
  claimed_urgency: z.enum(['none', 'normal', 'soon', 'urgent']),
  /** Untrusted free text: displayed, never branched on. */
  gist: z.string().max(160),
});
export type QReadOutput = z.infer<typeof QReadOutput>;

/** The same schema with `project` and `people` constrained to the candidate ids, for structured output. */
export function qreadSchemaFor(candidates: { projects: readonly string[]; people: readonly string[] }) {
  const ids = (xs: readonly string[]) => (xs.length > 0 ? z.enum(xs as [string, ...string[]]) : z.never());
  return QReadOutput.extend({
    project: ids(candidates.projects).nullable(),
    people: z.array(ids(candidates.people)).max(20),
  });
}

// ─────────────────────────────── CoS case step (`cos.case`, D-52) ───────────────────────────────

/** One line of the 3-line card: no newline, at most 200 characters (the gate checks the same). */
export const CardLine = z.string().min(1).max(200).regex(/^[^\r\n]*$/);

export const ContentSpec = z.object({
  v: z.literal(1),
  /** Who the reply is for (a person id from the input), for the Writer's register only. */
  recipient: z.string().max(100),
  lang: z.enum(['en', 'fr']),
  register: z.enum(['pro', 'casual']),
  /** What the reply says: facts from the thread and the consult reply, nothing else (the Writer adds none). */
  facts: z.array(z.string().min(1).max(300)).max(20),
  /** What the owner commits to in the reply. Each one becomes a `commitment.record` on the card. */
  commitments: z.array(z.object({
    what: z.string().min(1).max(300),
    /** The deadline as written in the thread ("by Friday"), resolved by orch; null = undated unless below. */
    due_text: z.string().min(1).max(100).nullable(),
    /** True: the commitment takes the ask's own resolved deadline (orch reads it from the case). */
    use_ask_deadline: z.boolean(),
  })).max(5),
  /** The CoS's own plain reply, used when the Writer fails. */
  plain_draft: z.string().min(1).max(4000),
});
export type ContentSpec = z.infer<typeof ContentSpec>;

export const CosCaseOutput = z.object({
  v: z.literal(1),
  /** `no_action`: nothing for the owner to send (the case closes silently). */
  decision: z.enum(['propose', 'no_action']),
  what: CardLine,
  why: CardLine,
  recommend: CardLine,
  content_spec: ContentSpec,
  /** A GitHub issue to file with the reply; used only when orch has a GitHub executor configured. */
  issue: z.object({ title: z.string().min(1).max(256).regex(/^[^\r\n]*$/), body: z.string().max(8000) }).nullable(),
});
export type CosCaseOutput = z.infer<typeof CosCaseOutput>;

// ─────────────────────────────── Writer (`writer`) ───────────────────────────────

export const WriterOutput = z.object({
  v: z.literal(1),
  text: z.string().min(1).max(4000),
});
export type WriterOutput = z.infer<typeof WriterOutput>;

// ─────────────────────────────── captures (step `recap`, ARCHITECTURE.md §5.7) ───────────────────────────────
// At the end of an owner conversation with a Lead, the step reads the turns and lists what was decided, preferred,
// assumed, left open, corrected or instructed, each with verbatim quotes from numbered turns. Code checks every
// quote against its turn and computes the origin (owner only when every quote is in an owner turn, D-21).

export const CAPTURE_KINDS = ['decision', 'preference', 'assumption', 'question', 'correction', 'directive'] as const;

export const Capture = z.object({
  kind: z.enum(CAPTURE_KINDS),
  /** A short standalone statement of it, in the conversation's language. */
  text: z.string().min(1).max(300),
  /** Verbatim spans of the numbered turns that support it. */
  quotes: z.array(z.object({ seq: z.number().int().min(1), quote: z.string().min(1).max(500) })).min(1).max(5),
});
export type Capture = z.infer<typeof Capture>;

export const CaptureOutput = z.object({
  v: z.literal(1),
  captures: z.array(Capture).max(20),
});
export type CaptureOutput = z.infer<typeof CaptureOutput>;

// ─────────────────────────────── missions (ORGANIZATION.md §6.2, ARCHITECTURE.md §10.1; plan A9, D-281) ───────────────────────────────

/**
 * A mission's brief as `mission_start` stores it (missions.brief). Step 2's minimum: a title, the brief, and an
 * optional repository (`owner/name`) to work on in a per-run worktree; without one the mission works in a scratch
 * directory. The plan-token budget, mode and engine of the full v2 shape come with step 9.
 */
export const MissionBrief = z.object({
  v: z.literal(1),
  title: z.string().max(200).nullable(),
  brief: z.string().min(1).max(8000),
  repo: z.string().max(201).nullable(),
});
export type MissionBrief = z.infer<typeof MissionBrief>;

/**
 * What a mission hands back to the agent that owns it (missions.report), filled by orch, not by the mission: how it
 * ended, its final message, and where its work is (the workspace; for a worktree, the branch and the commits it made).
 */
export const MissionReport = z.object({
  v: z.literal(1),
  status: z.enum(['done', 'failed']),
  /** done: the mission's final message; failed: why (`interrupted`, `halted`, `timeout`, an error name). */
  summary: z.string().max(8000),
  reason: z.string().max(200).nullable(),
  workspace: z.object({
    kind: z.enum(['worktree', 'scratch']),
    dir: z.string().max(500),
    branch: z.string().max(200).nullable(),
    /** The worktree's HEAD when the mission started, and when it ended (null: a scratch directory, or unknown). */
    base: z.string().max(64).nullable(),
    head: z.string().max(64).nullable(),
  }),
  /**
   * Which engine ran the mission's session (D-305): the driver, the lane and account the pick pinned, and the model
   * that served (after a Codex reroute, the new one). Absent: no session ran, or a report from before the pool.
   */
  engine: z.object({
    kind: z.enum(['claude', 'codex', 'fixture']),
    lane: z.string().max(20).nullable(),
    account: z.string().max(64).nullable(),
    model: z.string().max(100).nullable(),
  }).optional(),
});
export type MissionReport = z.infer<typeof MissionReport>;

/** One finding of a cross-vendor review: how much it matters, where, and what (D-309). */
export const XReviewFinding = z.object({
  severity: z.enum(['high', 'medium', 'low']),
  /** The file it is about, relative to the repository's root; null: the change as a whole. */
  file: z.string().max(300).nullable(),
  note: z.string().max(1000),
});

/**
 * The Claude reviewer's answer (`claude -p --json-schema`, D-309): a verdict on the mission's commits, a summary and
 * at most 20 findings. `ok`: nothing that should block merging; `concerns`: things to fix or check first; `blocking`:
 * wrong, broken or unsafe to merge as it is.
 */
export const XReviewAnswer = z.object({
  verdict: z.enum(['ok', 'concerns', 'blocking']),
  summary: z.string().max(4000),
  findings: z.array(XReviewFinding).max(20),
});
export type XReviewAnswer = z.infer<typeof XReviewAnswer>;

/**
 * The cross-vendor review of a mission that committed code (missions.review, §10.7, plan M4, D-309), filled by orch:
 * `reviewed` (the other vendor's notes: Codex's `review/start` text, or the Claude reviewer's verdict, summary and
 * findings), `skipped` (the other vendor had no headroom, or nothing can pick a lane here; `reason` says which) or
 * `failed` (the review session failed or was interrupted; never run again). `reviewer` is the vendor that reviewed or
 * would have (the other one than the author's); `engine` what ran it (null when skipped). `base`..`head` is what was
 * reviewed.
 */
export const MissionReview = z.object({
  v: z.literal(1),
  status: z.enum(['reviewed', 'skipped', 'failed']),
  author: z.enum(['claude', 'codex']),
  reviewer: z.enum(['claude', 'codex']),
  reason: z.string().max(400).nullable(),
  engine: z.object({
    kind: z.enum(['claude', 'codex', 'fixture']),
    lane: z.string().max(20).nullable(),
    account: z.string().max(64).nullable(),
    model: z.string().max(100).nullable(),
  }).nullable(),
  /** The Claude reviewer's; null for Codex (its review is prose) and when not reviewed. */
  verdict: z.enum(['ok', 'concerns', 'blocking']).nullable(),
  /** The review's notes (Codex's review text, or the Claude reviewer's summary); empty when not reviewed. */
  summary: z.string().max(8000),
  findings: z.array(XReviewFinding).max(20),
  base: z.string().max(64),
  head: z.string().max(64),
});
export type MissionReview = z.infer<typeof MissionReview>;
