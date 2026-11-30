// Step `writer` (ROADMAP.md §15.1 step 7; ORGANIZATION.md §4.2; D-118): ContentSpec + style hints → the message
// in the owner's voice, on Gemini. `draftMessage` adds the deterministic draft check from §15.1 step 7:
//   Writer → draft check (commitment lexicon, weekday names) → on a flag, one Writer retry told what to fix → on
//   a second flag (or a Writer failure), the CoS's plain draft, checked the same way.
// Code spells out every due date for the Writer (`dates`), so the model never works out a weekday.
// This check runs in the untrusted runner and only steers the draft; the gate's containment check on the final
// text (SECURITY.md §9.4 call site (a)) is the guarantee, and can reuse `unmappedCommitments` from core/lexicon.

import { unmappedCommitments, unmappedWeekdays, type CommitmentFlag } from '../../core/lexicon.js';
import { DraftOutput, type ContentSpec } from '../../core/protocol.js';
import { isStop, StepError, type StepAuth, type StepEngine, type StepSpec, type StepUsage } from '../engine.js';
import { loadCharter } from '../charters.js';

export interface StyleHints {
  lang: 'en' | 'fr';
  register: 'pro' | 'casual';
  /** Short rules from the owner's style card ("no greeting in threads", "sign off with first name only"). */
  hints: string[];
  /** 0–10 past owner messages of the same (lang, register), verbatim. */
  exemplars: string[];
}

export interface WriterInput {
  spec: ContentSpec;
  /** Each commitment's `due` date spelled out by code ("Friday 4 December"): the model never computes a weekday. */
  dates: Record<string, string>;
  style: StyleHints;
  /** The thread being answered, oldest first. */
  thread_excerpt: { sender: string; text: string }[];
  /** On the retry: what the previous draft added that the spec doesn't contain. */
  feedback: string | null;
}

export function writerStep(input: WriterInput, system: string = loadCharter('writer')): StepSpec<DraftOutput> {
  return { agent: 'writer', route: 'writer', system, input, output: DraftOutput };
}

export interface DraftRequest {
  spec: ContentSpec;
  /** The CoS's plain draft (`CosCaseOutput.plain_draft`): the fallback text. */
  plainDraft: string;
  style: StyleHints;
  threadExcerpt: { sender: string; text: string }[];
  /** Charter override (tests, deploy-owned system dir). */
  system?: string;
}

export interface DraftResult {
  text: string;
  /** `writer`: the Writer's draft passed the check. `cos_fallback`: the card must say the CoS's plain draft is used. */
  source: 'writer' | 'cos_fallback';
  /** False when even the fallback failed the check: orch denies the proposal and briefs the case (§9.4). */
  ok: boolean;
  /** Flags on the text returned (empty when ok). */
  flags: CommitmentFlag[];
  /** Flags that sent the Writer's drafts back, in order. */
  writerFlags: CommitmentFlag[][];
  writerError: string | null;
  usage: StepUsage[];
}

/**
 * The draft check: commitment phrases that the ContentSpec's commitments (or the thread) don't cover, and weekday
 * names that match neither a commitment date nor the thread.
 */
export function checkDraft(text: string, spec: ContentSpec, thread: readonly { text: string }[]): CommitmentFlag[] {
  const context = thread.map((m) => m.text);
  return [
    ...unmappedCommitments(text, { commitments: spec.commitments.map((c) => c.what), context }),
    ...unmappedWeekdays(text, { dates: spec.commitments.flatMap((c) => (c.due ? [c.due] : [])), context }),
  ];
}

/** ISO date → "Friday 4 December" / "vendredi 4 décembre", for the Writer's `dates`. */
export function dateLabels(spec: ContentSpec): Record<string, string> {
  const fmt = new Intl.DateTimeFormat(spec.lang === 'fr' ? 'fr-FR' : 'en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
  const out: Record<string, string> = {};
  for (const c of spec.commitments) if (c.due) out[c.due] = fmt.format(new Date(`${c.due}T12:00:00Z`)).replace(',', '');
  return out;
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
    parts.push(`Your previous draft named the wrong day (${days.map((f) => `"${f.scope}"`).join('; ')}). Use the labels in \`dates\` exactly.`);
  }
  return parts.join(' ');
}

export async function draftMessage(engine: StepEngine, req: DraftRequest, auth: StepAuth): Promise<DraftResult> {
  const usage: StepUsage[] = [];
  const writerFlags: CommitmentFlag[][] = [];
  let writerError: string | null = null;
  let feedback: string | null = null;
  for (let i = 0; i < 2; i++) {
    const input: WriterInput = { spec: req.spec, dates: dateLabels(req.spec), style: req.style, thread_excerpt: req.threadExcerpt, feedback };
    let text: string;
    try {
      const r = await engine.run(req.system === undefined ? writerStep(input) : writerStep(input, req.system), auth);
      if (r.usage) usage.push(r.usage);
      text = r.output.text;
    } catch (e) {
      // A halt, a kill or a cassette miss stops the step; any other Writer failure (Google overloaded, quota,
      // invalid output twice) falls back to the CoS draft.
      if (isStop(e)) throw e;
      writerError = e instanceof StepError ? `${e.code}: ${e.message}` : 'writer failed';
      break;
    }
    const flags = checkDraft(text, req.spec, req.threadExcerpt);
    if (flags.length === 0) return { text, source: 'writer', ok: true, flags: [], writerFlags, writerError, usage };
    writerFlags.push(flags);
    feedback = feedbackFor(flags);
  }
  const flags = checkDraft(req.plainDraft, req.spec, req.threadExcerpt);
  return { text: req.plainDraft, source: 'cos_fallback', ok: flags.length === 0, flags, writerFlags, writerError, usage };
}
