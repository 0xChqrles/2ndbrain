// The Slack Web API calls sbrain makes, behind interfaces (D-126; issue #45; plan commit 10, H2).
// `fetchSlackWebApi` is plain `fetch`, no SDK: read methods use GET with a query string (no body) and the user token;
// `apps.connections.open` uses the app-level token; the writes the send executor makes (gate/slack.ts) are form POSTs
// with the user token, as the owner (`chat:write`, `reactions:write`).
//
// A write never retries, not even a 429 (D-268). Its failures say whether the request may have
// taken effect: `SlackApiError.notSent` is true only when Slack provably did nothing (a 4xx, an `ok: false` that is not
// a server-side failure, a connection that never opened). Anything else (a 5xx, a timeout, an unreadable reply) may
// have posted, and the executor turns it into `unknown` + reconcile, never a retry (ACTIONS §9.6).

import { z } from 'zod';
import { ChannelType } from './raw.js';

export interface SlackConversation {
  id: string;
  type: ChannelType;
  /** A channel's or private channel's name, without `#` (D-430). Absent for a DM or group DM: see `user` and members. */
  name?: string;
  /** A DM's other member (users.conversations `user`). */
  user?: string;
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
  /** conversations.members, all pages (mpim:read): a group DM's members, so it can be named after them (D-430). */
  members?(channel: string): Promise<string[]>;
  /** users.info: a user's display name (users:read), or null when Slack has none (D-284 (12)). */
  userName?(userId: string, onEmail?: (email: string) => void): Promise<string | null>;
}

/** Reads made to settle an ambiguous send: from `oldest` inclusive, with message metadata (the idem marker). */
export interface SlackLookupApi {
  /** auth.test with the user token. */
  authTest(): Promise<{ teamId: string; userId: string; url: string }>;
  /** conversations.history from `oldest` (inclusive), newest first, with `include_all_metadata`. */
  historyFrom(channel: string, oldest: string, cursor: string | null): Promise<{ messages: unknown[]; next: string | null }>;
  /** conversations.replies of one thread from `oldest` (inclusive), with `include_all_metadata`. */
  repliesFrom(channel: string, threadTs: string, oldest: string, cursor: string | null): Promise<{ messages: unknown[]; next: string | null }>;
  /** reactions.get (full): each emoji on the message with the users who reacted. */
  reactions(channel: string, ts: string): Promise<{ name: string; users: string[] }[]>;
}

/** The message metadata sbrain attaches to a post: Slack's `metadata` argument (event_type + event_payload). */
export interface SlackMetadata {
  event_type: string;
  event_payload: Record<string, string>;
}

/** The writes the send executor makes, as the owner, plus the reads that settle them. */
export interface SlackSendApi extends SlackLookupApi {
  /** chat.postMessage. Throws SlackApiError with `notSent` true only when Slack provably posted nothing. */
  postMessage(input: { channel: string; text: string; threadTs: string | null; clientMsgId: string; metadata: SlackMetadata })
    : Promise<{ channel: string; ts: string }>;
  /** reactions.add; `already_reacted` is success (the reaction is there). Same error contract as postMessage. */
  addReaction(channel: string, ts: string, name: string): Promise<void>;
  /**
   * conversations.open (im:write, mpim:write): the DM or group DM with these users, opened if needed (Slack returns the
   * existing one, so it is idempotent and posts nothing). Returns its channel id.
   */
  openConversation(users: readonly string[]): Promise<string>;
}

export class SlackApiError extends Error {
  override name = 'SlackApiError';
  readonly method: string;
  readonly error: string;
  /** For a write: Slack provably did nothing (safe to report the action failed). Reads leave it false. */
  readonly notSent: boolean;
  constructor(method: string, error: string, notSent = false) {
    super(`slack ${method}: ${error}`);
    this.method = method;
    this.error = error;
    this.notSent = notSent;
  }
}

export interface FetchSlackWebApiOptions {
  userToken: string; // xoxp-
  /** xapp- (connections:write): only the connector's Socket Mode needs it; the send executor does not. */
  appToken?: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Reads only: retries after a 429, honouring Retry-After (history is Tier 3: ~50 requests a minute for an internal
   * app). Writes never retry. The gate's client sets 0, so an execute's auth.test is bounded too (D-268).
   */
  maxRetries?: number;
  timeoutMs?: number;
  /** A write's timeout and whole time: short, so a hung post can't hold the sequential outbox (default 10 s). */
  writeTimeoutMs?: number;
}

/** Network errors raised before any byte of the request could reach Slack. */
const NOT_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);
/** `ok: false` errors that are Slack failing on its side, after which the write may still have happened. */
const MAYBE_DONE = new Set(['internal_error', 'fatal_error', 'request_timeout', 'service_unavailable']);

const Envelope = z.looseObject({ ok: z.boolean(), error: z.string().optional(),
  response_metadata: z.looseObject({ next_cursor: z.string().optional() }).optional() });
const Conversation = z.looseObject({ id: z.string(), is_im: z.boolean().optional(), is_mpim: z.boolean().optional(),
  is_private: z.boolean().optional(), name: z.string().optional(), user: z.string().optional() });

export function fetchSlackWebApi(opts: FetchSlackWebApiOptions): SlackWebApi & SlackSendApi {
  const base = (opts.baseUrl ?? 'https://slack.com/api').replace(/\/+$/, '');
  const doFetch = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const maxRetries = opts.maxRetries ?? 3;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const writeTimeoutMs = opts.writeTimeoutMs ?? 10_000;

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
  /**
   * A write (form POST, user token). Classifies every failure as provably-not-sent or maybe-sent (header comment).
   * One attempt, never a retry, not even after a 429: a write's whole time is bounded by `writeTimeoutMs`, so it can't
   * outlive the gate's stuck-execution cutoff (a sweep would then settle it as not sent while it is still in flight)
   * or post long after a halt (ACTIONS §9.8). A 429 is a provable refusal: the action fails and the CoS decides (G5).
   */
  async function write(method: string, params: Record<string, string>, okErrors: ReadonlySet<string> = new Set())
    : Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await doFetch(new URL(`${base}/${method}`), {
        method: 'POST',
        headers: { authorization: `Bearer ${opts.userToken}`, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
        signal: AbortSignal.timeout(writeTimeoutMs),
        redirect: 'error',
      });
    } catch (err) {
      const code = errorCode(err);
      throw new SlackApiError(method, NOT_CONNECTED.has(code) ? code.toLowerCase() : 'request_failed', NOT_CONNECTED.has(code));
    }
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new SlackApiError(method, `http_${res.status}`, res.status >= 400 && res.status < 500); // a 429 included
    }
    const json = (await res.json().catch(() => null)) as unknown;
    const env = Envelope.safeParse(json);
    if (!env.success) throw new SlackApiError(method, 'bad_response'); // a 200 we can't read: it may have posted
    if (!env.data.ok) {
      const error = env.data.error ?? 'unknown_error';
      if (okErrors.has(error)) return json as Record<string, unknown>;
      throw new SlackApiError(method, error, error === 'ratelimited' || !MAYBE_DONE.has(error));
    }
    return json as Record<string, unknown>;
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
      if (opts.appToken === undefined) throw new SlackApiError('apps.connections.open', 'no_app_token');
      const j = z.looseObject({ url: z.string().startsWith('wss://') }).parse(await call('apps.connections.open', opts.appToken, {}, true));
      return j.url;
    },
    async listConversations(cursor) {
      const j = await call('users.conversations', opts.userToken,
        withCursor({ types: 'public_channel,private_channel,mpim,im', exclude_archived: 'false', limit: '200' }, cursor));
      const channels = z.array(Conversation).parse(j['channels']);
      return {
        conversations: channels.map((c): SlackConversation => {
          const type = c.is_im ? 'im' : c.is_mpim ? 'mpim' : c.is_private ? 'group' : 'channel';
          // A group DM's own name is Slack's `mpdm-a--b--c-1` handle list, not a name: it is named after its members.
          const name = type === 'channel' || type === 'group' ? c.name?.trim().slice(0, 200) : undefined;
          return { id: c.id, type, ...(name ? { name } : {}), ...(type === 'im' && c.user ? { user: c.user } : {}) };
        }),
        next: next(j),
      };
    },
    async members(channel) {
      const out: string[] = [];
      for (let cursor: string | null = null, first = true; first || cursor !== null; first = false) {
        const j = await call('conversations.members', opts.userToken, withCursor({ channel, limit: '200' }, cursor));
        out.push(...z.array(z.string()).parse(j['members']));
        cursor = next(j);
      }
      return out;
    },
    async userName(userId, onEmail) {
      const j = await call('users.info', opts.userToken, { user: userId });
      const u = z.looseObject({ name: z.string().optional(), real_name: z.string().optional(),
        profile: z.looseObject({ email: z.string().optional(), display_name: z.string().optional(), real_name: z.string().optional() }).optional() })
        .safeParse(j['user']);
      if (!u.success) return null;
      if (u.data.profile?.email) onEmail?.(u.data.profile.email);
      const name = [u.data.profile?.display_name, u.data.profile?.real_name, u.data.real_name, u.data.name]
        .find((n) => typeof n === 'string' && n.trim() !== '');
      return name === undefined ? null : name.trim().slice(0, 200);
    },
    async history(channel, oldest, cursor) {
      // With metadata: a message sbrain sent carries its idem marker, which the send reconcile reads from the stored row.
      const j = await call('conversations.history', opts.userToken,
        withCursor({ channel, oldest, inclusive: 'false', include_all_metadata: 'true', limit: '200' }, cursor));
      return { messages: z.array(z.unknown()).parse(j['messages']), next: next(j) };
    },
    async replies(channel, threadTs, oldest, cursor) {
      const j = await call('conversations.replies', opts.userToken,
        withCursor({ channel, ts: threadTs, oldest, inclusive: 'false', include_all_metadata: 'true', limit: '200' }, cursor));
      return { messages: z.array(z.unknown()).parse(j['messages']), next: next(j) };
    },
    async historyFrom(channel, oldest, cursor) {
      const j = await call('conversations.history', opts.userToken,
        withCursor({ channel, oldest, inclusive: 'true', include_all_metadata: 'true', limit: '200' }, cursor));
      return { messages: z.array(z.unknown()).parse(j['messages']), next: next(j) };
    },
    async repliesFrom(channel, threadTs, oldest, cursor) {
      const j = await call('conversations.replies', opts.userToken,
        withCursor({ channel, ts: threadTs, oldest, inclusive: 'true', include_all_metadata: 'true', limit: '200' }, cursor));
      return { messages: z.array(z.unknown()).parse(j['messages']), next: next(j) };
    },
    async reactions(channel, ts) {
      const j = await call('reactions.get', opts.userToken, { channel, timestamp: ts, full: 'true' });
      const m = z.looseObject({ message: z.looseObject({ reactions: z.array(Reaction).optional() }) }).parse(j);
      return (m.message.reactions ?? []).map((r) => ({ name: r.name, users: r.users ?? [] }));
    },
    async postMessage(input) {
      const j = await write('chat.postMessage', {
        channel: input.channel, text: input.text, client_msg_id: input.clientMsgId, metadata: JSON.stringify(input.metadata),
        unfurl_links: 'false', unfurl_media: 'false',
        ...(input.threadTs === null ? {} : { thread_ts: input.threadTs }),
      });
      const posted = z.looseObject({ channel: z.string(), ts: z.string() }).safeParse(j);
      // Posted (ok: true) but the reply lacks its id: it is there, we just can't name it; reconcile will.
      if (!posted.success) throw new SlackApiError('chat.postMessage', 'bad_response');
      return { channel: posted.data.channel, ts: posted.data.ts };
    },
    async addReaction(channel, ts, name) {
      await write('reactions.add', { channel, timestamp: ts, name }, new Set(['already_reacted']));
    },
    async openConversation(users) {
      const j = await call('conversations.open', opts.userToken, { users: users.join(',') }, true);
      const opened = z.looseObject({ channel: z.looseObject({ id: z.string() }) }).safeParse(j);
      if (!opened.success) throw new SlackApiError('conversations.open', 'bad_response');
      return opened.data.channel.id;
    },
  };
}

const Reaction = z.looseObject({ name: z.string(), users: z.array(z.string()).optional() });

function errorCode(err: unknown): string {
  for (let e: unknown = err, depth = 0; e !== null && typeof e === 'object' && depth < 4; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    e = (e as { cause?: unknown }).cause;
  }
  return '';
}
