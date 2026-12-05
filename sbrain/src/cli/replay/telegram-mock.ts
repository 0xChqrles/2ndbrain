// A local stand-in for the Telegram Bot API (https://core.telegram.org/bots/api): records every call and answers the
// methods the cockpit uses, the way Telegram does (ok/result envelope, message ids, getUpdates offset confirmation).
// The replay harness (`sbrain replay`, src/cli/replay/) and the tests (test/support/telegram-bot-mock.ts) use it; no
// message ever leaves the machine.

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TgUpdate } from '../../cockpit/telegram.js';

export const MOCK_TOKEN = `123456:${'A'.repeat(35)}`;

export interface MockCall {
  method: string;
  params: Record<string, unknown>;
  /** What the mock answered (sendMessage: the message, with its id). */
  result?: unknown;
}

export class TelegramBotMock {
  calls: MockCall[] = [];
  /** Updates not yet confirmed (getUpdates with a higher offset drops them, as Telegram does). */
  queue: TgUpdate[] = [];
  nextMessageId = 1000;
  /** How long an empty getUpdates is held (0: answer at once, as the unit tests expect). */
  pollDelayMs = 0;
  ownerId: number;
  /** method → error to return once. */
  failNext = new Map<string, { code: number; description: string }>();
  /** Chat ids that are forum supergroups (getChat answers `supergroup`, `is_forum`; D-279). */
  forums = new Set<number>();
  /** getChatMember answers, by user id (default: the owner a member, the bot an admin that may manage topics). */
  members = new Map<number, { status: string; can_manage_topics?: boolean }>();
  nextThreadId = 500;
  private server: Server | null = null;
  baseUrl = '';

  constructor(ownerId: number) {
    this.ownerId = ownerId;
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const m = /^\/bot([^/]+)\/(\w+)$/.exec(req.url ?? '');
        const send = (status: number, body: unknown): void => {
          res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
        };
        if (!m || m[1] !== MOCK_TOKEN) return send(401, { ok: false, error_code: 401, description: 'Unauthorized' });
        const method = m[2] ?? '';
        const params = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};
        const call: MockCall = { method, params };
        this.calls.push(call);
        const fail = this.failNext.get(method);
        if (fail) {
          this.failNext.delete(method);
          return send(fail.code, { ok: false, error_code: fail.code, description: fail.description });
        }
        const result = this.answer(method, params);
        call.result = result;
        // Like Telegram's long poll: an empty getUpdates waits a little instead of answering at once (a live loop).
        if (method === 'getUpdates' && Array.isArray(result) && result.length === 0 && this.pollDelayMs > 0) {
          setTimeout(() => send(200, { ok: true, result }), this.pollDelayMs);
        } else {
          send(200, { ok: true, result });
        }
      });
    });
    await new Promise<void>((r) => this.server?.listen(0, '127.0.0.1', r));
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.server?.close(() => r()));
  }

  private answer(method: string, params: Record<string, unknown>): unknown {
    switch (method) {
      case 'getUpdates': {
        const offset = typeof params['offset'] === 'number' ? params['offset'] : 0;
        this.queue = this.queue.filter((u) => u.update_id >= offset);
        return this.queue;
      }
      case 'sendMessage':
        return { message_id: this.nextMessageId++, date: 1, chat: { id: params['chat_id'], type: this.chatType(params['chat_id']) },
          text: params['text'], ...(typeof params['message_thread_id'] === 'number'
            ? { message_thread_id: params['message_thread_id'], is_topic_message: true } : {}) };
      case 'editMessageText':
        return { message_id: params['message_id'], date: 1, chat: { id: params['chat_id'], type: this.chatType(params['chat_id']) },
          text: params['text'] };
      case 'getChat':
        return { id: params['chat_id'], type: this.chatType(params['chat_id']),
          ...(this.forums.has(params['chat_id'] as number) ? { is_forum: true, title: 'sbrain' } : {}) };
      case 'getMe':
        return { id: Number(MOCK_TOKEN.split(':')[0]), is_bot: true, first_name: 'sbrain', username: 'sbrain_test_bot' };
      case 'getChatMember': {
        const id = params['user_id'] as number;
        const bot = Number(MOCK_TOKEN.split(':')[0]);
        const m = this.members.get(id) ?? (id === this.ownerId ? { status: 'member' }
          : id === bot ? { status: 'administrator', can_manage_topics: true } : { status: 'left' });
        return { ...m, user: { id, is_bot: id === bot } };
      }
      case 'createForumTopic':
        return { message_thread_id: this.nextThreadId++, name: params['name'], icon_color: 7322096 };
      default:
        return true;
    }
  }

  private chatType(id: unknown): string {
    return id === this.ownerId ? 'private' : this.forums.has(id as number) ? 'supergroup' : 'group';
  }

  sent(method: string): Record<string, unknown>[] {
    return this.calls.filter((c) => c.method === method).map((c) => c.params);
  }

  clear(): void {
    this.calls = [];
  }
}
