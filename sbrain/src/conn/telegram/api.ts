// The few Telegram calls the account connector makes, behind an interface (D-127, D-269; issue #54), like SlackWebApi.
// mtproto.ts implements it over mtcute; tests implement it with fixtures. No mtcute import here.

import type { AttachmentRef } from '../attachments.js';
import type { Json, TgChat } from './shape.js';

/** One message as received: its chat, the TL message as JSON (shape.ts tlToJson, v1 shape), and its file if any. */
export interface TgItem {
  chat: TgChat;
  message: Json;
  attachments: AttachmentRef[];
  /** The sender's User entity has `bot` set (D-265): stored as `sender_bot`, normalized to author kind telegram_bot. */
  senderBot?: true;
  /** The sender's display name from its User entity (D-284): stored as `sender_name`, it names a first-seen person. */
  senderName?: string;
  senderPhone?: string;
}

/** The common update box state (private chats and basic groups): `updates.getDifference` resumes from it. */
export interface TgState {
  pts: number;
  qts: number;
  date: number;
}

export interface TgDialog {
  chat: TgChat;
  /** The id of the newest message in the chat. */
  topMessage: number;
}

export interface TelegramLiveHandlers {
  /** Messages that arrived with their content (new or edited). */
  items(items: TgItem[]): void;
  /** Telegram reported a gap (updatesTooLong, updateChannelTooLong): sweep. */
  gap(): void;
  /** The client reconnected: sweep what was missed while disconnected. */
  connected(): void;
}

export interface TelegramApi {
  /** The owner's user id (`users.getUsers` of self). */
  me(): Promise<string>;
  getState(): Promise<TgState>;
  /** One `updates.getDifference` call: the messages since `st` and the state to resume from; `final` when caught up. */
  getDifference(st: TgState): Promise<{ items: TgItem[]; state: TgState; final: boolean }>;
  /** Every chat the owner is in (`messages.getDialogs`, all pages). */
  dialogs(): Promise<TgDialog[]>;
  /** `messages.getHistory`: messages with id > minId and < offsetId (0: from the newest), newest first. */
  history(peer: string, opts: { minId: number; offsetId: number; limit: number }): Promise<TgItem[]>;
  onLive(handlers: TelegramLiveHandlers): void;
  disconnect(): Promise<void>;
}

// ─────────────────────────────── sending (plan commit 12, D-271) ───────────────────────────────

/**
 * A send that failed. `notSent`: Telegram provably did not post it (it refused the request, or the request never
 * left: the chat could not be resolved, a halt landed first); otherwise it may have (a timeout, a dropped
 * connection, an internal error, `RANDOM_ID_DUPLICATE`, an answer without the message). `code` is Telegram's error
 * text or ours, never message content.
 */
export class TelegramSendError extends Error {
  override name = 'TelegramSendError';
  readonly code: string;
  readonly notSent: boolean;
  constructor(code: string, notSent: boolean, options?: ErrorOptions) {
    super(`telegram send: ${code}`, options);
    this.code = code;
    this.notSent = notSent;
  }
}

/** The posted message: its id in the chat and Telegram's date (unix seconds). */
export interface TgSent {
  id: number;
  date: number;
}

/** One of the owner's own messages, as reconcile compares it. */
export interface TgOwnMessage {
  id: number;
  date: number;
  text: string;
  /** The forum topic it is in (its top message id), or null. */
  topicId: number | null;
}

export interface TgSendOptions {
  /** messages.sendMessage `random_id` (a signed 64-bit value derived from the idem key, never random). */
  randomId: bigint;
  replyTo: number | null;
  /** A forum topic's top message id (`top_msg_id`), or null. */
  topicId: number | null;
  /** Asked right before the request goes out, after the chat is resolved: true → not sent (a halt, D-268). */
  beforeSend?: () => Promise<boolean>;
}

/** The owner account's sending surface, used by the gate's executor (gate/telegram.ts); mtproto.ts implements it. */
export interface TelegramSendApi {
  /** One messages.sendMessage as the owner, never retried (no flood-wait sleep, no internal-error retry). */
  sendText(peer: string, text: string, opts: TgSendOptions): Promise<TgSent>;
  /**
   * The owner's own messages in the chat dated `sinceUnix` or later, newest first (messages.getHistory, up to
   * `maxPages` pages of 100). `complete` is false when the window holds more than that (no verdict from it).
   */
  ownMessagesSince(peer: string, sinceUnix: number, maxPages: number): Promise<{ messages: TgOwnMessage[]; complete: boolean }>;
}
