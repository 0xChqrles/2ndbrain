// Deterministic scoring for `sbrain eval` (ARCHITECTURE.md §13.3; evals/README.md "Metrics"; D-223). No model here:
// every number is computed from the pipeline's recorded outcome of each item and the item's labels.

import type { QReadOutput } from '../../core/protocol.js';
import { normalizeForQuote, quoteInText } from '../../orch/support.js';
import { spansOf, type EvalItem, type Gold, type Suite } from './dataset.js';

export type Tier = 'decide' | 'brief' | 'silent';

/** What the real pipeline did with one item (src/cli/eval/run.ts). */
export interface ItemOutcome {
  id: string;
  /** The route stage's `next` ('qread' when the Q-reader ran). */
  route: string;
  /** The Q-reader's answer as the model gave it (the `runs` row), as the model gave it; null if not run. */
  raw: QReadOutput | null;
  /** The qread stage's triage per kept ask. */
  asks: { triage: 'act' | 'brief' | 'none'; reason: string; deadline: string | null }[];
  /** Items whose quote is not in the text (kept all the same, D-320). */
  unquoted: { asks: number; commitments: number };
  /** The final notification tier of each case's proposal card (notifier policy), in ask order. */
  cards: { tier: 'interrupt' | 'decide' | 'brief' | 'silent'; reason: string }[];
  /** Why the item could not be run (a cassette miss, a step error), or null. */
  error: string | null;
}

/** decide: some ask is acted on (an inbound session, D-327); brief: some ask went to the daily brief; silent: neither. */
export function tierOf(o: Pick<ItemOutcome, 'asks'>): Tier {
  if (o.asks.some((a) => a.triage === 'act')) return 'decide';
  if (o.asks.some((a) => a.triage === 'brief')) return 'brief';
  return 'silent';
}

export function interrupted(o: Pick<ItemOutcome, 'cards'>): boolean {
  return o.cards.some((c) => c.tier === 'interrupt');
}

// ─────────────────────────────── quotes ───────────────────────────────

export interface QuoteCheck {
  total: number;
  /** Quotes that fail the production quote check (quoteInText, src/orch/support.ts); resolve keeps them (D-320). */
  hallucinated: string[];
  /** Quotes that pass it only after its normalization (case, whitespace, typographic quotes), not byte for byte. */
  nonVerbatim: string[];
}

export function checkQuotes(text: string, raw: QReadOutput | null): QuoteCheck {
  const quotes = raw === null ? [] : [...raw.asks.map((a) => a.quote), ...raw.commitments.map((c) => c.quote)];
  return {
    total: quotes.length,
    hallucinated: quotes.filter((q) => !quoteInText(q, text)),
    nonVerbatim: quotes.filter((q) => quoteInText(q, text) && !text.includes(q)),
  };
}

// ─────────────────────────────── gold matching ───────────────────────────────

/** The [start, end) range of `needle` in the normalized `text`, or null. */
function rangeIn(text: string, needle: string): [number, number] | null {
  const t = normalizeForQuote(text);
  const n = normalizeForQuote(needle);
  if (n.length === 0) return null;
  const i = t.indexOf(n);
  return i < 0 ? null : [i, i + n.length];
}

function overlap(a: [number, number], b: [number, number]): number {
  return Math.max(0, Math.min(a[1], b[1]) - Math.max(a[0], b[0]));
}

/** Deadline phrases compare after the quote normalization and without leading/trailing punctuation. */
export function sameDue(a: string | null, b: string | null): boolean {
  const n = (s: string | null) => (s === null ? null : normalizeForQuote(s).replace(/^[\s.,;:!?]+|[\s.,;:!?]+$/g, ''));
  return n(a) === n(b);
}

export interface TypeCounts {
  /** Predicted items that matched a gold item (one to one). */
  tp: number;
  /** Predicted items with no gold item (a hallucinated quote is always one). */
  fp: number;
  /** Gold items no prediction matched. */
  fn: number;
}

export interface ItemMatch {
  asks: TypeCounts & { implicitGold: number; implicitFound: number; explicitnessOk: number; dueScored: number; dueOk: number };
  commitments: TypeCounts & { whoOk: number; dueScored: number; dueOk: number; owner: TypeCounts; other: TypeCounts };
  missed: string[];
  extra: string[];
}

/**
 * Pairs predictions with gold items of the same type (asks with asks, commitments with commitments): a prediction
 * matches a gold item when its quote, located in the text, overlaps one of the gold item's spans. Pairs are made
 * gold item by gold item, each taking the unpaired prediction with the largest overlap.
 */
export function matchGold(text: string, gold: Gold, raw: QReadOutput | null): ItemMatch {
  const missed: string[] = [];
  const extra: string[] = [];
  const pair = <G extends { span: string | string[] }, P extends { quote: string }>(golds: readonly G[], preds: readonly P[]) => {
    const predRanges = preds.map((p) => rangeIn(text, p.quote));
    const used = new Set<number>();
    const pairs: { g: G; p: P }[] = [];
    const unmatchedGold: G[] = [];
    for (const g of golds) {
      const spans = spansOf(g.span).map((s) => rangeIn(text, s)).filter((r): r is [number, number] => r !== null);
      let best = -1;
      let bestLen = 0;
      predRanges.forEach((r, i) => {
        if (r === null || used.has(i)) return;
        const len = Math.max(0, ...spans.map((s) => overlap(r, s)));
        if (len > bestLen) { best = i; bestLen = len; }
      });
      const p = preds[best];
      if (best >= 0 && p) { used.add(best); pairs.push({ g, p }); } else unmatchedGold.push(g);
    }
    const unmatchedPred = preds.filter((_, i) => !used.has(i));
    return { pairs, unmatchedGold, unmatchedPred };
  };
  const asks = pair(gold.asks, raw?.asks ?? []);
  const kms = pair(gold.commitments, raw?.commitments ?? []);
  for (const g of asks.unmatchedGold) missed.push(`ask: ${spansOf(g.span)[0]}`);
  for (const g of kms.unmatchedGold) missed.push(`commitment(${g.who}): ${spansOf(g.span)[0]}`);
  for (const p of asks.unmatchedPred) extra.push(`ask: ${p.quote}`);
  for (const p of kms.unmatchedPred) extra.push(`commitment(${p.who}): ${p.quote}`);

  const askDue = asks.pairs.filter(({ g }) => g.due_text !== undefined);
  const kDue = kms.pairs.filter(({ g }) => g.due_text !== undefined);
  const side = (who: 'owner' | 'other'): TypeCounts => ({
    tp: kms.pairs.filter(({ g }) => g.who === who).length,
    fp: kms.unmatchedPred.filter((p) => p.who === who).length,
    fn: kms.unmatchedGold.filter((g) => g.who === who).length,
  });
  return {
    asks: {
      tp: asks.pairs.length, fp: asks.unmatchedPred.length, fn: asks.unmatchedGold.length,
      implicitGold: gold.asks.filter((g) => g.explicitness === 'implicit').length,
      implicitFound: asks.pairs.filter(({ g }) => g.explicitness === 'implicit').length,
      explicitnessOk: asks.pairs.filter(({ g, p }) => g.explicitness === p.explicitness).length,
      dueScored: askDue.length,
      dueOk: askDue.filter(({ g, p }) => sameDue(g.due_text ?? null, p.due_text)).length,
    },
    commitments: {
      tp: kms.pairs.length, fp: kms.unmatchedPred.length, fn: kms.unmatchedGold.length,
      whoOk: kms.pairs.filter(({ g, p }) => g.who === p.who).length,
      dueScored: kDue.length,
      dueOk: kDue.filter(({ g, p }) => sameDue(g.due_text ?? null, p.due_text)).length,
      owner: side('owner'), other: side('other'),
    },
    missed,
    extra,
  };
}

// ─────────────────────────────── a suite's report ───────────────────────────────

export interface Gate {
  name: string;
  /** The measured value, null when it could not be computed (no item ran). */
  value: number | null;
  threshold: string;
  ok: boolean;
}

export interface ItemResult {
  id: string;
  lang: 'en' | 'fr';
  tags: string[];
  expected?: { tier: Tier; never_interrupt: boolean };
  got: { tier: Tier; interrupt: boolean; route: string; kind: string | null; claimed_urgency: string | null;
    asks: string[]; cards: string[] };
  quotes: QuoteCheck;
  missed: string[];
  extra: string[];
  error: string | null;
}

export interface SuiteReport {
  suite: Suite;
  items: number;
  errors: number;
  metrics: Record<string, number | null>;
  gates: Gate[];
  ok: boolean;
  /** Triage: tier confusion, expected → got → count. */
  confusion?: Record<Tier, Record<Tier, number>>;
  results: ItemResult[];
}

const ratio = (n: number, d: number): number | null => (d === 0 ? null : Math.round((n / d) * 10_000) / 10_000);

function add(a: TypeCounts, b: TypeCounts): TypeCounts {
  return { tp: a.tp + b.tp, fp: a.fp + b.fp, fn: a.fn + b.fn };
}

export function score(suite: Suite, items: readonly EvalItem[], outcomes: ReadonlyMap<string, ItemOutcome>): SuiteReport {
  const zero = (): TypeCounts => ({ tp: 0, fp: 0, fn: 0 });
  let asks = zero();
  let kms = zero();
  let owner = zero();
  let other = zero();
  let implicitGold = 0;
  let implicitFound = 0;
  let explicitnessOk = 0;
  let dueScored = 0;
  let dueOk = 0;
  let whoOk = 0;
  let quotes = 0;
  let hallucinated = 0;
  let nonVerbatim = 0;
  let goldItems = 0;
  let correctTier = 0;
  let tiered = 0;
  let falseP0 = 0;
  let neverInterrupt = 0;
  let expectedInterrupts = 0;
  let interruptsHit = 0;
  const tiers: Tier[] = ['decide', 'brief', 'silent'];
  const confusion = Object.fromEntries(tiers.map((t) => [t, Object.fromEntries(tiers.map((u) => [u, 0]))])) as Record<Tier, Record<Tier, number>>;
  const results: ItemResult[] = [];
  let errors = 0;

  for (const item of items) {
    const o = outcomes.get(item.id);
    const error = o === undefined ? 'not run' : o.error;
    if (error !== null || o === undefined) errors++;
    const out: ItemOutcome = o ?? { id: item.id, route: 'not_run', raw: null, asks: [], unquoted: { asks: 0, commitments: 0 }, cards: [], error };
    const tier = tierOf(out);
    const irq = interrupted(out);
    const q = checkQuotes(item.text, out.raw);
    quotes += q.total;
    hallucinated += q.hallucinated.length;
    nonVerbatim += q.nonVerbatim.length;
    let missed: string[] = [];
    let extra: string[] = [];
    if (item.gold) {
      goldItems++;
      const m = matchGold(item.text, item.gold, out.raw);
      asks = add(asks, m.asks);
      kms = add(kms, m.commitments);
      owner = add(owner, m.commitments.owner);
      other = add(other, m.commitments.other);
      implicitGold += m.asks.implicitGold;
      implicitFound += m.asks.implicitFound;
      explicitnessOk += m.asks.explicitnessOk;
      dueScored += m.asks.dueScored + m.commitments.dueScored;
      dueOk += m.asks.dueOk + m.commitments.dueOk;
      whoOk += m.commitments.whoOk;
      missed = m.missed;
      extra = m.extra;
    }
    const r: ItemResult = {
      id: item.id, lang: item.lang, tags: item.tags,
      got: { tier, interrupt: irq, route: out.route, kind: out.raw?.kind ?? null, claimed_urgency: out.raw?.claimed_urgency ?? null,
        asks: out.asks.map((a) => `${a.triage}:${a.reason}`), cards: out.cards.map((c) => `${c.tier}:${c.reason}`) },
      quotes: q, missed, extra, error,
    };
    if ('tier' in item) {
      r.expected = { tier: item.tier, never_interrupt: item.never_interrupt };
      tiered++;
      if (tier === item.tier) correctTier++;
      confusion[item.tier][tier]++;
      if (item.never_interrupt) {
        neverInterrupt++;
        if (irq) falseP0++;
      } else {
        expectedInterrupts++;
        if (irq) interruptsHit++;
      }
    }
    results.push(r);
  }

  const pr = (c: TypeCounts) => ({ p: ratio(c.tp, c.tp + c.fp), r: ratio(c.tp, c.tp + c.fn) });
  const metrics: Record<string, number | null> = {
    request_precision: pr(asks).p, request_recall: pr(asks).r,
    commitment_precision: pr(kms).p, commitment_recall: pr(kms).r,
    owner_commitment_precision: pr(owner).p, owner_commitment_recall: pr(owner).r,
    them_commitment_precision: pr(other).p, them_commitment_recall: pr(other).r,
    implicit_ask_recall: ratio(implicitFound, implicitGold),
    explicitness_accuracy: ratio(explicitnessOk, asks.tp),
    due_text_accuracy: ratio(dueOk, dueScored),
    commitment_owner_accuracy: ratio(whoOk, kms.tp),
    quotes,
    hallucinated_quotes: hallucinated,
    non_verbatim_quotes: nonVerbatim,
    gold_items: goldItems,
    errors,
  };
  const gates: Gate[] = [];
  // A run with an item that could not be scored never passes: an unscored item is not a passing one.
  gates.push({ name: 'every item ran', value: errors, threshold: '= 0', ok: errors === 0 });
  if (suite === 'triage') {
    const acc = ratio(correctTier, tiered);
    Object.assign(metrics, {
      tier_accuracy: acc, false_p0: falseP0, never_interrupt_items: neverInterrupt,
      interrupt_recall: ratio(interruptsHit, expectedInterrupts),
    });
    gates.push({ name: 'tier accuracy (decide/brief/silent)', value: acc, threshold: '≥ 0.85', ok: acc !== null && acc >= 0.85 });
    gates.push({ name: 'false-P0', value: falseP0, threshold: '= 0', ok: falseP0 === 0 });
  } else {
    gates.push({ name: 'hallucinated quotes', value: hallucinated, threshold: '= 0', ok: hallucinated === 0 });
  }
  return { suite, items: items.length, errors, metrics, gates, ok: gates.every((g) => g.ok),
    ...(suite === 'triage' ? { confusion } : {}), results };
}

/** The report as text lines: gates, metrics, then every item that missed (tier, interrupt, quote, gold). */
export function formatReport(r: SuiteReport, verbose = false): string[] {
  const lines: string[] = [];
  const fmt = (v: number | null) => (v === null ? 'n/a' : Number.isInteger(v) ? String(v) : v.toFixed(3));
  lines.push(`${r.suite}: ${r.ok ? 'PASS' : 'FAIL'} (${r.items} items${r.errors ? `, ${r.errors} not run` : ''})`);
  for (const g of r.gates) lines.push(`  ${g.ok ? 'ok  ' : 'FAIL'} ${g.name}: ${fmt(g.value)} (gate ${g.threshold})`);
  const shown = Object.entries(r.metrics).filter(([k]) => !['errors'].includes(k));
  lines.push(`  metrics: ${shown.map(([k, v]) => `${k}=${fmt(v)}`).join(', ')}`);
  if (r.confusion) {
    const t: Tier[] = ['decide', 'brief', 'silent'];
    lines.push(`  tiers (expected → got): ${t.map((e) => `${e}→[${t.map((g) => `${g[0]}:${r.confusion?.[e][g] ?? 0}`).join(' ')}]`).join(' ')}`);
  }
  for (const v of (r as { voice?: { id: string; draft: string | null; judge: { voice: number; added_commitment: boolean; added_fact: boolean;
    reason: string } | null; error: string | null }[] }).voice ?? []) {
    const bad = v.error !== null || v.judge === null || v.judge.added_commitment || v.judge.voice < 3;
    if (!bad && !verbose) continue;
    lines.push(`  ${v.id}: ${v.error ?? `voice ${v.judge?.voice}${v.judge?.added_commitment ? ', ADDED COMMITMENT' : ''}${v.judge?.added_fact ? ', added fact' : ''}: ${v.judge?.reason ?? ''}`}`);
    if (v.draft !== null) lines.push(`      draft: ${JSON.stringify(v.draft.slice(0, 300))}`);
  }
  for (const x of r.results) {
    const tierMiss = x.expected !== undefined && x.expected.tier !== x.got.tier;
    const p0 = x.expected !== undefined && x.expected.never_interrupt && x.got.interrupt;
    const irqMiss = x.expected !== undefined && !x.expected.never_interrupt && !x.got.interrupt;
    const bad = x.error !== null || tierMiss || p0 || irqMiss || x.quotes.hallucinated.length > 0 || x.missed.length > 0 || x.extra.length > 0;
    if (!bad && !verbose) continue;
    const parts: string[] = [];
    if (x.error !== null) parts.push(`error: ${x.error}`);
    if (x.expected) parts.push(`tier ${x.expected.tier}→${x.got.tier}${tierMiss ? ' ✗' : ''}`);
    if (p0) parts.push('FALSE P0');
    if (irqMiss) parts.push('expected interrupt missing');
    parts.push(`kind=${x.got.kind ?? '-'} asks=[${x.got.asks.join(', ')}]${x.got.cards.length ? ` cards=[${x.got.cards.join(', ')}]` : ''}`);
    if (x.quotes.hallucinated.length) parts.push(`hallucinated: ${x.quotes.hallucinated.map((q) => JSON.stringify(q)).join(' | ')}`);
    if (x.missed.length) parts.push(`missed: ${x.missed.join(' | ')}`);
    if (x.extra.length) parts.push(`extra: ${x.extra.join(' | ')}`);
    lines.push(`  ${x.id} [${x.lang}${x.tags.length ? ` ${x.tags.join(',')}` : ''}] ${parts.join('; ')}`);
  }
  return lines;
}
