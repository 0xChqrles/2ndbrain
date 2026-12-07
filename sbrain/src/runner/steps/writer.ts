// Step `writer` (ROADMAP.md §15.1 step 7; ORGANIZATION.md §4.2; D-118): ContentSpec + style hints → the message
// in the owner's voice, on Gemini. Its text goes out as written: no draft check, no redraft (D-318). When the Writer
// fails (an engine error), orch puts the CoS's plain draft in the reply; `draftMessage` does that fallback itself, for
// the CLI and the tests.

import { WriterOutput, type ContentSpec } from '../../core/protocol.js';
import type { ThreadMessage } from '../../orch/ports.js';
import { isStop, StepError, type StepAuth, type StepEngine, type StepSpec, type StepUsage } from '../engine.js';
import { loadCharter } from '../charters.js';

export interface StyleHints {
  /** Short rules from the owner's style card ("no greeting in threads", "no sign-off"). */
  hints: string[];
  /** 0–10 past owner messages of the same (lang, register), verbatim. */
  exemplars: string[];
}

export interface WriterStepInput {
  spec: ContentSpec;
  /** Who the message goes to (the asker), so the draft speaks to them ("you"), not about them. */
  recipient: { name: string | null } | null;
  style: StyleHints;
  /** The thread being answered, oldest first. */
  thread: readonly ThreadMessage[];
  /** Always null since D-318 (the redraft feedback is gone); kept so the recorded cassettes' keys stay the same. */
  feedback: null;
}

export function writerStep(input: WriterStepInput, system: string = loadCharter('writer')): StepSpec<WriterOutput> {
  return { agent: 'writer', route: 'writer', system, input, output: WriterOutput };
}

export interface DraftRequest {
  spec: ContentSpec;
  thread: readonly ThreadMessage[];
  recipient?: { name: string | null } | null;
  style?: StyleHints;
  /** Charter override (tests, deploy-owned system dir). */
  system?: string;
}

/** One Writer call: its text, as written. Engine errors propagate. */
export async function writeDraft(engine: StepEngine, req: DraftRequest, auth: StepAuth): Promise<{ text: string; usage: StepUsage[] }> {
  const input: WriterStepInput = { spec: req.spec, recipient: req.recipient ?? null, style: req.style ?? { hints: [], exemplars: [] },
    thread: req.thread, feedback: null };
  const r = await engine.run(req.system === undefined ? writerStep(input) : writerStep(input, req.system), auth);
  return { text: r.output.text, usage: r.usage ? [r.usage] : [] };
}

export interface DraftResult {
  text: string;
  /** `writer`: the Writer's draft. `cos_fallback`: the Writer failed and the CoS's plain draft is used. */
  source: 'writer' | 'cos_fallback';
  writerError: string | null;
  usage: StepUsage[];
}

/** The whole §15.1 step 7 in one call: the Writer, or the spec's `plain_draft` when the Writer fails. */
export async function draftMessage(engine: StepEngine, req: DraftRequest, auth: StepAuth): Promise<DraftResult> {
  try {
    const r = await writeDraft(engine, req, auth);
    return { text: r.text, source: 'writer', writerError: null, usage: r.usage };
  } catch (e) {
    // A halt, a kill or a cassette miss stops the step; any other Writer failure (Google overloaded, quota,
    // invalid output twice) falls back to the CoS draft.
    if (isStop(e)) throw e;
    const writerError = e instanceof StepError ? `${e.code}: ${e.message}` : 'writer failed';
    return { text: req.spec.plain_draft, source: 'cos_fallback', writerError, usage: [] };
  }
}
