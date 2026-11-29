// Inter-agent protocol schemas (placeholder). The full set (ConsultReply, Proposal, MissionBrief, MissionReport,
// RunSpec/RunResult) lands with the units that use them (ORGANIZATION.md §6.2). Versioned with `v: 1`.

import { z } from 'zod';

export const Ref = z.object({
  kind: z.enum(['event', 'claim', 'doc', 'code', 'run', 'action']),
  id: z.string(),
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
