// Minimal Telegram Bot API client over fetch (no dependency; https://core.telegram.org/bots/api). The token sits in
// the request path, so neither the URL nor the token ever reaches an error message or a log line.

export interface TgUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  username?: string;
}

export interface TgChat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel';
  username?: string;
  title?: string;
  /** A supergroup with topics enabled (getChat, and the chat of a message in one). */
  is_forum?: boolean;
}

/** A forum topic (createForumTopic's result). */
export interface TgForumTopic {
  message_thread_id: number;
  name: string;
}

/** getChatMember's result, the fields the topics setup reads. */
export interface TgChatMember {
  status: 'creator' | 'administrator' | 'member' | 'restricted' | 'left' | 'kicked';
  user: TgUser;
  can_manage_topics?: boolean;
}

export interface TgEntity {
  type: string;
  offset: number;
  length: number;
}

export interface TgMessage {
  message_id: number;
  date: number;
  chat: TgChat;
  from?: TgUser;
  text?: string;
  entities?: TgEntity[];
  forward_origin?: unknown;
  reply_to_message?: TgMessage;
  quote?: unknown;
  edit_date?: number;
  /** In a forum: the topic's id (its first message's id). Set on replies outside topics too, so read it with is_topic_message. */
  message_thread_id?: number;
  /** The message was sent in a forum topic (not in General). */
  is_topic_message?: boolean;
  reply_markup?: { inline_keyboard: TgButton[][] };
}

export interface TgCallbackQuery {
  id: string;
  from: TgUser;
  /** Absent when the message is too old; `date: 0` when it is inaccessible. */
  message?: TgMessage;
  chat_instance: string;
  data?: string;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  edited_message?: TgMessage;
  callback_query?: TgCallbackQuery;
  [other: string]: unknown;
}

/** A callback button; or, only for the cockpit's own "Open" link built by code from SBRAIN_COCKPIT_URL (D-205), a URL. */
export interface TgButton {
  text: string;
  callback_data?: string;
  url?: string;
}

export class TelegramError extends Error {
  readonly method: string;
  readonly code: number;
  readonly description: string;
  readonly retryAfter: number | null;
  constructor(method: string, code: number, description: string, retryAfter: number | null) {
    super(`telegram ${method}: ${code} ${description}`);
    this.name = 'TelegramError';
    this.method = method;
    this.code = code;
    this.description = description;
    this.retryAfter = retryAfter;
  }
}

export interface CallOptions {
  signal?: AbortSignal;
  /** Default 15 s; long polls pass their own. */
  timeoutMs?: number;
}

export interface TelegramApi {
  call<T>(method: string, params: Readonly<Record<string, unknown>>, opts?: CallOptions): Promise<T>;
}

export interface BotApiOptions {
  token: string;
  /** Default https://api.telegram.org; tests point it at a local mock. */
  baseUrl?: string;
  fetch?: typeof fetch;
}

export function telegramBotApi(opts: BotApiOptions): TelegramApi {
  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(opts.token)) throw new Error('telegram bot token has an unexpected shape');
  const base = (opts.baseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '');
  const doFetch = opts.fetch ?? fetch;
  return {
    async call<T>(method: string, params: Readonly<Record<string, unknown>>, co: CallOptions = {}): Promise<T> {
      if (!/^[a-zA-Z]+$/.test(method)) throw new Error('bad method name');
      const timeout = AbortSignal.timeout(co.timeoutMs ?? 15_000);
      const signal = co.signal ? AbortSignal.any([co.signal, timeout]) : timeout;
      let res: Response;
      try {
        res = await doFetch(`${base}/bot${opts.token}/${method}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(params),
          signal,
        });
      } catch (err) {
        // fetch errors can quote the URL (and so the token): rethrow without the message.
        const name = err instanceof Error ? err.name : 'Error';
        throw new TelegramError(method, 0, name === 'TimeoutError' || name === 'AbortError' ? name : 'network error', null);
      }
      let body: { ok?: boolean; result?: unknown; error_code?: number; description?: string; parameters?: { retry_after?: number } };
      try {
        body = (await res.json()) as typeof body;
      } catch {
        throw new TelegramError(method, res.status, 'unreadable response', null);
      }
      if (body.ok !== true) {
        throw new TelegramError(method, body.error_code ?? res.status, (body.description ?? 'error').slice(0, 200),
          body.parameters?.retry_after ?? null);
      }
      return body.result as T;
    },
  };
}
