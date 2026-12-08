// Step `recap` (ARCHITECTURE.md §5.7; M2 S-chat; D-343): read one closed owner conversation with any agent and list its
// captures (decisions, preferences, assumptions, open questions, corrections, directives), each with verbatim quotes
// from numbered turns, plus the thread's note: a summary, follow-ups, what it learned about the owner and other people.
// Tool-less, route `recap`. Orch checks every quote against its turn; the SQL function computes the origin from where
// the quotes are (owner turns only → origin owner).

import { RecapOutput } from '../../core/protocol.js';
import type { RecapInput } from '../../orch/ports.js';
import type { StepSpec } from '../engine.js';
import { loadCharter } from '../charters.js';

export function recapStep(input: RecapInput, system: string = loadCharter('recap')): StepSpec<RecapOutput> {
  return { agent: 'recap', route: 'recap', system, input, output: RecapOutput };
}
