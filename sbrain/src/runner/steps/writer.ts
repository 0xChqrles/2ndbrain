// Step `writer` (ROADMAP.md §15.1 step 7; ORGANIZATION.md §4.2; D-118): ContentSpec + style hints → the message
// in the owner's voice, on Gemini. Around it, the deterministic draft check of §15.1 step 7:
//   Writer → draft check (commitment lexicon, weekday names) → on a flag, one Writer retry told what to fix.
// `writeChecked` stops there (the WriterStep adapter throws, and orch puts the CoS's plain draft on the card);
// `draftMessage` also does the fallback itself, for the CLI and the tests.
// This check runs in the untrusted runner and only steers the draft; the gate's containment check on the final
// text (SECURITY.md §9.4 call site (a)) is the guarantee, and can reuse the functions in core/lexicon.

import { unmappedCommitments, unmappedWeekdays, type CommitmentFlag } from '../../core/lexicon.js';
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
  /** On the retry: what the previous draft got wrong. */
  feedback: string | null;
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

/**
 * The draft check: commitment phrases that the ContentSpec's commitments (or the thread) don't cover, and weekday
 * names found in neither the thread nor the spec (its facts and the commitments' `due_text`).
 */
export function checkDraft(text: string, spec: ContentSpec, thread: readonly { text: string }[]): CommitmentFlag[] {
  const context = thread.map((m) => m.text);
  return [
    ...unmappedCommitments(text, { commitments: spec.commitments.map((c) => c.what), context }),
    ...unmappedWeekdays(text, { dates: [], context: [...context, ...spec.facts, ...spec.commitments.flatMap((c) => (c.due_text ? [c.due_text] : []))] }),
  ];
}

function feedbackFor(flags: readonly CommitmentFlag[]): string {
  const days = flags.filter((f) => f.unmapped.some((u) => u.startsWith('weekday:')));
  const promises = flags.filter((f) => !days.includes(f));
  const parts: string[] = [];
  if (promises.length > 0) {
    parts.push(`Your previous draft promised things the ContentSpec does not contain (${promises.map((f) => `"${f.scope}"`).join('; ')}). `
      + 'Write it again with only the commitments listed in spec.commitments, and no other promise.');
  }
  if (days.length > 0) {
    parts.push(`Your previous draft named a day that is not in the spec or the thread (${days.map((f) => `"${f.scope}"`).join('; ')}). `
      + "Say each deadline as the commitment's due_text does.");
  }
  return parts.join(' ');
}

export type CheckedDraft =
  | { ok: true; text: string; writerFlags: CommitmentFlag[][]; usage: StepUsage[] }
  | { ok: false; writerFlags: CommitmentFlag[][]; usage: StepUsage[] };

/** Writer + draft check + one retry with feedback. Engine errors propagate. */
export async function writeChecked(engine: StepEngine, req: DraftRequest, auth: StepAuth): Promise<CheckedDraft> {
  const usage: StepUsage[] = [];
  const writerFlags: CommitmentFlag[][] = [];
  const style = req.style ?? { hints: [], exemplars: [] };
  let feedback: string | null = null;
  for (let i = 0; i < 2; i++) {
    const input: WriterStepInput = { spec: req.spec, recipient: req.recipient ?? null, style, thread: req.thread, feedback };
    const r = await engine.run(req.system === undefined ? writerStep(input) : writerStep(input, req.system), auth);
    if (r.usage) usage.push(r.usage);
    const flags = checkDraft(r.output.text, req.spec, req.thread);
    if (flags.length === 0) return { ok: true, text: r.output.text, writerFlags, usage };
    writerFlags.push(flags);
    feedback = feedbackFor(flags);
  }
  return { ok: false, writerFlags, usage };
}

export interface DraftResult {
  text: string;
  /** `writer`: the Writer's draft passed the check. `cos_fallback`: the card must say the CoS's plain draft is used. */
  source: 'writer' | 'cos_fallback';
  /** False when even the plain draft fails the check: the proposal is denied and the case briefed (§9.4). */
  ok: boolean;
  /** Flags on the text returned (empty when ok). */
  flags: CommitmentFlag[];
  /** Flags that sent the Writer's drafts back, in order. */
  writerFlags: CommitmentFlag[][];
  writerError: string | null;
  usage: StepUsage[];
}

/** The whole §15.1 step 7 in one call: `writeChecked`, then the spec's `plain_draft`, checked the same way. */
export async function draftMessage(engine: StepEngine, req: DraftRequest, auth: StepAuth): Promise<DraftResult> {
  let writerFlags: CommitmentFlag[][] = [];
  let usage: StepUsage[] = [];
  let writerError: string | null = null;
  try {
    const r = await writeChecked(engine, req, auth);
    if (r.ok) return { text: r.text, source: 'writer', ok: true, flags: [], writerFlags: r.writerFlags, writerError, usage: r.usage };
    ({ writerFlags, usage } = r);
  } catch (e) {
    // A halt, a kill or a cassette miss stops the step; any other Writer failure (Google overloaded, quota,
    // invalid output twice) falls back to the CoS draft.
    if (isStop(e)) throw e;
    writerError = e instanceof StepError ? `${e.code}: ${e.message}` : 'writer failed';
  }
  const flags = checkDraft(req.spec.plain_draft, req.spec, req.thread);
  return { text: req.spec.plain_draft, source: 'cos_fallback', ok: flags.length === 0, flags, writerFlags, writerError, usage };
}
