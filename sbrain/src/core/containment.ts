// Writer containment (DECISIONS.md D-38; SECURITY.md §9.4 "Containment, two call sites"; ROADMAP.md §15.6 M2
// "drafts add no commitments"). Pure code: no DB, no model, no clock, so the untrusted runner (Writer retry
// feedback, call site (a)) and the gate (sink check on every `free_text` param, call site (b)) run the same rules.
//
// A draft may say only what the ContentSpec (facts, commitments' `what` and `due_text`) or the thread being answered
// already says. Eight kinds of token are checked, each against spec ∪ thread (plus the gate-resolved `dates`, the
// entity directory's `people` and the `recipient`):
//   commitment  a promise whose content words come from neither the spec's commitments nor the thread (lexicon.ts)
//   weekday     a weekday name that is neither the weekday of an allowed date nor named in spec ∪ thread (lexicon.ts)
//   date        an explicit date ("4 Dec", "December 4", "04/12", "2026-12-04", "le 4 décembre") whose month+day is
//               not a date of spec ∪ thread ∪ dates (the year is ignored; slash dates match either reading)
//   number      a numeral, percentage, amount, version or clock time ("3 days", "20%", "v2.3", "18:00") whose
//               numbers do not all appear in spec ∪ thread ∪ dates; "0" and "1" alone, and a count of what the
//               message goes on to list ("two things to know"), are never flagged; the number words two…twelve
//               (EN/FR) count as numerals
//   url/email/mention  byte-exact presence in spec ∪ thread (trailing sentence punctuation is not part of a URL)
//   person      a name from the entity directory present in the draft but in neither spec ∪ thread, the thread's
//               authors nor the recipient
// The spec's `plain_draft` is NOT an allowance: it is the CoS's own prose, checked as a draft itself (the fallback),
// and allowing it would let the Writer copy whatever the CoS added beyond `facts` and `commitments`.
//
// It errs on the side of flagging (a flag costs one Writer retry or the CoS plain draft); the recorded drafts of
// fixtures/ must all pass (test/containment.test.ts). Flags carry the offending text, for the Writer's feedback;
// logs and audit rows carry `formatFlags` / `flagSummary` only (kinds and counts, §13.1 ids-only).

import { normalizeText, unmappedCommitments, unmappedWeekdays } from './lexicon.js';

export type ContainmentKind = 'commitment' | 'weekday' | 'date' | 'number' | 'url' | 'email' | 'mention' | 'person';
export const CONTAINMENT_KINDS: readonly ContainmentKind[] = ['commitment', 'weekday', 'date', 'number', 'url', 'email', 'mention', 'person'];

export interface ContainmentFlag {
  kind: ContainmentKind;
  /** The offending token as it appears in the draft (commitment: the unmapped content words). */
  value: string;
  /** commitment: the promise from its trigger to the end of its sentence; weekday: the word. */
  scope?: string;
  /** commitment and weekday: the lexicon's unmapped words (`weekday:<word>` for a weekday). */
  unmapped?: string[];
}

/** The spec fields containment reads (a full ContentSpec fits). `plain_draft` is deliberately not one of them. */
export interface ContainmentSpec {
  facts: readonly string[];
  commitments: readonly { what: string; due_text: string | null }[];
}

export interface ContainmentAllowance {
  spec: ContainmentSpec;
  /** The thread being answered. An author's name is an allowed person. */
  thread: readonly { text: string; author?: string | null }[];
  /** Known person names (the entity directory, without the owner): a name the draft uses must come from spec ∪ thread. */
  people?: readonly string[];
  /** The person the message goes to: always allowed by name. */
  recipient?: string | null;
  /** Dates the gate resolved (the case deadline, commitment due dates): `YYYY-MM-DD`, optionally with a local
   *  wall-clock time `THH:MM`. Their weekday, month+day and time are allowed. */
  dates?: readonly string[];
}

// ─────────────────────────────── URLs, emails, @mentions ───────────────────────────────
// The gate's registry re-exports these (derive() of chat.send and github.*), so the two call sites agree.

const URL_RE = /\bhttps?:\/\/[^\s<>"')\]]+/gi;
const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const MENTION_RE = /(?<![\w@])@[A-Za-z0-9][A-Za-z0-9._-]{0,63}/g;
const TRAILING_PUNCT = /[.,;:!?]+$/;

export function extractUrls(text: string): string[] {
  return [...new Set(text.match(URL_RE) ?? [])];
}

export function extractMentions(text: string): string[] {
  const emails = new Set(text.match(EMAIL_RE) ?? []);
  const mentions = (text.match(MENTION_RE) ?? []).filter((m) => ![...emails].some((e) => e.includes(m)));
  return [...new Set([...emails, ...mentions])];
}

/** Replaces each match of the global `re` (the part `pick` keeps of it) with spaces, so later checks don't see it twice. */
function mask(text: string, re: RegExp, pick: (match: string) => string = (m) => m): { text: string; values: string[] } {
  const values: string[] = [];
  const out = text.replace(re, (whole: string) => {
    const v = pick(whole);
    if (v === '') return whole;
    values.push(v);
    return whole.replace(v, ' '.repeat(v.length));
  });
  return { text: out, values };
}

// ─────────────────────────────── dates ───────────────────────────────

const MONTHS: Readonly<Record<string, number>> = {
  january: 1, jan: 1, janvier: 1, janv: 1, february: 2, feb: 2, février: 2, fevrier: 2, févr: 2, fevr: 2,
  march: 3, mar: 3, mars: 3, april: 4, apr: 4, avril: 4, avr: 4, may: 5, mai: 5, june: 6, jun: 6, juin: 6,
  july: 7, jul: 7, juillet: 7, juil: 7, august: 8, aug: 8, août: 8, aout: 8,
  september: 9, sept: 9, sep: 9, septembre: 9, october: 10, oct: 10, octobre: 10,
  november: 11, nov: 11, novembre: 11, december: 12, dec: 12, décembre: 12, decembre: 12, déc: 12,
};
const MONTH = `(${Object.keys(MONTHS).sort((a, b) => b.length - a.length).join('|')})`;
const NB = '(?<![\\p{L}\\p{N}])'; // not preceded by a letter or digit
const NA = '(?![\\p{L}\\p{N}])'; // not followed by one
const DATE_RES: readonly { re: RegExp; md: (m: string[]) => [number, number][] }[] = [
  // 2026-12-04
  { re: new RegExp(`(?<!\\d)(\\d{4})-(\\d{2})-(\\d{2})(?!\\d)`, 'gu'), md: (m) => [[Number(m[2]), Number(m[3])]] },
  // 4 Dec, 4th of December, le 4 décembre, 1er décembre (optional year)
  { re: new RegExp(`${NB}(?:le\\s+)?(\\d{1,2})(?:st|nd|rd|th|er|e)?\\s+(?:of\\s+)?${MONTH}\\.?${NA}(?:,?\\s+\\d{4}${NA})?`, 'gu'),
    md: (m) => [[MONTHS[m[2] ?? ''] ?? 0, Number(m[1])]] },
  // December 4, Dec 4th (optional year)
  { re: new RegExp(`${NB}${MONTH}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?${NA}(?:,?\\s+\\d{4}${NA})?`, 'gu'),
    md: (m) => [[MONTHS[m[1] ?? ''] ?? 0, Number(m[2])]] },
  // 04/12, 04/12/2026, 04.12.2026: either reading (day/month or month/day)
  { re: /(?<![\p{N}/.])(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?(?![\p{N}/])/gu, md: (m) => bothReadings(m) },
  { re: /(?<![\p{N}/.])(\d{1,2})\.(\d{1,2})\.(\d{2}|\d{4})(?![\p{N}.])/gu, md: (m) => bothReadings(m) },
];

function bothReadings(m: string[]): [number, number][] {
  const a = Number(m[1]);
  const b = Number(m[2]);
  return [[b, a], [a, b]].filter(([mo, d]) => validMd(mo ?? 0, d ?? 0)) as [number, number][];
}

function validMd(m: number, d: number): boolean {
  return m >= 1 && m <= 12 && d >= 1 && d <= 31;
}

const mdKey = (m: number, d: number): string => `${m}-${d}`;

/** Masks every explicit date of a normalized text; returns each with its possible month+day readings. */
function extractDates(text: string): { text: string; dates: { value: string; md: string[] }[] } {
  const dates: { value: string; md: string[] }[] = [];
  let t = text;
  for (const { re, md } of DATE_RES) {
    t = t.replace(re, (...args) => {
      const m = args.slice(0, -2).map((x) => (typeof x === 'string' ? x : '')) as string[];
      const readings = md(m).filter(([mo, d]) => validMd(mo, d));
      if (readings.length === 0) return m[0] ?? '';
      dates.push({ value: (m[0] ?? '').trim().replace(/[.,]+$/, ''), md: readings.map(([mo, d]) => mdKey(mo, d)) });
      return ' '.repeat((m[0] ?? '').length);
    });
  }
  return { text: t, dates };
}

// ─────────────────────────────── times ───────────────────────────────

const TIME_RES: readonly { re: RegExp; hm: (m: string[]) => [number, number] | null; bareHour?: boolean }[] = [
  // 6pm, 6:30 pm, 6 a.m.
  { re: /(?<![\p{N}.:])(\d{1,2})(?::(\d{2}))?\s?(am|pm|a\.m\.|p\.m\.)(?![\p{L}])/gu,
    hm: (m) => {
      const h = Number(m[1]);
      if (h < 1 || h > 12) return null;
      return [(h % 12) + (m[3]?.startsWith('p') ? 12 : 0), Number(m[2] ?? '0')];
    } },
  // 18:00, 18h30
  { re: /(?<![\p{N}.:])(\d{1,2})[:h](\d{2})(?![\p{N}])/gu, hm: (m) => [Number(m[1]), Number(m[2])] },
  // 18h (FR); also how "8h" of effort is written, so the bare number is accepted too
  { re: /(?<![\p{N}.,:])(\d{1,2})h(?![\p{L}\p{N}])/gu, hm: (m) => [Number(m[1]), 0], bareHour: true },
];

function extractTimes(text: string): { text: string; times: { value: string; hm: string; hour: string | null }[] } {
  const times: { value: string; hm: string; hour: string | null }[] = [];
  let t = text;
  for (const { re, hm, bareHour } of TIME_RES) {
    t = t.replace(re, (...args) => {
      const m = args.slice(0, -2).map((x) => (typeof x === 'string' ? x : '')) as string[];
      const r = hm(m);
      if (r === null || r[0] > 23 || r[1] > 59) return m[0] ?? '';
      times.push({ value: (m[0] ?? '').trim(), hm: `${r[0]}:${r[1]}`, hour: bareHour ? String(Number(m[1])) : null });
      return ' '.repeat((m[0] ?? '').length);
    });
  }
  return { text: t, times };
}

// ─────────────────────────────── numbers ───────────────────────────────

/** Number words counted as numerals in a draft. "one"/"un"/"une" are articles too often; "neuf" also means "new". */
const NUMBER_WORDS: Readonly<Record<string, string>> = {
  two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10', eleven: '11',
  twelve: '12', fifteen: '15', twenty: '20', thirty: '30', forty: '40', fifty: '50', hundred: '100', thousand: '1000',
  deux: '2', trois: '3', quatre: '4', cinq: '5', sept: '7', huit: '8', dix: '10', onze: '11', douze: '12',
  quinze: '15', vingt: '20', trente: '30', quarante: '40', cinquante: '50', cent: '100', mille: '1000',
};
/** On the allowance side only: words for 1 (they may voice a "1" the spec writes as a word). */
const ONE_WORDS: ReadonlySet<string> = new Set(['one', 'un', 'une', 'single']);
const NUMERIC_TOKEN = /(?<![\p{L}\p{N}])[\p{L}\p{N}][\p{L}\p{N}.,%_\-+/]*/gu;
const CORE = /\d+(?:[.,]\d+)*/g;

function normCore(c: string): string {
  return /^\d{1,3}(?:,\d{3})+$/.test(c) ? c.replace(/,/g, '') : c.replace(/,/g, '.');
}

function cores(token: string): string[] {
  return (token.match(CORE) ?? []).map(normCore);
}

function wordsOf(text: string): string[] {
  return text.split(/[^\p{L}]+/u).filter(Boolean);
}

/**
 * A count of what the message itself goes on to list ("two things to know", "deux remarques") is not a fact. Seen
 * in the recorded CoS plain drafts ("Two things to know: …"). At most one word between the count and the noun.
 */
const SELF_COUNT = new RegExp(`(?<![\\p{L}\\p{N}])(\\d+|${Object.keys(NUMBER_WORDS).join('|')})((?:\\s+[\\p{L}'-]+)?\\s+`
  + '(?:things?|points?|caveats?|questions?|notes?|remarks?|options?|items?|choses?|remarques?))(?![\\p{L}])', 'gu');

/** Numeric tokens of a (masked, normalized) draft: tokens with a digit, and number words. */
function numberTokens(text: string): { value: string; cores: string[] }[] {
  const out: { value: string; cores: string[] }[] = [];
  const counted = text.replace(SELF_COUNT, (_w: string, n: string, rest: string) => `${' '.repeat(n.length)}${rest}`);
  for (const raw of counted.match(NUMERIC_TOKEN) ?? []) {
    const token = raw.replace(/[.,\-+/_]+$/, '');
    if (/\d/.test(token)) out.push({ value: token, cores: cores(token) });
    else if (NUMBER_WORDS[token] !== undefined) out.push({ value: token, cores: [NUMBER_WORDS[token] ?? ''] });
  }
  return out;
}

// ─────────────────────────────── people ───────────────────────────────

function fold(s: string): string {
  return normalizeText(s).normalize('NFD').replace(/[̀-ͯ]/g, '');
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function nameRe(name: string): RegExp {
  const parts = fold(name).split(/\s+/).filter(Boolean).map(escapeRe);
  return new RegExp(`(?<![\\p{L}\\p{N}])${parts.join('\\s+')}(?![\\p{L}\\p{N}])`, 'u');
}

// ─────────────────────────────── the check ───────────────────────────────

/** The texts a draft may draw from: spec facts, commitments (`what`, `due_text`) and the thread. Not `plain_draft`. */
export function allowedTexts(allow: Pick<ContainmentAllowance, 'spec' | 'thread'>): string[] {
  return [
    ...allow.spec.facts,
    ...allow.spec.commitments.flatMap((c) => (c.due_text ? [c.what, c.due_text] : [c.what])),
    ...allow.thread.map((m) => m.text),
  ];
}

const ISO_ALLOW = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/;

/**
 * Every token of `text` (a draft, or a free-text param at a sink) that the allowance does not cover. Empty = clean.
 * Deterministic and pure; see the header for the rules of each kind.
 */
export function checkContainment(text: string, allow: ContainmentAllowance): ContainmentFlag[] {
  const sources = allowedTexts(allow);
  const joined = sources.join('\n');
  const flags: ContainmentFlag[] = [];

  // URLs, emails, @mentions: byte-exact, on the raw text; masked before everything else.
  let rest = text;
  const urls = mask(rest, URL_RE, (m) => m.replace(TRAILING_PUNCT, ''));
  rest = urls.text;
  for (const u of new Set(urls.values)) if (!joined.includes(u)) flags.push({ kind: 'url', value: u });
  const emails = mask(rest, EMAIL_RE);
  rest = emails.text;
  for (const e of new Set(emails.values)) if (!joined.includes(e)) flags.push({ kind: 'email', value: e });
  const mentions = mask(rest, MENTION_RE);
  rest = mentions.text;
  for (const m of new Set(mentions.values)) if (!joined.includes(m)) flags.push({ kind: 'mention', value: m });

  // Commitments and weekdays: the lexicon, unchanged (D-156 hedges), with the gate-resolved dates.
  const threadTexts = allow.thread.map((m) => m.text);
  const isoDates = (allow.dates ?? []).flatMap((d) => (ISO_ALLOW.test(d) ? [d.slice(0, 10)] : []));
  for (const f of unmappedCommitments(rest, { commitments: allow.spec.commitments.map((c) => c.what), context: threadTexts })) {
    flags.push({ kind: 'commitment', value: f.unmapped.join(' '), scope: f.scope, unmapped: f.unmapped });
  }
  for (const f of unmappedWeekdays(rest, { dates: isoDates, context: sources })) {
    flags.push({ kind: 'weekday', value: f.scope, scope: f.scope, unmapped: f.unmapped });
  }

  // Allowed dates, times and numbers: whatever spec ∪ thread ∪ dates contains.
  const okDates = new Set<string>();
  const okTimes = new Set<string>();
  const okNumbers = new Set<string>();
  const okTokens = new Set<string>();
  for (const src of sources) {
    const n = normalizeText(src);
    const d = extractDates(n);
    for (const x of d.dates) for (const k of x.md) okDates.add(k);
    const t = extractTimes(d.text);
    for (const x of t.times) okTimes.add(x.hm);
    for (const c of n.match(CORE) ?? []) {
      const core = normCore(c);
      okNumbers.add(core);
      if (Number.isFinite(Number(core))) okNumbers.add(String(Number(core))); // "04" also allows "4"
    }
    for (const tok of n.match(NUMERIC_TOKEN) ?? []) okTokens.add(tok.replace(/[.,\-+/_]+$/, ''));
    for (const w of wordsOf(n)) {
      const v = NUMBER_WORDS[w];
      if (v !== undefined) okNumbers.add(v);
      if (ONE_WORDS.has(w)) okNumbers.add('1');
    }
  }
  for (const d of allow.dates ?? []) {
    const m = ISO_ALLOW.exec(d);
    if (!m) continue;
    const mo = Number(m[2]);
    const day = Number(m[3]);
    okDates.add(mdKey(mo, day));
    for (const v of [m[1], String(mo), String(day), m[2], m[3]]) if (v) okNumbers.add(v);
    if (m[4] !== undefined && m[5] !== undefined) okTimes.add(`${Number(m[4])}:${Number(m[5])}`);
  }

  // Dates, then times, then the numbers left.
  const draft = extractDates(normalizeText(rest));
  for (const d of draft.dates) if (!d.md.some((k) => okDates.has(k))) flags.push({ kind: 'date', value: d.value });
  const timed = extractTimes(draft.text);
  for (const t of timed.times) {
    if (okTimes.has(t.hm) || (t.hour !== null && okNumbers.has(t.hour))) continue;
    flags.push({ kind: 'number', value: t.value });
  }
  for (const n of numberTokens(timed.text)) {
    if (n.value === '0' || n.value === '1') continue;
    if (okTokens.has(n.value)) continue;
    if (n.cores.length > 0 && n.cores.every((c) => okNumbers.has(c) || okNumbers.has(String(Number(c))))) continue;
    flags.push({ kind: 'number', value: n.value });
  }

  // People: a known name the draft uses that spec ∪ thread, the thread's authors and the recipient don't.
  if (allow.people && allow.people.length > 0) {
    const foldedDraft = fold(rest);
    const foldedSources = sources.map(fold);
    const named = new Set<string>([
      ...allow.thread.flatMap((m) => (m.author ? [fold(m.author)] : [])),
      ...(allow.recipient ? [fold(allow.recipient), ...fold(allow.recipient).split(/\s+/)] : []),
    ]);
    for (const p of new Set(allow.people)) {
      const name = fold(p);
      if (name.length < 2) continue;
      const re = nameRe(p);
      if (!re.test(foldedDraft)) continue;
      if (named.has(name) || foldedSources.some((s) => re.test(s))) continue;
      flags.push({ kind: 'person', value: p });
    }
  }

  return dedupe(flags);
}

function dedupe(flags: ContainmentFlag[]): ContainmentFlag[] {
  const seen = new Set<string>();
  return flags.filter((f) => {
    const k = `${f.kind}\0${f.value}\0${f.scope ?? ''}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** The gate's sink check (§9.4 call site (b)) on one `free_text` param: the same rules as the draft check. */
export const checkSinkText: (text: string, allow: ContainmentAllowance) => ContainmentFlag[] = checkContainment;

/** Counts per kind, for audit rows and logs (ids-only, §13.1: never the flagged text). */
export function flagSummary(flags: readonly ContainmentFlag[]): { kinds: Record<ContainmentKind, number>; total: number } {
  const kinds = Object.fromEntries(CONTAINMENT_KINDS.map((k) => [k, 0])) as Record<ContainmentKind, number>;
  for (const f of flags) kinds[f.kind] += 1;
  return { kinds, total: flags.length };
}

/** One line for logs and audit: `containment: clean` or `containment: commitment=1 number=2`. No flagged text. */
export function formatFlags(flags: readonly ContainmentFlag[]): string {
  const { kinds } = flagSummary(flags);
  const parts = CONTAINMENT_KINDS.filter((k) => kinds[k] > 0).map((k) => `${k}=${kinds[k]}`);
  return parts.length === 0 ? 'containment: clean' : `containment: ${parts.join(' ')}`;
}
