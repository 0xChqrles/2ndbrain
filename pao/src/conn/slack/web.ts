// The few Slack Web API calls the read-only connector makes, behind an interface (D-126; issue #45).
// `fetchSlackWebApi` is plain `fetch`: read methods use GET with a query string (no body) and the user token;
// `apps.connections.open` uses the app-level token. Nothing here can post: the app has no write scope (D-114).

import { z } from 'zod';
import { ChannelType } from './raw.js';

export interface SlackConversation {
  id: string;
  type: ChannelType;
}

export interface SlackWebApi {
  /** auth.test with the user token: the workspace, the owner's user id and the workspace URL. */
  authTest(): Promise<{ teamId: string; userId: string; url: string }>;
  /** apps.connections.open with the app-level token: a one-time Socket Mode WebSocket URL. */
  openSocketUrl(): Promise<string>;
  /** users.conversations: the conversations the owner is a member of (channels, private channels, DMs, group DMs). */
  listConversations(cursor: string | null): Promise<{ conversations: SlackConversation[]; next: string | null }>;
  /** conversations.history after `oldest` (exclusive), newest first. */
  history(channel: string, oldest: string, cursor: string | null): Promise<{ messages: unknown[]; next: string | null }>;
  /** conversations.replies of one thread after `oldest` (exclusive). */
  replies(channel: string, threadTs: string, oldest: string, cursor: string | null): Promise<{ messages: unknown[]; next: string | null }>;
}

export class SlackApiError extends Error {
  override name = 'SlackApiError';
  readonly method: string;
  readonly error: string;
  constructor(method: string, error: string) {
    super(`slack ${method}: ${error}`);
    this.method = method;
    this.error = error;
  }
}

export interface FetchSlackWebApiOptions {
  userToken: string; // xoxp-
  appToken: string; // xapp- (connections:write)
  baseUrl?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Retries after a 429, honouring Retry-After (history is Tier 3: ~50 requests a minute for an internal app). */
  maxRetries?: number;
  timeoutMs?: number;
}

const Envelope = z.looseObject({ ok: z.boolean(), error: z.string().optional(),
  response_metadata: z.looseObject({ next_cursor: z.string().optional() }).optional() });
const Conversation = z.looseObject({ id: z.string(), is_im: z.boolean().optional(), is_mpim: z.boolean().optional(),
  is_private: z.boolean().optional() });

export function fetchSlackWebApi(opts: FetchSlackWebApiOptions): SlackWebApi {
  const base = (opts.baseUrl ?? 'https://slack.com/api').replace(/\/+$/, '');
  const doFetch = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const maxRetries = opts.maxRetries ?? 3;
  const timeoutMs = opts.timeoutMs ?? 30_000;

  async function call(method: string, token: string, params: Record<string, string>, post = false): Promise<Record<string, unknown>> {
    for (let attempt = 0; ; attempt++) {
      const url = new URL(`${base}/${method}`);
      if (!post) url.search = new URLSearchParams(params).toString();
      const res = await doFetch(url, {
        method: post ? 'POST' : 'GET',
        headers: { authorization: `Bearer ${token}`, ...(post ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
        ...(post ? { body: new URLSearchParams(params).toString() } : {}),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
      if (res.status === 429 && attempt < maxRetries) {
        await res.body?.cancel();
        const after = Number(res.headers.get('retry-after') ?? '1');
        await sleep(Math.min(Number.isFinite(after) && after > 0 ? after : 1, 120) * 1000);
        continue;
      }
      if (res.status !== 200) {
        await res.body?.cancel();
        throw new SlackApiError(method, `http_${res.status}`);
      }
      const json = (await res.json()) as unknown;
      const env = Envelope.safeParse(json);
      if (!env.success) throw new SlackApiError(method, 'bad_response');
      if (!env.data.ok) throw new SlackApiError(method, env.data.error ?? 'unknown_error');
      return json as Record<string, unknown>;
    }
  }
  const next = (j: Record<string, unknown>): string | null => {
    const c = Envelope.parse(j).response_metadata?.next_cursor;
    return c === undefined || c === '' ? null : c;
  };
  const withCursor = (p: Record<string, string>, cursor: string | null) => (cursor === null ? p : { ...p, cursor });

  return {
    async authTest() {
      const j = z.looseObject({ team_id: z.string(), user_id: z.string(), url: z.string() }).parse(await call('auth.test', opts.userToken, {}));
      return { teamId: j.team_id, userId: j.user_id, url: j.url.endsWith('/') ? j.url : `${j.url}/` };
    },
    async openSocketUrl() {
      const j = z.looseObject({ url: z.string().startsWith('wss://') }).parse(await call('apps.connections.open', opts.appToken, {}, true));
      return j.url;
    },
    async listConversations(cursor) {
      const j = await call('users.conversations', opts.userToken,
        withCursor({ types: 'public_channel,private_channel,mpim,im', exclude_archived: 'true', limit: '200' }, cursor));
      const channels = z.array(Conversation).parse(j['channels']);
      return {
        conversations: channels.map((c) => ({ id: c.id, type: c.is_im ? 'im' : c.is_mpim ? 'mpim' : c.is_private ? 'group' : 'channel' })),
        next: next(j),
      };
    },
    async history(channel, oldest, cursor) {
      const j = await call('conversations.history', opts.userToken, withCursor({ channel, oldest, inclusive: 'false', limit: '200' }, cursor));
      return { messages: z.array(z.unknown()).parse(j['messages']), next: next(j) };
    },
    async replies(channel, threadTs, oldest, cursor) {
      const j = await call('conversations.replies', opts.userToken,
        withCursor({ channel, ts: threadTs, oldest, inclusive: 'false', limit: '200' }, cursor));
      return { messages: z.array(z.unknown()).parse(j['messages']), next: next(j) };
    },
  };
}
