// Step `cos.case` (ROADMAP.md §15.1 step 6; D-52): the case, its thread and the Lead's consult reply → the card's
// three lines, a ContentSpec (with the CoS's own plain draft) and an optional issue. Tool-less, route `cos`. Input and
// output are orch's (src/orch/ports.ts `CosStep`, src/core/protocol.ts `CosCaseOutput`); orch turns the output into
// the proposal bundle and takes commitment dates from the case deadline, never from the model (D-145).

import { CosCaseOutput } from '../../core/protocol.js';
import type { CosCaseInput } from '../../orch/ports.js';
import type { StepSpec } from '../engine.js';
import { loadCharter } from '../charters.js';

export function cosCaseStep(input: CosCaseInput, system: string = loadCharter('cos')): StepSpec<CosCaseOutput> {
  return { agent: 'cos', route: 'cos', system, input, output: CosCaseOutput };
}
