// Inter-agent protocol schemas. The full set (Proposal, MissionBrief, MissionReport, RunSpec/RunResult) lands with
// the units that use them (ORGANIZATION.md §6.2). Versioned with `v: 1`.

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
 * M0 subset (D-TBD-harness-1): `proposed_claims` waits for the claim model (M2) and `mission_brief_id` for P2;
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
