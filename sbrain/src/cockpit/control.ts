// The paused-cases card (M3, issue #31; SECURITY.md §9.8 "Resume is hard … the owner picks what restarts"; D-198).
// After `sbrain resume --confirm`, every case the halt parked is `paused`, and one card lists them with a Restart and a
// Close button each. A restart only lets the pipeline make a new card, which still needs its own approval, so the
// buttons bind to the case and to the card message they were delivered on, not to a rendered hash.
//
//   callback_data = v5:<r|c>:<case hex>        (r = restart, c = close)

import type { Db } from '../core/db.js';
import { pausedCases } from '../orch/control.js';
import { plainMessage, type TelegramOutgoing } from './render.js';
import type { TgButton } from './telegram.js';

const CASE_CALLBACK_RE = /^v5:([rc]):([0-9a-f]{32})$/;

export function caseCallbackData(action: 'r' | 'c', caseId: string): string {
  const data = `v5:${action}:${caseId.replaceAll('-', '').toLowerCase()}`;
  if (!CASE_CALLBACK_RE.test(data)) throw new Error('bad case id for callback data');
  return data;
}

export function parseCaseCallbackData(data: string | undefined): { action: 'restart' | 'close'; caseId: string } | null {
  const m = CASE_CALLBACK_RE.exec(data ?? '');
  if (!m) return null;
  const h = m[2] ?? '';
  return { action: m[1] === 'r' ? 'restart' : 'close',
    caseId: `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` };
}

/** At most this many cases get buttons on one card; the rest are counted (and `sbrain case list` shows them). */
const MAX_LISTED = 8;

/** The card for the cases paused now (read at delivery and after each tap), or null when none is paused. */
export async function renderPausedCases(sql: Db): Promise<TelegramOutgoing | null> {
  const cases = await pausedCases(sql);
  if (cases.length === 0) return null;
  const shown = cases.slice(0, MAX_LISTED);
  const lines = [`${cases.length} case${cases.length === 1 ? '' : 's'} paused by the halt. Nothing restarts on its own:`,
    ...shown.map((c, i) => `${i + 1}. ${c.line}`),
    ...(cases.length > shown.length ? [`… and ${cases.length - shown.length} more: sbrain case list`] : []),
    'Restart continues where it stopped (a new card still needs your approval); Close drops it.'];
  const msg = plainMessage(lines.join('\n'));
  msg.reply_markup = { inline_keyboard: shown.map((c, i): TgButton[] => [
    { text: `Restart ${i + 1}`, callback_data: caseCallbackData('r', c.id) },
    { text: `Close ${i + 1}`, callback_data: caseCallbackData('c', c.id) }]) };
  return msg;
}

/** The cockpit `renderers` entry for the `paused_cases` notification kind. */
export async function pausedCasesRenderer(tx: Db): Promise<TelegramOutgoing[] | null> {
  const m = await renderPausedCases(tx);
  return m === null ? null : [m];
}
