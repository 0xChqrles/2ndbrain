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
  /** Telegram sent an update without the message (a short form) or reported a gap: sweep. */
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
