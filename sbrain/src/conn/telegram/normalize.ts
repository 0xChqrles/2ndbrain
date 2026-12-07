// normalizeTelegram: raw_inbound payload → NormalizedTelegramEvent (ARCHITECTURE.md §7.1 normalize, §7.3; D-127).
//
// Pure and deterministic, like normalizeSlack: same row, same output; no I/O, no clock, no model. Orch calls it and
// writes `events`. It returns no origin or domain (D-65): orch derives those from the sources row and the
// provider-set fields used here (`out`, `fromId`, `mentioned`, `fwdFrom`, `media`), never from message text.
// Forwards and files are surfaced so orch can badge them `forwarded` / `attachment` and keep them untrusted (D-66).

import { sha256 } from '../../core/hash.js';
import { RawTelegram, editedAt, type TgMessage } from './raw.js';
import { mediaInfo, peerKey, telegramPermalink, type ChatKind, type MediaInfo, type Peer } from './shape.js';

export interface NormalizedTelegramEvent {
  kind: 'message' | 'edit';
  /** events.object_key: one per message, across its versions. */
  objectKey: string;
  /** events.object_version: 1 for the original, the edit time in seconds for an edit. */
  objectVersion: number;
  occurredAt: string; // ISO 8601
  direction: 'in' | 'out';
  threadKey: string;
  conversation: { key: string; type: ChatKind; title: string | null };
  /** `telegram_bot` for a user the connector saw flagged as a bot (raw `sender_bot`, D-265): orch reads it like any sender (D-321). */
  author: { kind: 'telegram_user' | 'telegram_bot' | 'telegram_chat' | 'telegram_channel'; id: string } | null;
  text: string;
  contentHash: string; // sha256 hex of the text
  /** Only supergroups and channels have message links; for other chats the card names the chat. */
  permalink: string | null;
  mentionsOwner: boolean;
  /** Set when the message was forwarded: who it came from (when Telegram says) and when it was first sent. */
  forwarded: { from: string | null; fromName: string | null; date: string } | null;
  attachments: Pick<MediaInfo, 'kind' | 'name' | 'mime' | 'size'>[];
  /** D-66 badges: forwarded content and attachments are untrusted whoever forwarded them. */
  badges: ('forwarded' | 'attachment')[];
}

/**
 * Returns null for service messages (joins, pins, title changes): nothing someone said. Throws on a payload that is
 * not a valid stored Telegram row.
 */
export function normalizeTelegram(input: unknown): NormalizedTelegramEvent | null {
  const raw = RawTelegram.parse(input);
  const m = raw.message;
  if (m._ !== 'Message') return null;

  const peer = peerKey(m.peerId);
  const conv = `telegram:${peer}`;
  const edit = editedAt(m);
  const text = m.message ?? '';
  const direction = m.out === true || (m.fromId?._ === 'PeerUser' && m.fromId.userId === raw.owner_id) ? 'out' : 'in';
  const media = mediaInfo(m);
  const fwd = m.fwdFrom ?? null;
  const badges: NormalizedTelegramEvent['badges'] = [];
  if (fwd) badges.push('forwarded');
  if (media) badges.push('attachment');

  return {
    kind: edit === null ? 'message' : 'edit',
    objectKey: `${conv}:${m.id}`,
    objectVersion: edit ?? 1,
    occurredAt: new Date((edit ?? m.date) * 1000).toISOString(),
    direction,
    threadKey: threadKey(conv, m),
    conversation: { key: conv, type: raw.chat.kind, title: raw.chat.title },
    author: botOrNot(author(m, raw.owner_id, direction), raw.sender_bot === true && direction === 'in'),
    text,
    contentHash: sha256(text).toString('hex'),
    permalink: telegramPermalink(m.peerId, m.id),
    mentionsOwner: m.mentioned === true,
    forwarded: fwd ? { from: fwd.fromId ? peerKey(fwd.fromId) : null, fromName: fwd.fromName ?? null,
      date: new Date(fwd.date * 1000).toISOString() } : null,
    attachments: media ? [{ kind: media.kind, name: media.name, mime: media.mime, size: media.size }] : [],
    badges,
  };
}

/** A chat is one thread, except a forum topic in a supergroup, which is its own. */
function threadKey(conv: string, m: TgMessage): string {
  const r = m.replyTo;
  if (r?.forumTopic === true) {
    const top = r.replyToTopId ?? r.replyToMsgId;
    if (top !== null && top !== undefined) return `${conv}:t${top}`;
  }
  return conv;
}

function author(m: TgMessage, ownerId: string, direction: 'in' | 'out'): NormalizedTelegramEvent['author'] {
  if (m.fromId) return authorOf(m.fromId);
  // Telegram omits fromId in private chats (the peer, or the owner when outgoing) and on channel posts (the channel).
  if (m.peerId._ === 'PeerUser') return { kind: 'telegram_user', id: direction === 'out' ? ownerId : m.peerId.userId };
  if (m.peerId._ === 'PeerChannel') return authorOf(m.peerId);
  return null;
}

/** A bot sender is a `telegram_bot` author (never the owner: only an incoming message's sender can be one). */
function botOrNot(a: NormalizedTelegramEvent['author'], bot: boolean): NormalizedTelegramEvent['author'] {
  return bot && a?.kind === 'telegram_user' ? { kind: 'telegram_bot', id: a.id } : a;
}

function authorOf(p: Peer): NonNullable<NormalizedTelegramEvent['author']> {
  switch (p._) {
    case 'PeerUser':
      return { kind: 'telegram_user', id: p.userId };
    case 'PeerChat':
      return { kind: 'telegram_chat', id: peerKey(p) };
    case 'PeerChannel':
      return { kind: 'telegram_channel', id: peerKey(p) };
  }
}
