// The read-only guard installed inside gramjs (D-127, D-132; issue #54), against the real library: a request that is
// not on the allowlist throws at gramjs's send layer, before it is serialized into a message, whichever gramjs path
// sends it (client.invoke, sender.send, the plain auth-key sender). Nothing here opens a socket.
//
// This file sets the process's mode to `read`; vitest runs each test file in its own worker.

import { Api, TelegramClient } from 'telegram';
import { Logger, LogLevel } from 'telegram/extensions/Logger.js';
import { returnBigInt } from 'telegram/Helpers.js';
import { MTProtoPlainSender, MTProtoSender, UpdateConnectionState } from 'telegram/network/index.js';
import { beforeAll, describe, expect, it } from 'vitest';
import { TelegramMethodBlocked } from '../src/conn/telegram/guard.js';
import { createTelegramClient, gramjsTelegramApi, setTelegramMode } from '../src/conn/telegram/mtproto.js';
import type { TgItem } from '../src/conn/telegram/api.js';
import { chatOf, mediaInfo, tlToJson } from '../src/conn/telegram/shape.js';

const quiet = new Logger(LogLevel.NONE);
const self = new Api.InputPeerSelf();
const sender = (): MTProtoSender => new MTProtoSender(undefined, { logger: quiet } as never);
const queued = (s: MTProtoSender): number => (s as unknown as { _sendQueue: { _queue: unknown[] } })._sendQueue._queue.filter(Boolean).length;

/** Requests that would act as the owner or show activity. Each must throw in `read` mode. */
const WRITES: [string, () => Api.AnyRequest][] = [
  ['messages.SendMessage', () => new Api.messages.SendMessage({ peer: self, message: 'hi' })],
  ['messages.ReadHistory', () => new Api.messages.ReadHistory({ peer: self, maxId: 0 })],
  ['channels.ReadHistory', () => new Api.channels.ReadHistory({ channel: new Api.InputChannelEmpty(), maxId: 0 })],
  ['account.UpdateStatus', () => new Api.account.UpdateStatus({ offline: false })],
  ['messages.SetTyping', () => new Api.messages.SetTyping({ peer: self, action: new Api.SendMessageTypingAction() })],
  ['messages.SendReaction', () => new Api.messages.SendReaction({ peer: self, msgId: 1 })],
  ['messages.ForwardMessages', () => new Api.messages.ForwardMessages({ fromPeer: self, id: [1], toPeer: self })],
  ['messages.DeleteMessages', () => new Api.messages.DeleteMessages({ id: [1], revoke: true })],
  ['messages.EditMessage', () => new Api.messages.EditMessage({ peer: self, id: 1, message: 'x' })],
  ['messages.ReadMentions', () => new Api.messages.ReadMentions({ peer: self })],
  ['upload.SaveFilePart', () => new Api.upload.SaveFilePart({ fileId: returnBigInt(1), filePart: 0, bytes: Buffer.from('x') })],
  ['account.UpdateProfile', () => new Api.account.UpdateProfile({ about: 'x' })],
  ['auth.LogOut', () => new Api.auth.LogOut()],
  // Login methods exist only in the separate login process.
  ['auth.SendCode', () => new Api.auth.SendCode({ phoneNumber: '+10000000000', apiId: 1, apiHash: '0'.repeat(32),
    settings: new Api.CodeSettings({}) })],
  ['account.GetPassword', () => new Api.account.GetPassword()],
];

describe('before a process sets its mode, gramjs can send nothing', () => {
  it('refuses even a read', () => {
    expect(() => sender().send(new Api.updates.GetState())).toThrow(TelegramMethodBlocked);
  });
});

describe('read mode, inside gramjs', () => {
  // Creating the client sets the mode, as the connector does (in beforeAll: the suite above runs first, unset).
  let client: TelegramClient;
  beforeAll(() => {
    client = createTelegramClient('read', { apiId: 1, apiHash: '0'.repeat(32), session: '' });
  });

  it('a process keeps the mode it set', () => {
    expect(() => setTelegramMode('login')).toThrow(/already read/);
    expect(() => setTelegramMode('read')).not.toThrow();
  });

  it.each(WRITES)('%s throws at MTProtoSender.send and is never queued', (name, make) => {
    const s = sender();
    const err = (() => {
      try {
        void s.send(make());
      } catch (e) {
        return e;
      }
      return null;
    })();
    expect(err).toBeInstanceOf(TelegramMethodBlocked);
    expect((err as TelegramMethodBlocked).method).toBe(name);
    expect(queued(s)).toBe(0);
  });

  it('a write hidden inside the connection wrappers is still refused', () => {
    const init = (query: Api.AnyRequest) => new Api.InvokeWithLayer({ layer: 1, query: new Api.InitConnection({ apiId: 1,
      deviceModel: 'x', systemVersion: 'x', appVersion: 'x', systemLangCode: 'en', langPack: '', langCode: 'en', query }) });
    const s = sender();
    expect(() => s.send(init(new Api.messages.SendMessage({ peer: self, message: 'hi' })))).toThrow(TelegramMethodBlocked);
    expect(() => s.send(new Api.InvokeWithoutUpdates({ query: new Api.updates.GetState() }))).toThrow(TelegramMethodBlocked);
    // What gramjs sends on every connect: InvokeWithLayer(InitConnection(help.GetConfig)).
    void s.send(init(new Api.help.GetConfig()));
    expect(queued(s)).toBe(1);
  });

  it('reads are queued: getDifference, history, dialogs, getFile, the keep-alive ping', () => {
    const s = sender();
    void s.send(new Api.updates.GetDifference({ pts: 1, qts: 0, date: 0 }));
    void s.send(new Api.messages.GetHistory({ peer: self, offsetId: 0, offsetDate: 0, addOffset: 0, limit: 1, maxId: 0, minId: 0,
      hash: returnBigInt(0) }));
    void s.send(new Api.messages.GetDialogs({ offsetDate: 0, offsetId: 0, offsetPeer: new Api.InputPeerEmpty(), limit: 1,
      hash: returnBigInt(0) }));
    void s.send(new Api.upload.GetFile({ location: new Api.InputPeerPhotoFileLocation({ peer: self, photoId: returnBigInt(1) }),
      offset: returnBigInt(0), limit: 1024 }));
    void s.send(new Api.PingDelayDisconnect({ pingId: returnBigInt(1), disconnectDelay: 60 }));
    expect(queued(s)).toBe(5);
  });

  it('client.invoke (the path every gramjs helper ends in) hits the guard', async () => {
    const s = sender();
    const c = client as unknown as { _sender: MTProtoSender; _connectedDeferred: { resolve(): void } };
    c._sender = s;
    c._connectedDeferred.resolve();
    await expect(client.invoke(new Api.messages.SendMessage({ peer: self, message: 'hi' }))).rejects.toThrow(TelegramMethodBlocked);
    await expect(client.invoke(new Api.account.UpdateStatus({ offline: false }))).rejects.toThrow(TelegramMethodBlocked);
    expect(queued(s)).toBe(0);
  });

  it('the plain sender only carries the auth-key exchange, and refuses before writing to the socket', async () => {
    const writes: Buffer[] = [];
    const conn = { send: async (b: Buffer) => { writes.push(b); }, recv: async () => Buffer.alloc(0) };
    const plain = new MTProtoPlainSender(conn as never, quiet as never);
    expect(() => plain.send(new Api.messages.SendMessage({ peer: self, message: 'hi' }))).toThrow(TelegramMethodBlocked);
    expect(writes).toEqual([]);
    await expect(plain.send(new Api.ReqPqMulti({ nonce: returnBigInt(1) }))).rejects.toThrow(); // reaches the (fake) wire
    expect(writes).toHaveLength(1);
  });

  it('TelegramClient is the class gramjs exports (the guard wraps the library the client uses)', () => {
    expect(client).toBeInstanceOf(TelegramClient);
  });
});

describe('tlToJson on real gramjs objects', () => {
  it('keeps the TL fields, turns longs into strings, drops bytes and helper fields', () => {
    const msg = new Api.Message({
      id: 4242, date: 1796115800, message: 'the audit report',
      peerId: new Api.PeerChannel({ channelId: returnBigInt('1700000001') }),
      fromId: new Api.PeerUser({ userId: returnBigInt('5000000002') }),
      fwdFrom: new Api.MessageFwdHeader({ date: 1796000000, fromName: 'Someone' }),
      media: new Api.MessageMediaDocument({ document: new Api.Document({ id: returnBigInt('6100000000000000001'),
        accessHash: returnBigInt(-5), fileReference: Buffer.from([1, 2, 3]), date: 1796000000, mimeType: 'text/markdown',
        size: returnBigInt(2048), dcId: 4, attributes: [new Api.DocumentAttributeFilename({ fileName: 'audit-report.md' })] }) }),
    });
    const json = tlToJson(msg) as Record<string, unknown>;
    expect(json).toMatchObject({ _: 'Message', id: 4242, date: 1796115800, message: 'the audit report',
      peerId: { _: 'PeerChannel', channelId: '1700000001' }, fromId: { _: 'PeerUser', userId: '5000000002' },
      fwdFrom: { _: 'MessageFwdHeader', date: 1796000000, fromName: 'Someone' } });
    const doc = (json['media'] as { document: Record<string, unknown> }).document;
    expect(doc).toMatchObject({ _: 'Document', id: '6100000000000000001', accessHash: '-5', size: '2048' });
    expect(doc).not.toHaveProperty('fileReference');
    expect(Object.keys(json).filter((k) => k.startsWith('_') && k !== '_')).toEqual([]);
    expect(json).not.toHaveProperty('className');
    expect(json).not.toHaveProperty('originalArgs');
    expect(JSON.parse(JSON.stringify(json))).toEqual(json);
    expect(mediaInfo(json)).toEqual({ kind: 'document', fileKey: 'doc:6100000000000000001', name: 'audit-report.md',
      mime: 'text/markdown', size: 2048 });
  });

  it('chatOf reads the chat kind from the entity', () => {
    expect(chatOf(new Api.User({ id: returnBigInt('5000000002'), firstName: 'Alex', lastName: 'Synthetic' })))
      .toEqual({ peer: '5000000002', kind: 'user', title: 'Alex Synthetic' });
    expect(chatOf(new Api.Chat({ id: returnBigInt('4000000001'), title: 'Runtime core', photo: new Api.ChatPhotoEmpty(),
      participantsCount: 3, date: 0, version: 1 }))).toEqual({ peer: '-4000000001', kind: 'group', title: 'Runtime core' });
    const channel = (megagroup: boolean) => new Api.Channel({ id: returnBigInt('1700000001'), title: 'Partners', megagroup,
      broadcast: !megagroup, photo: new Api.ChatPhotoEmpty(), date: 0 });
    expect(chatOf(channel(true))?.kind).toBe('supergroup');
    expect(chatOf(channel(false))).toEqual({ peer: '-1001700000001', kind: 'channel', title: 'Partners' });
  });
});

describe('live connection state', () => {
  it('reports a reconnect only after the connection broke, not on every keep-alive', () => {
    let handler: ((u: unknown) => void) | null = null;
    const client = { addEventHandler: (fn: (u: unknown) => void) => { handler = fn; } } as unknown as TelegramClient;
    let reconnects = 0;
    gramjsTelegramApi(client).onLive({ items: () => {}, gap: () => {}, connected: () => { reconnects++; } });
    const emit = (state: number): void => handler?.(new UpdateConnectionState(state));
    for (let i = 0; i < 5; i++) emit(UpdateConnectionState.connected); // gramjs after each ping
    expect(reconnects).toBe(0);
    emit(UpdateConnectionState.broken);
    emit(UpdateConnectionState.connected);
    emit(UpdateConnectionState.connected);
    expect(reconnects).toBe(1);
  });

  it("flags a bot's message from its User entity: in a private chat (no fromId) and in a group (D-265)", () => {
    let handler: ((u: unknown) => void) | null = null;
    const client = { addEventHandler: (fn: (u: unknown) => void) => { handler = fn; } } as unknown as TelegramClient;
    const got: TgItem[] = [];
    gramjsTelegramApi(client).onLive({ items: (xs) => { got.push(...xs); }, gap: () => {}, connected: () => {} });
    const bot = new Api.User({ id: returnBigInt('5000000077'), firstName: 'Deploy', bot: true });
    const alex = new Api.User({ id: returnBigInt('5000000002'), firstName: 'Alex' });
    const group = new Api.Chat({ id: returnBigInt('4000000001'), title: 'Runtime core', photo: new Api.ChatPhotoEmpty(),
      participantsCount: 3, date: 0, version: 1 });
    const update = (message: Api.Message, entities: (Api.User | Api.Chat)[]): Api.UpdateNewMessage => {
      const u = new Api.UpdateNewMessage({ message, pts: 1, ptsCount: 1 });
      (u as unknown as { _entities: Map<string, unknown> })._entities = new Map(entities.map((e) => [e.id.toString(), e]));
      return u;
    };
    const dm = (from: Api.User, id: number): Api.Message => new Api.Message({ id, date: 1796115600, message: 'build #512 passed',
      peerId: new Api.PeerUser({ userId: from.id }) });
    const emit = (u: unknown): void => handler?.(u);
    emit(update(dm(bot, 1), [bot]));
    emit(update(dm(alex, 2), [alex]));
    emit(update(new Api.Message({ id: 3, date: 1796115600, message: 'deploy done', peerId: new Api.PeerChat({ chatId: group.id }),
      fromId: new Api.PeerUser({ userId: bot.id }) }), [group, bot]));
    // The owner's own message in the bot's chat is not the bot's.
    emit(update(new Api.Message({ id: 4, date: 1796115600, message: '/status', out: true, peerId: new Api.PeerUser({ userId: bot.id }) }), [bot]));
    expect(got.map((i) => i.senderBot ?? false)).toEqual([true, false, true, false]);
  });
});
