// Telegram catch-up after downtime (D-430): a chat without a cursor but with stored messages starts after its newest
// stored id (never its whole archive again), a read cut short resumes from its walk row, flood waits are waited out
// whatever shape the error has, and a chat that fails is counted and logged by error class only, never its content.
// A scripted TelegramApi on the test database; mtcute is not loaded and Telegram is never called.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Logger } from '../src/core/log.js';
import type { TelegramApi, TgDialog, TgItem } from '../src/conn/telegram/api.js';
import { errName, floodWaitSeconds, historyCursorKey, loadTelegramSource, storeItems, sweepHistory, walkCursorKey,
  type TelegramSource } from '../src/conn/telegram/ingest.js';
import type { TgChat } from '../src/conn/telegram/shape.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const OWNER = '5000000001';
const ALEX: TgChat = { peer: '5000000002', kind: 'user', title: 'Alex Synthetic' };
const PARTNERS: TgChat = { peer: '-1001700000001', kind: 'supergroup', title: 'Partners (synthetic)' };
const NEWS: TgChat = { peer: '-1001700000002', kind: 'channel', title: 'Release notes (synthetic)' };
const DATE = 1796115600;

const msgItem = (chat: TgChat, id: number, extra: Record<string, unknown> = {}): TgItem => {
  const peer = chat.peer.startsWith('-100') ? { _: 'PeerChannel', channelId: chat.peer.slice(4) } : { _: 'PeerUser', userId: chat.peer };
  return { chat, message: { _: 'Message', id, date: DATE + id, peerId: peer, message: `m${id}`, ...extra } as never, attachments: [] };
};

/** Chats with messages; history pages newest first, `limit` at a time; `fail` scripts errors per call. */
class FakeTelegram implements TelegramApi {
  chats: { chat: TgChat; ids: number[] }[] = [];
  historyCalls: { peer: string; minId: number; offsetId: number }[] = [];
  fail: ((peer: string, o: { minId: number; offsetId: number }) => unknown) | null = null;
  async me() { return OWNER; }
  async getState() { return { pts: 1, qts: 0, date: DATE }; }
  async getDifference() { return { items: [], state: { pts: 1, qts: 0, date: DATE }, final: true }; }
  async dialogs(): Promise<TgDialog[]> {
    return this.chats.map((c) => ({ chat: c.chat, topMessage: Math.max(0, ...c.ids) }));
  }
  async history(peer: string, o: { minId: number; offsetId: number; limit: number }) {
    this.historyCalls.push({ peer, minId: o.minId, offsetId: o.offsetId });
    const thrown = this.fail?.(peer, o);
    if (thrown !== undefined) throw thrown;
    const c = this.chats.find((x) => x.chat.peer === peer);
    return (c?.ids ?? []).filter((id) => id > o.minId && (o.offsetId === 0 || id < o.offsetId)).sort((a, b) => b - a)
      .slice(0, o.limit).map((id) => msgItem(c!.chat, id));
  }
  onLive() {}
  async disconnect() {}
}

describe('flood waits and error names (pure)', () => {
  it('reads the seconds from the raw code, from mtcute\'s folded code and its `seconds`, or from the message', () => {
    expect(floodWaitSeconds({ text: 'FLOOD_WAIT_3' })).toBe(3);
    expect(floodWaitSeconds(Object.assign(new Error('Telegram API error 420: FLOOD_WAIT_7'), { text: 'FLOOD_WAIT_%d', seconds: 7 }))).toBe(7);
    expect(floodWaitSeconds({ text: 'FLOOD_PREMIUM_WAIT_%d', seconds: 2 })).toBe(2);
    expect(floodWaitSeconds(new Error('Telegram API error 420: FLOOD_WAIT_12'))).toBe(12);
    expect(floodWaitSeconds({ text: 'PEER_ID_INVALID' })).toBeNull();
    expect(floodWaitSeconds(new Error('FLOOD_WAIT'))).toBeNull();
    expect(floodWaitSeconds(null)).toBeNull();
  });

  it("names mtcute's errors by their class (their `name` is 'Error') and Telegram's code, never the message", () => {
    class MtPeerNotFoundError extends Error {}
    class RpcError extends Error {
      readonly text: string;
      constructor(code: number, text: string) {
        super(`Telegram API error ${code}: ${text}`);
        this.text = text;
      }
    }
    expect(errName(new MtPeerNotFoundError('Peer 5000000002 is not found in local cache'))).toBe('MtPeerNotFoundError');
    expect(errName(new RpcError(400, 'PEER_ID_INVALID'))).toBe('RpcError:PEER_ID_INVALID');
    expect(errName(new RpcError(420, 'FLOOD_WAIT_%d'))).toBe('RpcError:FLOOD_WAIT_%d');
    expect(errName(new TypeError('a private sentence'))).toBe('TypeError');
    expect(errName({ text: 'FLOOD_WAIT_3' })).toBe('error');
  });
});

describe.skipIf(!TEST_DB_URL)('Telegram catch-up (live database)', () => {
  let db: FreshDb;
  let SRC: TelegramSource;
  const NOW = new Date('2026-12-01T10:00:00Z');

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`
      INSERT INTO sources (id, connector, account_ref, domain, directions, scope, status, authorized_by) VALUES
        ('tg-catchup', 'telegram_user', ${OWNER}, 'synthetic', ARRAY['in'], '{}', 'active', 'seed')`;
    SRC = await loadTelegramSource(db.sql, 'tg-catchup', OWNER, null);
  });
  afterAll(async () => {
    await db.drop();
  });
  beforeEach(async () => {
    await db.sql`DELETE FROM raw_inbound`;
    await db.sql`DELETE FROM source_cursors WHERE source_id = 'tg-catchup'`;
  });

  const cursor = async (key: string) => (await db.sql<{ value: string }[]>`
    SELECT value FROM source_cursors WHERE source_id = 'tg-catchup' AND cursor_key = ${key}`)[0]?.value ?? null;
  const ids = async (peer: string) => (await db.sql<{ external_id: string }[]>`
    SELECT external_id FROM raw_inbound WHERE source_id = 'tg-catchup' AND external_id LIKE ${`${peer}:%`} ORDER BY external_id`)
    .map((r) => r.external_id);

  it('a cursorless chat a history read stored is read from its newest stored id, and that cursor is written', async () => {
    // Stored before by a history read (an import, an earlier sweep): Alex 1..7 with an edit of 7, Partners up to its newest.
    await storeItems(db.sql, SRC, [1, 2, 7].map((id) => msgItem(ALEX, id)), 'history');
    await storeItems(db.sql, SRC, [msgItem(ALEX, 7, { editDate: DATE + 100 })], 'history');
    await storeItems(db.sql, SRC, [msgItem(PARTNERS, 30)], 'history');
    const f = new FakeTelegram();
    f.chats = [{ chat: ALEX, ids: [1, 2, 3, 4, 5, 6, 7, 8, 9] }, { chat: PARTNERS, ids: [10, 20, 30] }, { chat: NEWS, ids: [3, 4] }];
    const r = await sweepHistory(db.sql, SRC, f, { now: NOW, pageSize: 100 });
    expect(r).toMatchObject({ chats: 3, stored: 4, incomplete: [], errors: {} });
    // Alex from 7 up (never its archive below), Partners not at all (nothing new), News (nothing stored) from its start.
    expect(f.historyCalls.filter((c) => c.peer === ALEX.peer)).toEqual([{ peer: ALEX.peer, minId: 7, offsetId: 0 }]);
    expect(f.historyCalls.some((c) => c.peer === PARTNERS.peer)).toBe(false);
    expect(f.historyCalls.find((c) => c.peer === NEWS.peer)).toEqual({ peer: NEWS.peer, minId: 0, offsetId: 0 });
    expect(await cursor(historyCursorKey(ALEX.peer))).toBe('9');
    expect(await cursor(historyCursorKey(PARTNERS.peer))).toBe('30');
    expect(await cursor(historyCursorKey(NEWS.peer))).toBe('4');
    expect(await ids(ALEX.peer)).toEqual(['5000000002:1', '5000000002:2', '5000000002:7', `5000000002:7:e${DATE + 100}`,
      '5000000002:8', '5000000002:9']);

    // From then on the cursors rule: nothing new, no call.
    f.historyCalls.length = 0;
    expect(await sweepHistory(db.sql, SRC, f, { now: NOW })).toMatchObject({ stored: 0, incomplete: [] });
    expect(f.historyCalls).toEqual([]);
  });

  it('a cursorless chat with only live rows is read whole: a hole between live rows is never skipped', async () => {
    // Live rows 4100 and 5000 of a channel whose sweep never finished; 4101..4999 never came live.
    await storeItems(db.sql, SRC, [msgItem(NEWS, 4100), msgItem(NEWS, 5000)], 'live');
    // A history row older than a newer live row: the seed is the history row, the live one is read again (a duplicate).
    await storeItems(db.sql, SRC, [msgItem(PARTNERS, 10)], 'history');
    await storeItems(db.sql, SRC, [msgItem(PARTNERS, 30)], 'live');
    const f = new FakeTelegram();
    f.chats = [{ chat: NEWS, ids: [4100, 4500, 4999, 5000] }, { chat: PARTNERS, ids: [10, 20, 30] }];
    const r = await sweepHistory(db.sql, SRC, f, { now: NOW });
    expect(r).toMatchObject({ stored: 3, duplicates: 3, incomplete: [] });
    expect(f.historyCalls.find((c) => c.peer === NEWS.peer)).toEqual({ peer: NEWS.peer, minId: 0, offsetId: 0 });
    expect(f.historyCalls.find((c) => c.peer === PARTNERS.peer)).toEqual({ peer: PARTNERS.peer, minId: 10, offsetId: 0 });
    expect(await ids(NEWS.peer)).toEqual([4100, 4500, 4999, 5000].map((id) => `${NEWS.peer}:${id}`));
    expect(await ids(PARTNERS.peer)).toEqual([10, 20, 30].map((id) => `${PARTNERS.peer}:${id}`));
    expect([await cursor(historyCursorKey(NEWS.peer)), await cursor(historyCursorKey(PARTNERS.peer))]).toEqual(['5000', '30']);
  });

  it('a read cut short resumes from its walk row; the seed never skips the pages it did not reach', async () => {
    const f = new FakeTelegram();
    f.chats = [{ chat: ALEX, ids: [2, 4, 9] }];
    f.fail = (_peer, o) => (o.offsetId === 4 ? new Error('connection lost') : undefined);
    expect(await sweepHistory(db.sql, SRC, f, { now: NOW, pageSize: 1 })).toMatchObject({ stored: 2, incomplete: [ALEX.peer] });
    expect(await cursor(historyCursorKey(ALEX.peer))).toBeNull();
    expect(JSON.parse((await cursor(walkCursorKey(ALEX.peer))) ?? 'null')).toEqual({ top: 9, offset: 4, min: 0 });
    f.fail = null;
    f.historyCalls.length = 0;
    expect(await sweepHistory(db.sql, SRC, f, { now: NOW, pageSize: 1 })).toMatchObject({ stored: 1, duplicates: 0, incomplete: [] });
    expect(f.historyCalls[0]).toEqual({ peer: ALEX.peer, minId: 0, offsetId: 4 });
    expect(await ids(ALEX.peer)).toEqual(['5000000002:2', '5000000002:4', '5000000002:9']);
    expect(await cursor(historyCursorKey(ALEX.peer))).toBe('9');
    // The finished walk row is stale (it reads down to 0, the cursor is 9): ignored from now on.
    f.chats[0]!.ids.push(10);
    f.historyCalls.length = 0;
    expect(await sweepHistory(db.sql, SRC, f, { now: NOW })).toMatchObject({ stored: 1, incomplete: [] });
    expect(f.historyCalls[0]).toEqual({ peer: ALEX.peer, minId: 9, offsetId: 0 });
  });

  it('{text: FLOOD_WAIT_3} is waited out and the chat completes', async () => {
    const f = new FakeTelegram();
    f.chats = [{ chat: ALEX, ids: [1, 2, 3] }];
    let floods = 0;
    f.fail = () => (floods++ === 0 ? { text: 'FLOOD_WAIT_3' } : undefined);
    const waits: number[] = [];
    const r = await sweepHistory(db.sql, SRC, f, { now: NOW, wait: async (ms) => { waits.push(ms); } });
    expect(waits).toEqual([3000]);
    expect(r).toMatchObject({ stored: 3, incomplete: [], errors: {} });
    expect(await cursor(historyCursorKey(ALEX.peer))).toBe('3');
  });

  it('a thrown error is counted incomplete and logged by its class, never with its content', async () => {
    const f = new FakeTelegram();
    f.chats = [{ chat: ALEX, ids: [1] }, { chat: PARTNERS, ids: [5] }, { chat: NEWS, ids: [6] }];
    class MtPeerNotFoundError extends Error {}
    f.fail = (peer) => (peer === ALEX.peer ? new TypeError('Alex said something private')
      : peer === NEWS.peer ? new MtPeerNotFoundError(`Peer ${NEWS.peer} is not found in local cache`) : undefined);
    const lines: { msg: string; fields: unknown }[] = [];
    const log: Logger = { debug() {}, info() {}, error() {}, warn: (msg, fields) => { lines.push({ msg, fields }); } };
    const r = await sweepHistory(db.sql, SRC, f, { now: NOW, log });
    expect(r).toMatchObject({ chats: 3, stored: 1, incomplete: [ALEX.peer, NEWS.peer],
      errors: { TypeError: 1, MtPeerNotFoundError: 1 } });
    expect(lines).toEqual([{ msg: 'telegram chat sweep incomplete', fields: { error: 'TypeError', kind: 'user' } },
      { msg: 'telegram chat sweep incomplete', fields: { error: 'MtPeerNotFoundError', kind: 'channel' } }]);
    const logged = JSON.stringify(lines);
    expect(logged).not.toContain('private');
    expect(logged).not.toContain(NEWS.peer);
    expect(await cursor(historyCursorKey(PARTNERS.peer))).toBe('5');
    expect(await cursor(historyCursorKey(ALEX.peer))).toBeNull();
  });
});
