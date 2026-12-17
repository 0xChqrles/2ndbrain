// What the Telegram connector stores in raw_inbound.payload, and its dedup key (D-127, issue #54).
//
// The payload is the TL message as received (shape.ts `tlToJson`: gramjs-style class names, unchanged by the move to
// mtcute, D-269), wrapped with the facts the connector learned from authenticated calls: the owner's user id
// (`users.getUsers(self)`) and the chat (its kind and title, from the entity Telegram sent with the message). That
// makes `normalizeTelegram(raw)` a pure function of the row alone.

import { z } from 'zod';
import { Peer, peerKey, TgChat } from './shape.js';

const Int = z.number().int();

/** The fields of a Message / MessageService the connector and the normalizer read; the rest is kept as is. */
export const TgMessage = z.looseObject({
  _: z.enum(['Message', 'MessageService']),
  id: Int.positive(),
  peerId: Peer,
  date: Int.nonnegative(),
  fromId: Peer.nullish(),
  out: z.boolean().nullish(),
  mentioned: z.boolean().nullish(),
  message: z.string().nullish(),
  editDate: Int.nonnegative().nullish(),
  editHide: z.boolean().nullish(),
  fwdFrom: z.looseObject({ fromId: Peer.nullish(), fromName: z.string().nullish(), date: Int.nonnegative(),
    channelPost: Int.nullish() }).nullish(),
  replyTo: z.looseObject({ forumTopic: z.boolean().nullish(), replyToMsgId: Int.nullish(), replyToTopId: Int.nullish() }).nullish(),
  media: z.looseObject({ _: z.string() }).nullish(),
});
export type TgMessage = z.infer<typeof TgMessage>;

export const RawTelegram = z.strictObject({
  v: z.literal(1),
  via: z.enum(['live', 'difference', 'history']),
  owner_id: z.string().regex(/^\d+$/),
  chat: TgChat,
  message: TgMessage,
  /**
   * Set (only ever `true`) when the sender is a bot: the `bot` flag of its User entity, which the connector saw
   * with the message (D-265). Absent on rows stored before it, and when Telegram sent no entity for the sender.
   */
  sender_bot: z.literal(true).optional(),
  /** The sender's display name from its User entity (D-284 (12)); absent on older rows and when none was sent. */
  sender_phone: z.string().optional(),
  sender_name: z.string().min(1).max(200).optional(),
}).refine((r) => r.chat.peer === peerKey(r.message.peerId), { message: 'chat does not match the message peer' });
export type RawTelegram = z.infer<typeof RawTelegram>;

/** A visible edit: Telegram sets `editDate` on edits, and `editHide` on ones clients don't show (bot keyboards). */
export function editedAt(m: Pick<TgMessage, 'editDate' | 'editHide'>): number | null {
  return m.editDate !== null && m.editDate !== undefined && m.editHide !== true ? m.editDate : null;
}

/**
 * raw_inbound.external_id: per message version, not per delivery, so a message seen live and again by a sweep is
 * stored once. `<peer>:<msg id>`, an edit `<peer>:<msg id>:e<edit date>`.
 */
export function externalId(m: Pick<TgMessage, 'peerId' | 'id' | 'editDate' | 'editHide'>): string {
  const base = `${peerKey(m.peerId)}:${m.id}`;
  const e = editedAt(m);
  return e === null ? base : `${base}:e${e}`;
}
