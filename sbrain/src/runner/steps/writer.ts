// Step `writer` (ROADMAP.md §15.1 step 7; ORGANIZATION.md §4.2; D-118): ContentSpec + style hints → the message
// in the owner's voice, on Gemini. Around it, the deterministic draft check of §15.1 step 7:
//   Writer → containment check (core/containment.ts: commitments, weekdays, dates, numbers, URLs, emails,
//   @mentions, people ⊆ spec ∪ thread) → on a flag, one Writer retry told what to fix.
// `writeChecked` stops there (the WriterStep adapter throws, and orch puts the CoS's plain draft on the card);
// `draftMessage` also does the fallback itself, for the CLI and the tests.
// This check runs in the untrusted runner and only steers the draft; the gate's containment check on the final
// text (SECURITY.md §9.4 call site (b)) is the guarantee, and runs the same function (core/containment.ts).

import { checkContainment, type ContainmentFlag, type ContainmentKind } from '../../core/containment.js';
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
  /** For the check only, never shown to the Writer (the cassette key stays the same): known person names. */
  people?: readonly string[];
  /** For the check only: dates orch resolved (`YYYY-MM-DD`, optionally `THH:MM` local), e.g. the ask's deadline. */
  dates?: readonly string[];
}

/** What the check allows beyond spec ∪ thread (see ContainmentAllowance). */
export interface DraftCheckExtras {
  people?: readonly string[];
  recipient?: string | null;
  dates?: readonly string[];
}

/**
 * The draft check: `checkContainment` (core/containment.ts) of the text against spec ∪ thread: commitment phrases
 * the spec's commitments (or the thread) don't cover, weekday names, dates, numbers, URLs, emails, @mentions and
 * people found in neither. `plain_draft` is not an allowance (it is checked the same way on the fallback).
 */
export function checkDraft(text: string, spec: ContentSpec, thread: readonly { text: string; author?: string | null }[],
  extras: DraftCheckExtras = {}): ContainmentFlag[] {
  return checkContainment(text, {
    spec, thread,
    ...(extras.people !== undefined ? { people: extras.people } : {}),
    ...(extras.recipient !== undefined ? { recipient: extras.recipient } : {}),
    ...(extras.dates !== undefined ? { dates: extras.dates } : {}),
  });
}

const quoted = (fs: readonly ContainmentFlag[], v: (f: ContainmentFlag) => string = (f) => f.value): string =>
  fs.map((f) => `"${v(f)}"`).join('; ');

const FEEDBACK: Readonly<Record<ContainmentKind, (fs: readonly ContainmentFlag[]) => string>> = {
  commitment: (fs) => `Your previous draft promised things the ContentSpec does not contain (${quoted(fs, (f) => f.scope ?? f.value)}). `
    + 'Write it again with only the commitments listed in spec.commitments, and no other promise.',
  weekday: (fs) => `Your previous draft named a day that is not in the spec or the thread (${quoted(fs, (f) => f.scope ?? f.value)}). `
    + "Say each deadline as the commitment's due_text does.",
  date: (fs) => `Your previous draft gave a date that is not in the spec or the thread (${quoted(fs)}). `
    + "Give no date the spec does not give; say each deadline as the commitment's due_text does.",
  number: (fs) => `Your previous draft used figures that are not in the spec or the thread (${quoted(fs)}). `
    + 'Use only the numbers, estimates and times the spec states.',
  url: (fs) => `Your previous draft added links that are not in the spec or the thread (${quoted(fs)}). Leave them out.`,
  email: (fs) => `Your previous draft added email addresses that are not in the spec or the thread (${quoted(fs)}). Leave them out.`,
  mention: (fs) => `Your previous draft added @mentions that are not in the spec or the thread (${quoted(fs)}). Leave them out.`,
  person: (fs) => `Your previous draft named people who are not in the spec or the thread (${quoted(fs)}). `
    + 'Name only the recipient and the people the spec or the thread names.',
};

function feedbackFor(flags: readonly ContainmentFlag[]): string {
  const parts: string[] = [];
  for (const [kind, say] of Object.entries(FEEDBACK) as [ContainmentKind, (fs: readonly ContainmentFlag[]) => string][]) {
    const fs = flags.filter((f) => f.kind === kind);
    if (fs.length > 0) parts.push(say(fs));
  }
  return parts.join(' ');
}

export type CheckedDraft =
  | { ok: true; text: string; writerFlags: ContainmentFlag[][]; usage: StepUsage[] }
  | { ok: false; writerFlags: ContainmentFlag[][]; usage: StepUsage[] };

function extrasOf(req: DraftRequest): DraftCheckExtras {
  return {
    recipient: req.recipient?.name ?? null,
    ...(req.people !== undefined ? { people: req.people } : {}),
    ...(req.dates !== undefined ? { dates: req.dates } : {}),
  };
}

/** Writer + draft check + one retry with feedback. Engine errors propagate. */
export async function writeChecked(engine: StepEngine, req: DraftRequest, auth: StepAuth): Promise<CheckedDraft> {
  const usage: StepUsage[] = [];
  const writerFlags: ContainmentFlag[][] = [];
  const style = req.style ?? { hints: [], exemplars: [] };
  let feedback: string | null = null;
  for (let i = 0; i < 2; i++) {
    const input: WriterStepInput = { spec: req.spec, recipient: req.recipient ?? null, style, thread: req.thread, feedback };
    const r = await engine.run(req.system === undefined ? writerStep(input) : writerStep(input, req.system), auth);
    if (r.usage) usage.push(r.usage);
    const flags = checkDraft(r.output.text, req.spec, req.thread, extrasOf(req));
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
  flags: ContainmentFlag[];
  /** Flags that sent the Writer's drafts back, in order. */
  writerFlags: ContainmentFlag[][];
  writerError: string | null;
  usage: StepUsage[];
}

/** The whole §15.1 step 7 in one call: `writeChecked`, then the spec's `plain_draft`, checked the same way. */
export async function draftMessage(engine: StepEngine, req: DraftRequest, auth: StepAuth): Promise<DraftResult> {
  let writerFlags: ContainmentFlag[][] = [];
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
  const flags = checkDraft(req.spec.plain_draft, req.spec, req.thread, extrasOf(req));
  return { text: req.spec.plain_draft, source: 'cos_fallback', ok: flags.length === 0, flags, writerFlags, writerError, usage };
}
