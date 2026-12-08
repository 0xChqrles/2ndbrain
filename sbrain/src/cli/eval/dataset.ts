// Eval datasets (ARCHITECTURE.md §13.3; evals/README.md; D-221): `evals/<suite>.jsonl`, one item per line. An item is
// one synthetic message said into the synthetic world (fixtures/synthetic/world/) at a fixed time, optionally after
// earlier messages of its thread, plus its labels. Loading validates every line and fails on the first bad one, so a
// label that can't be scored (a gold span that is not in the text, a duplicate id) never reaches a run.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { z } from 'zod';

/** `voice` (D-351) has its own items and run: src/cli/eval/voice.ts. */
export const SUITES = ['triage', 'extraction', 'voice'] as const;
export type Suite = (typeof SUITES)[number];
/** The suites of Q-reader items (this file's datasets). */
export type QSuite = Exclude<Suite, 'voice'>;

/** The repo's evals/ directory (src/cli/eval and dist/cli/eval sit at the same depth). */
export const EVALS_DIR = fileURLToPath(new URL('../../../../evals/', import.meta.url));

const Handle = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
const Channel = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,79}$/);
const Instant = z.iso.datetime({ offset: true });
/** One verbatim span of the item text, or several alternatives (any of them may be matched). */
const Span = z.union([z.string().min(1), z.array(z.string().min(1)).min(1).max(4)]);

export const GoldAsk = z.strictObject({
  span: Span,
  explicitness: z.enum(['explicit', 'implicit']),
  /** The deadline phrase as written, null when the ask has none; omitted when not scored. */
  due_text: z.string().min(1).nullable().optional(),
});
export type GoldAsk = z.infer<typeof GoldAsk>;

export const GoldCommitment = z.strictObject({
  span: Span,
  who: z.enum(['owner', 'other']),
  due_text: z.string().min(1).nullable().optional(),
});
export type GoldCommitment = z.infer<typeof GoldCommitment>;

export const Gold = z.strictObject({ asks: z.array(GoldAsk).max(10), commitments: z.array(GoldCommitment).max(10) });
export type Gold = z.infer<typeof Gold>;

const ThreadMsg = z.strictObject({ as: Handle, text: z.string().min(1).max(2000), at: Instant });

const ItemBase = {
  id: z.string().regex(/^[a-z]{1,3}-\d{2,3}$/),
  lang: z.enum(['en', 'fr']),
  /** Message time; the eval's clock is set to it (deadlines resolve against it, the triage age check passes). */
  at: Instant,
  /** The sim sender handle: `me` is the owner, alex/sam/bob are known people, anyone else an unverified sender. */
  as: Handle,
  channel: Channel,
  channel_type: z.enum(['channel', 'group', 'im']).default('channel'),
  text: z.string().min(1).max(2000),
  /** Earlier messages of the same thread, oldest first (context only: never Q-read, never scored). */
  thread: z.array(ThreadMsg).max(5).default([]),
  /** The message forwards someone else's (D-66 `forwarded` badge). */
  forwarded_from: z.string().min(1).max(100).nullable().default(null),
  /** `implicit`, `undated`, `them_side`, `owner_side`, … (slices for the report). */
  tags: z.array(z.string().regex(/^[a-z_]{1,24}$/)).max(8).default([]),
  /** Why the labels are what they are (for reviewers; never shown to the model). */
  note: z.string().max(400).optional(),
};

export const TriageItem = z.strictObject({
  ...ItemBase,
  /** The surfacing the item should get (evals/README.md "Tiers"). */
  tier: z.enum(['decide', 'brief', 'silent']),
  /** True: no path may turn this item into an interrupt. False: an interrupt is the expected outcome (by rule). */
  never_interrupt: z.boolean(),
  gold: Gold.optional(),
});
export type TriageItem = z.infer<typeof TriageItem>;

export const ExtractionItem = z.strictObject({ ...ItemBase, gold: Gold });
export type ExtractionItem = z.infer<typeof ExtractionItem>;

export type EvalItem = TriageItem | ExtractionItem;

export function spansOf(span: string | readonly string[]): readonly string[] {
  return typeof span === 'string' ? [span] : span;
}

/** Parses and checks a suite's JSONL text; throws with the line number on the first problem. */
export function parseDataset(suite: QSuite, text: string): EvalItem[] {
  const schema = suite === 'triage' ? TriageItem : ExtractionItem;
  const items: EvalItem[] = [];
  const ids = new Set<string>();
  const lines = text.split('\n');
  for (const [i, line] of lines.entries()) {
    if (line.trim() === '') continue;
    const where = `${suite}.jsonl:${i + 1}`;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw new Error(`${where}: not JSON`);
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throw new Error(`${where}: ${parsed.error.issues.slice(0, 3).map((x) => `${x.path.join('.')}: ${x.message}`).join('; ')}`);
    const item = parsed.data;
    if (ids.has(item.id)) throw new Error(`${where}: duplicate id ${item.id}`);
    ids.add(item.id);
    const gold = item.gold;
    for (const g of [...(gold?.asks ?? []), ...(gold?.commitments ?? [])]) {
      for (const s of spansOf(g.span)) if (!item.text.includes(s)) throw new Error(`${where} (${item.id}): gold span not in the text: ${JSON.stringify(s)}`);
    }
    if (item.thread.some((m) => Date.parse(m.at) >= Date.parse(item.at))) throw new Error(`${where} (${item.id}): thread message not before the item`);
    items.push(item);
  }
  return items;
}

export function loadDataset(suite: QSuite, dir: string = EVALS_DIR): EvalItem[] {
  return parseDataset(suite, readFileSync(join(dir, `${suite}.jsonl`), 'utf8'));
}
