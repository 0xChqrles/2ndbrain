// Step `writer` (ORGANIZATION.md §4.2; D-118, D-333): a brief from an agent → the message in the owner's voice, on
// Gemini. Its input is built by orch (orch/agenttools.ts) for a `message_draft` call: the brief, the whole conversation,
// the recipient's `people/` file, `STYLE.md`, the owner's own messages in that conversation, and for a redo the previous
// version with the feedback. Its text is stored as written (gate/drafts.ts). No fallback: an engine error fails the call.

import { WriterOutput } from '../../core/protocol.js';
import type { WriterInput } from '../../orch/ports.js';
import type { StepAuth, StepEngine, StepSpec, StepUsage } from '../engine.js';
import { loadCharter } from '../charters.js';

export type WriterStepInput = WriterInput;

export function writerStep(input: WriterStepInput, system: string = loadCharter('writer')): StepSpec<WriterOutput> {
  return { agent: 'writer', route: 'writer', system, input, output: WriterOutput };
}

/** One Writer call: its text, as written. Engine errors propagate. */
export async function writeDraft(engine: StepEngine, input: WriterStepInput, auth: StepAuth, system?: string)
  : Promise<{ text: string; usage: StepUsage[] }> {
  const r = await engine.run(system === undefined ? writerStep(input) : writerStep(input, system), auth);
  return { text: r.output.text, usage: r.usage ? [r.usage] : [] };
}
