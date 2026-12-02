// Telegram rendering of a gate card (ARCHITECTURE.md §11.2 rendering hygiene; SECURITY.md §9.5; D-121).
// The gate owns the card text and its rendered_hash (`getCard`); this module only makes it safe to show and adds
// the buttons. Deterministic, no parse_mode ever:
//   • every message goes out with link previews disabled;
//   • every URL, bare domain, IP address, e-mail address and @mention is defanged (`hxxps://example[.]com/…`,
//     `bob[@]example[.]com`, `[@]alice`), so Telegram builds no link or mention entity from card text; the host
//     of each URL and each bare domain is highlighted with a bold entity built here, by code;
//   • buttons are callback buttons only (never URL buttons) with `callback_data = v1:<a|r|n>:<proposal hex>:<hash8>`;
//   • a card longer than one message is split on line boundaries; the buttons go on the last part (D-134).
// The defanged text is a display transform: the owner approves the gate's card, which `rendered_hash` binds
// (D-133). Defanging only rewrites link syntax, so what the owner reads is the same content.

import type { TgButton, TgEntity } from './telegram.js';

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

// ─────────────────────────────── defang ───────────────────────────────

export interface Defanged {
  text: string;
  /** [start, end) offsets in UTF-16 code units (what Telegram's entity offsets count). */
  bold: [number, number][];
}

interface Part {
  text: string;
  bold?: boolean;
}

const SCHEME_RE = /(?<![\p{L}\p{N}+.-])(https?|ftp)\[:\]\/\//giu;
const DOMAIN_RE = /(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+\p{L}[\p{L}\p{N}-]{0,61}[\p{L}\p{N}]/giu;
/** IPv4-like runs: four or more dotted numbers (`10.0.0.1`, and run-ons such as `10.0.0.110.0.0.1`). */
const IPV4_RE = /\d+(?:\.\d+){3,}/g;
/** Any `@` followed by a name character: @mentions and e-mail addresses alike (`[@]alice`, `bob[@]corp[.]com`). */
const AT_RE = /(?<!\[)@(?=[\p{L}\p{N}_])/gu;

const dots = (s: string): string => s.replaceAll('.', '[.]').replace(/(?<!\[)@/g, '[@]');

function defangScheme(scheme: string): string {
  const l = scheme.toLowerCase();
  if (l === 'http') return 'hxxp://';
  if (l === 'https') return 'hxxps://';
  if (l === 'ftp') return 'fxp://';
  return `${dots(scheme)}[:]//`;
}

/** A token without a `scheme://` (its `@`s already defanged): IPv4 addresses and bare domains. */
function defangPlain(tok: string): Part[] {
  let s = tok;
  s = s.replace(IPV4_RE, (ip) => ip.replaceAll('.', '[.]'));
  const parts: Part[] = [];
  let last = 0;
  for (const m of s.matchAll(DOMAIN_RE)) {
    const at = m.index ?? 0;
    if (at > last) parts.push({ text: s.slice(last, at) });
    parts.push({ text: m[0].replaceAll('.', '[.]'), bold: true });
    last = at + m[0].length;
  }
  if (last < s.length) parts.push({ text: s.slice(last) });
  return parts;
}

function defangToken(raw: string): Part[] {
  // One string, three passes, so no pass can split what another one needs to see: every `://` is broken first,
  // well-known schemes are then written back in the familiar `hxxps://` form, then IPs and domains are defanged.
  let s = raw.replace(AT_RE, '[@]');
  s = s.replaceAll('://', '[:]//');
  s = s.replace(SCHEME_RE, (_m, scheme: string) => defangScheme(scheme));
  return defangPlain(s);
}

/** Defangs every link-like token in `text` (see the header). Whitespace and everything else is kept as is. */
export function defang(text: string): Defanged {
  let out = '';
  const bold: [number, number][] = [];
  let last = 0;
  for (const m of text.matchAll(/\S+/g)) {
    const at = m.index ?? 0;
    out += text.slice(last, at);
    for (const p of defangToken(m[0])) {
      if (p.bold && p.text !== '') bold.push([out.length, out.length + p.text.length]);
      out += p.text;
    }
    last = at + m[0].length;
  }
  out += text.slice(last);
  return { text: out, bold };
}

// ─────────────────────────────── card ───────────────────────────────

export interface TelegramOutgoing {
  text: string;
  entities?: TgEntity[];
  link_preview_options: { is_disabled: true };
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
  const d = defang(card.text);
  const ranges = chunkRanges(d.text, opts.chunkChars ?? CHUNK_BODY);
  const n = ranges.length;
  const label = opts.label ? `${defang(opts.label).text}\n\n` : '';
  return ranges.map(([s, e], i): TelegramOutgoing => {
    const header = (i === 0 ? label : '') + (n > 1 ? `(${i + 1}/${n})\n` : '');
    let text = header + d.text.slice(s, e);
    const entities: TgEntity[] = [];
    for (const [bs, be] of d.bold) {
      const a = Math.max(bs, s);
      const b = Math.min(be, e);
      if (a < b) entities.push({ type: 'bold', offset: header.length + a - s, length: b - a });
    }
    const msg: TelegramOutgoing = { text, link_preview_options: { is_disabled: true } };
    if (i === n - 1) {
      if (opts.outcome) {
        text += `\n\n${defang(opts.outcome).text}`;
        msg.text = text;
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
    if (entities.length > 0) msg.entities = entities;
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
export function renderPlainNotification(body: { what?: unknown; why?: unknown; recommend?: unknown }, opts: { label?: string | null;
  badges?: readonly string[]; feedbackFor?: string | null; prefix?: string | null } = {}): TelegramOutgoing {
  const lines = [opts.label ?? null, opts.prefix ?? null, typeof body.what === 'string' ? body.what : null,
    typeof body.why === 'string' ? body.why : null, typeof body.recommend === 'string' ? `→ ${body.recommend}` : null,
    opts.badges && opts.badges.length > 0 ? opts.badges.map((b) => `[${b}]`).join(' ') : null].filter((l): l is string => l !== null && l !== '');
  const msg = plainMessage(lines.join('\n'));
  if (opts.feedbackFor) msg.reply_markup = { inline_keyboard: [feedbackRow(opts.feedbackFor, true)] };
  return msg;
}

/** A plain text reply (commands, status): defanged, no entities, no preview. */
export function plainMessage(text: string): TelegramOutgoing {
  return { text: defang(text).text.slice(0, TELEGRAM_TEXT_LIMIT), link_preview_options: { is_disabled: true } };
}
