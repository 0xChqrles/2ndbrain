// Step `cos.case` (ROADMAP.md §15.1 step 6; D-52): case + triggering event + the Lead's consult reply → a
// ContentSpec, the CoS's own plain draft and the action plan. Sonnet, tool-less. Orch turns the output into the
// proposal bundle; the gate computes bound commitments from `content_spec.commitments` and checks every text.

import { CosCaseOutput, type ConsultReply } from '../../core/protocol.js';
import type { StepSpec } from '../engine.js';
import { loadCharter } from '../charters.js';

export interface CosCaseInput {
  owner: { id: string; name: string; lang: 'en' | 'fr'; register: 'pro' | 'casual' };
  case: {
    id: string;
    thread_key: string;
    channel: string;
    counterparty: string; // who to answer (entity id)
    project: string | null;
    ask: string; // the Q-reader's ask text
    due_text: string | null;
    /** The resolved deadline as an ISO date (deadline.ts), or null. The only date the CoS may promise. */
    due_date: string | null;
    respond_by: string | null;
  };
  event: { sender: string; channel: string; occurred_at: string; text: string };
  /** The Lead's consult reply as the gate stored it (`agent_messages.body`), or null when there is none. */
  lead_reply: ConsultReply | null;
  /** Open commitments to this counterparty, for consistency. */
  open_commitments?: { what: string; due: string | null }[];
  /** Whether orch can file a GitHub issue for this project (the action is configured). */
  can_file_issue: boolean;
}

export function cosCaseStep(input: CosCaseInput, system: string = loadCharter('cos')): StepSpec<CosCaseOutput> {
  return { agent: 'cos', route: 'cos', system, input, output: CosCaseOutput };
}
