// Slack catch-up and conversation names (D-430): the wide sweep after a Socket Mode hello fetches replies posted
// after the cursor to roots older than it (within the 30-day correctness window), the 15-minute sweeps stay narrow,
// raw rows carry `channel_name`, and `sbrain source slack titles` names the conversation entities idempotently.
// A scripted Slack Web API on the test database; Slack is never called.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runSource } from '../src/cli/source.js';
import type { Logger } from '../src/core/log.js';
import { runSlackConnector, withNameLookups } from '../src/conn/slack/connector.js';
import { cursorKey, ingestEvent, sweepHistory, THREAD_LOOKBACK_MS, toTs, type SlackSource } from '../src/conn/slack/ingest.js';
import { tsToDate } from '../src/conn/slack/normalize.js';
import { compareTs, slackConversationTitle } from '../src/conn/slack/raw.js';
import type { SocketConn, SocketHandlers, SocketTransport } from '../src/conn/slack/socket.js';
import type { SlackConversation, SlackWebApi } from '../src/conn/slack/web.js';
import { resolveRouteTarget, setConversationRoute } from '../src/orch/routing.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const FIX = fileURLToPath(new URL('./fixtures/slack/', import.meta.url));
const frame = (name: string): string => readFileSync(`${FIX}${name}.json`, 'utf8');
const TEAM = 'T0SYNTH01';
const OWNER = 'U0OWNER01';
const TEAM_URL = 'https://synthetic-example.slack.com/';
const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const source = (): SlackSource => ({ id: 'slack-catchup', account: `${TEAM}/${OWNER}`, teamId: TEAM, ownerUserId: OWNER, teamUrl: TEAM_URL });

const CURSOR = '1796115600.000100'; // 2026-12-01T09:00Z: the newest top-level message stored before the outage
const DAY = 86_400;
const shift = (ts: string, seconds: number): string => `${Number(ts.split('.')[0]) + seconds}.${ts.split('.')[1]}`;
const msg = (ts: string, user: string, text: string, extra: Record<string, unknown> = {}) => ({ type: 'message', ts, user, text, ...extra });

/** A scripted Slack: history honours `oldest` (exclusive) and pages two at a time; replies honour `oldest`. */
class FakeSlack implements SlackWebApi {
  convs: { conv: SlackConversation; messages: Record<string, unknown>[]; replies?: Record<string, Record<string, unknown>[]>;
    members?: string[] }[] = [];
  people: Record<string, string> = { U0ALEX001: 'Alex Synthetic', U0SAM0001: 'Sam Synthetic' };
  historyCalls: { channel: string; oldest: string }[] = [];
  repliesCalls: { channel: string; ts: string; oldest: string }[] = [];
  userCalls = 0;
  sockets = 0;
  async authTest() { return { teamId: TEAM, userId: OWNER, url: TEAM_URL }; }
  async openSocketUrl() { this.sockets++; return `wss://fake/${this.sockets}`; }
  async listConversations(cursor: string | null) {
    const i = cursor === null ? 0 : Number(cursor);
    return { conversations: this.convs.slice(i, i + 2).map((c) => c.conv), next: i + 2 < this.convs.length ? String(i + 2) : null };
  }
  async history(channel: string, oldest: string, cursor: string | null) {
    if (cursor === null) this.historyCalls.push({ channel, oldest });
    const all = (this.convs.find((c) => c.conv.id === channel)?.messages ?? [])
      .filter((m) => compareTs(String(m['ts']), oldest) > 0).sort((a, b) => compareTs(String(b['ts']), String(a['ts'])));
    const i = cursor === null ? 0 : Number(cursor);
    return { messages: all.slice(i, i + 2), next: i + 2 < all.length ? String(i + 2) : null };
  }
  async replies(channel: string, ts: string, oldest: string) {
    this.repliesCalls.push({ channel, ts, oldest });
    const r = this.convs.find((c) => c.conv.id === channel)?.replies?.[ts] ?? [];
    return { messages: r.filter((m) => compareTs(String(m['ts']), oldest) > 0), next: null };
  }
  async members(channel: string) { return this.convs.find((c) => c.conv.id === channel)?.members ?? []; }
  async userName(id: string) { this.userCalls++; return this.people[id] ?? null; }
}

describe('conversation titles (pure)', () => {
  it('#name for a channel or private channel, the people for a DM or group DM', () => {
    expect(slackConversationTitle('channel', 'general')).toBe('#general');
    expect(slackConversationTitle('group', 'atlas-core')).toBe('#atlas-core');
    expect(slackConversationTitle('im', 'Alex Synthetic')).toBe('Alex Synthetic');
    expect(slackConversationTitle('mpim', 'Alex Synthetic, Sam Synthetic')).toBe('Alex Synthetic, Sam Synthetic');
  });
});

describe.skipIf(!TEST_DB_URL)('Slack catch-up (live database)', () => {
  let db: FreshDb;
  const NOW = new Date('2026-12-02T10:00:00Z');

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`
      INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by) VALUES
        ('slack-catchup', 'slack', ${`${TEAM}/${OWNER}`}, 'synthetic', ARRAY['in'], 'active', 'seed')`;
  });
  afterAll(async () => {
    await db.drop();
  });
  beforeEach(async () => {
    await db.sql`DELETE FROM raw_inbound`;
    await db.sql`DELETE FROM source_cursors WHERE source_id = 'slack-catchup'`;
    await db.sql`INSERT INTO source_cursors (source_id, cursor_key, value) VALUES ('slack-catchup', ${cursorKey('C0RUNTIME1')}, ${CURSOR})`;
  });

  const cursor = async (ch: string) => (await db.sql<{ value: string }[]>`
    SELECT value FROM source_cursors WHERE source_id = 'slack-catchup' AND cursor_key = ${cursorKey(ch)}`)[0]?.value ?? null;
  const stored = async () => (await db.sql<{ external_id: string }[]>`
    SELECT external_id FROM raw_inbound WHERE source_id = 'slack-catchup' ORDER BY external_id`).map((r) => r.external_id);

  const root = shift(CURSOR, -DAY); // older than the cursor: in no history page after it
  const ancient = shift(CURSOR, -40 * DAY); // older than the 30-day window
  const late = shift(CURSOR, 3_600); // replies posted during the outage
  /** A channel whose cursor is CURSOR, with a root a day older and one 40 days older, each with a late reply. */
  const outage = (): FakeSlack => {
    const f = new FakeSlack();
    f.convs = [{ conv: { id: 'C0RUNTIME1', type: 'channel', name: 'runtime' }, messages: [
      msg(ancient, 'U0SAM0001', 'old plan', { thread_ts: ancient, reply_count: 1, latest_reply: shift(late, 1) }),
      msg(root, 'U0ALEX001', 'did it ship?', { thread_ts: root, reply_count: 2, latest_reply: late }),
      msg(CURSOR, 'U0ALEX001', 'standup'),
    ], replies: {
      [root]: [msg(root, 'U0ALEX001', 'did it ship?', { thread_ts: root }), msg(shift(root, 60), OWNER, 'not yet', { thread_ts: root }),
        msg(late, 'U0ALEX001', 'any news?', { thread_ts: root })],
      [ancient]: [msg(ancient, 'U0SAM0001', 'old plan', { thread_ts: ancient }), msg(shift(late, 1), 'U0SAM0001', 'still on?', { thread_ts: ancient })],
    } }];
    return f;
  };

  it('a wide sweep stores a late reply to a root older than the cursor, once; the cursor does not move', async () => {
    const f = outage();
    const r = await sweepHistory(db.sql, source(), f, { now: NOW, wide: true });
    expect(r).toEqual({ conversations: 1, stored: 1, duplicates: 0, incomplete: [] });
    expect(await stored()).toEqual([`C0RUNTIME1:${late}`]);
    expect(f.repliesCalls).toEqual([{ channel: 'C0RUNTIME1', ts: root, oldest: CURSOR }]); // only the replies after the cursor
    expect(await cursor('C0RUNTIME1')).toBe(CURSOR);
    // Again: nothing new is stored, and the cursor still follows top-level messages only.
    expect(await sweepHistory(db.sql, source(), f, { now: NOW, wide: true })).toMatchObject({ stored: 0, duplicates: 1, incomplete: [] });
    expect(await stored()).toEqual([`C0RUNTIME1:${late}`]);
    expect(await cursor('C0RUNTIME1')).toBe(CURSOR);
  });

  it('a root older than the lookback is not fetched', async () => {
    const f = outage();
    await sweepHistory(db.sql, source(), f, { now: NOW, wide: true });
    expect(f.historyCalls).toEqual([{ channel: 'C0RUNTIME1', oldest: toTs(new Date(tsToDate(CURSOR).getTime() - THREAD_LOOKBACK_MS)) }]);
    expect(f.repliesCalls.some((c) => c.ts === ancient)).toBe(false);
    // A longer window (the option) reaches it.
    f.repliesCalls.length = 0;
    await sweepHistory(db.sql, source(), f, { now: NOW, wide: true, threadLookbackMs: 45 * DAY * 1000 });
    expect(f.repliesCalls.map((c) => c.ts).sort()).toEqual([ancient, root]);
  });

  it('a non-wide sweep behaves as before: history after the cursor only, the old root is not read', async () => {
    const f = outage();
    f.convs[0]!.messages.push(msg(shift(CURSOR, 7_200), 'U0SAM0001', 'back online'));
    expect(await sweepHistory(db.sql, source(), f, { now: NOW })).toEqual({ conversations: 1, stored: 1, duplicates: 0, incomplete: [] });
    expect(f.historyCalls).toEqual([{ channel: 'C0RUNTIME1', oldest: CURSOR }]);
    expect(f.repliesCalls).toEqual([]);
    expect(await cursor('C0RUNTIME1')).toBe(shift(CURSOR, 7_200));
  });

  it('raw rows carry channel_name: the channel name, or the people of a DM; live events read the last sweep', async () => {
    const f = new FakeSlack();
    f.convs = [
      { conv: { id: 'C0RUNTIME1', type: 'channel', name: 'runtime' }, messages: [msg(shift(CURSOR, 10), 'U0ALEX001', 'hi')] },
      { conv: { id: 'D0ALEX0001', type: 'im', user: 'U0ALEX001' }, messages: [msg(shift(CURSOR, 20), 'U0ALEX001', 'dm')] },
      { conv: { id: 'G0GROUP001', type: 'mpim' }, members: [OWNER, 'U0ALEX001', 'U0SAM0001'], messages: [msg(shift(CURSOR, 30), 'U0SAM0001', 'g')] },
    ];
    const src = withNameLookups(source(), f);
    await sweepHistory(db.sql, src, f, { now: NOW });
    await sweepHistory(db.sql, src, f, { now: NOW }); // a DM's name is looked up once per process
    expect(f.userCalls).toBe(2);
    const names = await db.sql<{ channel: string; name: string | null }[]>`
      SELECT payload->>'channel' AS channel, payload->>'channel_name' AS name FROM raw_inbound ORDER BY 1`;
    expect(names).toEqual([{ channel: 'C0RUNTIME1', name: 'runtime' }, { channel: 'D0ALEX0001', name: 'Alex Synthetic' },
      { channel: 'G0GROUP001', name: 'Alex Synthetic, Sam Synthetic' }]);
    expect(await ingestEvent(db.sql, src, JSON.parse(frame('channel-message')).payload)).toBe('stored');
    const [live] = await db.sql<{ name: string | null }[]>`
      SELECT payload->>'channel_name' AS name FROM raw_inbound WHERE payload->>'via' = 'events'`;
    expect(live?.name).toBe('runtime');
  });

  it('the connector sweeps wide after a hello, narrow on its timer', async () => {
    const f = outage();
    const stop = new AbortController();
    const transport: SocketTransport = {
      async connect(_url: string, h: SocketHandlers): Promise<SocketConn> {
        setTimeout(() => h.onMessage(frame('hello')), 0);
        return { send: () => {}, close: () => h.onClose() };
      },
    };
    const done = runSlackConnector({ sql: db.sql, sourceId: 'slack-catchup', web: f, transport, log: silent, signal: stop.signal,
      now: () => NOW, sleep: async () => {}, sweepEveryMs: 60 });
    for (let i = 0; i < 200 && f.historyCalls.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    stop.abort();
    await done;
    const wide = toTs(new Date(tsToDate(CURSOR).getTime() - THREAD_LOOKBACK_MS));
    expect(f.historyCalls[0]).toEqual({ channel: 'C0RUNTIME1', oldest: wide });
    expect(f.historyCalls.slice(1).every((c) => c.oldest === CURSOR)).toBe(true);
    expect(f.historyCalls.length).toBeGreaterThanOrEqual(2);
    expect(await stored()).toContain(`C0RUNTIME1:${late}`);
  });

  it('sbrain source slack titles names the conversation entities, keeps their route, and is idempotent', async () => {
    const f = new FakeSlack();
    f.convs = [
      { conv: { id: 'C0RUNTIME1', type: 'channel', name: 'runtime' }, messages: [] },
      { conv: { id: 'G0PRIV0001', type: 'group', name: 'atlas-core' }, messages: [] },
      { conv: { id: 'D0ALEX0001', type: 'im', user: 'U0ALEX001' }, messages: [] },
      { conv: { id: 'D0NOBODY01', type: 'im', user: 'U0GONE001' }, messages: [] }, // a user with no name: skipped
    ];
    // A routed conversation already has its entity (named by its key, with its scope): the route must stay.
    const main = await resolveRouteTarget(db.sql, 'main');
    await setConversationRoute(db.sql, `slack:${TEAM}:C0RUNTIME1`, main);
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(`err: ${l}`) };
    const snapshot = () => db.sql<{ key: string; kind: string; name: string; attrs: Record<string, unknown> }[]>`
      SELECT a.value AS key, e.kind, e.name, e.attrs FROM entity_aliases a JOIN entities e ON e.id = a.entity_id
      WHERE a.alias_kind = 'conversation' AND a.value LIKE 'slack:%' ORDER BY a.value`;

    expect(await runSource(['slack', 'titles'], db.sql, io, { slackWeb: async () => f })).toBe(0);
    expect(out.at(-1)).toBe('slack titles: 4 conversations, 2 created, 1 updated, 0 unchanged, 1 without a name');
    const first = await snapshot();
    expect(first).toEqual([
      { key: `slack:${TEAM}:C0RUNTIME1`, kind: 'channel', name: '#runtime',
        attrs: { key: `slack:${TEAM}:C0RUNTIME1`, scope: 'main', project_id: null, title: '#runtime', type: 'channel' } },
      { key: `slack:${TEAM}:D0ALEX0001`, kind: 'channel', name: 'Alex Synthetic',
        attrs: { key: `slack:${TEAM}:D0ALEX0001`, title: 'Alex Synthetic', type: 'im' } },
      { key: `slack:${TEAM}:G0PRIV0001`, kind: 'channel', name: '#atlas-core',
        attrs: { key: `slack:${TEAM}:G0PRIV0001`, title: '#atlas-core', type: 'group' } },
    ]);

    expect(await runSource(['slack', 'titles'], db.sql, io, { slackWeb: async () => f })).toBe(0);
    expect(out.at(-1)).toBe('slack titles: 4 conversations, 0 created, 0 updated, 3 unchanged, 1 without a name');
    expect(await snapshot()).toEqual(first);
    expect(await runSource(['slack', 'nope'], db.sql, io, { slackWeb: async () => f })).toBe(64);
  });
});
