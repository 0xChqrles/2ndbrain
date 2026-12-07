// The Telegram account send executor (plan commit 12, H1/H3; ACTIONS §9.3, §9.6; D-271): params, random_id from the
// idem key, execute's clean failures and ambiguous ends, reconcile (capture stream, history, twins, settling window),
// the mtcute surface (one attempt with no retry, error classes, the answer's message, the history window), and,
// through the real gateway on a live database, at most once under ambiguous failures and simulated crashes, halt,
// the per-network send cap and the existing-conversation rule. A scripted account (test/support/telegram-send-mock.ts)
// and a scripted mtcute client stand in; Telegram is never called.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { Long, tl, type TelegramClient } from '@mtcute/node';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TelegramSendError } from '../src/conn/telegram/api.js';
import { mtcuteTelegramSend, TELEGRAM_READ_CALL, TELEGRAM_SEND_TIMEOUT_MS } from '../src/conn/telegram/mtproto.js';
import { normalizeTelegram } from '../src/conn/telegram/normalize.js';
import { gateRegistry } from '../src/gate/actions.js';
import { openSession, propose, recoverAtBoot, reconcileStuck, runOutbox, SEND_CAPS, type GateDeps } from '../src/gate/gateway.js';
import { NotSentError, type ReconcileCtx } from '../src/gate/registry.js';
import { TELEGRAM_SETTLE_MS, TelegramMessageSendParams, telegramMessageSend, telegramObjectKey, telegramRandomId,
  telegramTopicOf } from '../src/gate/telegram.js';
import type { JsonObject } from '../src/core/hash.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { FakeTelegramSend, TG_OWNER, type TgSendMode } from './support/telegram-send-mock.js';

const PEER = '5000000002'; // Alex's private chat
const CONV = `telegram:${PEER}`;
const GROUP = '-1001700000001';
const IDEM = Buffer.from('00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff', 'hex');
const noRows = (async () => []) as never; // a capture stream with nothing stored, no claimed refs

const spec = (fake: FakeTelegramSend | null) => telegramMessageSend(fake ? { account: async () => fake } : null);
const params = (over: Partial<TelegramMessageSendParams> = {}): TelegramMessageSendParams =>
  ({ conversation: CONV, topic_id: null, reply_to_msg_id: null, text: 'On it.', ...over });
const ctx = (over: Partial<ReconcileCtx> = {}): ReconcileCtx => ({ sql: noRows, idemKey: IDEM, domain: 'personal',
  startedAt: new Date(Date.now() - 10 * 60_000), now: new Date(), ...over });

describe('Telegram action params and the idem mapping', () => {
  it('names a chat by the connector key; topic and reply ids are positive or null; blank text is refused', () => {
    expect(TelegramMessageSendParams.safeParse(params()).success).toBe(true);
    expect(TelegramMessageSendParams.safeParse(params({ conversation: `telegram:${GROUP}`, topic_id: 7, reply_to_msg_id: 42 })).success).toBe(true);
    for (const bad of [{ conversation: 'telegram:abc' }, { conversation: 'slack:T1:C1' }, { conversation: 'telegram:0' },
      { text: '   ' }, { text: 'x'.repeat(4097) }, { topic_id: 0 }, { reply_to_msg_id: -1 }]) {
      expect(TelegramMessageSendParams.safeParse(params(bad as Partial<TelegramMessageSendParams>)).success, JSON.stringify(bad)).toBe(false);
    }
    expect(TelegramMessageSendParams.safeParse({ ...params(), extra: 1 }).success).toBe(false);
  });

  it('random_id is bytes 0–7 of the idem key, signed; stable; distinct across keys; never 0', () => {
    expect(telegramRandomId(IDEM)).toBe(IDEM.readBigInt64LE(0));
    expect(telegramRandomId(Buffer.from(IDEM))).toBe(telegramRandomId(IDEM));
    const other = Buffer.from(IDEM);
    other[0] = 0xff;
    expect(telegramRandomId(other)).not.toBe(telegramRandomId(IDEM));
    const zero = Buffer.concat([Buffer.alloc(8), IDEM.subarray(8)]);
    expect(telegramRandomId(zero)).toBe(IDEM.readBigInt64LE(8));
    fc.assert(fc.property(fc.uint8Array({ minLength: 32, maxLength: 32 }), (b) => {
      const r = telegramRandomId(Buffer.from(b));
      return r >= -(2n ** 63n) && r < 2n ** 63n;
    }));
  });

  it('the thread key gives the forum topic; the object key is normalize\'s', () => {
    expect(telegramTopicOf(`telegram:${GROUP}`, `telegram:${GROUP}`)).toEqual({ topic_id: null });
    expect(telegramTopicOf(`telegram:${GROUP}`, `telegram:${GROUP}:t7`)).toEqual({ topic_id: 7 });
    expect(telegramTopicOf(`telegram:${GROUP}`, `telegram:${GROUP}9:t7`)).toBeNull();
    expect(telegramTopicOf(CONV, 'telegram:5000000003')).toBeNull();
    expect(telegramObjectKey(PEER, 12)).toBe(`${CONV}:12`);
  });
});

describe('Telegram execute', () => {
  it('sends once with random_id from the idem key; external_ref is the echo\'s object key; the result holds no text', async () => {
    const fake = new FakeTelegramSend();
    const r = await spec(fake).execute(params({ text: 'Sent from sbrain.' }), { sql: noRows, idemKey: IDEM, domain: 'personal' });
    expect(fake.messages).toHaveLength(1);
    expect(fake.messages[0]).toMatchObject({ peer: PEER, text: 'Sent from sbrain.', randomId: telegramRandomId(IDEM) });
    expect(r.externalRef).toBe(`${CONV}:${fake.messages[0]!.id}`);
    expect(JSON.stringify(r.result)).not.toContain('Sent from sbrain');
    expect(normalizeTelegram(fake.echo(fake.messages[0]!))?.objectKey).toBe(r.externalRef);
  });

  it('fails cleanly, sending nothing: no session, an unusable session, an unknown chat, a refusal, a halt', async () => {
    await expect(spec(null).execute(params(), { sql: noRows, idemKey: IDEM, domain: 'personal' })).rejects.toBeInstanceOf(NotSentError);
    const down = telegramMessageSend({ account: async () => { throw new Error('AUTH_KEY_UNREGISTERED'); } });
    await expect(down.execute(params(), { sql: noRows, idemKey: IDEM, domain: 'personal' })).rejects.toBeInstanceOf(NotSentError);
    const fake = new FakeTelegramSend();
    fake.unknownPeers.add(PEER);
    await expect(spec(fake).execute(params(), { sql: noRows, idemKey: IDEM, domain: 'personal' })).rejects.toBeInstanceOf(NotSentError);
    fake.unknownPeers.clear();
    fake.mode = 'refused';
    await expect(spec(fake).execute(params(), { sql: noRows, idemKey: IDEM, domain: 'personal' })).rejects.toBeInstanceOf(NotSentError);
    fake.mode = 'ok';
    await expect(spec(fake).execute(params(), { sql: noRows, idemKey: IDEM, domain: 'personal', halted: async () => true }))
      .rejects.toThrow(/halted/);
    expect(fake.posts).toBe(0);
  });

  it('a maybe-sent end is a plain error (→ unknown): lost answer, timeout, RANDOM_ID_DUPLICATE', async () => {
    for (const mode of ['sent_then_error', 'error_before_send', 'random_id_duplicate'] as TgSendMode[]) {
      const fake = new FakeTelegramSend();
      fake.mode = mode;
      const err = await spec(fake).execute(params(), { sql: noRows, idemKey: IDEM, domain: 'personal' }).catch((e: unknown) => e);
      expect(err, mode).toBeInstanceOf(Error);
      expect(err, mode).not.toBeInstanceOf(NotSentError);
    }
  });

  it('is unavailable in the synthetic world; derive names the conversation key; the card says where', () => {
    const s = spec(null);
    expect(s.unavailable?.(params(), { recipients: [], urls: [], mentions: [] }, { domain: 'synthetic' })).toBe('no_executor_for_domain');
    expect(s.unavailable?.(params(), { recipients: [], urls: [], mentions: [] }, { domain: 'personal' })).toBeNull();
    expect(s.derive(params({ text: 'see https://example.com' }), { domain: 'personal' }))
      .toEqual({ recipients: [CONV], urls: ['https://example.com'], mentions: [] });
    expect(s.render(params({ conversation: `telegram:${GROUP}`, topic_id: 7, reply_to_msg_id: 42 }), { recipients: [], urls: [], mentions: [] },
      { timeZone: 'UTC' })).toEqual([`Send on Telegram to telegram:${GROUP} (topic 7, replying to message 42):`, '> On it.']);
    expect(s.network).toBe('telegram');
  });
});

describe('Telegram reconcile: a lookup, never a send', () => {
  it('finds the owner\'s message with this text in the chat\'s history', async () => {
    const fake = new FakeTelegramSend();
    fake.add({ peer: PEER, text: 'something else' });
    const m = fake.add({ peer: PEER, text: 'On it.' });
    fake.add({ peer: PEER, text: 'On it.', out: false }); // Alex quoting it is not the owner's
    expect(await spec(fake).reconcile!(params({ text: '  On it. ' }), ctx())).toEqual({ status: 'sent', externalRef: `${CONV}:${m.id}` });
    expect(fake.requests).toBe(0);
  });

  it('in a forum the topic must match; a twin another execution recorded is that send\'s; two twins left are no verdict', async () => {
    const fake = new FakeTelegramSend();
    const g = `telegram:${GROUP}`;
    fake.add({ peer: GROUP, text: 'On it.', topicId: 3 });
    expect(await spec(fake).reconcile!(params({ conversation: g, topic_id: 7 }), ctx())).toEqual({ status: 'not_sent' });
    const a = fake.add({ peer: GROUP, text: 'On it.', topicId: 7 });
    const b = fake.add({ peer: GROUP, text: 'On it.', topicId: 7 });
    expect(await spec(fake).reconcile!(params({ conversation: g, topic_id: 7 }), ctx())).toEqual({ status: 'unknown' });
    const claimedA = (async () => [{ external_ref: `${g}:${a.id}` }]) as never;
    expect(await spec(fake).reconcile!(params({ conversation: g, topic_id: 7 }), ctx({ sql: claimedA })))
      .toEqual({ status: 'sent', externalRef: `${g}:${b.id}` });
  });

  it('absent: not_sent once the settling window passed, unknown before it (a send in flight at a crash)', async () => {
    const fake = new FakeTelegramSend();
    const now = new Date();
    expect(await spec(fake).reconcile!(params(), ctx({ startedAt: new Date(now.getTime() - TELEGRAM_SETTLE_MS + 1000), now })))
      .toEqual({ status: 'unknown' });
    expect(await spec(fake).reconcile!(params(), ctx({ startedAt: new Date(now.getTime() - TELEGRAM_SETTLE_MS), now })))
      .toEqual({ status: 'not_sent' });
  });

  it('a window too long to list, a read error, no session: no verdict', async () => {
    const fake = new FakeTelegramSend();
    fake.pageSize = 2;
    for (let i = 0; i < 12; i++) fake.add({ peer: PEER, text: `noise ${i}` });
    expect(await spec(fake).reconcile!(params(), ctx())).toEqual({ status: 'unknown' });
    const down = new FakeTelegramSend();
    down.readsFail = true;
    await expect(spec(down).reconcile!(params(), ctx())).rejects.toThrow(); // the gate takes a throw as unknown
    expect(await spec(null).reconcile!(params(), ctx())).toEqual({ status: 'unknown' });
  });
});

/** A scripted mtcute client for mtcuteTelegramSend: `call` answers by method, records every request and option. */
function fakeClient(answers: Record<string, (req: Record<string, unknown>) => unknown>, known: Set<number> = new Set([Number(PEER)])) {
  const calls: { req: Record<string, unknown>; opts: unknown }[] = [];
  const handled: unknown[] = [];
  const c = {
    calls, handled,
    async call(req: Record<string, unknown>, opts?: unknown) {
      calls.push({ req, opts });
      const a = answers[req['_'] as string];
      if (!a) throw new Error(`unexpected call ${String(req['_'])}`);
      return a(req);
    },
    async resolvePeer(id: number) {
      if (!known.has(id)) throw new Error('MtPeerNotFoundError');
      return { _: 'inputPeerUser', userId: id, accessHash: Long.ZERO };
    },
    handleClientUpdate(u: unknown) { handled.push(u); },
  };
  return { fake: c, client: c as unknown as TelegramClient };
}

describe('mtcuteTelegramSend: one messages.sendMessage, never retried', () => {
  const opts = { randomId: -1234567890123456789n, replyTo: 42, topicId: 7 };

  it('passes random_id, the reply and topic, and asks mtcute for no retry, no flood sleep and a timeout', async () => {
    const { fake, client } = fakeClient({ 'messages.sendMessage': () => ({ _: 'updateShortSentMessage', id: 501, date: 1796115600, pts: 1, ptsCount: 1 }) });
    expect(await mtcuteTelegramSend(client).sendText(PEER, 'hi', opts)).toEqual({ id: 501, date: 1796115600 });
    expect(fake.calls).toHaveLength(1);
    const { req, opts: o } = fake.calls[0]!;
    expect(req).toMatchObject({ _: 'messages.sendMessage', message: 'hi', replyTo: { _: 'inputReplyToMessage', replyToMsgId: 42, topMsgId: 7 } });
    expect(Long.isLong(req['randomId'])).toBe(true);
    expect((req['randomId'] as Long).toString()).toBe('-1234567890123456789');
    expect(o).toEqual({ maxRetryCount: 0, floodSleepThreshold: 0, timeout: TELEGRAM_SEND_TIMEOUT_MS });
    // No reply and no topic: no reply header at all.
    await mtcuteTelegramSend(client).sendText(PEER, 'hi', { ...opts, replyTo: null, topicId: null });
    expect(fake.calls[1]!.req['replyTo']).toBeUndefined();
  });

  it('an updates answer: the id updateMessageID maps our random_id to, handed to the updates manager', async () => {
    const rid = Long.fromString(opts.randomId.toString());
    const other = { _: 'message', id: 600, out: true, date: 1, message: 'x', peerId: { _: 'peerUser', userId: Number(PEER) } };
    const ours = { ...other, id: 601, date: 1796115601 };
    const res = { _: 'updates', date: 1796115602, seq: 0, users: [], chats: [], updates: [
      { _: 'updateNewMessage', message: other, pts: 1, ptsCount: 1 },
      { _: 'updateNewMessage', message: ours, pts: 2, ptsCount: 1 },
      { _: 'updateMessageID', id: 601, randomId: rid }] };
    const { fake, client } = fakeClient({ 'messages.sendMessage': () => res });
    expect(await mtcuteTelegramSend(client).sendText(PEER, 'hi', opts)).toEqual({ id: 601, date: 1796115601 });
    expect(fake.handled).toEqual([res]);
    // An answer without our message: it went out, its id is unknown → maybe sent.
    const empty = fakeClient({ 'messages.sendMessage': () => ({ _: 'updates', date: 0, seq: 0, users: [], chats: [], updates: [] }) });
    await expect(mtcuteTelegramSend(empty.client).sendText(PEER, 'hi', opts)).rejects.toMatchObject({ notSent: false, code: 'no_message_in_answer' });
  });

  it('refusals are not sent; internal errors, RANDOM_ID_DUPLICATE and timeouts may have sent', async () => {
    // mtcute ends a call whose `timeout` ran out as RpcError(400, 'TIMEOUT') (session-connection _cancelRpc), even when
    // the request already went out: a 400 that is not a refusal (D-272).
    const cases: [unknown, boolean][] = [
      [new tl.RpcError(400, 'TIMEOUT'), false],
      [new tl.RpcError(400, 'PEER_ID_INVALID'), true], [new tl.RpcError(403, 'CHAT_WRITE_FORBIDDEN'), true],
      [new tl.RpcError(420, 'FLOOD_WAIT_%d'), true], [new tl.RpcError(401, 'AUTH_KEY_UNREGISTERED'), true],
      [new tl.RpcError(406, 'AUTH_KEY_DUPLICATED'), true],
      [new tl.RpcError(500, 'RANDOM_ID_DUPLICATE'), false], [new tl.RpcError(400, 'RANDOM_ID_DUPLICATE'), false],
      [new tl.RpcError(500, 'INTERNAL'), false], [new tl.RpcError(-503, 'Timeout'), false],
      [Object.assign(new Error('timeout'), { name: 'MtTimeoutError' }), false], [new Error('socket closed'), false],
    ];
    for (const [thrown, notSent] of cases) {
      const { client } = fakeClient({ 'messages.sendMessage': () => { throw thrown; } });
      const err = await mtcuteTelegramSend(client).sendText(PEER, 'hi', opts).catch((e: unknown) => e);
      expect(err, String(thrown)).toBeInstanceOf(TelegramSendError);
      expect((err as TelegramSendError).notSent, String(thrown)).toBe(notSent);
    }
  });

  it('a chat not cached: one dialogs sweep, then resolve; still unknown → not sent, no request; a halt → no request', async () => {
    const known = new Set<number>();
    const { fake, client } = fakeClient({
      'messages.getDialogs': () => { known.add(Number(PEER)); return { _: 'messages.dialogs', dialogs: [], messages: [], users: [], chats: [] }; },
      'messages.sendMessage': () => ({ _: 'updateShortSentMessage', id: 9, date: 1, pts: 1, ptsCount: 1 }),
    }, known);
    const send = mtcuteTelegramSend(client);
    expect(await send.sendText(PEER, 'hi', opts)).toEqual({ id: 9, date: 1 });
    expect(fake.calls.map((c) => c.req['_'])).toEqual(['messages.getDialogs', 'messages.sendMessage']);
    expect(fake.calls[0]!.opts).toEqual(TELEGRAM_READ_CALL); // the sweep is bounded: it never holds the outbox
    await expect(send.sendText('5000000099', 'hi', opts)).rejects.toMatchObject({ notSent: true, code: 'peer_not_found' });
    await expect(send.sendText(PEER, 'hi', { ...opts, beforeSend: async () => true })).rejects.toMatchObject({ notSent: true, code: 'halted' });
    expect(fake.calls.filter((c) => c.req['_'] === 'messages.sendMessage')).toHaveLength(1);
  });

  it('ownMessagesSince: the owner\'s messages back to the date, with their topic; complete or not', async () => {
    const msg = (id: number, date: number, out: boolean, topic?: number) => ({ _: 'message', id, date, out, message: `m${id}`,
      peerId: { _: 'peerChannel', channelId: 1700000001 },
      ...(topic ? { replyTo: { _: 'messageReplyHeader', forumTopic: true, replyToMsgId: topic } } : {}) });
    const pages = [
      { _: 'messages.channelMessages', messages: Array.from({ length: 100 }, (_, i) => msg(300 - i, 2000, i % 2 === 0, 7)), users: [], chats: [] },
      { _: 'messages.channelMessages', messages: [msg(200, 1500, true), msg(199, 900, true)], users: [], chats: [] },
    ];
    let n = 0;
    const { fake, client } = fakeClient({ 'messages.getHistory': () => pages[n++] }, new Set([Number(GROUP)]));
    const r = await mtcuteTelegramSend(client).ownMessagesSince(GROUP, 1000, 5);
    expect(r.complete).toBe(true);
    expect(r.messages).toHaveLength(51);
    expect(r.messages[0]).toEqual({ id: 300, date: 2000, text: 'm300', topicId: 7 });
    expect(r.messages[50]).toEqual({ id: 200, date: 1500, text: 'm200', topicId: null });
    expect(fake.calls[1]!.req).toMatchObject({ offsetId: 201 });
    expect(fake.calls.every((c) => c.opts === TELEGRAM_READ_CALL)).toBe(true); // bounded: never holds the sweep
    n = 0;
    expect((await mtcuteTelegramSend(client).ownMessagesSince(GROUP, 1000, 1)).complete).toBe(false);
  });
});

describe.skipIf(!TEST_DB_URL)('Telegram sends through the gateway (live database)', () => {
  let db: FreshDb;
  let fake: FakeTelegramSend;
  let now = new Date('2026-12-01T09:00:00Z');
  let dir: string;
  let deps: GateDeps;
  let n = 0;

  beforeAll(async () => {
    db = await freshDb();
    dir = mkdtempSync(join(tmpdir(), 'sbrain-telegram-send-'));
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('cos', 'cos', 'step', '{}', ${'0'.repeat(64)})`;
    await db.sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by)
                 VALUES ('tg', 'telegram_user', ${TG_OWNER}, 'personal', ARRAY['in'], 'active', 'owner')`;
    await inbound(CONV, 1);
    await inbound(`telegram:${GROUP}:t7`, 2, `telegram:${GROUP}:2`);
  });
  afterAll(async () => {
    const [r] = await db.sql<{ broken: string | null }[]>`SELECT audit_verify()::text AS broken`;
    expect(r?.broken).toBeNull();
    rmSync(dir, { recursive: true, force: true });
    await db.drop();
  });
  beforeEach(async () => {
    fake = new FakeTelegramSend();
    now = new Date('2026-12-01T09:00:00Z');
    deps = { registry: gateRegistry({ telegram: { account: async () => fake } }), timeZone: 'UTC', now: () => now,
      haltSentinel: join(dir, 'halt') };
    // Each test starts with an empty hour: earlier tests' executions are pushed out of the cap's window.
    await db.sql`UPDATE executions SET started_at = started_at - interval '2 days' WHERE started_at IS NOT NULL`;
  });

  /** An inbound message someone else wrote in the conversation: it exists (the existing-conversation rule). */
  async function inbound(threadKey: string, id: number, objectKey = `${threadKey}:${id}`) {
    await db.sql`
      INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, text, content_hash, origin)
      VALUES ('tg', 'personal', 'in', ${objectKey}, 1, ${now}, ${threadKey}, 'can you look?', ${Buffer.alloc(32)}, 'external')`;
  }

  /** A queued send (D-241: executes by default), unique per call so its idem key is too. */
  async function queued(over: Partial<TelegramMessageSendParams> = {}, d: GateDeps = deps) {
    const s = await openSession(db.sql, d, { agentId: 'cos', domain: 'personal', originChannel: 'event', ttlSeconds: 600, budgetTokens: 1 });
    n++;
    const p = await propose(db.sql, d, { sessionId: s.id, caseId: null, what: 'Answer Alex', why: 'He asked', recommend: 'Reply',
      idem: `tg-${n}`, actions: [{ type: 'telegram.message.send', params: { ...params({ text: `Reply ${n}.` }), ...over } as JsonObject }] });
    if (!p.ok) throw new Error(`propose failed: ${p.reason}`);
    expect(p.status).toBe('approved');
    return p.actionIds[0] ?? '';
  }
  const exec = async (actionId: string) => (await db.sql<{ status: string; external_ref: string | null; error: string | null;
    idem_key: Buffer; result: JsonObject | null }[]>`
    SELECT status, external_ref, error, idem_key, result FROM executions WHERE action_id = ${actionId}`)[0];
  /** A crash after the claim: the row is `executing`, as phase 1 left it, and phase 2 never finished. */
  const crashAfterClaim = async (actionId: string) => {
    await db.sql`UPDATE executions SET status = 'executing', started_at = ${now} WHERE action_id = ${actionId}`;
    await db.sql`UPDATE actions SET status = 'executing' WHERE id = ${actionId}`;
  };
  const textOf = async (actionId: string) =>
    (await db.sql<{ text: string }[]>`SELECT params->>'text' AS text FROM actions WHERE id = ${actionId}`)[0]!.text;

  it('a queued send posts once; its external_ref is the echo\'s object key; random_id comes from its idem key', async () => {
    const id = await queued();
    const out = await runOutbox(db.sql, deps);
    const m = fake.messages[0]!;
    expect(out).toEqual([{ actionId: id, status: 'succeeded', externalRef: `${CONV}:${m.id}` }]);
    const row = (await exec(id))!;
    expect(row).toMatchObject({ status: 'succeeded', result: { peer: PEER, message_id: m.id } });
    expect(m.randomId).toBe(telegramRandomId(row.idem_key));
    expect(await runOutbox(db.sql, deps)).toEqual([]);
    expect(fake.posts).toBe(1);
  });

  it('two outbox runs at once post once', async () => {
    const id = await queued();
    await Promise.all([runOutbox(db.sql, deps), runOutbox(db.sql, deps), runOutbox(db.sql, deps)]);
    expect((await exec(id))?.status).toBe('succeeded');
    expect(fake.requests).toBe(1);
  });

  it('posted, then the answer was lost → unknown → reconcile finds it → succeeded, never re-sent', async () => {
    fake.mode = 'sent_then_error';
    const id = await queued();
    expect((await runOutbox(db.sql, deps)).map((o) => o.status)).toEqual(['unknown']);
    expect(await runOutbox(db.sql, deps)).toEqual([]);
    fake.mode = 'ok';
    fake.readsFail = true; // Telegram still down for the lookup: stays unknown, nothing rewritten
    expect(await reconcileStuck(db.sql, deps)).toEqual([]);
    fake.readsFail = false;
    expect(await reconcileStuck(db.sql, deps)).toEqual([{ actionId: id, status: 'succeeded', externalRef: `${CONV}:${fake.messages[0]!.id}` }]);
    expect(fake.posts).toBe(1);
    expect(fake.requests).toBe(1);
  });

  it('ambiguous with nothing posted → unknown while settling → failed once settled; never re-sent', async () => {
    fake.mode = 'error_before_send';
    const id = await queued();
    expect((await runOutbox(db.sql, deps)).map((o) => o.status)).toEqual(['unknown']);
    expect(await reconcileStuck(db.sql, deps)).toEqual([]);
    now = new Date(now.getTime() + TELEGRAM_SETTLE_MS);
    expect(await reconcileStuck(db.sql, deps)).toEqual([{ actionId: id, status: 'failed', reason: 'reconcile:not_sent' }]);
    expect(fake.posts).toBe(0);
    expect(fake.requests).toBe(1);
  });

  it('mtcute\'s 400 TIMEOUT after Telegram posted → unknown → reconcile finds it → succeeded, never re-sent', async () => {
    const posted: Record<string, unknown>[] = [];
    const { fake: client, client: mt } = fakeClient({
      'messages.sendMessage': (req) => { posted.push(req); throw new tl.RpcError(400, 'TIMEOUT'); }, // the answer never came
      'messages.getHistory': () => ({ _: 'messages.messages', users: [], chats: [], messages: posted.map((r, i) => ({ _: 'message', id: 1_900_000 + i,
        date: Math.floor(Date.now() / 1000), out: true, message: r['message'], peerId: { _: 'peerUser', userId: Number(PEER) } })) }),
    });
    const real: GateDeps = { ...deps, registry: gateRegistry({ telegram: { account: async () => mtcuteTelegramSend(mt) } }) };
    const id = await queued({}, real);
    expect((await runOutbox(db.sql, real)).map((o) => [o.actionId, o.status])).toEqual([[id, 'unknown']]);
    expect(await runOutbox(db.sql, real)).toEqual([]);
    expect(await reconcileStuck(db.sql, real)).toEqual([{ actionId: id, status: 'succeeded', externalRef: `${CONV}:1900000` }]);
    expect(client.calls.filter((c) => c.req['_'] === 'messages.sendMessage')).toHaveLength(1);
  });

  it('an older unsettled twin owns the match: a later send of the same text waits for it, never takes its message', async () => {
    const text = 'Same words.';
    const c = await queued({ text });
    await crashAfterClaim(c);
    const y = await fake.sendText(PEER, text, { randomId: telegramRandomId((await exec(c))!.idem_key), replyTo: null, topicId: null });
    now = new Date(now.getTime() + 1000);
    const b = await queued({ text }); // a fresh proposal of the same words: nothing posted for it
    await crashAfterClaim(b);
    // C's lookup fails once (Telegram flaky): C stays unsettled while B is looked up in the same pass.
    let reads = 0;
    const flaky: GateDeps = { ...deps, registry: gateRegistry({ telegram: { account: async () => ({
      sendText: (...a) => fake.sendText(...a),
      ownMessagesSince: async (...a) => {
        if (reads++ === 0) throw new Error('telegram unreachable');
        return fake.ownMessagesSince(...a);
      },
    }) } }) };
    now = new Date(now.getTime() + TELEGRAM_SETTLE_MS);
    expect((await recoverAtBoot(db.sql, flaky)).reconciled).toEqual([
      { actionId: c, status: 'unknown', reason: 'reconcile:unknown' }, { actionId: b, status: 'unknown', reason: 'reconcile:unknown' }]);
    expect(await reconcileStuck(db.sql, flaky)).toEqual([
      { actionId: c, status: 'succeeded', externalRef: `${CONV}:${y.id}` }, { actionId: b, status: 'failed', reason: 'reconcile:not_sent' }]);
    expect(fake.posts).toBe(1);
    expect(fake.requests).toBe(1); // the crashed process's send; reconcile never sends
  });

  it('a refusal fails at once; no session fails cleanly; the synthetic world is refused at propose', async () => {
    fake.mode = 'refused';
    const id = await queued();
    expect(await runOutbox(db.sql, deps)).toEqual([{ actionId: id, status: 'failed', reason: 'not_sent' }]);
    const bare: GateDeps = { ...deps, registry: gateRegistry() };
    const id2 = await queued({}, bare);
    expect(await runOutbox(db.sql, bare)).toEqual([{ actionId: id2, status: 'failed', reason: 'not_sent' }]);
    const s = await openSession(db.sql, deps, { agentId: 'cos', domain: 'synthetic', originChannel: 'event', ttlSeconds: 600, budgetTokens: 1 });
    expect(await propose(db.sql, deps, { sessionId: s.id, caseId: null, what: 'w', why: 'y', recommend: 'r',
      actions: [{ type: 'telegram.message.send', params: params() as JsonObject }] }))
      .toMatchObject({ ok: false, denied: [{ seq: 0, reason: 'no_executor_for_domain' }] });
    expect(fake.posts).toBe(0);
  });

  it('crash after the claim (nothing sent): boot recovery waits out the settling window, then fails it', async () => {
    const id = await queued();
    await crashAfterClaim(id);
    expect((await recoverAtBoot(db.sql, deps)).reconciled).toEqual([{ actionId: id, status: 'unknown', reason: 'reconcile:unknown' }]);
    now = new Date(now.getTime() + TELEGRAM_SETTLE_MS + 1);
    expect(await reconcileStuck(db.sql, deps)).toEqual([{ actionId: id, status: 'failed', reason: 'reconcile:not_sent' }]);
    expect(await runOutbox(db.sql, deps)).toEqual([]);
    expect(fake.requests).toBe(0);
  });

  it('crash after the send (the outcome never recorded): boot recovery finds the message → succeeded, never re-sent', async () => {
    const id = await queued();
    await crashAfterClaim(id);
    const sent = await fake.sendText(PEER, await textOf(id), { randomId: telegramRandomId((await exec(id))!.idem_key), replyTo: null, topicId: null });
    expect((await recoverAtBoot(db.sql, deps)).reconciled).toEqual([{ actionId: id, status: 'succeeded', externalRef: `${CONV}:${sent.id}` }]);
    expect(await runOutbox(db.sql, deps)).toEqual([]);
    expect(fake.posts).toBe(1);
  });

  it('crash after the send, the echo already stored: the capture stream settles it even with Telegram unreachable', async () => {
    const id = await queued();
    await crashAfterClaim(id);
    const sent = await fake.sendText(PEER, await textOf(id), { randomId: 1n, replyTo: null, topicId: null });
    const m = fake.messages.find((x) => x.id === sent.id)!;
    await db.sql`INSERT INTO raw_inbound (source_id, account, external_id, payload)
                 VALUES ('tg', ${TG_OWNER}, ${`${PEER}:${m.id}`}, ${db.sql.json(fake.echo(m) as unknown as JsonObject)})`;
    fake.readsFail = true;
    expect((await recoverAtBoot(db.sql, deps)).reconciled).toEqual([{ actionId: id, status: 'succeeded', externalRef: `${CONV}:${m.id}` }]);
    // The same stored message is now that send's: another send with the same text can't claim it.
    const id2 = await queued({ text: await textOf(id) });
    await crashAfterClaim(id2);
    now = new Date(now.getTime() + TELEGRAM_SETTLE_MS);
    fake.readsFail = false;
    fake.messages = [];
    expect((await recoverAtBoot(db.sql, deps)).reconciled).toEqual([{ actionId: id2, status: 'failed', reason: 'reconcile:not_sent' }]);
  });

  it('halted: nothing sends; a halt landing after the claim fails the send as the halt\'s cancellation (D-284)', async () => {
    const id = await queued();
    writeFileSync(join(dir, 'halt'), '');
    try {
      expect(await runOutbox(db.sql, deps)).toEqual([{ actionId: id, status: 'skipped', reason: 'halted' }]);
    } finally {
      rmSync(join(dir, 'halt'));
    }
    await db.sql`UPDATE executions SET status = 'failed', error = 'test', finished_at = now() WHERE action_id = ${id}`;
    const id2 = await queued();
    const slow: GateDeps = { ...deps, registry: gateRegistry({ telegram: { account: async () => {
      writeFileSync(join(dir, 'halt'), ''); // the halt lands while the client connects
      return fake;
    } } }) };
    try {
      expect(await runOutbox(db.sql, slow)).toEqual([{ actionId: id2, status: 'failed', reason: 'cancelled:halted' }]);
    } finally {
      rmSync(join(dir, 'halt'));
    }
    expect(fake.requests).toBe(0);
  });

  it('the stuck sweep never settles a send still in flight in this process', async () => {
    const id = await queued();
    let release = (): void => {};
    fake.hold = new Promise<void>((r) => { release = r; });
    const run = runOutbox(db.sql, deps);
    for (let i = 0; i < 400 && fake.requests === 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect(fake.requests).toBe(1);
    now = new Date(now.getTime() + 10 * 60_000);
    expect(await reconcileStuck(db.sql, deps)).toEqual([]);
    release();
    const [out] = await run;
    expect(out).toEqual({ actionId: id, status: 'succeeded', externalRef: `${CONV}:${fake.messages[0]!.id}` });
    expect(fake.posts).toBe(1);
  });

  it('the send cap: past N sends in the hour the rest wait queued, hold up nothing else, and run once the hour frees', async () => {
    const capped: GateDeps = { ...deps, sendCaps: { telegram: { perHour: 2, existingConversationsOnly: true } } };
    const ids = [await queued({}, capped), await queued({}, capped), await queued({}, capped)];
    // A non-Telegram action queued behind them is not held up by the capped one.
    const s = await openSession(db.sql, capped, { agentId: 'cos', domain: 'personal', originChannel: 'event', ttlSeconds: 600, budgetTokens: 1 });
    const other = await propose(db.sql, capped, { sessionId: s.id, caseId: null, what: 'w', why: 'y', recommend: 'r', idem: `rec-${n}`,
      actions: [{ type: 'commitment.record', params: { side: 'me', text: 'send the deck', due_at: null, thread_key: null } }] });
    if (!other.ok) throw new Error(other.reason);
    const out = await runOutbox(db.sql, capped);
    expect(out.map((o) => o.status)).toEqual(['succeeded', 'succeeded', 'skipped', 'succeeded']);
    expect(out[2]).toEqual({ actionId: ids[2], status: 'skipped', reason: 'send_cap:telegram' });
    expect((await exec(ids[2]!))?.status).toBe('queued');
    expect(fake.posts).toBe(2);
    now = new Date(now.getTime() + 30 * 60_000);
    expect(await runOutbox(db.sql, capped)).toEqual([{ actionId: ids[2], status: 'skipped', reason: 'send_cap:telegram' }]);
    now = new Date(now.getTime() + 31 * 60_000);
    expect((await runOutbox(db.sql, capped)).map((o) => o.status)).toEqual(['succeeded']);
    expect(fake.posts).toBe(3);
    expect(SEND_CAPS['telegram']).toEqual({ perHour: 30, existingConversationsOnly: true });
    expect(deps.registry.get('slack.message.reply')?.network).toBeUndefined(); // Slack is not a watched network
  });

  it('existing conversations only: a chat nobody wrote in fails the send, nothing sent; a forum topic counts its chat', async () => {
    const id = await queued({ conversation: 'telegram:5000000077' });
    expect(await runOutbox(db.sql, deps)).toEqual([{ actionId: id, status: 'failed', reason: 'new_conversation' }]);
    expect((await exec(id))?.error).toBe('invalidated:new_conversation');
    const id2 = await queued({ conversation: `telegram:${GROUP}`, topic_id: 7, reply_to_msg_id: 2 });
    expect((await runOutbox(db.sql, deps)).map((o) => [o.actionId, o.status])).toEqual([[id2, 'succeeded']]);
    expect(fake.posts).toBe(1);
  });
});

type Op =
  | { op: 'outbox'; mode: TgSendMode }
  | { op: 'crash'; sent: boolean } // only bites while the row is still queued: claimed, then the process died
  | { op: 'boot' }
  | { op: 'sweep' }
  | { op: 'reads'; fail: boolean }
  | { op: 'clock'; ms: number };

const arbOp: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ op: fc.constant('outbox' as const),
    mode: fc.constantFrom<TgSendMode>('ok', 'sent_then_error', 'error_before_send', 'refused', 'random_id_duplicate') }),
  fc.record({ op: fc.constant('crash' as const), sent: fc.boolean() }),
  fc.record({ op: fc.constant('boot' as const) }),
  fc.record({ op: fc.constant('sweep' as const) }),
  fc.record({ op: fc.constant('reads' as const), fail: fc.boolean() }),
  fc.record({ op: fc.constant('clock' as const), ms: fc.integer({ min: 0, max: 2 * TELEGRAM_SETTLE_MS }) }),
);

// At most once (ARCHITECTURE §13.2; ACTIONS §9.6): under any interleaving of outbox passes, a simulated crash (before
// or after Telegram posted), an ambiguous send (posted or not), reads failing, boot recovery, the reconcile sweep and
// the clock moving, the account never holds the message twice, and the final status agrees with it.
describe.skipIf(!TEST_DB_URL)('a Telegram send executes at most once (property, live database)', () => {
  let db: FreshDb;
  let n = 0;
  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('cos', 'cos', 'step', '{}', ${'0'.repeat(64)})`;
    await db.sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by)
                 VALUES ('tg', 'telegram_user', ${TG_OWNER}, 'personal', ARRAY['in'], 'active', 'owner')`;
    await db.sql`
      INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, text, content_hash, origin)
      VALUES ('tg', 'personal', 'in', ${`${CONV}:1`}, 1, now(), ${CONV}, 'can you look?', ${Buffer.alloc(32)}, 'external')`;
  });
  afterAll(async () => {
    const [r] = await db.sql<{ broken: string | null }[]>`SELECT audit_verify()::text AS broken`;
    expect(r?.broken).toBeNull();
    await db.drop();
  });

  it('under any interleaving of crash, ambiguous failure, reconcile and recovery', async () => {
    await fc.assert(fc.asyncProperty(fc.array(arbOp, { minLength: 1, maxLength: 12 }), async (ops) => {
      const fake = new FakeTelegramSend();
      // No random_id dedup (its window is undocumented, D-271): a blind resend would post twice and fail the property.
      fake.dedup = false;
      let now = new Date('2026-12-01T09:00:00Z');
      const deps: GateDeps = { registry: gateRegistry({ telegram: { account: async () => fake } }), timeZone: 'UTC', now: () => now,
        sendCaps: {} };
      const s = await openSession(db.sql, deps, { agentId: 'cos', domain: 'personal', originChannel: 'event', ttlSeconds: 600, budgetTokens: 1 });
      n++;
      const text = `Reply ${n}.`;
      const p = await propose(db.sql, deps, { sessionId: s.id, caseId: null, what: 'Answer', why: 'Asked', recommend: 'Reply', idem: `prop-${n}`,
        actions: [{ type: 'telegram.message.send', params: params({ text }) as JsonObject }] });
      if (!p.ok) throw new Error(p.reason);
      const id = p.actionIds[0] ?? '';
      const row = async () => (await db.sql<{ status: string; external_ref: string | null; idem_key: Buffer }[]>`
        SELECT status, external_ref, idem_key FROM executions WHERE action_id = ${id}`)[0]!;

      for (const o of ops) {
        if (o.op === 'outbox') {
          fake.mode = o.mode;
          await runOutbox(db.sql, deps);
          fake.mode = 'ok';
        } else if (o.op === 'crash') {
          const r = await row();
          if (r.status !== 'queued') continue;
          await db.sql`UPDATE executions SET status = 'executing', started_at = ${now} WHERE action_id = ${id}`;
          await db.sql`UPDATE actions SET status = 'executing' WHERE id = ${id}`;
          if (o.sent) await fake.sendText(PEER, text, { randomId: telegramRandomId(r.idem_key), replyTo: null, topicId: null });
        } else if (o.op === 'boot') {
          await recoverAtBoot(db.sql, deps);
        } else if (o.op === 'sweep') {
          await reconcileStuck(db.sql, deps);
        } else if (o.op === 'reads') {
          fake.readsFail = o.fail;
        } else {
          now = new Date(now.getTime() + o.ms);
        }
        expect(fake.posts).toBeLessThanOrEqual(1);
        // At most one request ever reaches Telegram, the crashed process's included: nothing is re-sent.
        expect(fake.requests).toBeLessThanOrEqual(1);
      }
      fake.readsFail = false;
      now = new Date(now.getTime() + TELEGRAM_SETTLE_MS);
      await recoverAtBoot(db.sql, deps);
      const end = await row();
      expect(fake.posts).toBeLessThanOrEqual(1);
      expect(fake.requests).toBeLessThanOrEqual(1);
      if (end.status === 'succeeded') {
        expect(fake.posts).toBe(1);
        expect(end.external_ref).toBe(`${CONV}:${fake.messages[0]?.id}`);
      }
      if (end.status === 'failed') expect(fake.posts).toBe(0);
      expect(['queued', 'succeeded', 'failed']).toContain(end.status);
      if (end.status === 'queued') {
        expect(fake.posts).toBe(0);
        await db.sql`UPDATE executions SET status = 'failed', error = 'test', finished_at = now() WHERE action_id = ${id}`;
      }
    }), { numRuns: 60, seed: 20261205 });
  });
});
