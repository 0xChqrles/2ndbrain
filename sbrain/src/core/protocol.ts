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
  want: z.enum(['feasibility', 'facts', 'options', 'risk_check', 'review', 'estimate', 'mission_brief']),
  mode: z.enum(['quick', 'thorough']),
  context_refs: z.array(Ref).max(20), // refs only; the callee re-reads under ITS grants
});
export type ConsultRequest = z.infer<typeof ConsultRequest>;

/**
 * A consult answer (ORGANIZATION.md §6.2), as the gate stores it in `agent_messages.body` of the `consult.reply` row.
 * M0 subset (D-137): `proposed_claims` waits for the claim model (M2) and `mission_brief_id` for P2;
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

/** What a Lead sends to the `consult_reply` MCP tool: the reply without the fields the gate stamps. */
export const ConsultReplyInput = ConsultReply.omit({ v: true, related_work: true });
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
