// The daily brief in Telegram (issue #28; INTERFACE.md §11.5; D-192). Orch builds the brief (src/orch/brief.ts);
// this module renders the stored text with its buttons and handles their taps.
//
//   callback data  `v5:<o|f|h|c>:<brief hex>:<n>:<rendered_hash first 8 hex>`: ok / fix / handle on item n, or
//                  Confirm (n = 0) on the listed bulk-confirmable claims. At most 49 bytes (Telegram's limit is 64).
//   a tap          must come from the owner in the private chat (cockpit.ts) and from the message the brief was
//                  delivered as; the hash must match the stored brief; then orch's briefTap decides it once.
//   after a tap    the brief is edited: an outcome line per decided item, and the buttons that are left.
//   wording        French like the brief (D-358): buttons `✓ n`, `✗ n`, `Je m'en occupe n`, `Tout confirmer (k)`; the
//                  callback data does not change.

import type { Db, Sql } from '../core/db.js';
import type { GateDeps } from '../gate/gateway.js';
import { briefTap, getBrief, type BriefAction, type StoredBrief } from '../orch/brief.js';
import { plainMessage, type TelegramOutgoing } from './render.js';
import type { TgButton, TgMessage } from './telegram.js';

const ACTIONS: Readonly<Record<string, BriefAction>> = { o: 'ok', f: 'fix', h: 'handle', c: 'confirm' };
const CODES: Readonly<Record<BriefAction, string>> = { ok: 'o', fix: 'f', handle: 'h', confirm: 'c' };
const BRIEF_CALLBACK_RE = /^v5:([ofhc]):([0-9a-f]{32}):(\d{1,2}):([0-9a-f]{8})$/;

export interface ParsedBriefCallback {
  action: BriefAction;
  briefId: string;
  n: number;
  hash8: string;
}

export function briefCallbackData(action: BriefAction, briefId: string, n: number, renderedHash: string): string {
  const data = `v5:${CODES[action]}:${briefId.replaceAll('-', '').toLowerCase()}:${n}:${renderedHash.slice(0, 8).toLowerCase()}`;
  if (!BRIEF_CALLBACK_RE.test(data)) throw new Error('bad brief id, item or hash for callback data');
  return data;
}

export function parseBriefCallback(data: string | undefined): ParsedBriefCallback | null {
  const m = BRIEF_CALLBACK_RE.exec(data ?? '');
  if (!m) return null;
  const h = m[2] ?? '';
  const n = Number(m[3]);
  const action = ACTIONS[m[1] ?? ''] as BriefAction;
  if ((action === 'confirm') !== (n === 0)) return null;
  return { action, briefId: `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`, n,
    hash8: m[4] ?? '' };
}

/** Shown above a brief that lists synthetic-world items (the cards' label in cockpit.ts, in French like the brief). */
const SYNTHETIC_BRIEF_LABEL = "[monde synthétique] démo sbrain : personnes et messages inventés, rien de réel n'est envoyé.";

const OUTCOME: Readonly<Record<string, string>> = { confirmed: 'confirmé', rejected: 'abandonné', handled: 'pris en charge',
  skipped: 'laissé pour son propre bouton' };

/**
 * The brief's message: its stored text, the outcomes so far, and the buttons still open. One message: the stored text
 * is at most BRIEF_TEXT_MAX (orch/brief.ts), which leaves room under TELEGRAM_TEXT_LIMIT for the label and the footer.
 */
export function renderBriefMessage(b: StoredBrief): TelegramOutgoing {
  const done = b.items.filter((i) => i.outcome !== null);
  const outcomes = done.length === 0 ? '' : `\n\nFait : ${done.map((i) => `${i.n} ${OUTCOME[i.outcome ?? ''] ?? i.outcome}`).join(' · ')}`;
  const msg = plainMessage(`${b.synthetic ? `${SYNTHETIC_BRIEF_LABEL}\n\n` : ''}${b.text}${outcomes}`);
  const rows: TgButton[][] = [];
  for (const i of b.items) {
    if (i.outcome !== null) continue;
    if (i.kind === 'new_commitment') {
      rows.push([{ text: `✓ ${i.n}`, callback_data: briefCallbackData('ok', b.id, i.n, b.renderedHash) },
        { text: `✗ ${i.n}`, callback_data: briefCallbackData('fix', b.id, i.n, b.renderedHash) }]);
    }
  }
  // One row per ask: three French labels in one row would be cut on a phone.
  for (const i of b.items.filter((x) => x.kind === 'ask' && x.outcome === null)) {
    rows.push([{ text: `Je m'en occupe ${i.n}`, callback_data: briefCallbackData('handle', b.id, i.n, b.renderedHash) }]);
  }
  const confirmable = b.items.filter((i) => i.kind === 'confirmable' && i.outcome === null).length;
  if (confirmable > 0) rows.push([{ text: `Tout confirmer (${confirmable})`, callback_data: briefCallbackData('confirm', b.id, 0, b.renderedHash) }]);
  msg.reply_markup = { inline_keyboard: rows };
  return msg;
}

/** The brief of a `brief` notification row (dedup_key `brief:<id>`). */
async function briefOfNotification(sql: Db, notificationId: string): Promise<StoredBrief | null> {
  const [n] = await sql<{ brief_id: string | null }[]>`
    SELECT substring(dedup_key FROM '^brief:(.*)$') AS brief_id FROM notifications WHERE id = ${notificationId} AND kind = 'brief'`;
  return n?.brief_id ? getBrief(sql, n.brief_id) : null;
}

/** The cockpit's renderer for kind `brief` (DeliverDeps.renderers). */
export async function renderBriefNotification(tx: Db, notificationId: string): Promise<TelegramOutgoing[] | null> {
  const b = await briefOfNotification(tx, notificationId);
  return b ? [renderBriefMessage(b)] : null;
}

export interface BriefTapOutcome {
  answer: string;
  alert: boolean;
  /** The brief's message re-rendered after a decided tap (null: leave it). */
  edit: TelegramOutgoing | null;
}

/** A tap on a brief button, already checked to come from the owner in the private chat. */
export async function onBriefTap(deps: { sql: Sql; gate: GateDeps; now?: () => Date }, msg: TgMessage, cb: ParsedBriefCallback)
  : Promise<BriefTapOutcome> {
  const [n] = await deps.sql<{ telegram_msg_id: string | null }[]>`
    SELECT telegram_msg_id FROM notifications WHERE kind = 'brief' AND dedup_key = ${`brief:${cb.briefId}`} AND delivered_at IS NOT NULL`;
  if (n?.telegram_msg_id !== String(msg.message_id)) return { answer: 'Unknown brief. Nothing changed.', alert: false, edit: null };
  const r = await briefTap({ sql: deps.sql, gate: deps.gate, now: deps.now ?? (() => new Date()) },
    { briefId: cb.briefId, n: cb.n, action: cb.action, hash8: cb.hash8, channel: 'telegram' });
  if (!r.ok) return { answer: r.message, alert: r.reason === 'stale_brief', edit: null };
  const b = await getBrief(deps.sql, cb.briefId);
  return { answer: r.message, alert: false, edit: b ? renderBriefMessage(b) : null };
}
