// The review card in Telegram (D-353; INTERFACE §11.2): a draft of a message to a person, shown to the owner before it
// goes out (send mode review, gate/review.ts). No parse_mode, cut at line boundaries like every card; the buttons on its
// last message: Send, Edit, Redo, Drop. `v5:<s|e|r|d>:<draft hex>`; the draft id is the binding (its text never
// changes: a new version is a new draft and a new card).
//
// Edit and Redo take the owner's text: they tap the button, then reply to the card (Telegram's reply) with their own
// message (Edit, sent exactly as written) or with what to change (Redo).

import type { Db } from '../core/db.js';
import { cardView, draftOfCardKey, type CardView } from '../gate/review.js';
import { SYNTHETIC_LABEL } from './cockpit.js';
import { textParts, type TelegramOutgoing } from './render.js';

export type ReviewButton = 's' | 'e' | 'r' | 'd';
const CALLBACK_RE = /^v5:([serd]):([0-9a-f]{32})$/;

export function reviewCallbackData(action: ReviewButton, draftId: string): string {
  const data = `v5:${action}:${draftId.replaceAll('-', '').toLowerCase()}`;
  if (!CALLBACK_RE.test(data)) throw new Error('bad draft id for review callback data');
  return data;
}

export function parseReviewCallback(data: string | undefined): { action: ReviewButton; draftId: string } | null {
  const m = CALLBACK_RE.exec(data ?? '');
  if (!m) return null;
  const h = m[2] ?? '';
  return { action: m[1] as ReviewButton,
    draftId: `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` };
}

const REASON: Readonly<Record<string, string>> = {
  redo: 'Rewritten with your feedback; it replaces the earlier draft.',
  newer_inbound: 'A newer message arrived in the conversation: rewritten against it; it replaces the earlier draft.',
};

/** The card's text (pure): who it is for, where, what it answers, the Writer's text. */
export function reviewCardText(v: CardView): string {
  const where = v.conversation_title ? `${v.conversation_title} (${v.conversation})` : v.conversation;
  const lines = [
    `✉ Draft for ${v.recipient ?? 'someone'}, ${v.answering === null ? 'a new message' : 'a reply'} in ${where}${v.version > 1 ? ` (v${v.version})` : ''}`,
    `By ${v.agent_id}, written by the Writer.`,
    ...(v.reason ? [REASON[v.reason] ?? ''] : []),
    ...(v.answering === null ? [] : ['', `Answering ${v.answering.author ?? 'them'}:`, v.answering.text ?? '(no text)']),
    '', '———', v.text, '———', '',
    'Send it as is, Edit (tap, then reply to this card with your own text), Redo (tap, then reply with what to change) or Drop.',
  ];
  return lines.join('\n');
}

/** The card's messages: its buttons on the last one, or (after a decision) the outcome line and none. */
export function renderReviewCard(v: CardView, opts: { outcome?: string } = {}): TelegramOutgoing[] {
  const label = v.domain === 'synthetic' ? `${SYNTHETIC_LABEL}\n\n` : '';
  const parts = textParts(label + reviewCardText(v));
  const last = parts[parts.length - 1];
  if (last) {
    if (opts.outcome) last.text += `\n\n${opts.outcome}`;
    last.reply_markup = { inline_keyboard: opts.outcome ? [] : [[
      { text: 'Send', callback_data: reviewCallbackData('s', v.draft_id) },
      { text: 'Edit', callback_data: reviewCallbackData('e', v.draft_id) },
      { text: 'Redo', callback_data: reviewCallbackData('r', v.draft_id) },
      { text: 'Drop', callback_data: reviewCallbackData('d', v.draft_id) },
    ]] };
  }
  return parts;
}

/** The cockpit's renderer for kind `send` (DeliverDeps.renderers): null when the card no longer waits. */
export async function renderReviewNotification(tx: Db, notificationId: string): Promise<TelegramOutgoing[] | null> {
  const [n] = await tx<{ dedup_key: string | null }[]>`SELECT dedup_key FROM notifications WHERE id = ${notificationId}`;
  const id = draftOfCardKey(n?.dedup_key ?? null);
  const v = id === null ? null : await cardView(tx, id);
  if (!v || v.review !== 'waiting') return null;
  return renderReviewCard(v);
}

/** What the owner is told for a tap that changed nothing (gate/review.ts reasons). */
export function refusalText(reason: string): string {
  if (reason === 'halted') return 'sbrain is halted: nothing was sent. The card stays; tap again after /resume.';
  if (reason === 'newer_inbound') return 'A newer message arrived in the conversation: nothing was sent. The Writer rewrites the draft; a new card follows.';
  if (reason === 'empty') return 'Empty text: nothing changed.';
  if (reason === 'unknown') return 'Unknown card (forgotten?). Nothing changed.';
  if (reason.startsWith('state:')) {
    const s = reason.slice(6);
    return s === 'sent' || s === 'edited' ? 'Already sent. Nothing more was sent.'
      : s === 'dropped' ? 'Already dropped. Nothing was sent.'
        : s === 'superseded' ? 'This card was replaced by a newer one: use that one.'
          : s === 'redrafting' ? 'The Writer is rewriting this draft: a new card follows.'
            : 'This draft has no card. Nothing changed.';
  }
  return `Not sent (${reason}). The card stays.`;
}

/** The outcome line a decided card ends with. */
export function outcomeText(outcome: string, via: string): string {
  return outcome === 'sent' ? `✅ Sent from ${via}.` : outcome === 'edited' ? `✅ Your text was sent from ${via}.`
    : outcome === 'dropped' ? `✖ Dropped from ${via}: nothing was sent.` : outcome === 'redrafting'
      ? `↻ Redo asked from ${via}: a new card follows.` : '';
}
