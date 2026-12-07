// Step `recap` (ARCHITECTURE.md §5.7; M2 S-chat): read one closed owner conversation with a Lead and list its
// captures (decisions, preferences, assumptions, open questions, corrections, directives), each with verbatim quotes
// from numbered turns. Tool-less, route `recap`. Orch checks every quote against its turn; the SQL function computes the
// origin from where the quotes are (owner turns only → origin owner).

import { CaptureOutput } from '../../core/protocol.js';
import type { RecapInput } from '../../orch/ports.js';
import type { StepSpec } from '../engine.js';
import { loadCharter } from '../charters.js';

export function recapStep(input: RecapInput, system: string = loadCharter('recap')): StepSpec<CaptureOutput> {
  return { agent: 'recap', route: 'recap', system, input, output: CaptureOutput };
}
