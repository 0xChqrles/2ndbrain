// The read-only Telegram account connector (issue #54; D-127, D-132): the pinned allowlist, normalization, dedup keys,
// scope, raw ingestion with attachments, the two sweeps and their cursors, and the connector loop. Synthetic fixtures
// (test/fixtures/telegram) and a scripted TelegramApi; gramjs is not loaded here (see telegram.gramjs.test.ts) and
// Telegram is never called.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { attachmentExcerpt, attachmentPath } from '../src/core/attachments.js';
import type { Logger } from '../src/core/log.js';
import type { TelegramApi, TelegramLiveHandlers, TgDialog, TgItem, TgState } from '../src/conn/telegram/api.js';
import { runTelegramConnector } from '../src/conn/telegram/connector.js';
import { checkPlainRequest, checkRequest, KEY_EXCHANGE, LOGIN_METHODS, READ_METHODS, SERVICE_MESSAGES, TelegramMethodBlocked,
  WRAPPERS } from '../src/conn/telegram/guard.js';
import { historyCursorKey, inScope, loadTelegramSource, PTS_CURSOR, storeItems, sweepDifference, sweepHistory, TelegramScope,
  type TelegramSource } from '../src/conn/telegram/ingest.js';
import { normalizeTelegram } from '../src/conn/telegram/normalize.js';
import { externalId, RawTelegram } from '../src/conn/telegram/raw.js';
import { mediaInfo, peerKey, type TgChat } from '../src/conn/telegram/shape.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const FIX = fileURLToPath(new URL('./fixtures/telegram/', import.meta.url));
const fixture = (name: string): { chat: TgChat; message: Record<string, unknown> } => JSON.parse(readFileSync(`${FIX}${name}.json`, 'utf8'));
const OWNER = '5000000001';
const rawOf = (name: string, via: RawTelegram['via'] = 'live'): RawTelegram => {
  const f = fixture(name);
  return RawTelegram.parse({ v: 1, via, owner_id: OWNER, chat: f.chat, message: f.message });
};
const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };

describe('the read allowlist (pinned: a change here is a security review, D-127/D-132)', () => {
  it('is exactly these methods', () => {
    expect([...READ_METHODS]).toEqual([
      'help.GetConfig', 'updates.GetState', 'updates.GetDifference', 'messages.GetDialogs', 'messages.GetHistory',
      'users.GetUsers', 'messages.GetChats', 'channels.GetChannels', 'upload.GetFile',
      'auth.ExportAuthorization', 'auth.ImportAuthorization',
    ]);
    expect([...SERVICE_MESSAGES]).toEqual(['MsgsAck', 'MsgsStateInfo', 'PingDelayDisconnect']);
    expect([...WRAPPERS]).toEqual(['InvokeWithLayer', 'InitConnection']);
    expect([...LOGIN_METHODS]).toEqual(['auth.SendCode', 'auth.SignIn', 'account.GetPassword', 'auth.CheckPassword']);
    expect([...KEY_EXCHANGE]).toEqual(['ReqPqMulti', 'ReqDHParams', 'SetClientDHParams']);
  });

  const req = (className: string, query?: unknown) => ({ className, ...(query === undefined ? {} : { query }) });

  it('refuses sends, read receipts, presence and typing in both modes', () => {
    for (const mode of ['read', 'login'] as const) {
      for (const m of ['messages.SendMessage', 'messages.ReadHistory', 'channels.ReadHistory', 'account.UpdateStatus',
        'messages.SetTyping', 'messages.SendReaction', 'messages.ForwardMessages', 'messages.DeleteMessages', 'auth.LogOut',
        'auth.SignUp', 'account.UpdatePasswordSettings', 'messages.GetMessages', 'contacts.ResolveUsername']) {
        expect(() => checkRequest(mode, req(m)), `${mode} ${m}`).toThrow(TelegramMethodBlocked);
      }
    }
  });

  it('login methods only in login mode; nothing at all before a mode is set', () => {
    for (const m of LOGIN_METHODS) {
      expect(() => checkRequest('read', req(m))).toThrow(TelegramMethodBlocked);
      expect(() => checkRequest('login', req(m))).not.toThrow();
    }
    for (const m of [...READ_METHODS, ...SERVICE_MESSAGES]) {
      expect(() => checkRequest('read', req(m))).not.toThrow();
      expect(() => checkRequest(null, req(m))).toThrow(TelegramMethodBlocked);
    }
  });

  it('wrappers pass only around an allowed query; unnamed objects are refused', () => {
    const wrapped = (inner: string) => req('InvokeWithLayer', req('InitConnection', req(inner)));
    expect(() => checkRequest('read', wrapped('help.GetConfig'))).not.toThrow();
    expect(() => checkRequest('read', wrapped('messages.SendMessage'))).toThrow(/messages\.SendMessage/);
    expect(() => checkRequest('read', req('InvokeWithLayer'))).toThrow(TelegramMethodBlocked);
    expect(() => checkRequest('read', req('InvokeWithoutUpdates', req('updates.GetState')))).toThrow(TelegramMethodBlocked);
    expect(() => checkRequest('read', {})).toThrow(TelegramMethodBlocked);
    expect(() => checkRequest('read', null)).toThrow(TelegramMethodBlocked);
    const deep = req('InvokeWithLayer', req('InvokeWithLayer', req('InvokeWithLayer', req('InvokeWithLayer', req('help.GetConfig')))));
    expect(() => checkRequest('read', deep)).toThrow(TelegramMethodBlocked);
  });

  it('the plain sender only does the key exchange', () => {
    for (const m of KEY_EXCHANGE) expect(() => checkPlainRequest('read', req(m))).not.toThrow();
    expect(() => checkPlainRequest('read', req('updates.GetState'))).toThrow(TelegramMethodBlocked);
    expect(() => checkPlainRequest(null, req('ReqPqMulti'))).toThrow(TelegramMethodBlocked);
  });

  it('only src/conn/telegram/mtproto.ts installs gramjs; it wraps the packer and the plain sender at import', () => {
    const src = readFileSync(fileURLToPath(new URL('../src/conn/telegram/mtproto.ts', import.meta.url)), 'utf8');
    expect(src).toMatch(/MessagePacker\.prototype\.append = function/);
    expect(src).toMatch(/MTProtoPlainSender\.prototype\.send = function/);
    expect(src.match(/new TelegramClient\(/g)).toHaveLength(1);
  });
});

describe('normalizeTelegram', () => {
  it('an inbound private message: one thread per chat, no permalink', () => {
    expect(normalizeTelegram(rawOf('private-in'))).toEqual({
      kind: 'message',
      objectKey: 'telegram:5000000002:101',
      objectVersion: 1,
      occurredAt: '2026-12-01T09:00:00.000Z',
      direction: 'in',
      threadKey: 'telegram:5000000002',
      conversation: { key: 'telegram:5000000002', type: 'user', title: 'Alex Synthetic' },
      author: { kind: 'telegram_user', id: '5000000002' },
      text: 'did the scheduler fix ship?',
      contentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      permalink: null,
      mentionsOwner: false,
      forwarded: null,
      attachments: [],
      badges: [],
    });
  });

  it('a bot sender (sender_bot, D-265) is a telegram_bot author; the owner never is', () => {
    expect(normalizeTelegram({ ...rawOf('private-in'), sender_bot: true })).toMatchObject({ direction: 'in',
      author: { kind: 'telegram_bot', id: '5000000002' } });
    expect(normalizeTelegram({ ...rawOf('private-out'), sender_bot: true })).toMatchObject({ direction: 'out',
      author: { kind: 'telegram_user', id: OWNER } });
    expect(() => normalizeTelegram({ ...rawOf('private-in'), sender_bot: false })).toThrow();
  });

  it("the owner's own messages are outbound; an edit is a new version of the same object", () => {
    const out = normalizeTelegram(rawOf('private-out'));
    expect(out).toMatchObject({ direction: 'out', author: { kind: 'telegram_user', id: OWNER }, threadKey: 'telegram:5000000002' });
    const edit = normalizeTelegram(rawOf('private-edited'));
    expect(edit).toMatchObject({ kind: 'edit', objectKey: out?.objectKey, objectVersion: 1796115720, direction: 'out',
      occurredAt: '2026-12-01T09:02:00.000Z', text: 'yes, merged this morning (v1.4.2)' });
    expect(edit?.contentHash).not.toBe(out?.contentHash);
    // `out` alone (Telegram omits fromId in private chats) is enough.
    const noFrom = rawOf('private-out');
    delete (noFrom.message as Record<string, unknown>)['fromId'];
    expect(normalizeTelegram(noFrom)).toMatchObject({ direction: 'out', author: { id: OWNER } });
  });

  it('a group mention: the mentioned flag Telegram sets, the sender from fromId', () => {
    expect(normalizeTelegram(rawOf('group-mention'))).toMatchObject({ mentionsOwner: true, direction: 'in',
      author: { kind: 'telegram_user', id: '5000000003' }, threadKey: 'telegram:-4000000001', permalink: null,
      conversation: { type: 'group', title: 'Runtime core' } });
  });

  it('a forwarded file in a supergroup forum topic: badges, forward origin, permalink, topic thread', () => {
    expect(normalizeTelegram(rawOf('supergroup-forwarded-doc'))).toMatchObject({
      objectKey: 'telegram:-1001700000001:4242',
      threadKey: 'telegram:-1001700000001:t3990',
      permalink: 'https://t.me/c/1700000001/4242',
      forwarded: { from: '5000000009', fromName: null, date: '2026-11-30T00:53:20.000Z' },
      attachments: [{ kind: 'document', name: 'audit-report.md', mime: 'text/markdown', size: 2048 }],
      badges: ['forwarded', 'attachment'],
      direction: 'in',
    });
  });

  it('a channel post: authored by the channel, photo size from the largest size', () => {
    expect(normalizeTelegram(rawOf('channel-post-photo'))).toMatchObject({
      author: { kind: 'telegram_channel', id: '-1001700000002' },
      permalink: 'https://t.me/c/1700000002/55',
      attachments: [{ kind: 'photo', name: 'photo-6200000000000000001.jpg', mime: 'image/jpeg', size: 152000 }],
      badges: ['attachment'],
    });
  });

  it('returns null for service messages; is pure; rejects what is not a stored row', () => {
    expect(normalizeTelegram(rawOf('service-join'))).toBeNull();
    for (const f of ['private-in', 'private-out', 'private-edited', 'group-mention', 'supergroup-forwarded-doc', 'channel-post-photo']) {
      expect(normalizeTelegram(JSON.parse(JSON.stringify(rawOf(f))))).toEqual(normalizeTelegram(rawOf(f)));
    }
    expect(() => normalizeTelegram({})).toThrow();
    expect(() => normalizeTelegram({ ...rawOf('private-in'), chat: { peer: '-4000000001', kind: 'group', title: null } })).toThrow();
  });
});

describe('dedup keys, peers and scope', () => {
  it('keys one row per message version', () => {
    expect(externalId(rawOf('private-in').message)).toBe('5000000002:101');
    expect(externalId(rawOf('private-edited').message)).toBe('5000000002:102:e1796115720');
    expect(externalId(rawOf('supergroup-forwarded-doc').message)).toBe('-1001700000001:4242');
    expect(externalId({ ...rawOf('private-edited').message, editHide: true })).toBe('5000000002:102');
  });

  it('marks peers like the Bot API', () => {
    expect(peerKey({ _: 'PeerUser', userId: '5' })).toBe('5');
    expect(peerKey({ _: 'PeerChat', chatId: '6' })).toBe('-6');
    expect(peerKey({ _: 'PeerChannel', channelId: '7' })).toBe('-1007');
  });

  it('reads private chats and groups by default, channels only when listed, never excluded chats', () => {
    const scope = TelegramScope.parse({ channels: ['-1001700000002'], exclude: ['-4000000001'] });
    const chat = (peer: string, kind: TgChat['kind']): TgChat => ({ peer, kind, title: null });
    expect(inScope(TelegramScope.parse({}), chat('5000000002', 'user'))).toBe(true);
    expect(inScope(TelegramScope.parse({}), chat('-1001700000001', 'supergroup'))).toBe(true);
    expect(inScope(TelegramScope.parse({}), chat('-1001700000002', 'channel'))).toBe(false);
    expect(inScope(scope, chat('-1001700000002', 'channel'))).toBe(true);
    expect(inScope(scope, chat('-4000000001', 'group'))).toBe(false);
  });

  it('a message without a file has no media info; a web page preview is not a file', () => {
    expect(mediaInfo(rawOf('private-in').message)).toBeNull();
    expect(mediaInfo({ media: { _: 'MessageMediaWebPage', webpage: {} } })).toBeNull();
  });
});

// ─────────────────────────────── live database ───────────────────────────────

const item = (name: string, overrides: Record<string, unknown> = {}, files: TgItem['attachments'] = []): TgItem => {
  const f = fixture(name);
  return { chat: f.chat, message: { ...f.message, ...overrides } as never, attachments: files };
};

const msgItem = (chat: TgChat, id: number, date: number, text = `m${id}`): TgItem => {
  const peer = chat.peer.startsWith('-100') ? { _: 'PeerChannel', channelId: chat.peer.slice(4) }
    : chat.peer.startsWith('-') ? { _: 'PeerChat', chatId: chat.peer.slice(1) } : { _: 'PeerUser', userId: chat.peer };
  return { chat, message: { _: 'Message', id, date, peerId: peer, message: text, fromId: { _: 'PeerUser', userId: '5000000002' } },
    attachments: [] };
};

/** A scripted Telegram: chats with messages (history pages newest first), a difference queue, live handlers. */
class FakeTelegram implements TelegramApi {
  chats: { chat: TgChat; messages: TgItem[] }[] = [];
  state: TgState = { pts: 100, qts: 0, date: 1796115000 };
  differences: { items: TgItem[]; state: TgState; final: boolean }[] = [];
  differenceCalls: TgState[] = [];
  historyCalls: { peer: string; minId: number; offsetId: number }[] = [];
  live: TelegramLiveHandlers | null = null;
  disconnected = 0;
  async me() {
    return OWNER;
  }
  async getState() {
    return this.state;
  }
  async getDifference(st: TgState) {
    this.differenceCalls.push(st);
    return this.differences.shift() ?? { items: [], state: st, final: true };
  }
  async dialogs(): Promise<TgDialog[]> {
    return this.chats.map((c) => ({ chat: c.chat, topMessage: Math.max(0, ...c.messages.map((m) => (m.message as { id: number }).id)) }));
  }
  async history(peer: string, o: { minId: number; offsetId: number; limit: number }) {
    this.historyCalls.push({ peer, minId: o.minId, offsetId: o.offsetId });
    const all = (this.chats.find((c) => c.chat.peer === peer)?.messages ?? [])
      .filter((m) => { const id = (m.message as { id: number }).id; return id > o.minId && (o.offsetId === 0 || id < o.offsetId); })
      .sort((a, b) => (b.message as { id: number }).id - (a.message as { id: number }).id);
    return all.slice(0, o.limit);
  }
  onLive(h: TelegramLiveHandlers) {
    this.live = h;
  }
  async disconnect() {
    this.disconnected++;
  }
}

describe.skipIf(!TEST_DB_URL)('Telegram ingestion (live database)', () => {
  let db: FreshDb;
  let dataDir: string;
  const NOW = new Date('2026-12-01T10:00:00Z');
  const ALEX: TgChat = { peer: '5000000002', kind: 'user', title: 'Alex Synthetic' };
  const PARTNERS: TgChat = { peer: '-1001700000001', kind: 'supergroup', title: 'Partners (synthetic)' };
  const NEWS: TgChat = { peer: '-1001700000002', kind: 'channel', title: 'Release notes (synthetic)' };
  let SRC: TelegramSource;

  beforeAll(async () => {
    db = await freshDb();
    dataDir = mkdtempSync(join(tmpdir(), 'sbrain-tg-'));
    await db.sql`
      INSERT INTO sources (id, connector, account_ref, domain, directions, scope, status, authorized_by) VALUES
        ('tg-test', 'telegram_user', ${OWNER}, 'synthetic', ARRAY['in'], ${db.sql.json({ attachments_max_bytes: 1024 })}, 'active', 'seed'),
        ('tg-paused', 'telegram_user', ${OWNER}, 'synthetic', ARRAY['in'], '{}', 'paused', 'seed'),
        ('tg-other', 'telegram_user', '5000000099', 'synthetic', ARRAY['in'], '{}', 'active', 'seed'),
        ('tg-slack', 'slack', ${OWNER}, 'synthetic', ARRAY['in'], '{}', 'active', 'seed')`;
    SRC = await loadTelegramSource(db.sql, 'tg-test', OWNER, dataDir);
  });
  afterAll(async () => {
    await db.drop();
    rmSync(dataDir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await db.sql`DELETE FROM raw_inbound`;
    await db.sql`DELETE FROM source_cursors WHERE source_id = 'tg-test'`;
  });

  const rawCount = async () => Number((await db.sql`SELECT count(*)::int AS n FROM raw_inbound WHERE source_id = 'tg-test'`)[0]?.['n']);
  const cursor = async (key: string) => (await db.sql<{ value: string }[]>`
    SELECT value FROM source_cursors WHERE source_id = 'tg-test' AND cursor_key = ${key}`)[0]?.value ?? null;

  it('refuses to start without an active telegram_user source for this account', async () => {
    await expect(loadTelegramSource(db.sql, 'nope', OWNER, null)).rejects.toThrow(/not found/);
    await expect(loadTelegramSource(db.sql, 'tg-slack', OWNER, null)).rejects.toThrow(/not a telegram_user source/);
    await expect(loadTelegramSource(db.sql, 'tg-paused', OWNER, null)).rejects.toThrow(/paused/);
    await expect(loadTelegramSource(db.sql, 'tg-other', OWNER, null)).rejects.toThrow(/another account/);
    expect(SRC).toMatchObject({ account: OWNER, files: { dataDir, maxBytes: 1024 }, scope: { channels: [], exclude: [] } });
  });

  it('stores each message version once, skips out-of-scope chats and anything that is not a message', async () => {
    const r = await storeItems(db.sql, SRC, [item('private-in'), item('private-in'), item('private-out'), item('private-edited'),
      item('group-mention'), item('service-join'), item('channel-post-photo'), { chat: ALEX, message: { _: 'MessageEmpty', id: 9 }, attachments: [] }], 'live');
    expect(r).toEqual({ stored: 5, duplicates: 1, skipped: 2 });
    const [row] = await db.sql<{ account: string; payload: unknown }[]>`
      SELECT account, payload FROM raw_inbound WHERE external_id = '5000000002:102:e1796115720'`;
    expect(row?.account).toBe(OWNER);
    expect(normalizeTelegram(row?.payload)).toMatchObject({ kind: 'edit', direction: 'out' });
    expect(await storeItems(db.sql, SRC, [item('private-in')], 'history')).toEqual({ stored: 0, duplicates: 1, skipped: 0 });
    expect(await rawCount()).toBe(5);
  });

  it("stores a bot sender's flag with the message (D-265)", async () => {
    await storeItems(db.sql, SRC, [{ ...item('private-in'), senderBot: true }, item('group-mention')], 'live');
    const rows = await db.sql<{ payload: { sender_bot?: boolean } }[]>`
      SELECT payload FROM raw_inbound WHERE source_id = 'tg-test' ORDER BY external_id`;
    expect(rows.map((r) => r.payload.sender_bot ?? false).sort()).toEqual([false, true]);
  });

  it('downloads files under the cap, records oversize and failed ones, and reuses a file it already has', async () => {
    let downloads = 0;
    const text = 'Section 3: the scheduler lock is held across await. é'.padEnd(600, '.');
    const doc = { fileKey: 'doc:6100000000000000001', name: 'audit-report.md', mime: 'text/markdown', size: 600,
      link: 'https://t.me/c/1700000001/4242', fetch: async () => { downloads++; return Buffer.from(text); } };
    const big = { fileKey: 'doc:2', name: 'dump.bin', mime: 'application/octet-stream', size: 5000, link: null,
      fetch: async () => { throw new Error('must not download'); } };
    const lying = { fileKey: 'doc:3', name: 'x.txt', mime: 'text/plain', size: null, link: null, fetch: async () => Buffer.alloc(2000) };
    const broken = { fileKey: 'doc:4', name: 'y.txt', mime: 'text/plain', size: 10, link: null,
      fetch: async () => { throw new Error('FILE_REFERENCE_EXPIRED'); } };
    await storeItems(db.sql, SRC, [item('supergroup-forwarded-doc', {}, [doc]), item('group-mention', {}, [big]),
      item('private-in', {}, [lying]), item('private-out', {}, [broken])], 'live');
    const rows = await db.sql<{ id: string; file_key: string; status: string; size: string | null; sha256: string | null; original_link: string | null }[]>`
      SELECT a.id, a.file_key, a.status, a.size::text AS size, a.sha256, a.original_link FROM attachments a ORDER BY a.file_key`;
    expect(rows.map((r) => [r.file_key, r.status, r.size])).toEqual([
      ['doc:2', 'skipped_too_large', '5000'], ['doc:3', 'skipped_too_large', null], ['doc:4', 'failed', '10'],
      ['doc:6100000000000000001', 'stored', String(Buffer.byteLength(text))]]); // the stored size, not the declared one
    const stored = rows.find((r) => r.status === 'stored');
    expect(stored?.original_link).toBe('https://t.me/c/1700000001/4242');
    expect(await attachmentPath(db.sql, dataDir, stored?.id ?? '')).toBe(join(dataDir, 'files', stored?.sha256 ?? ''));
    expect(await attachmentExcerpt(db.sql, dataDir, stored?.id ?? '')).toBe(text);
    expect(await attachmentPath(db.sql, dataDir, rows[0]?.id ?? '')).toBeNull();
    expect(downloads).toBe(1);

    // The same message seen again: no download. The same file on an edited version: reused, not downloaded.
    await storeItems(db.sql, SRC, [item('supergroup-forwarded-doc', {}, [doc])], 'history');
    await storeItems(db.sql, SRC, [item('supergroup-forwarded-doc', { editDate: 1796115900 }, [doc])], 'live');
    expect(downloads).toBe(1);
    const again = await db.sql`SELECT status, sha256 FROM attachments WHERE file_key = 'doc:6100000000000000001'`;
    expect(again.map((r) => r['sha256'])).toEqual([stored?.sha256, stored?.sha256]);
  });

  it('getDifference: the first run records the state, later runs resume from it page by page', async () => {
    const f = new FakeTelegram();
    expect(await sweepDifference(db.sql, SRC, f)).toMatchObject({ stored: 0, pages: 0 });
    expect(JSON.parse((await cursor(PTS_CURSOR)) ?? 'null')).toEqual(f.state);

    f.differences = [
      { items: [item('private-in')], state: { pts: 110, qts: 0, date: 1796115600 }, final: false },
      { items: [item('private-out'), item('group-mention')], state: { pts: 120, qts: 0, date: 1796115700 }, final: true },
    ];
    expect(await sweepDifference(db.sql, SRC, f)).toMatchObject({ stored: 3, pages: 2 });
    expect(f.differenceCalls).toEqual([f.state, { pts: 110, qts: 0, date: 1796115600 }]);
    expect(JSON.parse((await cursor(PTS_CURSOR)) ?? 'null')).toEqual({ pts: 120, qts: 0, date: 1796115700 });
  });

  it('history: backfills a window on the first sweep, then only what is past the cursor; channels only when listed', async () => {
    const f = new FakeTelegram();
    const old = Math.floor(NOW.getTime() / 1000) - 30 * 86_400;
    const recent = Math.floor(NOW.getTime() / 1000) - 3_600;
    f.chats = [
      { chat: ALEX, messages: [msgItem(ALEX, 1, old, 'ancient'), msgItem(ALEX, 2, recent), msgItem(ALEX, 3, recent + 60)] },
      { chat: PARTNERS, messages: Array.from({ length: 5 }, (_, i) => msgItem(PARTNERS, 10 + i, recent + i)) },
      { chat: NEWS, messages: [msgItem(NEWS, 7, recent)] },
    ];
    const r = await sweepHistory(db.sql, SRC, f, { now: NOW, pageSize: 2 });
    expect(r).toMatchObject({ chats: 2, stored: 7, incomplete: [] });
    expect(await cursor(historyCursorKey(ALEX.peer))).toBe('3');
    expect(await cursor(historyCursorKey(PARTNERS.peer))).toBe('14');
    expect(await cursor(historyCursorKey(NEWS.peer))).toBeNull();
    expect(await db.sql`SELECT 1 FROM raw_inbound WHERE external_id = '5000000002:1'`).toHaveLength(0);

    // Nothing new: no history call at all. Something new: fetched from the cursor.
    f.historyCalls.length = 0;
    expect(await sweepHistory(db.sql, SRC, f, { now: NOW })).toMatchObject({ stored: 0 });
    expect(f.historyCalls).toEqual([]);
    f.chats[0]?.messages.push(msgItem(ALEX, 4, recent + 120));
    expect(await sweepHistory(db.sql, SRC, f, { now: NOW })).toMatchObject({ stored: 1 });
    expect(f.historyCalls).toEqual([{ peer: ALEX.peer, minId: 3, offsetId: 0 }]);
    expect(await cursor(historyCursorKey(ALEX.peer))).toBe('4');
  });

  it('history: a capped or failing chat keeps its cursor and does not block the others', async () => {
    const f = new FakeTelegram();
    const recent = Math.floor(NOW.getTime() / 1000) - 3_600;
    f.chats = [
      { chat: PARTNERS, messages: Array.from({ length: 5 }, (_, i) => msgItem(PARTNERS, 10 + i, recent + i)) },
      { chat: ALEX, messages: [msgItem(ALEX, 2, recent)] },
    ];
    const r = await sweepHistory(db.sql, SRC, f, { now: NOW, pageSize: 2, maxPages: 2 });
    expect(r).toMatchObject({ stored: 5, incomplete: [PARTNERS.peer] });
    expect(await cursor(historyCursorKey(PARTNERS.peer))).toBeNull();
    expect(await cursor(historyCursorKey(ALEX.peer))).toBe('2');
    f.history = async () => { throw new Error('FLOOD_WAIT'); };
    f.chats[1]?.messages.push(msgItem(ALEX, 3, recent));
    expect(await sweepHistory(db.sql, SRC, f, { now: NOW })).toMatchObject({ incomplete: [PARTNERS.peer, ALEX.peer] });
    expect(await cursor(historyCursorKey(ALEX.peer))).toBe('2');
  });

  it('the connector loop: sweeps at start and on gaps, stores live messages, disconnects on abort', async () => {
    const f = new FakeTelegram();
    const recent = Math.floor(NOW.getTime() / 1000) - 3_600;
    f.chats = [{ chat: ALEX, messages: [msgItem(ALEX, 2, recent)] }];
    const stop = new AbortController();
    const done = runTelegramConnector({ sql: db.sql, sourceId: 'tg-test', api: f, log: silent, signal: stop.signal, dataDir,
      now: () => NOW, sweepEveryMs: 3_600_000, minSweepGapMs: 0 });
    await waitFor(async () => (await cursor(historyCursorKey(ALEX.peer))) === '2');
    expect(await cursor(PTS_CURSOR)).not.toBeNull();

    f.live?.items([item('group-mention')]);
    await waitFor(async () => (await db.sql`SELECT 1 FROM raw_inbound WHERE external_id = '-4000000001:7'`).length === 1);
    f.differences = [{ items: [item('private-out')], state: { pts: 130, qts: 0, date: 1796115800 }, final: true }];
    f.live?.gap();
    await waitFor(async () => (await db.sql`SELECT 1 FROM raw_inbound WHERE external_id = '5000000002:102'`).length === 1);
    stop.abort();
    await done;
    expect(f.disconnected).toBe(1);
    expect(JSON.parse((await cursor(PTS_CURSOR)) ?? 'null')).toMatchObject({ pts: 130 });
  });

  it('the connector folds a storm of sweep requests into one delayed sweep', async () => {
    const f = new FakeTelegram();
    let sweeps = 0;
    const log: Logger = { ...silent, info(msg) { if (msg === 'telegram sweep') sweeps++; } };
    const stop = new AbortController();
    const done = runTelegramConnector({ sql: db.sql, sourceId: 'tg-test', api: f, log, signal: stop.signal, dataDir,
      now: () => NOW, sweepEveryMs: 3_600_000, minSweepGapMs: 300 });
    await waitFor(async () => sweeps >= 1);
    await new Promise((r) => setTimeout(r, 50));
    for (let i = 0; i < 10; i++) f.live?.gap();
    await new Promise((r) => setTimeout(r, 500));
    expect(sweeps).toBe(2);
    stop.abort();
    await done;
  });

  it('the connector refuses a session of another account, and still disconnects', async () => {
    const f = new FakeTelegram();
    f.me = async () => '5000000099';
    await expect(runTelegramConnector({ sql: db.sql, sourceId: 'tg-test', api: f, log: silent,
      signal: new AbortController().signal, dataDir: null })).rejects.toThrow(/another account/);
    expect(f.disconnected).toBe(1);
  });
});

async function waitFor(cond: () => Promise<boolean>, ms = 5_000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}
