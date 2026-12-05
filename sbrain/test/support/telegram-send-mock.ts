// A scripted Telegram account for the send executor's tests (D-271): an in-memory set of chats that implements the
// gate's TelegramSendApi (messages.sendMessage, deduplicated by random_id as Telegram does, and the history read
// reconcile makes), with failure modes that model the ambiguous ends of a send. Synthetic ids only; Telegram is
// never called.

import { TelegramSendError, type TelegramSendApi, type TgOwnMessage, type TgSendOptions, type TgSent } from '../../src/conn/telegram/api.js';
import type { RawTelegram } from '../../src/conn/telegram/raw.js';
import type { ChatKind } from '../../src/conn/telegram/shape.js';

export const TG_OWNER = '5000000001';

export interface FakeTgMessage {
  peer: string;
  id: number;
  date: number;
  text: string;
  out: boolean;
  topicId: number | null;
  replyTo: number | null;
  /** The random_id it was sent with (a stored Telegram message does not carry it: reads never return it). */
  randomId: bigint | null;
}

/**
 * How the next send ends: `ok`; `sent_then_error` (Telegram posted, then the answer was lost: a timeout or a dropped
 * connection); `error_before_send` (the same ambiguous error, nothing posted); `refused` (a 4xx: not sent);
 * `random_id_duplicate` (Telegram's 500 for a random_id already in progress: maybe sent).
 */
export type TgSendMode = 'ok' | 'sent_then_error' | 'error_before_send' | 'refused' | 'random_id_duplicate';

export class FakeTelegramSend implements TelegramSendApi {
  messages: FakeTgMessage[] = [];
  mode: TgSendMode = 'ok';
  /** Reads fail (Telegram down for the lookup too). */
  readsFail = false;
  /** Chats the account can't resolve (never seen, no access hash). */
  unknownPeers = new Set<string>();
  /** Telegram's random_id dedup; off, every request that posts makes a new message (a resend would show twice). */
  dedup = true;
  /** Messages per history page. */
  pageSize = 100;
  /** Sends that posted a message (a random_id Telegram deduplicated posts nothing new). */
  posts = 0;
  /** sendText calls that reached the request (after the chat resolved and beforeSend said go). */
  requests = 0;
  /** A send waits for this before it reaches Telegram (a send still in flight). */
  hold: Promise<void> | null = null;
  #clock = Math.floor(Date.now() / 1000);
  /** Message ids are unique across every fake in the process, as a real chat's are across time (an execution's ref
   * from an earlier test must never name a later test's message). */
  static #lastId = 100;

  nextId(_peer: string): number {
    return ++FakeTelegramSend.#lastId;
  }

  /** A message someone (by default the owner, by hand) posts in the chat, as Telegram would list it. */
  add(m: Partial<FakeTgMessage> & { peer: string; text: string }): FakeTgMessage {
    const msg: FakeTgMessage = { id: this.nextId(m.peer), date: this.#clock, out: true, topicId: null, replyTo: null, randomId: null, ...m };
    this.messages.push(msg);
    return msg;
  }

  async sendText(peer: string, text: string, opts: TgSendOptions): Promise<TgSent> {
    if (this.unknownPeers.has(peer)) throw new TelegramSendError('peer_not_found', true);
    if (await opts.beforeSend?.()) throw new TelegramSendError('halted', true);
    this.requests++;
    if (this.hold) await this.hold;
    if (this.mode === 'refused') throw new TelegramSendError('CHAT_WRITE_FORBIDDEN', true);
    if (this.mode === 'error_before_send') throw new TelegramSendError('TIMEOUT', false); // mtcute's 400 TIMEOUT, D-272
    if (this.mode === 'random_id_duplicate') throw new TelegramSendError('RANDOM_ID_DUPLICATE', false);
    // Telegram deduplicates by random_id: the same call again returns the message it already made.
    let msg = this.dedup ? this.messages.find((m) => m.peer === peer && m.randomId === opts.randomId) : undefined;
    if (!msg) {
      msg = this.add({ peer, text: text.trim(), topicId: opts.topicId, replyTo: opts.replyTo, randomId: opts.randomId });
      this.posts++;
    }
    if (this.mode === 'sent_then_error') throw new TelegramSendError('TIMEOUT', false);
    return { id: msg.id, date: msg.date };
  }

  async ownMessagesSince(peer: string, sinceUnix: number, maxPages: number) {
    if (this.readsFail) throw new Error('telegram unreachable');
    if (this.unknownPeers.has(peer)) throw new Error('peer not found');
    const all = this.messages.filter((m) => m.peer === peer).sort((a, b) => b.id - a.id);
    const out: TgOwnMessage[] = [];
    for (let page = 0; page < maxPages; page++) {
      const slice = all.slice(page * this.pageSize, (page + 1) * this.pageSize);
      let past = false;
      for (const m of slice) {
        if (m.date < sinceUnix) past = true;
        else if (m.out) out.push({ id: m.id, date: m.date, text: m.text, topicId: m.topicId });
      }
      if (past || slice.length < this.pageSize) return { messages: out, complete: true };
    }
    return { messages: out, complete: false };
  }

  /** The raw_inbound payload the connector stores for one of these messages (RawTelegram v1). */
  echo(m: FakeTgMessage, kind: ChatKind = 'user', title: string | null = null): RawTelegram {
    const peerId = m.peer.startsWith('-100') ? { _: 'PeerChannel' as const, channelId: m.peer.slice(4) }
      : m.peer.startsWith('-') ? { _: 'PeerChat' as const, chatId: m.peer.slice(1) } : { _: 'PeerUser' as const, userId: m.peer };
    const replyTo = m.topicId !== null
      ? { _: 'MessageReplyHeader', forumTopic: true, replyToMsgId: m.replyTo ?? m.topicId, ...(m.replyTo !== null ? { replyToTopId: m.topicId } : {}) }
      : m.replyTo !== null ? { _: 'MessageReplyHeader', replyToMsgId: m.replyTo } : null;
    return {
      v: 1, via: 'live', owner_id: TG_OWNER, chat: { peer: m.peer, kind, title },
      message: { _: 'Message', id: m.id, peerId, date: m.date, out: m.out, message: m.text, ...(replyTo ? { replyTo } : {}) },
    } as RawTelegram;
  }
}
