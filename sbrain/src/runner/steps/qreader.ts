// Step `qreader` (ROADMAP.md §15.1 step 3; ARCHITECTURE.md §7.6): classify one inbound item and extract asks,
// commitments and decisions with verbatim quotes and deadline text. Haiku, tool-less.

import { QReadOutput } from '../../core/protocol.js';
import { normalizeText } from '../../core/lexicon.js';
import type { StepSpec } from '../engine.js';
import { loadCharter } from '../charters.js';

export interface QReadInput {
  /** Who "the owner" is in this item: their entity id and the names they go by. */
  owner: { id: string; names: string[] };
  event: {
    channel: string;
    sender: string; // entity id or display name; `owner` when the owner wrote it
    occurred_at: string; // ISO 8601, for the model's sense of "today"/"tomorrow" (it never resolves dates)
    text: string;
  };
  /** Up to a few earlier messages of the thread, oldest first, for context only. */
  thread?: { sender: string; text: string }[];
}

export function qreaderStep(input: QReadInput, system: string = loadCharter('qreader')): StepSpec<QReadOutput> {
  return { agent: 'qreader', route: 'qreader', system, input, output: QReadOutput };
}

/**
 * The resolve step's quote check (§7.6): keeps only the items whose `quote` is a substring of the item text after
 * normalization (case, whitespace, curly quotes). Returns the filtered reading and how many items were dropped.
 */
export function quoteCheck(reading: QReadOutput, text: string): { reading: QReadOutput; dropped: number } {
  const hay = normalizeText(text);
  const ok = (q: { quote: string }): boolean => {
    const needle = normalizeText(q.quote).replace(/^["']|["']$/g, '');
    return needle.length > 0 && hay.includes(needle);
  };
  const asks = reading.asks.filter(ok);
  const commitments = reading.commitments.filter(ok);
  const decisions = reading.decisions.filter(ok);
  const dropped = reading.asks.length - asks.length + reading.commitments.length - commitments.length + reading.decisions.length - decisions.length;
  return { reading: { ...reading, asks, commitments, decisions }, dropped };
}
