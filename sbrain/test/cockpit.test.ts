// Telegram cockpit against a mock Bot API and a live database (issue #11, D-121). Only the owner's taps and messages in
// the owner's private chat count (owner authentication). There are no approval cards (D-318): a proposal is never
// delivered as a card and an old `v1:` button decides nothing.

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createCockpit, deliver, startCockpit, type Cockpit, type CockpitDeps } from '../src/cockpit/cockpit.js';
import { telegramBotApi, type TgUpdate } from '../src/cockpit/telegram.js';
import { m0Registry } from '../src/gate/actions.js';
import { openSession, propose, type GateDeps } from '../src/gate/gateway.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { MOCK_TOKEN, TelegramBotMock } from './support/telegram-bot-mock.js';

const OWNER = 777_000_111;
const STRANGER = 555_000_222;

describe.skipIf(!TEST_DB_URL)('cockpit (mock Telegram, live database)', () => {
  let db: FreshDb;
  let tg: TelegramBotMock;
  let cockpit: Cockpit;
  let deps: CockpitDeps;
  const tmp = mkdtempSync(join(tmpdir(), 'sbrain-cockpit-'));
  const sentinel = join(tmp, 'halt', 'HALT');
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'Europe/Paris', haltSentinel: sentinel };
  let updateId = 1;

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('cos', 'cos', 'agent', '{}', ${'0'.repeat(64)})`;
    tg = new TelegramBotMock(OWNER);
    await tg.start();
    deps = {
      sql: db.sql, gate, api: telegramBotApi({ token: MOCK_TOKEN, baseUrl: tg.baseUrl }), ownerId: OWNER, ownerChatId: OWNER,
      cursorFile: join(tmp, 'cockpit', 'telegram.offset'), haltSentinel: sentinel, killAll: () => 0, pollTimeoutSec: 0, retryMs: 10,
    };
    cockpit = createCockpit(deps);
  });
  afterAll(async () => {
    await tg.stop();
    const [row] = await db.sql<{ broken: string | null }[]>`SELECT audit_verify()::text AS broken`;
    expect(row?.broken ?? null).toBeNull();
    await db.drop();
    rmSync(tmp, { recursive: true, force: true });
  });
  beforeEach(async () => {
    tg.clear();
    rmSync(sentinel, { force: true });
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
  });

  /** A proposal (queued at once) with a `proposal` notification row, as an old card would have had. */
  async function newCard(text = 'Done, merged this morning. Notes: https://evil.example.com/x', channel = 'general',
    extra: { type: string; params: unknown }[] = []) {
    const s = await openSession(db.sql, gate, { agentId: 'cos', domain: 'synthetic', originChannel: 'event' });
    const p = await propose(db.sql, gate, { sessionId: s.id, caseId: null, what: 'Alex asks if the fix shipped', why: 'Direct question',
      recommend: 'Reply yes', actions: [{ type: 'chat.send', params: { channel, thread_key: null, text } }, ...extra] });
    if (!p.ok) throw new Error(`propose failed: ${p.reason}`);
    const [n] = await db.sql<{ id: string }[]>`
      INSERT INTO notifications (proposal_id, kind, tier, delivery) VALUES (${p.proposalId}, 'proposal', 'decide', 'now') RETURNING id`;
    if (!n) throw new Error('notification insert failed');
    return { proposalId: p.proposalId, notificationId: n.id };
  }

  const tap = (data: string, messageId: number, from = OWNER, chat = { id: OWNER, type: 'private' as const }): TgUpdate => ({
    update_id: updateId++,
    callback_query: { id: `cq${updateId}`, from: { id: from, first_name: 'x' }, chat_instance: 'ci', data,
      message: { message_id: messageId, date: 1, chat } },
  });
  const text = (t: string, extra: Record<string, unknown> = {}, from = OWNER): TgUpdate => ({
    update_id: updateId++,
    message: { message_id: 1, date: Math.floor(Date.now() / 1000), chat: { id: OWNER, type: 'private' }, from: { id: from }, text: t, ...extra },
  });
  const status = async (id: string) => (await db.sql<{ status: string }[]>`SELECT status FROM proposals WHERE id = ${id}`)[0]?.status;
  const approvals = async (id: string) =>
    (await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM approvals WHERE proposal_id = ${id}`)[0]?.n ?? 0;
  const oldButton = (proposalId: string) => `v1:a:${proposalId.replaceAll('-', '')}:00000000`;
  const answers = () => tg.sent('answerCallbackQuery').map((p) => String(p['text'] ?? ''));

  it('a proposal is never delivered as a card, and an old Approve button decides nothing (D-318)', async () => {
    const c = await newCard();
    expect(await deliver(deps, c.notificationId)).toEqual({ status: 'skipped', reason: 'no_card' });
    expect(tg.sent('sendMessage')).toEqual([]);
    await cockpit.handleUpdate(tap(oldButton(c.proposalId), 42));
    await cockpit.handleUpdate(tap('a:whatever', 42));
    expect(answers()).toEqual(['Unknown button. Nothing changed.', 'Unknown button. Nothing changed.']);
    expect(await status(c.proposalId)).toBe('approved');
    expect(await approvals(c.proposalId)).toBe(0);
  });

  it('refuses a tap from anyone but the owner, or outside the private chat', async () => {
    const c = await newCard();
    await cockpit.handleUpdate(tap(oldButton(c.proposalId), 42, STRANGER));
    await cockpit.handleUpdate(tap(oldButton(c.proposalId), 42, OWNER, { id: -100123, type: 'supergroup' } as never));
    await cockpit.handleUpdate(tap(oldButton(c.proposalId), 42, OWNER, { id: OWNER, type: 'group' } as never));
    expect(answers()).toEqual(['', '', '']);
    expect(tg.sent('editMessageText')).toEqual([]);
  });

  it('owner text goes to the CoS as a turn; an edit and a stranger do nothing; a forwarded command is a command (D-322)', async () => {
    const c = await newCard();
    await cockpit.handleUpdate(text('yes'));
    await cockpit.handleUpdate(text('approve', { reply_to_message: { message_id: 42, date: 1, chat: { id: OWNER, type: 'private' } } }));
    await cockpit.handleUpdate({ update_id: updateId++, edited_message: { message_id: 2, date: 1, chat: { id: OWNER, type: 'private' }, from: { id: OWNER }, text: 'yes' } });
    await cockpit.handleUpdate(text('/status', { forward_origin: { type: 'user', date: 1 } }));
    await cockpit.handleUpdate(text('/status', {}, STRANGER));
    await cockpit.handleUpdate(text('/nope'));
    expect(await approvals(c.proposalId)).toBe(0);
    expect(existsSync(sentinel)).toBe(false);
    // Outside any topic, the owner's text is a turn of the CoS (D-279), answered in this chat. 'approve' arrives while
    // the CoS is still on 'yes': queued in the same thread, never refused (D-317).
    const jobs = await db.sql<{ payload: { telegram: { message_id: number } } }[]>`SELECT payload FROM jobs WHERE task = 'lead.turn' ORDER BY id`;
    expect(jobs).toHaveLength(2);
    expect(jobs[0]?.payload.telegram).toEqual({ chat_id: OWNER, topic_id: null, message_id: 1 });
    const threads = await db.sql`SELECT agent_id, surface FROM threads`;
    expect(threads).toEqual([{ agent_id: 'cos', surface: 'telegram' }]);
    const replies = tg.sent('sendMessage').map((r) => String(r['text']));
    // The forwarded /status is answered; nothing for the edit or the stranger; an unknown command gets the help line.
    expect(replies).toHaveLength(2);
    expect(replies[0]).toMatch(/^Mode: /);
    expect(replies[1]).toMatch(/^sbrain cockpit\. .*Commands:/);
    await db.sql`DELETE FROM jobs WHERE task IN ('lead.turn', 'thread.close')`;
    await db.sql`DELETE FROM messages`;
    await db.sql`DELETE FROM threads`;
  });

  it('backlog: an old message is processed (D-322); only a stale /halt or /resume is not acted on, and says so', async () => {
    const old = { date: Math.floor(Date.now() / 1000) - 11 * 60 };
    await cockpit.handleUpdate(text('/halt', old));
    await cockpit.handleUpdate(text('/status', old));
    await cockpit.handleUpdate(text('hello', old));
    expect(existsSync(sentinel)).toBe(false);
    const replies = tg.sent('sendMessage').map((r) => String(r['text']));
    expect(replies).toHaveLength(2);
    expect(replies[0]).toMatch(/^Ignored a \/halt sent 11 min ago/);
    expect(replies[1]).toMatch(/^Mode: /);
    expect(await db.sql`SELECT 1 FROM jobs WHERE task = 'lead.turn'`).toHaveLength(1); // 'hello' went to the CoS
    await db.sql`DELETE FROM jobs WHERE task IN ('lead.turn', 'thread.close')`;
    await db.sql`DELETE FROM messages`;
    await db.sql`DELETE FROM threads`;
  });

  it('/status shows the mode and the halt state; /halt halts (sentinel, flag)', async () => {
    await cockpit.handleUpdate(text('/status'));
    expect(String(tg.sent('sendMessage')[0]?.['text'])).toMatch(/^Mode: normal\. Held: 0\. Waiting for a window: 0\.\nRunning \(not halted\)\.$/);
    // The brief's Lanes line once a lane was observed (D-295).
    await db.sql`INSERT INTO plan_windows (lane, account, provider, window_name, status, utilization) VALUES ('claude-a', 'a', 'anthropic', '7d', 'allowed', 0.4)`;
    await cockpit.handleUpdate(text('/status'));
    expect(String(tg.sent('sendMessage')[1]?.['text'])).toMatch(/\nRunning \(not halted\)\.\nLanes: claude-a 7d 40%$/);
    await db.sql`DELETE FROM plan_windows`;
    await cockpit.handleUpdate(text('/halt@sbrain_bot  stop now'));
    expect(existsSync(sentinel)).toBe(true);
    expect(JSON.parse(readFileSync(sentinel, 'utf8'))).toMatchObject({ by: 'owner:telegram', reason: 'stop now' });
    const [flag] = await db.sql`SELECT value->>'level' AS level, updated_by FROM system_flags WHERE key = 'halt'`;
    expect(flag).toEqual({ level: 'hard', updated_by: 'owner:telegram' });
    expect(String(tg.sent('sendMessage')[2]?.['text'])).toMatch(/^Halted\.\nSentinel: written\. DB flag: set\./);
    await cockpit.handleUpdate(text('/status'));
    expect(String(tg.sent('sendMessage')[3]?.['text'])).toMatch(/HALTED \(sentinel: present, DB flag: hard\)/);
  });

  it('long polling: handles queued updates, stores the update_id cursor, confirms them on the next poll', async () => {
    tg.queue.push(tap('a:whatever', 42), text('/status'));
    const last = tg.queue.at(-1)?.update_id ?? 0;
    expect(await cockpit.pollOnce()).toBe(2);
    expect(Number(readFileSync(deps.cursorFile, 'utf8'))).toBe(last + 1);
    expect(answers()).toEqual(['Unknown button. Nothing changed.']);
    expect(await cockpit.pollOnce()).toBe(0);
    expect(tg.sent('getUpdates').at(-1)).toMatchObject({ offset: last + 1, allowed_updates: ['message', 'callback_query'] });
    expect(tg.queue).toEqual([]);
  });

  it('startCockpit refuses a chat that is not the private chat with the owner, and polls otherwise', async () => {
    const bad = startCockpit({ ...deps, ownerChatId: -100123 });
    await expect(bad.ready).rejects.toThrow(/private chat/);
    await bad.stop();
    const good = startCockpit(deps);
    await good.ready;
    await new Promise((r) => setTimeout(r, 50));
    await good.stop();
    expect(tg.sent('getUpdates').length).toBeGreaterThan(0);
  });
});
