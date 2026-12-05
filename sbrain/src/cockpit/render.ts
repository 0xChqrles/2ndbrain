// Telegram rendering of a gate card (ACTIONS.md §9.5; D-121, D-252). The gate owns the card text and its
// rendered_hash (`getCard`); this module shows it as is and adds the buttons. Deterministic, no parse_mode:
//   • links, previews and mentions are Telegram's normal ones (rendering hygiene is withdrawn, INTERFACE §11 v2);
//   • the card's buttons are callback buttons with `callback_data = v1:<a|r|n>:<proposal hex>:<hash8>`;
//   • a card longer than one message is split on line boundaries; the buttons go on the last part (D-134).

import type { TgButton } from './telegram.js';

/** Telegram's limit is 4096 characters per message; leave room for the part header and the outcome footer. */
export const TELEGRAM_TEXT_LIMIT = 4096;
const CHUNK_BODY = 3900;

export type CallbackAction = 'a' | 'r' | 'n';

export interface ParsedCallback {
  action: CallbackAction;
  proposalId: string; // uuid, dashed
  hash8: string;
}

const CALLBACK_RE = /^v1:([arn]):([0-9a-f]{32}):([0-9a-f]{8})$/;

/** `v1:<a|r|n>:<proposal id, 32 hex>:<rendered_hash first 8 hex>`: 46 bytes, under Telegram's 64-byte limit. */
export function callbackData(action: CallbackAction, proposalId: string, renderedHash: string): string {
  const hex = proposalId.replaceAll('-', '').toLowerCase();
  const h8 = renderedHash.slice(0, 8).toLowerCase();
  const data = `v1:${action}:${hex}:${h8}`;
  if (!CALLBACK_RE.test(data)) throw new Error('bad proposal id or rendered hash for callback data');
  return data;
}

export function parseCallbackData(data: string | undefined): ParsedCallback | null {
  const m = CALLBACK_RE.exec(data ?? '');
  if (!m) return null;
  const hex = m[2] ?? '';
  const proposalId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  return { action: m[1] as CallbackAction, proposalId, hash8: m[3] ?? '' };
}

// Memory cards (M2, §5.7): `v2:<c|d>:<recap hex>:<h8>` (Confirm all / Discard) and `v3:<y|x>:<claim hex>:<h8>`
// (Confirm / Reject one claim). Same shape and size as the action cards' data, bound to the memory card's hash.
export type MemoryCallbackAction = 'c' | 'd' | 'y' | 'x';
export interface ParsedMemoryCallback {
  target: 'recap' | 'claim';
  action: MemoryCallbackAction;
  id: string;
  hash8: string;
}
const MEMORY_CALLBACK_RE = /^v([23]):([cdyx]):([0-9a-f]{32}):([0-9a-f]{8})$/;

export function memoryCallbackData(action: MemoryCallbackAction, id: string, renderedHash: string): string {
  const v = action === 'c' || action === 'd' ? 2 : 3;
  const data = `v${v}:${action}:${id.replaceAll('-', '').toLowerCase()}:${renderedHash.slice(0, 8).toLowerCase()}`;
  if (!MEMORY_CALLBACK_RE.test(data)) throw new Error('bad id or rendered hash for memory callback data');
  return data;
}

export function parseMemoryCallbackData(data: string | undefined): ParsedMemoryCallback | null {
  const m = MEMORY_CALLBACK_RE.exec(data ?? '');
  if (!m) return null;
  const target = m[1] === '2' ? 'recap' : 'claim';
  const action = m[2] as MemoryCallbackAction;
  if ((target === 'recap') !== (action === 'c' || action === 'd')) return null;
  const hex = m[3] ?? '';
  return { target, action, id: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
    hash8: m[4] ?? '' };
}

/** A memory card's messages: the card's own buttons, or (after a tap) the outcome line and none. */
export function renderMemoryCard(card: { text: string; renderedHash: string }, target: 'recap' | 'claim', id: string,
  opts: { outcome?: string; label?: string | null } = {}): TelegramOutgoing[] {
  const buttons = target === 'recap'
    ? [{ text: 'Confirm all', callback_data: memoryCallbackData('c', id, card.renderedHash) },
      { text: 'Discard', callback_data: memoryCallbackData('d', id, card.renderedHash) }]
    : [{ text: 'Confirm', callback_data: memoryCallbackData('y', id, card.renderedHash) },
      { text: 'Reject', callback_data: memoryCallbackData('x', id, card.renderedHash) }];
  const parts = renderTelegramCard(card, '00000000-0000-0000-0000-000000000000', { ...(opts.label ? { label: opts.label } : {}),
    ...(opts.outcome ? { outcome: opts.outcome } : {}) });
  const last = parts.at(-1);
  if (last && !opts.outcome) last.reply_markup = { inline_keyboard: [buttons] };
  return parts;
}

// ─────────────────────────────── card ───────────────────────────────

export interface TelegramOutgoing {
  text: string;
  reply_markup?: { inline_keyboard: TgButton[][] };
}

export interface RenderCardOptions {
  /** After a decision: the outcome line, and no buttons. */
  outcome?: string | null;
  /**
   * A display line above the card (first part only), e.g. the synthetic-world label. Like the `(k/n)` header it is
   * not part of the gate's text, so `rendered_hash` is unchanged (D-133).
   */
  label?: string | null;
  /** Test hook: the per-part body size. */
  chunkChars?: number;
  /** The notification row the card was delivered as: adds the one-tap feedback row (§11.3) under the buttons. */
  feedbackFor?: string | null;
  /** The web cockpit's page for this card (`<SBRAIN_COCKPIT_URL>/card/<id>`, built by code): an "Open" row (D-205). */
  openUrl?: string | null;
}

/** Splits [0, text.length) into ranges of at most `max` units, preferring line boundaries. */
function chunkRanges(text: string, max: number): [number, number][] {
  const out: [number, number][] = [];
  let start = 0;
  while (text.length - start > max) {
    let end = text.lastIndexOf('\n', start + max);
    if (end <= start) {
      end = start + max;
      // never split a surrogate pair
      const c = text.charCodeAt(end - 1);
      if (c >= 0xd800 && c <= 0xdbff) end--;
      out.push([start, end]);
      start = end;
    } else {
      out.push([start, end]);
      start = end + 1; // drop the newline at the cut
    }
  }
  out.push([start, text.length]);
  return out;
}

/**
 * The Telegram messages for a gate card: one or more parts, buttons (or the outcome line) on the last one.
 * `card` is `gate.getCard()`'s result; `proposalId` its proposal.
 */
export function renderTelegramCard(card: { text: string; renderedHash: string }, proposalId: string,
  opts: RenderCardOptions = {}): TelegramOutgoing[] {
  const ranges = chunkRanges(card.text, opts.chunkChars ?? CHUNK_BODY);
  const n = ranges.length;
  const label = opts.label ? `${opts.label}\n\n` : '';
  return ranges.map(([s, e], i): TelegramOutgoing => {
    const header = (i === 0 ? label : '') + (n > 1 ? `(${i + 1}/${n})\n` : '');
    const msg: TelegramOutgoing = { text: header + card.text.slice(s, e) };
    if (i === n - 1) {
      if (opts.outcome) {
        msg.text += `\n\n${opts.outcome}`;
        msg.reply_markup = { inline_keyboard: [] };
      } else {
        msg.reply_markup = {
          inline_keyboard: [[
            { text: 'Approve', callback_data: callbackData('a', proposalId, card.renderedHash) },
            { text: 'Reject', callback_data: callbackData('r', proposalId, card.renderedHash) },
            { text: 'Not needed', callback_data: callbackData('n', proposalId, card.renderedHash) },
          ], ...(opts.feedbackFor ? [feedbackRow(opts.feedbackFor, false)] : []),
          ...(opts.openUrl ? [[{ text: 'Open', url: opts.openUrl }]] : [])],
        };
      }
    }
    return msg;
  });
}

// ─────────────────────────────── feedback (INTERFACE.md §11.3) ───────────────────────────────
// One tap on every card: 👍 / 👎, Not needed, should have been: later · not at all · sooner. It only records the
// owner's view of the notification (`notification_feedback`); it never decides anything. `v4:<f>:<notification hex>`.

export type FeedbackAction = 'u' | 'd' | 'n' | 'l' | 'z' | 's';
export const FEEDBACK_VERDICT: Readonly<Record<FeedbackAction, 'up' | 'down' | 'not_needed' | 'later' | 'not_at_all' | 'sooner'>> = {
  u: 'up', d: 'down', n: 'not_needed', l: 'later', z: 'not_at_all', s: 'sooner',
};
const FEEDBACK_RE = /^v4:([udnlzs]):([0-9a-f]{32})$/;

export function feedbackCallbackData(action: FeedbackAction, notificationId: string): string {
  const data = `v4:${action}:${notificationId.replaceAll('-', '').toLowerCase()}`;
  if (!FEEDBACK_RE.test(data)) throw new Error('bad notification id for feedback data');
  return data;
}

export function parseFeedbackData(data: string | undefined): { action: FeedbackAction; notificationId: string } | null {
  const m = FEEDBACK_RE.exec(data ?? '');
  if (!m) return null;
  const h = m[2] ?? '';
  return { action: m[1] as FeedbackAction, notificationId: `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` };
}

/** The feedback buttons. A proposal card already has its own Not needed (which also rejects the card). */
export function feedbackRow(notificationId: string, withNotNeeded: boolean): TgButton[] {
  const b = (text: string, a: FeedbackAction): TgButton => ({ text, callback_data: feedbackCallbackData(a, notificationId) });
  return [b('👍', 'u'), b('👎', 'd'), ...(withNotNeeded ? [b('Not needed', 'n')] : []), b('Later', 'l'), b('Not at all', 'z'),
    b('Sooner', 's')];
}

/** A plain notification written by code (an alert, a late consult reply, a stack header, a collapse line). */
export function renderPlainNotification(body: { what?: unknown; why?: unknown; recommend?: unknown; text?: unknown }, opts: {
  label?: string | null; badges?: readonly string[]; feedbackFor?: string | null; prefix?: string | null } = {}): TelegramOutgoing {
  const lines = [opts.label ?? null, opts.prefix ?? null, typeof body.what === 'string' ? body.what : null,
    typeof body.why === 'string' ? body.why : null, typeof body.recommend === 'string' ? `→ ${body.recommend}` : null,
    typeof body.text === 'string' ? `\n${body.text}` : null,
    opts.badges && opts.badges.length > 0 ? opts.badges.map((b) => `[${b}]`).join(' ') : null].filter((l): l is string => l !== null && l !== '');
  const msg = plainMessage(lines.join('\n'));
  if (opts.feedbackFor) msg.reply_markup = { inline_keyboard: [feedbackRow(opts.feedbackFor, true)] };
  return msg;
}

/** An agent's reply in Telegram (D-279): as many messages as it takes, cut at line boundaries, nothing dropped. */
export function textParts(text: string): TelegramOutgoing[] {
  const t = text.trim() === '' ? '(empty reply)' : text;
  return chunkRanges(t, TELEGRAM_TEXT_LIMIT).map(([a, z]) => ({ text: t.slice(a, z) })).filter((m) => m.text.trim() !== '');
}

/** A plain text reply (commands, status), cut at Telegram's limit. */
export function plainMessage(text: string): TelegramOutgoing {
  return { text: text.slice(0, TELEGRAM_TEXT_LIMIT) };
}
