// gramjs objects → the JSON the Telegram connector stores, and the few reads both the connector and the normalizer
// need from it (D-127, issue #54). Pure; no gramjs import: it works on anything shaped like a gramjs TL object
// (`className` plus fields), so the tests feed it hand-written objects and recorded-shape JSON.
//
// The stored JSON is gramjs's object as received, with `_` = the TL class name, 64-bit ids as decimal strings, and
// raw bytes (file references, thumbnails) and gramjs's own `_`-prefixed helper fields left out.

import { z } from 'zod';

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

const TL_META = new Set(['CONSTRUCTOR_ID', 'SUBCLASS_OF_ID', 'className', 'classType', 'originalArgs']);

/** A gramjs TL object (or anything nested in one) as plain JSON. */
export function tlToJson(v: unknown, depth = 0): Json | undefined {
  if (depth > 16) return undefined;
  if (v === null) return null;
  switch (typeof v) {
    case 'string':
    case 'boolean':
      return v;
    case 'number':
      return Number.isFinite(v) ? v : undefined;
    case 'bigint':
      return v.toString();
    case 'object':
      break;
    default:
      return undefined; // undefined, functions, symbols
  }
  if (v instanceof Uint8Array) return undefined; // file references, stripped thumbnails, …
  if (Array.isArray(v)) return v.map((x) => tlToJson(x, depth + 1) ?? null);
  const o = v as Record<string, unknown>;
  if (isBigInteger(o)) return String(o);
  const out: Record<string, Json> = {};
  if (typeof o['className'] === 'string') out['_'] = o['className'];
  for (const [k, x] of Object.entries(o)) {
    if (k.startsWith('_') || TL_META.has(k)) continue;
    const j = tlToJson(x, depth + 1);
    if (j !== undefined) out[k] = j;
  }
  return out;
}

/** big-integer (gramjs's `long`): an object with `isZero`/`toJSON` and a decimal `toString`. */
function isBigInteger(o: Record<string, unknown>): boolean {
  return typeof o['isZero'] === 'function' && typeof o['toJSON'] === 'function' && typeof o['className'] !== 'string';
}

const Id = z.union([z.string().regex(/^\d+$/), z.number().int().nonnegative()]).transform(String);

export const Peer = z.discriminatedUnion('_', [
  z.looseObject({ _: z.literal('PeerUser'), userId: Id }),
  z.looseObject({ _: z.literal('PeerChat'), chatId: Id }),
  z.looseObject({ _: z.literal('PeerChannel'), channelId: Id }),
]);
export type Peer = z.infer<typeof Peer>;

/**
 * The chat key used in external ids, cursors and thread keys: Telegram's "marked" id (Bot API style), the user id
 * for a private chat, `-<id>` for a basic group, `-100<id>` for a supergroup or channel.
 */
export function peerKey(p: Peer): string {
  switch (p._) {
    case 'PeerUser':
      return p.userId;
    case 'PeerChat':
      return `-${p.chatId}`;
    case 'PeerChannel':
      return `-100${p.channelId}`;
  }
}

export const ChatKind = z.enum(['user', 'group', 'supergroup', 'channel']);
export type ChatKind = z.infer<typeof ChatKind>;

export const TgChat = z.strictObject({
  peer: z.string().regex(/^-?\d+$/),
  kind: ChatKind,
  title: z.string().nullable(),
});
export type TgChat = z.infer<typeof TgChat>;

/** A chat from its gramjs entity (User, Chat, Channel, or their Forbidden forms); null for anything else. */
export function chatOf(entity: unknown): TgChat | null {
  const e = (tlToJson(entity) ?? null) as Record<string, Json> | null;
  if (e === null || typeof e !== 'object' || Array.isArray(e)) return null;
  const id = Id.safeParse(e['id']);
  if (!id.success) return null;
  const str = (k: string): string | null => (typeof e[k] === 'string' && e[k] !== '' ? (e[k] as string) : null);
  switch (e['_']) {
    case 'User':
    case 'UserEmpty': {
      const name = [str('firstName'), str('lastName')].filter((x) => x !== null).join(' ');
      return { peer: id.data, kind: 'user', title: name !== '' ? name : str('username') };
    }
    case 'Chat':
    case 'ChatForbidden':
      return { peer: `-${id.data}`, kind: 'group', title: str('title') };
    case 'Channel':
    case 'ChannelForbidden':
      return { peer: `-100${id.data}`, kind: e['megagroup'] === true ? 'supergroup' : 'channel', title: str('title') };
    default:
      return null;
  }
}

export interface MediaInfo {
  kind: 'photo' | 'document';
  /** The provider's file id: `photo:<id>` or `doc:<id>`. */
  fileKey: string;
  name: string | null;
  mime: string | null;
  size: number | null;
}

/**
 * The file a stored message carries, if any: a photo or a document (files, voice notes, videos, stickers). Web page
 * previews, locations, polls, contacts and the like are not files.
 */
export function mediaInfo(message: unknown): MediaInfo | null {
  const media = (message as { media?: Record<string, unknown> } | null)?.media;
  if (!media || typeof media !== 'object') return null;
  if (media['_'] === 'MessageMediaPhoto') {
    const photo = media['photo'] as Record<string, unknown> | undefined;
    if (photo?.['_'] !== 'Photo') return null;
    const sizes = Array.isArray(photo['sizes']) ? (photo['sizes'] as Record<string, unknown>[]) : [];
    const bytes = sizes.flatMap((s) => (s['_'] === 'PhotoSize' && typeof s['size'] === 'number' ? [s['size']]
      : s['_'] === 'PhotoSizeProgressive' && Array.isArray(s['sizes']) ? (s['sizes'] as unknown[]).filter((n): n is number => typeof n === 'number') : []));
    const id = String(photo['id']);
    return { kind: 'photo', fileKey: `photo:${id}`, name: `photo-${id}.jpg`, mime: 'image/jpeg',
      size: bytes.length > 0 ? Math.max(...bytes) : null };
  }
  if (media['_'] === 'MessageMediaDocument') {
    const doc = media['document'] as Record<string, unknown> | undefined;
    if (doc?.['_'] !== 'Document') return null;
    const attrs = Array.isArray(doc['attributes']) ? (doc['attributes'] as Record<string, unknown>[]) : [];
    const fileName = attrs.find((a) => a['_'] === 'DocumentAttributeFilename')?.['fileName'];
    const size = Number(doc['size']);
    return { kind: 'document', fileKey: `doc:${String(doc['id'])}`, name: typeof fileName === 'string' ? fileName : null,
      mime: typeof doc['mimeType'] === 'string' ? doc['mimeType'] : null, size: Number.isSafeInteger(size) ? size : null };
  }
  return null;
}

/** `https://t.me/c/<channel id>/<msg id>` for a supergroup or channel message; private chats and groups have none. */
export function telegramPermalink(peer: Peer, msgId: number): string | null {
  return peer._ === 'PeerChannel' ? `https://t.me/c/${peer.channelId}/${msgId}` : null;
}
