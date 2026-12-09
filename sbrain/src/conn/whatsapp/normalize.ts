// normalizeWhatsApp: raw_inbound payload → NormalizedWhatsAppEvent (ARCHITECTURE.md §7.1 normalize, §7.3; D-369).
//
// Pure and deterministic, like normalizeTelegram: same row, same output; no I/O, no clock, no model. A chat is one
// thread (WhatsApp has no threads; a reply quotes a message of the chat). The owner's own messages, from the phone or
// any of their devices, are `out` (sbrain never sends on WhatsApp, D-368, so none is an own echo). Files are
// metadata only: a file without a caption reads as a bracketed line (`[voice note 0:42]`), so it is not an empty
// message; it is badged `attachment`, and a forward `forwarded`.

import { sha256 } from '../../core/hash.js';
import { RawWhatsApp } from './raw.js';

/** Same value as Slack's: a delete is the last version a message can have. */
export const WHATSAPP_DELETE_VERSION = 2_147_483_647;

export interface NormalizedWhatsAppEvent {
  kind: 'message' | 'edit' | 'delete';
  /** events.object_key: `whatsapp:<chat>:<message id>`, one per message across its versions. */
  objectKey: string;
  /** 1 for the original, the edit time in seconds for an edit, WHATSAPP_DELETE_VERSION for a revoke. */
  objectVersion: number;
  occurredAt: string;
  direction: 'in' | 'out';
  threadKey: string;
  conversation: { key: string; type: 'user' | 'group' | 'broadcast'; title: string | null };
  author: { kind: 'whatsapp_user'; id: string };
  /** The name the owner's address book gives the sender, else their push name (D-284 (12)); null for the owner. */
  authorName: string | null;
  text: string | null;
  contentHash: string;
  permalink: null;
  mentionsOwner: boolean;
  forwarded: { fromName: null; date: string } | null;
  badges: ('forwarded' | 'attachment')[];
}

/** Null for a reaction (stored raw, nothing someone said). Throws on a payload that is not a valid stored row. */
export function normalizeWhatsApp(input: unknown): NormalizedWhatsAppEvent | null {
  const raw = RawWhatsApp.parse(input);
  if (raw.kind === 'reaction') return null;
  const conv = `whatsapp:${raw.chat.jid}`;
  const target = raw.kind === 'message' ? raw.id : raw.target ?? raw.id;
  const direction = raw.from_me ? 'out' : 'in';
  const seconds = raw.kind === 'edit' ? raw.edit_ts ?? raw.ts : raw.ts;
  const occurredAt = new Date(seconds * 1000).toISOString();
  const text = raw.kind === 'revoke' ? null : textOf(raw);
  const badges: NormalizedWhatsAppEvent['badges'] = [];
  if (raw.forwarded) badges.push('forwarded');
  if (raw.media) badges.push('attachment');
  return {
    kind: raw.kind === 'revoke' ? 'delete' : raw.kind,
    objectKey: `${conv}:${target}`,
    objectVersion: raw.kind === 'edit' ? seconds : raw.kind === 'revoke' ? WHATSAPP_DELETE_VERSION : 1,
    occurredAt,
    direction,
    threadKey: conv,
    conversation: { key: conv, type: raw.chat.kind, title: raw.chat.name ?? null },
    author: { kind: 'whatsapp_user', id: raw.sender.jid },
    authorName: direction === 'in' ? raw.sender.name ?? raw.sender.push_name ?? null : null,
    text,
    contentHash: sha256(text ?? '').toString('hex'),
    permalink: null,
    mentionsOwner: raw.mentions_owner === true,
    forwarded: raw.forwarded ? { fromName: null, date: occurredAt } : null,
    badges,
  };
}

const LABEL: Record<NonNullable<RawWhatsApp['media']>['type'], string> = {
  image: 'image', video: 'video', audio: 'audio', voice: 'voice note', document: 'document', sticker: 'sticker',
};

/**
 * The text, or for a file `[<kind>[ <m:ss>][: <name>]]` followed by its caption. A sticker alone says nothing: ''
 * (the route stage stops an empty message before any model call).
 */
export function textOf(raw: Pick<RawWhatsApp, 'text' | 'media'>): string {
  if (!raw.media) return raw.text;
  const m = raw.media;
  if (m.type === 'sticker' && raw.text.trim() === '') return '';
  const len = m.seconds ? ` ${Math.floor(m.seconds / 60)}:${String(m.seconds % 60).padStart(2, '0')}` : '';
  const label = `[${LABEL[m.type]}${len}${m.name ? `: ${m.name}` : ''}]`;
  return raw.text.trim() === '' ? label : `${label} ${raw.text}`;
}
