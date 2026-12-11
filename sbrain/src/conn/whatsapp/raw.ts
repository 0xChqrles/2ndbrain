// What the WhatsApp connector stores in raw_inbound.payload, and its dedup key (D-368, D-369).
//
// The payload is the sidecar's `msg` record (sbrain/sidecars/whatsapp/convert.go `Record`) without its `t` field:
// whatsmeow's message reduced to what sbrain reads, with the names the sidecar resolved from WhatsApp's own store (the
// owner's address book, push names, group subjects) and the owner's number. That makes `normalizeWhatsApp(raw)` a
// pure function of the row alone, like the Telegram normalizer.

import { z } from 'zod';

/** A WhatsApp JID without a device part: `<number>@s.whatsapp.net`, `<lid>@lid`, `<id>@g.us`, `<id>@broadcast`. */
export const Jid = z.string().regex(/^[0-9A-Za-z._-]{1,64}@(s\.whatsapp\.net|lid|g\.us|broadcast)$/);

const Name = z.string().min(1).max(500);
const Int = z.number().int();

export const RawWhatsApp = z.strictObject({
  v: z.literal(1),
  /** `live` as it arrived; `history` from the history sync the phone uploads when the device is linked. */
  via: z.enum(['live', 'history']),
  /** The owner's phone number (digits): the source's account. */
  owner: z.string().regex(/^\d{5,20}$/),
  chat: z.strictObject({ jid: Jid, kind: z.enum(['user', 'group', 'broadcast']), name: Name.optional() }),
  id: z.string().min(1).max(128),
  ts: Int.nonnegative(),
  /** The owner sent it, from any of their devices. */
  from_me: z.boolean(),
  sender: z.strictObject({ jid: Jid, name: Name.optional(), push_name: Name.optional(),
    /** 0: the account's phone; a companion (WhatsApp Web, desktop) has another number. */
    device: Int.nonnegative() }),
  kind: z.enum(['message', 'edit', 'revoke', 'reaction']),
  /** The text or caption ('' for a file without one, a revoke); a reaction's emoji. */
  text: z.string(),
  /** A file's metadata; the file itself is never downloaded. */
  media: z.strictObject({ type: z.enum(['image', 'video', 'audio', 'voice', 'document', 'sticker']), mime: z.string().optional(),
    size: Int.nonnegative().optional(), name: z.string().optional(), seconds: Int.nonnegative().optional() }).optional(),
  quoted: z.strictObject({ id: z.string().min(1), sender: z.string().optional(), text: z.string().optional() }).optional(),
  mentions: z.array(z.string()).optional(),
  /** The owner is mentioned, or the message replies to one of the owner's. */
  mentions_owner: z.literal(true).optional(),
  forwarded: z.literal(true).optional(),
  /** edit, revoke, reaction: the id of the message it applies to. */
  target: z.string().min(1).max(128).optional(),
  edit_ts: Int.nonnegative().optional(),
  view_once: z.literal(true).optional(),
}).refine((r) => r.kind === 'message' || r.target !== undefined, { message: 'an edit, revoke or reaction names its target' })
  .refine((r) => r.kind !== 'edit' || r.edit_ts !== undefined, { message: 'an edit has its time' });
export type RawWhatsApp = z.infer<typeof RawWhatsApp>;

/**
 * raw_inbound.external_id: the chat JID and the message id (D-369), per version, so a message seen live and again in a
 * history sync, or delivered twice by the server, is stored once: `<chat>:<id>`, an edit `<chat>:<target>:e<edit ts>`,
 * a revoke `<chat>:<target>:d`. A reaction is its own message (`<chat>:<id>`).
 */
export function externalId(r: Pick<RawWhatsApp, 'chat' | 'id' | 'kind' | 'target' | 'edit_ts'>): string {
  if (r.kind === 'edit') return `${r.chat.jid}:${r.target}:e${r.edit_ts}`;
  if (r.kind === 'revoke') return `${r.chat.jid}:${r.target}:d`;
  return `${r.chat.jid}:${r.id}`;
}
