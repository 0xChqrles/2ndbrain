// The Telegram account connector on mtcute (D-269, D-270): read parity with the gramjs connector it replaced (the
// stored RawTelegram v1 payload, int53 fields aside, and so normalize, the fixtures and the replay are unchanged), the
// GramJS session converted
// locally, one shared client per process, the login. Real mtcute objects and a real client on an in-memory storage;
// nothing opens a socket and Telegram is never called.

import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { convertToGramjsSession } from '@mtcute/convert';
import { FileLocation, Long, PeersIndex, type TelegramClient } from '@mtcute/node';
import { afterAll, describe, expect, it } from 'vitest';
import { leaseTelegramAccount, type TelegramAccountDeps } from '../src/conn/telegram/account.js';
import type { TgItem } from '../src/conn/telegram/api.js';
import { errName } from '../src/conn/telegram/connector.js';
import { telegramLogin, type LoginClient } from '../src/conn/telegram/login.js';
import { connectTelegram, createTelegramClient, mtcuteTelegramApi, mtcuteTelegramSend, sessionOf } from '../src/conn/telegram/mtproto.js';
import { normalizeTelegram } from '../src/conn/telegram/normalize.js';
import { RawTelegram } from '../src/conn/telegram/raw.js';
import { readSessionFile, TelegramSessionFile } from '../src/conn/telegram/session.js';
import { chatOf, className, mediaInfo, tlToJson, type TgChat } from '../src/conn/telegram/shape.js';

const FIX = fileURLToPath(new URL('./fixtures/telegram/', import.meta.url));
const FIXTURES = readdirSync(FIX).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort();
const fixture = (name: string): { chat: TgChat; message: Record<string, unknown> } => JSON.parse(readFileSync(`${FIX}${name}.json`, 'utf8'));
const OWNER = '5000000001';
const HASH = '0123456789abcdef0123456789abcdef';

/**
 * TL `long` fields mtcute reads as int53 JS numbers (its d.ts types them `number`) outside Peer objects, which GramJS
 * stored as decimal strings: a document's `size`, the user ids of a service action (`users`). The fixtures hold them as
 * strings; mtcute delivers numbers and `tlToJson` keeps them numbers (D-270).
 */
const INT53_FIELDS = ['size', 'users'];
const digits = (x: unknown): x is string => typeof x === 'string' && /^-?\d+$/.test(x);

/**
 * A stored v1 message JSON back into the object mtcute would hand the connector, with mtcute's real types: TL names in
 * mtcute's case, peer ids and the other int53 fields as numbers, 64-bit ids and hashes as Long.
 */
function toMtcute(v: unknown): unknown {
  if (Array.isArray(v)) return v.map((x) => toMtcute(x));
  if (v === null || typeof v !== 'object') return v;
  const o = v as Record<string, unknown>;
  const isPeer = o['_'] === 'PeerUser' || o['_'] === 'PeerChat' || o['_'] === 'PeerChannel';
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(o)) {
    if (k === '_' && typeof x === 'string') {
      const dot = x.lastIndexOf('.') + 1;
      out[k] = x.slice(0, dot) + x.charAt(dot).toLowerCase() + x.slice(dot + 1);
    } else if (isPeer && typeof x === 'string') out[k] = Number(x);
    else if (digits(x) && ['id', 'accessHash'].includes(k)) out[k] = Long.fromString(x);
    else out[k] = toMtcute(x);
  }
  return int53AsNumbers(out);
}

/** The fixture as an mtcute-era row stores it: identical but for the int53 fields, numbers rather than strings. */
function int53AsNumbers<T>(v: T): T {
  if (Array.isArray(v)) return v.map((x) => int53AsNumbers(x)) as T;
  if (v === null || typeof v !== 'object' || Long.isLong(v)) return v;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    out[k] = !INT53_FIELDS.includes(k) ? int53AsNumbers(x)
      : digits(x) ? Number(x)
        : Array.isArray(x) ? x.map((y) => (digits(y) ? Number(y) : y)) : x;
  }
  return out as T;
}

const rawOf = (chat: TgChat, message: unknown, via: RawTelegram['via'] = 'difference'): RawTelegram =>
  RawTelegram.parse({ v: 1, via, owner_id: OWNER, chat, message });

/** An mtcute-like emitter (the real one is @fuman/utils', not a direct dependency). */
function emitter<T>(): { add(f: (x: T) => void): void; remove(f: (x: T) => void): void; emit(x: T): void; size(): number } {
  const fns = new Set<(x: T) => void>();
  return { add: (f) => { fns.add(f); }, remove: (f) => { fns.delete(f); }, emit: (x) => { for (const f of fns) f(x); }, size: () => fns.size };
}

/** A scripted client: `call` answers by method from `answers`, records every request. */
function fakeClient(answers: Record<string, ((req: Record<string, unknown>) => unknown) | undefined> = {}) {
  const calls: Record<string, unknown>[] = [];
  const downloads: unknown[] = [];
  const resolved: number[] = [];
  let destroyed = 0;
  const c = {
    calls, downloads, resolved,
    get destroyed() { return destroyed; },
    onConnectionState: emitter<string>(),
    onRawUpdate: emitter<{ update: unknown; peers: PeersIndex }>(),
    onServerUpdate: emitter<{ _: string }>(),
    async call(req: Record<string, unknown>) {
      calls.push(req);
      const a = answers[req['_'] as string];
      if (!a) throw new Error(`unexpected call ${String(req['_'])}`);
      return a(req);
    },
    async getMe() { return { id: Number(OWNER), raw: { _: 'user', id: Number(OWNER) } }; },
    async resolvePeer(id: number) {
      resolved.push(id);
      return { _: 'inputPeerUser', userId: id, accessHash: Long.ZERO };
    },
    async downloadAsBuffer(loc: unknown) {
      downloads.push(loc);
      return new Uint8Array([7, 7, 7]);
    },
    async destroy() { destroyed++; },
  };
  return { fake: c, client: c as unknown as TelegramClient };
}

describe('tlToJson on mtcute TL objects: the stored shape does not change (RawTelegram v1)', () => {
  it('maps TL names to the gramjs class names', () => {
    expect(className('message')).toBe('Message');
    expect(className('peerUser')).toBe('PeerUser');
    expect(className('messageMediaDocument')).toBe('MessageMediaDocument');
    expect(className('messages.dialogsSlice')).toBe('messages.DialogsSlice');
    expect(className('Message')).toBe('Message'); // already stored: unchanged
  });

  it.each(FIXTURES)('%s: the object mtcute would deliver serializes back to the stored fixture (int53 fields as numbers), and normalizes the same', (name) => {
    const f = fixture(name);
    const stored = tlToJson(toMtcute(f.message)) as Record<string, unknown>;
    expect(stored).toEqual(int53AsNumbers(f.message));
    expect(normalizeTelegram(rawOf(f.chat, stored))).toEqual(normalizeTelegram(rawOf(f.chat, f.message)));
    expect(mediaInfo(stored as never)).toEqual(mediaInfo(f.message as never));
  });

  it('the int53 drift is exactly the fields mtcute types as numbers (a fixture gaining another string int must say so)', () => {
    const stored = (name: string) => JSON.stringify(tlToJson(toMtcute(fixture(name).message)));
    expect(stored('supergroup-forwarded-doc')).toContain('"size":2048');
    expect(stored('service-join')).toContain('"users":[5000000004]');
    const changed = FIXTURES.filter((n) => JSON.stringify(int53AsNumbers(fixture(n).message)) !== JSON.stringify(fixture(n).message));
    expect(changed).toEqual(['service-join', 'supergroup-forwarded-doc']);
  });

  it('a real mtcute message: Long and peer ids to strings, bytes dropped, int53 sizes kept as numbers', () => {
    const msg = {
      _: 'message', out: false, mentioned: false, mediaUnread: false, silent: false, post: false, fromScheduled: false,
      legacy: false, editHide: false, pinned: false, noforwards: false, invertMedia: false, offline: false,
      id: 4242, date: 1796115800, message: 'the audit report',
      peerId: { _: 'peerChannel', channelId: 1700000001 },
      fromId: { _: 'peerUser', userId: 5000000002 },
      fwdFrom: { _: 'messageFwdHeader', imported: false, savedOut: false, date: 1796000000, fromName: 'Someone' },
      replyTo: { _: 'messageReplyHeader', replyToScheduled: false, forumTopic: true, quote: false, replyToMsgId: 4000,
        replyToTopId: 3990, replyToPeerId: { _: 'peerChannel', channelId: 1700000001 } },
      media: { _: 'messageMediaDocument', nopremium: false, spoiler: false, video: false, round: false, voice: false,
        document: { _: 'document', id: Long.fromString('6100000000000000001'), accessHash: Long.fromString('-5'),
          fileReference: new Uint8Array([1, 2, 3]), date: 1796000000, mimeType: 'text/markdown', size: 2048, dcId: 4,
          attributes: [{ _: 'documentAttributeFilename', fileName: 'audit-report.md' }] } },
    };
    const json = tlToJson(msg) as Record<string, unknown>;
    expect(json).toMatchObject({ _: 'Message', id: 4242, date: 1796115800, message: 'the audit report',
      peerId: { _: 'PeerChannel', channelId: '1700000001' }, fromId: { _: 'PeerUser', userId: '5000000002' },
      fwdFrom: { _: 'MessageFwdHeader', date: 1796000000, fromName: 'Someone' },
      replyTo: { _: 'MessageReplyHeader', forumTopic: true, replyToMsgId: 4000, replyToTopId: 3990,
        replyToPeerId: { _: 'PeerChannel', channelId: '1700000001' } } });
    const doc = (json['media'] as { document: Record<string, unknown> }).document;
    expect(doc).toMatchObject({ _: 'Document', id: '6100000000000000001', accessHash: '-5', size: 2048 });
    expect(doc).not.toHaveProperty('fileReference');
    expect(JSON.parse(JSON.stringify(json))).toEqual(json);
    expect(mediaInfo(json)).toEqual({ kind: 'document', fileKey: 'doc:6100000000000000001', name: 'audit-report.md',
      mime: 'text/markdown', size: 2048 });
    const raw = rawOf({ peer: '-1001700000001', kind: 'supergroup', title: 'Partners' }, json);
    expect(normalizeTelegram(raw)).toMatchObject({ objectKey: 'telegram:-1001700000001:4242', threadKey: 'telegram:-1001700000001:t3990',
      author: { kind: 'telegram_user', id: '5000000002' }, badges: ['forwarded', 'attachment'] });
  });

  it('chatOf reads the chat kind from mtcute entities', () => {
    expect(chatOf({ _: 'user', id: 5000000002, firstName: 'Alex', lastName: 'Synthetic', accessHash: Long.fromInt(9) }))
      .toEqual({ peer: '5000000002', kind: 'user', title: 'Alex Synthetic' });
    expect(chatOf({ _: 'chat', id: 4000000001, title: 'Runtime core', participantsCount: 3, date: 0, version: 1 }))
      .toEqual({ peer: '-4000000001', kind: 'group', title: 'Runtime core' });
    const channel = (megagroup: boolean) => ({ _: 'channel', id: 1700000001, title: 'Partners', megagroup, broadcast: !megagroup,
      accessHash: Long.fromInt(3), date: 0 });
    expect(chatOf(channel(true))?.kind).toBe('supergroup');
    expect(chatOf(channel(false))).toEqual({ peer: '-1001700000001', kind: 'channel', title: 'Partners' });
    expect(chatOf({ _: 'channelForbidden', id: 1700000003, title: 'Gone', accessHash: Long.ZERO })?.peer).toBe('-1001700000003');
  });
});

describe('the TelegramApi over mtcute (read parity)', () => {
  const chatsOf = (names: string[]) => names.map((n) => fixture(n));
  const userEntity = (id: string, name: string, bot = false) => ({ _: 'user', id: Number(id), firstName: name, bot, accessHash: Long.fromInt(1) });

  it('getDifference: every fixture comes out as the row the gramjs connector stored, so normalize is unchanged', async () => {
    const fx = chatsOf(FIXTURES);
    const entities = fx.map((f) => (f.chat.kind === 'user'
      ? userEntity(f.chat.peer, f.chat.title ?? 'x')
      : f.chat.kind === 'group' ? { _: 'chat', id: Number(f.chat.peer.slice(1)), title: f.chat.title, participantsCount: 1, date: 0, version: 1 }
        : { _: 'channel', id: Number(f.chat.peer.slice(4)), title: f.chat.title, megagroup: f.chat.kind === 'supergroup', accessHash: Long.ZERO, date: 0 }));
    const { client } = fakeClient({
      'updates.getDifference': () => ({ _: 'updates.difference', newMessages: fx.slice(0, 3).map((f) => toMtcute(f.message)),
        otherUpdates: [
          ...fx.slice(3).map((f) => ({ _: 'updateNewChannelMessage', message: toMtcute(f.message), pts: 1, ptsCount: 1 })),
          { _: 'updateUserStatus', userId: 1, status: { _: 'userStatusEmpty' } },
        ],
        users: entities.filter((e) => e._ === 'user'), chats: entities.filter((e) => e._ !== 'user'),
        state: { _: 'updates.state', pts: 120, qts: 0, date: 1796116000, seq: 1, unreadCount: 0 } }),
    });
    const api = mtcuteTelegramApi(client);
    const r = await api.getDifference({ pts: 100, qts: 0, date: 1796115000 });
    expect(r.state).toEqual({ pts: 120, qts: 0, date: 1796116000 });
    expect(r.final).toBe(true);
    expect(r.items).toHaveLength(fx.length);
    for (const [i, it] of r.items.entries()) {
      const f = fx[i]!;
      expect(it.chat).toEqual(f.chat);
      expect(it.message).toEqual(int53AsNumbers(f.message));
      expect(normalizeTelegram(rawOf(it.chat, it.message))).toEqual(normalizeTelegram(rawOf(f.chat, f.message)));
    }
  });

  it('getDifference: empty, too long and slice keep the cursor rules', async () => {
    const answers: Record<string, () => unknown> = {};
    const { client } = fakeClient({ 'updates.getDifference': () => answers['next']!() });
    const api = mtcuteTelegramApi(client);
    const st = { pts: 10, qts: 1, date: 100 };
    answers['next'] = () => ({ _: 'updates.differenceEmpty', date: 200, seq: 0 });
    expect(await api.getDifference(st)).toEqual({ items: [], state: { pts: 10, qts: 1, date: 200 }, final: true });
    answers['next'] = () => ({ _: 'updates.differenceTooLong', pts: 50 });
    expect(await api.getDifference(st)).toEqual({ items: [], state: { pts: 50, qts: 1, date: 100 }, final: true });
    answers['next'] = () => ({ _: 'updates.differenceSlice', newMessages: [], otherUpdates: [], users: [], chats: [], newEncryptedMessages: [],
      intermediateState: { _: 'updates.state', pts: 30, qts: 2, date: 150, seq: 0, unreadCount: 0 } });
    expect(await api.getDifference(st)).toEqual({ items: [], state: { pts: 30, qts: 2, date: 150 }, final: false });
  });

  it("dialogs: all pages, the next page offset from the last dialog and its peer from the page's own entities", async () => {
    const users = Array.from({ length: 100 }, (_, i) => userEntity(String(6000000001 + i), `U${i}`));
    const page1 = { _: 'messages.dialogsSlice', count: 102,
      dialogs: users.map((u, i) => ({ _: 'dialog', peer: { _: 'peerUser', userId: u.id }, topMessage: 1000 + i })),
      messages: users.map((u, i) => ({ _: 'message', id: 1000 + i, date: 1796110000 + i, peerId: { _: 'peerUser', userId: u.id }, message: '' })),
      users, chats: [] };
    const page2 = { _: 'messages.dialogsSlice', count: 102,
      dialogs: [{ _: 'dialog', peer: { _: 'peerChannel', channelId: 1700000001 }, topMessage: 4242 },
        { _: 'dialogFolder', peer: { _: 'peerUser', userId: 1 }, topMessage: 1 }],
      messages: [], users: [], chats: [{ _: 'channel', id: 1700000001, title: 'Partners', megagroup: true, accessHash: Long.ZERO, date: 0 }] };
    let n = 0;
    const { fake, client } = fakeClient({ 'messages.getDialogs': () => (n++ === 0 ? page1 : page2) });
    const ds = await mtcuteTelegramApi(client).dialogs();
    expect(ds).toHaveLength(101);
    expect(ds[0]).toEqual({ chat: { peer: '6000000001', kind: 'user', title: 'U0' }, topMessage: 1000 });
    expect(ds[100]).toEqual({ chat: { peer: '-1001700000001', kind: 'supergroup', title: 'Partners' }, topMessage: 4242 });
    expect(fake.calls[0]).toMatchObject({ offsetDate: 0, offsetId: 0, offsetPeer: { _: 'inputPeerEmpty' }, limit: 100 });
    expect(fake.calls[1]).toMatchObject({ offsetDate: 1796110099, offsetId: 1099, offsetPeer: { _: 'inputPeerUser', userId: 6000000100 } });
    expect(Long.isLong(fake.calls[1]!['hash'])).toBe(true);
    expect(fake.calls[1]!['offsetPeer']).toMatchObject({ accessHash: Long.fromInt(1) }); // the full entity's hash, no lookup
    expect(fake.resolved).toEqual([]);
  });

  it('history: resolves the marked peer, keeps the chat kind seen in dialogs, and offers the file for download', async () => {
    const f = fixture('supergroup-forwarded-doc');
    const m = toMtcute(f.message) as { media: { document: Record<string, unknown> } };
    m.media.document['fileReference'] = new Uint8Array([9, 9]);
    const { fake, client } = fakeClient({
      'messages.getHistory': () => ({ _: 'messages.channelMessages', inexact: false, pts: 1, count: 1, messages: [m], topics: [],
        users: [userEntity('5000000002', 'Alex')],
        chats: [{ _: 'channel', id: 1700000001, title: 'Partners (synthetic)', megagroup: true, accessHash: Long.ZERO, date: 0 }] }),
    });
    const api = mtcuteTelegramApi(client);
    const items = await api.history('-1001700000001', { minId: 10, offsetId: 0, limit: 100 });
    expect(fake.resolved).toEqual([-1001700000001]);
    expect(fake.calls[0]).toMatchObject({ _: 'messages.getHistory', minId: 10, offsetId: 0, limit: 100, peer: { userId: -1001700000001 } });
    expect(items).toHaveLength(1);
    const it0 = items[0]!;
    expect(it0.chat).toEqual(f.chat);
    expect(it0.message).toEqual(int53AsNumbers(f.message));
    expect(it0.attachments).toHaveLength(1);
    expect(it0.attachments[0]).toMatchObject({ fileKey: 'doc:6100000000000000001', name: 'audit-report.md', mime: 'text/markdown',
      size: 2048, link: 'https://t.me/c/1700000001/4242' });
    expect(await it0.attachments[0]!.fetch!(1 << 20)).toEqual(new Uint8Array([7, 7, 7]));
    const loc = fake.downloads[0] as FileLocation;
    expect(loc).toBeInstanceOf(FileLocation);
    expect(loc.dcId).toBe(4);
    expect(loc.location).toMatchObject({ _: 'inputDocumentFileLocation', fileReference: new Uint8Array([9, 9]), thumbSize: '' });
  });

  it("history: a chat the dialogs listed keeps its full access hash, whatever min form a later result carries (D-430)", async () => {
    // mtcute's storage overwrites a full user with the `min` one a group's history carries; resolving the private chat
    // afterwards failed, chat after chat. The api keeps the dialogs' input peers and never lets a min entity replace one.
    const alex = { _: 'user', id: 5000000002, firstName: 'Alex', accessHash: Long.fromInt(41) };
    const channel = { _: 'channel', id: 1700000001, title: 'Partners (synthetic)', megagroup: true, accessHash: Long.fromInt(42), date: 0 };
    const minAlex = { ...alex, min: true, accessHash: Long.fromInt(99) };
    const { fake, client } = fakeClient({
      'messages.getDialogs': () => ({ _: 'messages.dialogs', messages: [], users: [alex], chats: [channel, { _: 'chat', id: 900, title: 'G' }],
        dialogs: [{ _: 'dialog', peer: { _: 'peerUser', userId: alex.id }, topMessage: 5 },
          { _: 'dialog', peer: { _: 'peerChannel', channelId: channel.id }, topMessage: 9 },
          { _: 'dialog', peer: { _: 'peerChat', chatId: 900 }, topMessage: 3 }] }),
      'messages.getHistory': () => ({ _: 'messages.channelMessages', inexact: false, pts: 1, count: 0, messages: [], topics: [],
        users: [minAlex], chats: [{ ...channel, min: true, accessHash: undefined }] }),
    });
    const api = mtcuteTelegramApi(client);
    expect(await api.dialogs()).toHaveLength(3);
    await api.history('-1001700000001', { minId: 0, offsetId: 0, limit: 100 }); // carries Alex as min
    await api.history('5000000002', { minId: 0, offsetId: 0, limit: 100 });
    await api.history('-900', { minId: 0, offsetId: 0, limit: 100 });
    const peers = fake.calls.filter((c) => c['_'] === 'messages.getHistory').map((c) => c['peer']);
    expect(peers).toEqual([{ _: 'inputPeerChannel', channelId: channel.id, accessHash: Long.fromInt(42) },
      { _: 'inputPeerUser', userId: alex.id, accessHash: Long.fromInt(41) }, { _: 'inputPeerChat', chatId: 900 }]);
    expect(fake.resolved).toEqual([]);
  });

  it("send: the chat's full input peer from the connector's results, not mtcute's storage after a min overwrite (D-430)", async () => {
    // After a group's history carried Alex as min, mtcute's resolvePeer hands back the min access hash (99 here), which
    // Telegram refuses as PEER_ID_INVALID. The gate's sending surface shares the client and reads the connector's map.
    const alex = { _: 'user', id: 5000000002, firstName: 'Alex', accessHash: Long.fromInt(41) };
    const channel = { _: 'channel', id: 1700000001, title: 'Partners (synthetic)', megagroup: true, accessHash: Long.fromInt(42), date: 0 };
    const { fake, client } = fakeClient({
      'messages.getDialogs': () => ({ _: 'messages.dialogs', messages: [], users: [alex], chats: [channel],
        dialogs: [{ _: 'dialog', peer: { _: 'peerUser', userId: alex.id }, topMessage: 5 },
          { _: 'dialog', peer: { _: 'peerChannel', channelId: channel.id }, topMessage: 9 }] }),
      'messages.getHistory': () => ({ _: 'messages.channelMessages', inexact: false, pts: 1, count: 0, messages: [], topics: [],
        users: [{ ...alex, min: true, accessHash: Long.fromInt(99) }], chats: [] }),
      'messages.sendMessage': () => ({ _: 'updateShortSentMessage', id: 77, date: 1796115600, pts: 1, ptsCount: 1 }),
    });
    fake.resolvePeer = async (id: number) => {
      fake.resolved.push(id);
      return { _: 'inputPeerUser', userId: id, accessHash: Long.fromInt(99) }; // the storage's min form
    };
    const api = mtcuteTelegramApi(client);
    await api.dialogs();
    await api.history('-1001700000001', { minId: 0, offsetId: 0, limit: 100 });
    const send = mtcuteTelegramSend(client);
    expect(await send.sendText('5000000002', 'On it.', { randomId: 7n, replyTo: null, topicId: null })).toEqual({ id: 77, date: 1796115600 });
    const sent = fake.calls.find((c) => c['_'] === 'messages.sendMessage');
    expect(sent?.['peer']).toEqual({ _: 'inputPeerUser', userId: alex.id, accessHash: Long.fromInt(41) });
    expect(fake.resolved).toEqual([]);
    // A chat no result of this client carried still goes through mtcute's storage.
    await send.sendText('5000000077', 'Hi.', { randomId: 8n, replyTo: null, topicId: null });
    expect(fake.resolved).toEqual([5000000077]);
    // Another client has its own map: nothing leaks between sessions.
    const other = fakeClient({ 'messages.sendMessage': () => ({ _: 'updateShortSentMessage', id: 1, date: 1, pts: 1, ptsCount: 1 }) });
    await mtcuteTelegramSend(other.client).sendText('5000000002', 'Hi.', { randomId: 9n, replyTo: null, topicId: null });
    expect(other.fake.resolved).toEqual([5000000002]);
  });

  it('history: messagesNotModified is empty; an unknown chat throws (the sweep marks it incomplete)', async () => {
    const { client } = fakeClient({ 'messages.getHistory': () => ({ _: 'messages.messagesNotModified', count: 0 }) });
    expect(await mtcuteTelegramApi(client).history('5000000002', { minId: 0, offsetId: 0, limit: 1 })).toEqual([]);
    const c2 = fakeClient();
    c2.fake.resolvePeer = async () => { throw new Error('MtPeerNotFoundError'); };
    await expect(mtcuteTelegramApi(c2.client).history('5000000099', { minId: 0, offsetId: 0, limit: 1 })).rejects.toThrow();
  });

  it('live: one reconnect per connecting → connected transition, not on catch-up toggles', () => {
    const { fake, client } = fakeClient();
    let reconnects = 0, gaps = 0;
    mtcuteTelegramApi(client).onLive({ items: () => {}, gap: () => { gaps++; }, connected: () => { reconnects++; } });
    for (let i = 0; i < 5; i++) fake.onConnectionState.emit('connected');
    fake.onConnectionState.emit('updating');
    fake.onConnectionState.emit('connected');
    expect(reconnects).toBe(0);
    fake.onConnectionState.emit('connecting');
    fake.onConnectionState.emit('connected');
    fake.onConnectionState.emit('updating');
    fake.onConnectionState.emit('connected');
    expect(reconnects).toBe(1);
    fake.onConnectionState.emit('offline');
    fake.onConnectionState.emit('connected');
    expect(reconnects).toBe(2);
    // Gaps arrive on the server's containers (mtcute never dispatches them on onRawUpdate).
    const channelTooLong = { _: 'updateChannelTooLong', channelId: 1700000001, pts: 9 };
    const container = (_: string, updates: unknown[]) => ({ _, updates, users: [], chats: [], date: 0, seq: 0, seqStart: 0 });
    fake.onServerUpdate.emit({ _: 'updatesTooLong' });
    expect(gaps).toBe(1);
    fake.onServerUpdate.emit(container('updates', [{ _: 'updateUserTyping', userId: 1 }, channelTooLong]) as never);
    fake.onServerUpdate.emit(container('updatesCombined', [channelTooLong]) as never);
    fake.onServerUpdate.emit({ _: 'updateShort', update: channelTooLong, date: 0 } as never);
    expect(gaps).toBe(4);
    // No gap: a short form (mtcute expands it to a full message), a container without one, anything on onRawUpdate.
    fake.onServerUpdate.emit({ _: 'updateShortMessage' });
    fake.onServerUpdate.emit({ _: 'updateShort', update: { _: 'updateUserTyping', userId: 1 }, date: 0 } as never);
    fake.onServerUpdate.emit(container('updates', [{ _: 'updateUserTyping', userId: 1 }]) as never);
    fake.onRawUpdate.emit({ update: channelTooLong, peers: new PeersIndex() });
    expect(gaps).toBe(4);
  });

  it("live: messages with the update's peers; a bot's message flagged from its User entity (D-265)", () => {
    const { fake, client } = fakeClient();
    const got: TgItem[] = [];
    mtcuteTelegramApi(client).onLive({ items: (xs) => { got.push(...xs); }, gap: () => {}, connected: () => {} });
    const bot = userEntity('5000000077', 'Deploy', true);
    const alex = userEntity('5000000002', 'Alex');
    const group = { _: 'chat', id: 4000000001, title: 'Runtime core', participantsCount: 3, date: 0, version: 1 };
    const emit = (message: unknown, users: unknown[], chats: unknown[] = []): void => fake.onRawUpdate.emit({
      update: { _: 'updateNewMessage', message, pts: 1, ptsCount: 1 },
      peers: PeersIndex.from({ users: users as never, chats: chats as never }) });
    const dm = (from: { id: number }, id: number) => ({ _: 'message', out: false, id, date: 1796115600, message: 'build #512 passed',
      peerId: { _: 'peerUser', userId: from.id } });
    emit(dm(bot, 1), [bot]);
    emit(dm(alex, 2), [alex]);
    emit({ _: 'message', out: false, id: 3, date: 1796115600, message: 'deploy done', peerId: { _: 'peerChat', chatId: group.id },
      fromId: { _: 'peerUser', userId: bot.id } }, [bot], [group]);
    // The owner's own message in the bot's chat is not the bot's.
    emit({ _: 'message', out: true, id: 4, date: 1796115600, message: '/status', peerId: { _: 'peerUser', userId: bot.id } }, [bot]);
    // Edits and channel messages too; anything else is ignored.
    emit({ _: 'messageEmpty', id: 5 }, []);
    fake.onRawUpdate.emit({ update: { _: 'updateEditChannelMessage', message: { _: 'message', out: false, id: 6, date: 1796115600,
      editDate: 1796115700, message: 'edited', peerId: { _: 'peerChannel', channelId: 1700000001 } }, pts: 1, ptsCount: 1 },
    peers: new PeersIndex() });
    fake.onRawUpdate.emit({ update: { _: 'updateUserTyping', userId: 1, action: { _: 'sendMessageTypingAction' } }, peers: new PeersIndex() });
    expect(got.map((i) => i.senderBot ?? false)).toEqual([true, false, true, false, false]);
    expect(got[2]!.chat).toEqual({ peer: '-4000000001', kind: 'group', title: 'Runtime core' });
    expect(got[4]!.chat).toEqual({ peer: '-1001700000001', kind: 'channel', title: null }); // no entity: a channel, out of scope
    expect((got[4]!.message as { _: string })._).toBe('Message');
  });

  it('disconnect removes the live listeners and releases (or destroys) the client', async () => {
    const { fake, client } = fakeClient();
    let released = 0;
    const api = mtcuteTelegramApi(client, { release: async () => { released++; } });
    api.onLive({ items: () => {}, gap: () => {}, connected: () => {} });
    expect(fake.onRawUpdate.size()).toBe(1);
    await api.disconnect();
    expect([fake.onRawUpdate.size(), fake.onConnectionState.size(), fake.onServerUpdate.size()]).toEqual([0, 0, 0]);
    expect([released, fake.destroyed]).toEqual([1, 0]);
    const own = fakeClient();
    await mtcuteTelegramApi(own.client).disconnect();
    expect(own.fake.destroyed).toBe(1);
  });

  it("errors are logged by class and Telegram's code, never the message", () => {
    const rpc = Object.assign(new Error('FLOOD_WAIT_X: quoted content'), { name: 'RpcError', code: 420, text: 'FLOOD_WAIT_30' });
    expect(errName(rpc)).toBe('RpcError:FLOOD_WAIT_30');
    expect(errName(Object.assign(new Error('x'), { text: 'not a code' }))).toBe('Error');
    expect(errName('nope')).toBe('error');
  });
});

/** A GramJS StringSession (version '1', dc u8, ip length u16, ip, port u16, 256-byte auth key), as GramJS 2.26 saves it. */
function gramjsSession(dc: number, ip: string, port: number, key: Buffer): string {
  const ipb = Buffer.from(ip, 'utf8');
  const buf = Buffer.alloc(1 + 2 + ipb.length + 2 + 256);
  buf.writeUInt8(dc, 0);
  buf.writeUInt16BE(ipb.length, 1);
  ipb.copy(buf, 3);
  buf.writeUInt16BE(port, 3 + ipb.length);
  key.copy(buf, 5 + ipb.length);
  return `1${buf.toString('base64')}`;
}

describe('the session: the GramJS login carries over, converted locally', () => {
  const key = randomBytes(256);
  const gram = gramjsSession(2, '149.154.167.41', 443, key);
  const v1: TelegramSessionFile = { v: 1, api_id: 12345, api_hash: HASH, session: gram, user_id: OWNER };

  it('the session file is v1 (GramJS, read as is) or v2 (mtcute); nothing else', () => {
    expect(TelegramSessionFile.parse(v1)).toEqual(v1);
    expect(TelegramSessionFile.parse({ ...v1, v: 2, session: 'AwAAA' }).v).toBe(2);
    expect(() => TelegramSessionFile.parse({ ...v1, v: 3 })).toThrow();
    expect(() => TelegramSessionFile.parse({ ...v1, extra: 1 })).toThrow();
  });

  it('a v1 file converts to the same DC, address and auth key, production; a v2 string passes through', () => {
    const s = sessionOf(v1);
    if (typeof s === 'string') throw new Error('expected parsed session data');
    expect(s.primaryDcs?.main).toMatchObject({ id: 2, ipAddress: '149.154.167.41', port: 443, testMode: false });
    expect(Buffer.from(s.authKey).equals(key)).toBe(true);
    expect(sessionOf({ ...v1, v: 2, session: 'mtcute-string' })).toBe('mtcute-string');
  });

  it('a real client imports the converted key into memory and exports it unchanged (no socket opened)', async () => {
    const client = createTelegramClient({ apiId: 12345, apiHash: HASH });
    try {
      await client.importSession(sessionOf(v1));
      const exported = await client.exportSession();
      expect(convertToGramjsSession(exported)).toBe(gram);
    } finally {
      await client.destroy();
    }
  });

  it('connect imports, checks the session with getMe, then marks the client logged in; a refused session throws', async () => {
    const seen: string[] = [];
    const ok = {
      importSession: async (s: unknown) => { seen.push(`import:${typeof s}`); },
      getMe: async () => ({ id: 5000000001, raw: { _: 'user', id: 5000000001 } }),
      notifyLoggedIn: async (raw: { id: number }) => { seen.push(`loggedIn:${raw.id}`); },
    };
    expect(await connectTelegram(ok as unknown as TelegramClient, sessionOf(v1))).toBe(OWNER);
    expect(seen).toEqual(['import:object', `loggedIn:${OWNER}`]);
    const refused = { ...ok, getMe: async () => { throw Object.assign(new Error('x'), { text: 'AUTH_KEY_UNREGISTERED', code: 401 }); } };
    seen.length = 0;
    await expect(connectTelegram(refused as unknown as TelegramClient, 'x')).rejects.toMatchObject({ text: 'AUTH_KEY_UNREGISTERED' });
    expect(seen).toEqual(['import:string']);
  });
});

describe('one client per process and session file', () => {
  const file: TelegramSessionFile = { v: 2, api_id: 1, api_hash: HASH, session: 's', user_id: OWNER };
  const deps = (o: { fail?: number } = {}) => {
    const made: ReturnType<typeof fakeClient>['fake'][] = [];
    let connects = 0;
    const d: TelegramAccountDeps = {
      read: async () => file,
      create: () => {
        const f = fakeClient();
        made.push(f.fake);
        return f.client;
      },
      connect: async () => {
        connects++;
        if (o.fail !== undefined && connects <= o.fail) throw new Error('AUTH_KEY_UNREGISTERED');
        return OWNER;
      },
    };
    return { d, made, connects: () => connects };
  };

  it('leases share one connected client; the last release destroys it; release is idempotent', async () => {
    const { d, made, connects } = deps();
    const [a, b] = await Promise.all([leaseTelegramAccount('/tmp/one.session', d), leaseTelegramAccount('/tmp/one.session', d)]);
    expect(a.client).toBe(b.client);
    expect([made.length, connects(), a.ownerId]).toEqual([1, 1, OWNER]);
    await a.release();
    await a.release();
    expect(made[0]!.destroyed).toBe(0);
    await b.api.disconnect(); // the connector's disconnect releases its lease
    expect(made[0]!.destroyed).toBe(1);
    const c = await leaseTelegramAccount('/tmp/one.session', d); // a new client after the last release
    expect(made.length).toBe(2);
    await c.release();
  });

  it('a refused session destroys its client, keeps nothing open, and the next lease tries again', async () => {
    const { d, made } = deps({ fail: 1 });
    await expect(leaseTelegramAccount('/tmp/two.session', d)).rejects.toThrow(/AUTH_KEY_UNREGISTERED/);
    expect(made[0]!.destroyed).toBe(1);
    const l = await leaseTelegramAccount('/tmp/two.session', d);
    expect(made.length).toBe(2);
    await l.release();
  });

  it('reads the real session file format', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sbrain-tgacct-'));
    try {
      const { writeSessionFile } = await import('../src/conn/telegram/session.js');
      await writeSessionFile(join(dir, 's'), file);
      expect(await readSessionFile(join(dir, 's'))).toEqual(file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('sbrain telegram login (mtcute)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sbrain-tglogin-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const io = (answers: string[]) => {
    const said: string[] = [];
    const asked: { q: string; hidden: boolean }[] = [];
    return { said, asked, io: { ask: async (q: string, hidden: boolean) => { asked.push({ q, hidden }); return answers.shift() ?? ''; },
      say: (l: string) => { said.push(l); } } };
  };

  it('asks phone, code and 2FA password through the prompts, writes a v2 file 0600, returns the user id', async () => {
    const path = join(dir, 'ok.session');
    const t = io(['+10000000000', '12345', 'pw']);
    let destroyed = 0;
    const client: LoginClient = {
      start: (async (p: { phone: () => Promise<string>; code: () => Promise<string>; password: () => Promise<string>;
        codeSentCallback: (c: { type: string }) => void; invalidCodeCallback: (k: 'code' | 'password') => void }) => {
        await p.phone();
        p.codeSentCallback({ type: 'app' });
        await p.code();
        p.invalidCodeCallback('password');
        await p.password();
        return { id: 5000000001 };
      }) as never,
      exportSession: async () => 'mtcute-session-string',
      destroy: async () => { destroyed++; },
    };
    expect(await telegramLogin({ apiId: 12345, apiHash: HASH, sessionFile: path, io: t.io, client })).toBe(OWNER);
    expect(t.asked.map((a) => a.hidden)).toEqual([false, false, true]);
    expect(t.said).toEqual(['Telegram sent the login code (app).', 'PASSWORD_HASH_INVALID: try again']);
    expect(await readSessionFile(path)).toEqual({ v: 2, api_id: 12345, api_hash: HASH, session: 'mtcute-session-string', user_id: OWNER });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(destroyed).toBe(1);
  });

  it('a mistyped phone number asks again; any other error stops without writing a file', async () => {
    const path = join(dir, 'retry.session');
    const t = io([]);
    let n = 0;
    const retry: LoginClient = {
      start: (async () => {
        if (n++ === 0) throw Object.assign(new Error('x'), { text: 'PHONE_NUMBER_INVALID', code: 400 });
        return { id: 5000000001 };
      }) as never,
      exportSession: async () => 'second-try',
      destroy: async () => {},
    };
    expect(await telegramLogin({ apiId: 1, apiHash: HASH, sessionFile: path, io: t.io, client: retry })).toBe(OWNER);
    expect(t.said).toEqual(['PHONE_NUMBER_INVALID: try again']);

    const failPath = join(dir, 'fail.session');
    const t2 = io([]);
    let destroyed = 0;
    const fail: LoginClient = {
      start: (async () => { throw Object.assign(new Error('x'), { text: 'PHONE_NUMBER_BANNED', code: 400 }); }) as never,
      exportSession: async () => 'never',
      destroy: async () => { destroyed++; },
    };
    await expect(telegramLogin({ apiId: 1, apiHash: HASH, sessionFile: failPath, io: t2.io, client: fail })).rejects.toThrow();
    expect(t2.said).toEqual(['login failed: PHONE_NUMBER_BANNED']);
    await expect(readSessionFile(failPath)).rejects.toThrow();
    expect(destroyed).toBe(1);
  });
});
