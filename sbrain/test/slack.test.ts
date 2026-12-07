// The Slack connector (issue #45; D-114, D-126): normalization, Socket Mode frames, the Web API client (reads, and the
// writes the send executor makes, D-267) against a local mock server, raw ingestion with dedup, the history sweep and
// its cursor, and the connector loop. The send executor itself is in slack.send.test.ts.
// Synthetic fixtures only (test/fixtures/slack); Slack is never called.

import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Logger } from '../src/core/log.js';
import { runSlackConnector } from '../src/conn/slack/connector.js';
import { cursorKey, ingestEvent, loadSlackSource, sweepHistory, toTs, type SlackSource } from '../src/conn/slack/ingest.js';
import { DELETE_VERSION, normalizeSlack, permalink, tsToDate } from '../src/conn/slack/normalize.js';
import { compareTs, externalId, RawSlack } from '../src/conn/slack/raw.js';
import { handleFrame, nodeWebSocketTransport, type SocketConn, type SocketHandlers, type SocketTransport } from '../src/conn/slack/socket.js';
import { fetchSlackWebApi, SlackApiError, type SlackConversation, type SlackWebApi } from '../src/conn/slack/web.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const FIX = fileURLToPath(new URL('./fixtures/slack/', import.meta.url));
const frame = (name: string): string => readFileSync(`${FIX}${name}.json`, 'utf8');
const envelope = (name: string) => JSON.parse(frame(name)) as { envelope_id: string; payload: { event: Record<string, unknown>; event_id: string } };

const TEAM = 'T0SYNTH01';
const OWNER = 'U0OWNER01';
const TEAM_URL = 'https://synthetic-example.slack.com/';
const SRC: SlackSource = { id: 'slack-test', account: `${TEAM}/${OWNER}`, teamId: TEAM, ownerUserId: OWNER, teamUrl: TEAM_URL };

/** The raw_inbound payload the connector stores for an Events API fixture. */
function rawOf(name: string): RawSlack {
  const e = envelope(name);
  const ev = e.payload.event;
  return RawSlack.parse({ v: 1, via: 'events', team_id: TEAM, owner_user_id: OWNER, team_url: TEAM_URL,
    channel: ev['channel'], channel_type: ev['channel_type'], event_id: e.payload.event_id, message: ev });
}

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };

describe('normalizeSlack', () => {
  it('an inbound channel message: its own thread, a permalink, the owner mention', () => {
    expect(normalizeSlack(rawOf('channel-message'))).toEqual({
      kind: 'message',
      objectKey: 'slack:T0SYNTH01:C0RUNTIME1:1796115600.000100',
      objectVersion: 1,
      occurredAt: '2026-12-01T09:00:00.000Z',
      direction: 'in',
      threadKey: 'slack:T0SYNTH01:C0RUNTIME1:1796115600.000100',
      conversation: { key: 'slack:T0SYNTH01:C0RUNTIME1', type: 'channel' },
      author: { kind: 'slack_user', id: 'U0ALEX001' },
      text: '<@U0OWNER01> did the scheduler fix ship?',
      contentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      permalink: 'https://synthetic-example.slack.com/archives/C0RUNTIME1/p1796115600000100',
      mentionsOwner: true,
    });
  });

  it('a thread reply joins its root thread and links into it', () => {
    const n = normalizeSlack(rawOf('thread-reply'));
    expect(n).toMatchObject({ threadKey: 'slack:T0SYNTH01:C0RUNTIME1:1796115600.000100', direction: 'in', mentionsOwner: false,
      permalink: 'https://synthetic-example.slack.com/archives/C0RUNTIME1/p1796115660000200?thread_ts=1796115600.000100&cid=C0RUNTIME1' });
  });

  it("captures the owner's own messages as outbound; a DM is one thread", () => {
    expect(normalizeSlack(rawOf('owner-dm'))).toMatchObject({ direction: 'out', author: { id: OWNER },
      threadKey: 'slack:T0SYNTH01:D0ALEX0001', conversation: { type: 'im' } });
    expect(normalizeSlack(rawOf('group-dm'))).toMatchObject({ direction: 'in', threadKey: 'slack:T0SYNTH01:G0GROUP001',
      conversation: { type: 'mpim' } });
  });

  it('an edit is a new version of the same object; a delete is the last version', () => {
    const orig = normalizeSlack(rawOf('owner-dm'));
    const edit = normalizeSlack(rawOf('message-changed'));
    expect(edit).toMatchObject({ kind: 'edit', objectKey: orig?.objectKey, objectVersion: 1796115780, direction: 'out',
      text: 'Yes, merged this morning (v1.4.2).', occurredAt: '2026-12-01T09:03:00.000Z' });
    expect(edit?.contentHash).not.toBe(orig?.contentHash);
    expect(normalizeSlack(rawOf('message-deleted'))).toMatchObject({ kind: 'delete', objectVersion: DELETE_VERSION, text: null,
      objectKey: 'slack:T0SYNTH01:C0RUNTIME1:1796115660.000200', threadKey: 'slack:T0SYNTH01:C0RUNTIME1:1796115600.000100',
      author: { id: 'U0ALEX001' }, direction: 'in' });
  });

  it('a message edited before the history sweep saw it normalizes like the live edit', () => {
    const live = normalizeSlack(rawOf('message-changed'));
    const inner = envelope('message-changed').payload.event['message'];
    const swept = normalizeSlack({ ...rawOf('owner-dm'), via: 'history', event_id: null, message: inner });
    expect(swept).toEqual(live);
  });

  it('returns null for what nobody said: joins and reply-counter updates', () => {
    expect(normalizeSlack(rawOf('channel-join'))).toBeNull();
    expect(normalizeSlack(rawOf('reply-count-changed'))).toBeNull();
  });

  it('is pure: the same row gives the same event', () => {
    for (const f of ['channel-message', 'thread-reply', 'owner-dm', 'message-changed', 'message-deleted']) {
      expect(normalizeSlack(JSON.parse(JSON.stringify(rawOf(f))))).toEqual(normalizeSlack(rawOf(f)));
    }
  });

  it('rejects rows that are not stored Slack payloads', () => {
    expect(() => normalizeSlack({})).toThrow();
    expect(() => normalizeSlack({ ...rawOf('owner-dm'), team_url: 'http://insecure.example/' })).toThrow();
  });
});

describe('dedup keys and timestamps', () => {
  it('keys one row per message version, the same whether seen live or swept', () => {
    expect(externalId(rawOf('channel-message'))).toBe('C0RUNTIME1:1796115600.000100');
    expect(externalId(rawOf('message-changed'))).toBe('D0ALEX0001:1796115720.000300:e1796115780.000000');
    expect(externalId(rawOf('message-deleted'))).toBe('C0RUNTIME1:1796115660.000200:d');
    expect(externalId(rawOf('reply-count-changed'))).toBe('C0RUNTIME1:1796115600.000100:e1796115661.000600');
    const inner = envelope('message-changed').payload.event['message'];
    expect(externalId({ channel: 'D0ALEX0001', message: RawSlack.shape.message.parse(inner) })).toBe(externalId(rawOf('message-changed')));
  });

  it('orders and converts ts values exactly', () => {
    expect(compareTs('1796115600.000100', '1796115600.000099')).toBe(1);
    expect(compareTs('999999999.999999', '1000000000.000000')).toBe(-1);
    expect(toTs(new Date('2026-12-01T09:00:00.123Z'))).toBe('1796115600.123000');
    expect(tsToDate('1796115600.123456').toISOString()).toBe('2026-12-01T09:00:00.123Z');
    expect(permalink(TEAM_URL, 'C1', '1796115600.000100', '1796115600.000100')).toBe(`${TEAM_URL}archives/C1/p1796115600000100`);
  });
});

describe('Socket Mode frames', () => {
  const run = async (text: string, failEvent = false) => {
    const log: string[] = [];
    const outcome = await handleFrame(text, {
      ack: (id) => log.push(`ack:${id}`),
      onEvent: async () => {
        log.push('event');
        if (failEvent) throw new Error('db down');
      },
      onHello: () => log.push('hello'),
      onDisconnect: (r) => log.push(`disconnect:${r}`),
    });
    return { outcome, log };
  };

  it('acks an event only after it is stored', async () => {
    expect(await run(frame('channel-message'))).toEqual({ outcome: 'event', log: ['event', 'ack:env-0001'] });
    expect(await run(frame('channel-message'), true)).toEqual({ outcome: 'event_failed', log: ['event'] });
  });

  it('the built-in WebSocket transport rejects when nothing listens', async () => {
    const dead = createServer();
    await new Promise<void>((r) => dead.listen(0, '127.0.0.1', r));
    const port = (dead.address() as AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));
    await expect(nodeWebSocketTransport.connect(`ws://127.0.0.1:${port}/`, { onMessage() {}, onClose() {} })).rejects.toThrow(/slack socket/);
  });

  it('handles hello, disconnect, other envelopes and garbage', async () => {
    expect(await run(frame('hello'))).toEqual({ outcome: 'hello', log: ['hello'] });
    expect(await run(frame('disconnect'))).toEqual({ outcome: 'disconnect', log: ['disconnect:refresh_requested'] });
    expect(await run(JSON.stringify({ type: 'slash_commands', envelope_id: 'env-x', payload: {} })))
      .toEqual({ outcome: 'acked_other', log: ['ack:env-x'] });
    expect(await run('not json')).toEqual({ outcome: 'ignored', log: [] });
    expect(await run('{"type":"events_api"}')).toEqual({ outcome: 'ignored', log: [] });
  });
});

describe('the Slack app manifest', () => {
  const manifest = readFileSync(fileURLToPath(new URL('../../deploy/slack/manifest.yaml', import.meta.url)), 'utf8');
  const scopes = [...manifest.matchAll(/^\s+- ([a-z_.]+:[a-z_.]+)/gm)].map((m) => m[1]);

  it('asks for the read scopes plus chat:write, im:write, mpim:write and reactions (send as the owner, D-267; open DMs, D-318), as a user token, over Socket Mode', () => {
    expect(scopes.sort()).toEqual(['channels:history', 'channels:read', 'chat:write', 'files:read', 'groups:history', 'groups:read',
      'im:history', 'im:read', 'im:write', 'mpim:history', 'mpim:read', 'mpim:write', 'reactions:read', 'reactions:write', 'users:read']);
    expect(manifest).not.toMatch(/^\s*bot:/m);
    expect(manifest).not.toMatch(/^\s*bot_user:/m);
    expect(manifest).toMatch(/^\s*socket_mode_enabled: true\s*(#.*)?$/m);
    expect(manifest).toMatch(/^\s*user_events:\s*(#.*)?$/m);
    for (const e of ['message.channels', 'message.groups', 'message.im', 'message.mpim']) expect(manifest).toContain(`- ${e}`);
  });
});

describe('fetchSlackWebApi (local mock server)', () => {
  let server: Server;
  let base: string;
  const seen: { method: string; url: string; auth: string | undefined; body: string }[] = [];
  const replies: { status: number; body: unknown; headers?: Record<string, string>; raw?: string }[] = [];
  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res) => {
      let body = '';
      req.on('data', (c: Buffer) => { body += c.toString(); });
      req.on('end', () => {
        seen.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization, body });
        const r = replies.shift() ?? { status: 200, body: { ok: true } };
        res.writeHead(r.status, { 'content-type': 'application/json', ...r.headers });
        res.end(r.raw ?? JSON.stringify(r.body));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });
  beforeEach(() => {
    seen.length = 0;
    replies.length = 0;
  });
  const sleeps: number[] = [];
  const api = () => fetchSlackWebApi({ userToken: 'xoxp-synthetic', appToken: 'xapp-synthetic', baseUrl: base,
    sleep: async (ms) => { sleeps.push(ms); } });

  it('reads with GET and the user token; opens the socket with POST and the app token', async () => {
    replies.push({ status: 200, body: { ok: true, team_id: TEAM, user_id: OWNER, url: 'https://synthetic-example.slack.com' } });
    expect(await api().authTest()).toEqual({ teamId: TEAM, userId: OWNER, url: TEAM_URL });
    replies.push({ status: 200, body: { ok: true, url: 'wss://wss-synthetic.example/link' } });
    expect(await api().openSocketUrl()).toBe('wss://wss-synthetic.example/link');
    replies.push({ status: 200, body: { ok: true, messages: [{ type: 'message', ts: '1.000001' }], has_more: true,
      response_metadata: { next_cursor: 'c2' } } });
    expect(await api().history('C0RUNTIME1', '1796115600.000000', 'c1')).toEqual({ messages: [{ type: 'message', ts: '1.000001' }], next: 'c2' });
    expect(seen.map((s) => [s.method, s.auth])).toEqual([['GET', 'Bearer xoxp-synthetic'], ['POST', 'Bearer xapp-synthetic'],
      ['GET', 'Bearer xoxp-synthetic']]);
    const u = new URL(seen[2]?.url ?? '', base);
    expect(u.pathname).toBe('/api/conversations.history');
    expect(Object.fromEntries(u.searchParams)).toEqual({ channel: 'C0RUNTIME1', oldest: '1796115600.000000', inclusive: 'false',
      include_all_metadata: 'true', limit: '200', cursor: 'c1' });
    expect(seen[2]?.body).toBe('');
  });

  it('maps conversation types and pages', async () => {
    replies.push({ status: 200, body: { ok: true, channels: [{ id: 'C1' }, { id: 'G1', is_private: true }, { id: 'D1', is_im: true },
      { id: 'G2', is_mpim: true, is_private: true }], response_metadata: { next_cursor: '' } } });
    expect(await api().listConversations(null)).toEqual({ conversations: [{ id: 'C1', type: 'channel' }, { id: 'G1', type: 'group' },
      { id: 'D1', type: 'im' }, { id: 'G2', type: 'mpim' }], next: null });
    // Archived conversations are swept too (D-321).
    expect(new URL(seen.at(-1)?.url ?? '', base).searchParams.get('exclude_archived')).toBe('false');
  });

  it('waits out a 429 per Retry-After, and surfaces Slack errors', async () => {
    sleeps.length = 0;
    replies.push({ status: 429, body: {}, headers: { 'retry-after': '7' } }, { status: 200, body: { ok: true, messages: [] } });
    expect(await api().replies('C1', '1.000001', '0.000000', null)).toEqual({ messages: [], next: null });
    expect(sleeps).toEqual([7000]);
    replies.push({ status: 200, body: { ok: false, error: 'missing_scope' } });
    await expect(api().history('C1', '0.000000', null)).rejects.toThrow(new SlackApiError('conversations.history', 'missing_scope'));
    // The gate's client (maxRetries 0, D-268): one bounded attempt, so an execute's auth.test never waits out a backoff.
    sleeps.length = 0;
    replies.push({ status: 429, body: {}, headers: { 'retry-after': '7' } });
    const gateClient = fetchSlackWebApi({ userToken: 'xoxp-synthetic', baseUrl: base, maxRetries: 0, sleep: async (ms) => { sleeps.push(ms); } });
    await expect(gateClient.authTest()).rejects.toThrow(new SlackApiError('auth.test', 'http_429'));
    expect(sleeps).toEqual([]);
  });

  const post = { channel: 'C0RUNTIME1', text: 'On it &amp; noted', threadTs: '1796115600.000100',
    clientMsgId: '00112233-4455-4677-8899-aabbccddeeff', metadata: { event_type: 'sbrain_action', event_payload: { idem: 'ab'.repeat(32) } } };
  const failure = async (p: Promise<unknown>) => {
    const err = await p.then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(SlackApiError);
    return { error: (err as SlackApiError).error, notSent: (err as SlackApiError).notSent };
  };

  it('posts as the owner: a form POST with the user token, the thread, client_msg_id and the metadata marker (D-267)', async () => {
    replies.push({ status: 200, body: { ok: true, channel: 'C0RUNTIME1', ts: '1796115700.000200', message: {} } });
    const writer = fetchSlackWebApi({ userToken: 'xoxp-synthetic', baseUrl: base }); // no app token: the gate's client
    expect(await writer.postMessage(post)).toEqual({ channel: 'C0RUNTIME1', ts: '1796115700.000200' });
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/api/chat.postMessage', auth: 'Bearer xoxp-synthetic' });
    expect(Object.fromEntries(new URLSearchParams(seen[0]?.body))).toEqual({ channel: 'C0RUNTIME1', text: 'On it &amp; noted',
      thread_ts: '1796115600.000100', client_msg_id: post.clientMsgId, metadata: JSON.stringify(post.metadata),
      unfurl_links: 'false', unfurl_media: 'false' });
    replies.push({ status: 200, body: { ok: true, channel: 'D0OWNERDM1', ts: '1796115700.000300' } });
    await writer.postMessage({ ...post, channel: 'D0OWNERDM1', threadTs: null });
    expect(new URLSearchParams(seen[1]?.body).has('thread_ts')).toBe(false);
    await expect(writer.openSocketUrl()).rejects.toThrow(/no_app_token/);
  });

  it('a write failure says whether Slack provably posted nothing (failed) or maybe posted (unknown); never retried', async () => {
    for (const error of ['channel_not_found', 'not_in_channel', 'msg_too_long', 'invalid_auth', 'missing_scope', 'ratelimited']) {
      replies.push({ status: 200, body: { ok: false, error } });
      expect(await failure(api().postMessage(post))).toEqual({ error, notSent: true });
    }
    for (const error of ['internal_error', 'fatal_error', 'request_timeout', 'service_unavailable']) {
      replies.push({ status: 200, body: { ok: false, error } });
      expect(await failure(api().postMessage(post))).toEqual({ error, notSent: false });
    }
    replies.push({ status: 403, body: {} });
    expect(await failure(api().postMessage(post))).toEqual({ error: 'http_403', notSent: true });
    replies.push({ status: 500, body: {} });
    expect(await failure(api().postMessage(post))).toEqual({ error: 'http_500', notSent: false });
    replies.push({ status: 502, body: {} });
    expect(await failure(api().postMessage(post))).toEqual({ error: 'http_502', notSent: false });
    replies.push({ status: 200, body: null, raw: 'not json' });
    expect(await failure(api().postMessage(post))).toEqual({ error: 'bad_response', notSent: false });
    replies.push({ status: 200, body: { ok: true } }); // posted, but no ts to name it by
    expect(await failure(api().postMessage(post))).toEqual({ error: 'bad_response', notSent: false });
    seen.length = 0;
    sleeps.length = 0;
    // A 429 is a refusal: not sent, and not retried (a backoff could outlive the stuck sweep's cutoff or a halt, D-268).
    replies.push({ status: 429, body: {}, headers: { 'retry-after': '2' } });
    expect(await failure(api().postMessage(post))).toEqual({ error: 'http_429', notSent: true });
    expect(seen).toHaveLength(1);
    expect(sleeps).toEqual([]);
    // A timeout may have posted: ambiguous.
    const slow = fetchSlackWebApi({ userToken: 'x', baseUrl: base, writeTimeoutMs: 1,
      fetch: ((_u: unknown, init?: RequestInit) => new Promise((_r, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch });
    expect(await failure(slow.postMessage(post))).toEqual({ error: 'request_failed', notSent: false });
  });

  it('a refused connection provably posted nothing', async () => {
    const dead = createServer();
    await new Promise<void>((r) => dead.listen(0, '127.0.0.1', r));
    const port = (dead.address() as AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));
    const w = fetchSlackWebApi({ userToken: 'x', baseUrl: `http://127.0.0.1:${port}/api` });
    expect(await failure(w.postMessage(post))).toEqual({ error: 'econnrefused', notSent: true });
  });

  it('reacts (already_reacted is success) and reads reactions and history with metadata for reconcile', async () => {
    replies.push({ status: 200, body: { ok: false, error: 'already_reacted' } });
    await api().addReaction('C1', '1.000001', 'thumbsup');
    expect(Object.fromEntries(new URLSearchParams(seen[0]?.body))).toEqual({ channel: 'C1', timestamp: '1.000001', name: 'thumbsup' });
    replies.push({ status: 200, body: { ok: false, error: 'invalid_name' } });
    expect(await failure(api().addReaction('C1', '1.000001', 'nope'))).toEqual({ error: 'invalid_name', notSent: true });
    replies.push({ status: 200, body: { ok: true, type: 'message', message: { ts: '1.000001', reactions: [{ name: 'eyes', users: [OWNER], count: 1 }] } } });
    expect(await api().reactions('C1', '1.000001')).toEqual([{ name: 'eyes', users: [OWNER] }]);
    expect(Object.fromEntries(new URL(seen[2]?.url ?? '', base).searchParams)).toEqual({ channel: 'C1', timestamp: '1.000001', full: 'true' });
    replies.push({ status: 200, body: { ok: true, messages: [] } }, { status: 200, body: { ok: true, messages: [] } });
    await api().historyFrom('C1', '1796115000.000000', null);
    await api().repliesFrom('C1', '1796115600.000100', '1796115000.000000', 'c9');
    expect(Object.fromEntries(new URL(seen[3]?.url ?? '', base).searchParams)).toEqual({ channel: 'C1', oldest: '1796115000.000000',
      inclusive: 'true', include_all_metadata: 'true', limit: '200' });
    expect(Object.fromEntries(new URL(seen[4]?.url ?? '', base).searchParams)).toEqual({ channel: 'C1', ts: '1796115600.000100',
      oldest: '1796115000.000000', inclusive: 'true', include_all_metadata: 'true', limit: '200', cursor: 'c9' });
  });
});

// ─────────────────────────────── live database ───────────────────────────────

/** A scripted Slack: conversations with messages; history honours `oldest` and pages two messages at a time. */
class FakeSlack implements SlackWebApi {
  convs: { conv: SlackConversation; messages: Record<string, unknown>[]; replies?: Record<string, Record<string, unknown>[]> }[] = [];
  historyCalls: { channel: string; oldest: string }[] = [];
  sockets = 0;
  failHistory = false;
  async authTest() {
    return { teamId: TEAM, userId: OWNER, url: TEAM_URL };
  }
  async openSocketUrl() {
    this.sockets++;
    return `wss://fake/${this.sockets}`;
  }
  async listConversations(cursor: string | null) {
    const i = cursor === null ? 0 : Number(cursor);
    const page = this.convs.slice(i, i + 2).map((c) => c.conv);
    return { conversations: page, next: i + 2 < this.convs.length ? String(i + 2) : null };
  }
  async history(channel: string, oldest: string, cursor: string | null) {
    if (cursor === null) this.historyCalls.push({ channel, oldest });
    if (this.failHistory) throw new SlackApiError('conversations.history', 'ratelimited');
    const all = (this.convs.find((c) => c.conv.id === channel)?.messages ?? [])
      .filter((m) => compareTs(String(m['ts']), oldest) > 0)
      .sort((a, b) => compareTs(String(b['ts']), String(a['ts']))); // newest first
    const i = cursor === null ? 0 : Number(cursor);
    return { messages: all.slice(i, i + 2), next: i + 2 < all.length ? String(i + 2) : null };
  }
  async replies(channel: string, threadTs: string, oldest: string) {
    const r = this.convs.find((c) => c.conv.id === channel)?.replies?.[threadTs] ?? [];
    return { messages: r.filter((m) => compareTs(String(m['ts']), oldest) > 0), next: null };
  }
}

const msg = (ts: string, user: string, text: string, extra: Record<string, unknown> = {}) => ({ type: 'message', ts, user, text, ...extra });

describe.skipIf(!TEST_DB_URL)('Slack ingestion (live database)', () => {
  let db: FreshDb;
  const NOW = new Date('2026-12-01T10:00:00Z');

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`
      INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by) VALUES
        ('slack-test', 'slack', ${SRC.account}, 'synthetic', ARRAY['in'], 'active', 'seed'),
        ('slack-paused', 'slack', ${SRC.account}, 'synthetic', ARRAY['in'], 'paused', 'seed'),
        ('slack-other', 'slack', 'T0OTHER01/U0OWNER01', 'synthetic', ARRAY['in'], 'active', 'seed'),
        ('slack-out', 'slack', ${SRC.account}, 'synthetic', ARRAY['out'], 'active', 'seed')`; // no direction check (D-239)
  });
  afterAll(async () => {
    await db.drop();
  });
  beforeEach(async () => {
    await db.sql`DELETE FROM raw_inbound`;
    await db.sql`DELETE FROM source_cursors WHERE source_id = 'slack-test'`;
  });

  const rawCount = async () => Number((await db.sql`SELECT count(*)::int AS n FROM raw_inbound WHERE source_id = 'slack-test'`)[0]?.['n']);
  const cursor = async (ch: string) => (await db.sql<{ value: string }[]>`
    SELECT value FROM source_cursors WHERE source_id = 'slack-test' AND cursor_key = ${cursorKey(ch)}`)[0]?.value ?? null;
  const auth = { teamId: TEAM, userId: OWNER, url: TEAM_URL };

  it('refuses to start without an active source for this exact account; directions are not checked (plan T3)', async () => {
    await expect(loadSlackSource(db.sql, 'nope', auth)).rejects.toThrow(/not found/);
    await expect(loadSlackSource(db.sql, 'sim', auth)).rejects.toThrow(/not a slack source/);
    await expect(loadSlackSource(db.sql, 'slack-paused', auth)).rejects.toThrow(/paused/);
    await expect(loadSlackSource(db.sql, 'slack-other', auth)).rejects.toThrow(/another account/);
    expect(await loadSlackSource(db.sql, 'slack-out', auth)).toEqual({ ...SRC, id: 'slack-out' });
    expect(await loadSlackSource(db.sql, 'slack-test', auth)).toEqual(SRC);
  });

  it('stores each event once; redeliveries and other workspaces are not stored', async () => {
    const payload = envelope('channel-message').payload;
    expect(await ingestEvent(db.sql, SRC, payload)).toBe('stored');
    expect(await ingestEvent(db.sql, SRC, { ...payload, event_id: 'Ev0SYNTHRETRY' })).toBe('duplicate');
    expect(await ingestEvent(db.sql, SRC, { ...payload, team_id: 'T0OTHER01' })).toBe('ignored');
    expect(await ingestEvent(db.sql, SRC, { ...payload, event: { type: 'reaction_added' } })).toBe('ignored');
    for (const f of ['thread-reply', 'owner-dm', 'message-changed', 'message-deleted']) {
      expect(await ingestEvent(db.sql, SRC, envelope(f).payload)).toBe('stored');
    }
    const [row] = await db.sql<{ account: string; external_id: string; payload: unknown }[]>`
      SELECT account, external_id, payload FROM raw_inbound WHERE external_id = 'C0RUNTIME1:1796115600.000100'`;
    expect(row?.account).toBe(SRC.account);
    expect(row?.payload).toMatchObject({ via: 'events', event_id: 'Ev0SYNTH0001', message: { team: TEAM } }); // Slack's fields kept as sent
    expect(normalizeSlack(row?.payload)).toMatchObject({ direction: 'in', mentionsOwner: true });
    expect(await rawCount()).toBe(5);
  });

  it('sweeps the whole history on the first run, then after the cursor, with thread replies (D-321)', async () => {
    const f = new FakeSlack();
    const old = '1795000000.000100'; // weeks old: the first sweep reads it too (no lookback window)
    f.convs = [
      { conv: { id: 'C0RUNTIME1', type: 'channel' }, messages: [
        msg(old, 'U0ALEX001', 'ancient'),
        msg('1796115600.000100', 'U0ALEX001', 'did it ship?', { thread_ts: '1796115600.000100', reply_count: 1, latest_reply: '1796115660.000200' }),
        msg('1796115700.000300', OWNER, 'standup in 5', {}),
        msg('1796115800.000400', 'U0SAM0001', 'ok'),
      ], replies: { '1796115600.000100': [
        msg('1796115600.000100', 'U0ALEX001', 'did it ship?', { thread_ts: '1796115600.000100' }),
        msg('1796115660.000200', OWNER, 'yes, this morning', { thread_ts: '1796115600.000100' }),
      ] } },
      { conv: { id: 'D0ALEX0001', type: 'im' }, messages: [msg('1796115750.000500', 'U0ALEX001', 'thanks!')] },
      { conv: { id: 'G0GROUP001', type: 'mpim' }, messages: [] },
    ];
    // The live path already stored one of these messages: the sweep must not store it twice.
    expect(await ingestEvent(db.sql, SRC, envelope('channel-message').payload)).toBe('stored');

    const r = await sweepHistory(db.sql, SRC, f, { now: NOW });
    expect(r).toEqual({ conversations: 3, stored: 5, duplicates: 1, incomplete: [] });
    expect(await rawCount()).toBe(6);
    expect(await cursor('C0RUNTIME1')).toBe('1796115800.000400');
    expect(await cursor('D0ALEX0001')).toBe('1796115750.000500');
    expect(await cursor('G0GROUP001')).toBeNull();
    expect(f.historyCalls[0]).toEqual({ channel: 'C0RUNTIME1', oldest: '0' });

    // The owner's thread reply came only from the sweep, and is outbound.
    const [reply] = await db.sql<{ payload: unknown }[]>`SELECT payload FROM raw_inbound WHERE external_id = 'C0RUNTIME1:1796115660.000200'`;
    expect(normalizeSlack(reply?.payload)).toMatchObject({ direction: 'out',
      threadKey: 'slack:T0SYNTH01:C0RUNTIME1:1796115600.000100' });

    // Second sweep starts at the cursor and finds only what is new.
    f.historyCalls.length = 0;
    f.convs[0]?.messages.push(msg('1796115900.000600', 'U0ALEX001', 'one more thing'));
    expect(await sweepHistory(db.sql, SRC, f, { now: NOW })).toMatchObject({ stored: 1, duplicates: 0 });
    expect(f.historyCalls[0]).toEqual({ channel: 'C0RUNTIME1', oldest: '1796115800.000400' });
    expect(await cursor('C0RUNTIME1')).toBe('1796115900.000600');
  });

  it('a busy conversation is read to its end (no page cap); a failing one keeps its cursor and blocks no other', async () => {
    const f = new FakeSlack();
    f.convs = [
      { conv: { id: 'C0BUSY0001', type: 'channel' }, messages: Array.from({ length: 5 }, (_, i) => msg(`17961156${i}0.000000`, 'U0ALEX001', `m${i}`)) },
      { conv: { id: 'D0ALEX0001', type: 'im' }, messages: [msg('1796115750.000500', 'U0ALEX001', 'thanks!')] },
    ];
    const r = await sweepHistory(db.sql, SRC, f, { now: NOW }); // 3 pages of 2 messages
    expect(r).toMatchObject({ stored: 6, incomplete: [] });
    expect(await cursor('C0BUSY0001')).toBe('1796115640.000000');
    expect(await cursor('D0ALEX0001')).toBe('1796115750.000500');
    f.failHistory = true;
    expect(await sweepHistory(db.sql, SRC, f, { now: NOW })).toMatchObject({ stored: 0, incomplete: ['C0BUSY0001', 'D0ALEX0001'] });
    expect(await cursor('D0ALEX0001')).toBe('1796115750.000500');
    expect(await cursor('C0BUSY0001')).toBe('1796115640.000000');
  });

  it('the connector loop: sweep on hello, store then ack, reconnect on disconnect, stop on abort', async () => {
    const f = new FakeSlack();
    f.convs = [{ conv: { id: 'D0ALEX0001', type: 'im' }, messages: [msg('1796115750.000500', 'U0ALEX001', 'thanks!')] }];
    const sent: string[] = [];
    const stop = new AbortController();
    let connections = 0;
    const transport: SocketTransport = {
      async connect(_url: string, h: SocketHandlers): Promise<SocketConn> {
        connections++;
        const n = connections;
        const conn = { send: (t: string) => sent.push(t), close: () => h.onClose() };
        setTimeout(() => {
          h.onMessage(frame('hello'));
          if (n === 1) {
            h.onMessage(frame('owner-dm'));
            h.onMessage(frame('owner-dm')); // a redelivery: stored once, acked twice
            h.onMessage(frame('disconnect'));
          } else {
            h.onMessage(frame('channel-message'));
            setTimeout(() => stop.abort(), 50);
          }
        }, 0);
        return conn;
      },
    };
    await runSlackConnector({ sql: db.sql, sourceId: 'slack-test', web: f, transport, log: silent, signal: stop.signal,
      now: () => NOW, sleep: async () => {} });
    expect(connections).toBe(2);
    expect(f.sockets).toBe(2);
    expect(sent).toEqual([JSON.stringify({ envelope_id: 'env-0003' }), JSON.stringify({ envelope_id: 'env-0003' }),
      JSON.stringify({ envelope_id: 'env-0001' })]);
    const ids = (await db.sql<{ external_id: string }[]>`SELECT external_id FROM raw_inbound ORDER BY external_id`).map((r) => r.external_id);
    expect(ids).toEqual(['C0RUNTIME1:1796115600.000100', 'D0ALEX0001:1796115720.000300', 'D0ALEX0001:1796115750.000500']);
    expect(await cursor('D0ALEX0001')).toBe('1796115750.000500');
  });

  it('never starts for a source it may not read', async () => {
    const stop = new AbortController();
    const never: SocketTransport = { connect: () => Promise.reject(new Error('must not connect')) };
    await expect(runSlackConnector({ sql: db.sql, sourceId: 'slack-paused', web: new FakeSlack(), transport: never, log: silent,
      signal: stop.signal })).rejects.toThrow(/paused/);
  });
});

