// Inter-agent protocol schemas. The full set (Proposal, MissionBrief, MissionReport, RunSpec/RunResult) lands with
// the units that use them (ORGANIZATION.md §6.2). Versioned with `v: 1`. zod only: the runner imports this file, so
// it must never reach the DB driver.

import { z } from 'zod';

export const Ref = z.object({
  kind: z.enum(['event', 'claim', 'doc', 'code', 'run', 'action']),
  id: z.string().min(1).max(300),
});
export type Ref = z.infer<typeof Ref>;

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

/** One claim as the gate's proposeClaim takes it (the `memory_propose` tool's schema until `record` replaced it, D-374). */
export const ClaimDraft = z.strictObject({
  kind: z.enum(AGENT_CLAIM_KINDS),
  text: z.string().min(1).max(1000),
  status: z.enum(['proposed', 'inferred']).optional(),
  evidence: z.array(ClaimEvidenceInput).optional(),
  confidence: z.number().min(0).max(1).optional(),
  /** One of this agent's own open proposals that the new claim replaces. */
  supersedes: z.uuid().optional(),
});
export type ClaimDraft = z.infer<typeof ClaimDraft>;

// ─────────────────────────────── Q-reader (step `qreader`, §7.6) ───────────────────────────────
// The model reads one item and returns what it says, with verbatim quotes. It never produces a date (due_text is
// resolved by orch's deadline.ts) and never decides who the ask is for (orch computes the addressee). No count or
// length caps, and orch keeps every item, quoted or not (D-320).

export const QReadKind = z.enum(['request', 'question', 'fyi', 'decision', 'commitment_by_owner', 'commitment_to_owner',
  'scheduling', 'social', 'noise', 'unknown']);
export const QReadTopic = z.enum(['technical', 'scheduling', 'admin', 'social', 'other']);

const Quote = z.string().min(1);

export const QReadAsk = z.object({
  text: z.string().min(1),
  /** A verbatim span of the item: the ask itself, or for an implicit ask the sentence that supports it. */
  quote: Quote,
  explicitness: z.enum(['explicit', 'implicit']),
  addressee_hint: z.enum(['owner', 'group', 'other']),
  /** The deadline as written ("by Friday", "d'ici demain"), or null. */
  due_text: z.string().min(1).nullable(),
});
export type QReadAsk = z.infer<typeof QReadAsk>;

export const QReadCommitment = z.object({
  who: z.enum(['owner', 'other']),
  to_owner: z.boolean(),
  text: z.string().min(1),
  due_text: z.string().min(1).nullable(),
  quote: Quote,
});
export type QReadCommitment = z.infer<typeof QReadCommitment>;

export const QReadOutput = z.object({
  v: z.literal(1),
  kind: QReadKind,
  topic: QReadTopic,
  /** One of the candidate project ids, or null. */
  project: z.string().nullable(),
  project_confidence: z.number().min(0).max(1),
  /** Candidate person ids the item is about. */
  people: z.array(z.string()),
  asks: z.array(QReadAsk),
  commitments: z.array(QReadCommitment),
  claimed_urgency: z.enum(['none', 'normal', 'soon', 'urgent']),
  /** Untrusted free text: displayed, never branched on. */
  gist: z.string(),
});
export type QReadOutput = z.infer<typeof QReadOutput>;

/** The same schema with `project` and `people` constrained to the candidate ids, for structured output. */
export function qreadSchemaFor(candidates: { projects: readonly string[]; people: readonly string[] }) {
  const ids = (xs: readonly string[]) => (xs.length > 0 ? z.enum(xs as [string, ...string[]]) : z.never());
  return QReadOutput.extend({
    project: ids(candidates.projects).nullable(),
    people: z.array(ids(candidates.people)),
  });
}

// ─────────────────────────────── Writer (`writer`) ───────────────────────────────

export const WriterOutput = z.object({
  v: z.literal(1),
  // The message itself, never a JSON object or a code fence around it: agy can put the model's own JSON answer into
  // the field (seen live 2026-12-08, D-356). Such a draft is invalid output, rewritten once with the note.
  text: z.string().min(1).refine((t) => !/^\s*(\{|```)/.test(t), 'text must be the message itself, not JSON or a code block'),
});
export type WriterOutput = z.infer<typeof WriterOutput>;

// ─────────────────────────────── captures (step `recap`, ARCHITECTURE.md §5.7) ───────────────────────────────
// At the end of an owner conversation with any agent, the step reads the turns and lists what was decided, preferred,
// assumed, left open, corrected or instructed, each with verbatim quotes from numbered turns. Code checks every
// quote against its turn and computes the origin (owner only when every quote is in an owner turn, D-21). Since D-343
// it also writes the thread's note: a summary, follow-ups, and what it learned about the owner and other people.

export const CAPTURE_KINDS = ['decision', 'preference', 'assumption', 'question', 'correction', 'directive'] as const;

export const Capture = z.object({
  kind: z.enum(CAPTURE_KINDS),
  /** A short standalone statement of it, in the conversation's language. */
  text: z.string().min(1),
  /** Verbatim spans of the numbered turns that support it (at least one: a claim needs evidence; no upper bound, D-320). */
  quotes: z.array(z.object({ seq: z.number().int().min(1), quote: z.string().min(1) })).min(1),
});
export type Capture = z.infer<typeof Capture>;

/** The v1 output (captures only): stored runs of threads closed before D-343 still read through readRecapOutput. */
export const CaptureOutput = z.object({
  v: z.literal(1),
  captures: z.array(Capture),
});
export type CaptureOutput = z.infer<typeof CaptureOutput>;

/**
 * A follow-up the conversation left: something to do or to check later, by the owner or an agent (D-343). Code stores it
 * as an open commitment (side `me`), dated by `due_text` (orch/deadline.ts) when it says when.
 */
export const FollowUp = z.object({
  text: z.string().min(1),
  /** When, in the conversation's words ("Friday", "next week"); null when nobody said. */
  due_text: z.string().min(1).nullable(),
});
export type FollowUp = z.infer<typeof FollowUp>;

/**
 * The recap's output v2 (D-343): the captures, plus what the thread's note says. Code renders the note from it
 * (orch/notes.ts renderNote): "Decisions" and "Open loops" from the captures code kept (with their claim ids), the rest
 * from these fields as written.
 */
export const RecapOutput = z.object({
  v: z.literal(2),
  captures: z.array(Capture),
  /** What the conversation was about and where it ended, a few sentences, in the conversation's language. */
  summary: z.string(),
  follow_ups: z.array(FollowUp),
  /** What the conversation taught about the owner (how they work, what they want), one statement each. */
  learned_about_owner: z.array(z.string().min(1)),
  /** What it taught about other people: who (as named in the conversation) and what. */
  learned_about_people: z.array(z.object({ who: z.string().min(1), text: z.string().min(1) })),
});
export type RecapOutput = z.infer<typeof RecapOutput>;

/** A recap output as stored: v2 as is, a v1 one (captures only) with nothing else. */
export function readRecapOutput(o: unknown): RecapOutput {
  if ((o as { v?: unknown } | null)?.v === 1) {
    return { v: 2, captures: CaptureOutput.parse(o).captures, summary: '', follow_ups: [], learned_about_owner: [],
      learned_about_people: [] };
  }
  return RecapOutput.parse(o);
}

/**
 * The last message of an inbound session or a mission (D-344), asked for through the engine's output schema
 * (`--json-schema` on Claude, turn/start's `outputSchema` on Codex): `report` is what the session hands back (a
 * mission's report to the agent that owns it, MissionReport.summary; an inbound session's account of what it did), the
 * rest is its note, rendered by code into knowledge/ (orch/notes.ts) as a thread's recap fields are.
 */
export const SessionNote = z.object({
  report: z.string(),
  /** What the session did and where it ended, a few sentences. */
  summary: z.string(),
  follow_ups: z.array(FollowUp),
  learned_about_owner: z.array(z.string().min(1)),
  learned_about_people: z.array(z.object({ who: z.string().min(1), text: z.string().min(1) })),
});
export type SessionNote = z.infer<typeof SessionNote>;

/** A session's last message as its note: the object (also when wrapped in prose or a code fence), else null. */
export function parseSessionNote(text: string): SessionNote | null {
  const t = text.trim();
  for (const candidate of [t, t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)]) {
    if (candidate === '') continue;
    try {
      const n = SessionNote.safeParse(JSON.parse(candidate));
      if (n.success) return n.data;
    } catch { /* not JSON: the next candidate */ }
  }
  return null;
}

// ─────────────────────────────── missions (ORGANIZATION.md §6.2, ARCHITECTURE.md §10.1; plan A9, D-281) ───────────────────────────────

/**
 * A mission's brief as `mission_start` stores it (missions.brief). Step 2's minimum: a title, the brief, and an
 * optional repository (`owner/name`) to work on in a per-run worktree; without one the mission works in a scratch
 * directory. The plan-token budget, mode and engine of the full v2 shape come with step 9.
 */
export const MissionBrief = z.object({
  v: z.literal(1),
  title: z.string().nullable(),
  brief: z.string().min(1),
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
  /** done: the mission's report (its last message's `report`, D-344; the message whole when it is not the object); failed: why. */
  summary: z.string(),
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
  file: z.string().nullable(),
  note: z.string(),
});

/**
 * The Claude reviewer's answer (`claude -p --json-schema`, D-309): a verdict on the mission's commits, a summary and
 * its findings (no size caps, D-319). `ok`: nothing that should block merging; `concerns`: things to fix or check first; `blocking`:
 * wrong, broken or unsafe to merge as it is.
 */
export const XReviewAnswer = z.object({
  verdict: z.enum(['ok', 'concerns', 'blocking']),
  summary: z.string(),
  findings: z.array(XReviewFinding),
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
  reason: z.string().nullable(),
  engine: z.object({
    kind: z.enum(['claude', 'codex', 'fixture']),
    lane: z.string().max(20).nullable(),
    account: z.string().max(64).nullable(),
    model: z.string().max(100).nullable(),
  }).nullable(),
  /** The Claude reviewer's; null for Codex (its review is prose) and when not reviewed. */
  verdict: z.enum(['ok', 'concerns', 'blocking']).nullable(),
  /** The review's notes (Codex's review text, or the Claude reviewer's summary); empty when not reviewed. */
  summary: z.string(),
  findings: z.array(XReviewFinding),
  base: z.string().max(64),
  head: z.string().max(64),
});
export type MissionReview = z.infer<typeof MissionReview>;
