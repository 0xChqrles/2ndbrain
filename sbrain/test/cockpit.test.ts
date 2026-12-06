// Telegram cockpit against a mock Bot API and a live database (issue #11, D-121; ACTIONS.md §9.5). Security
// invariants here are zero-tolerance: only the owner's taps in the owner's private chat on the delivered card
// decide anything; replays and stale hashes change nothing; message text never approves.

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createCockpit, deliver, startCockpit, SYNTHETIC_LABEL, type Cockpit, type CockpitDeps } from '../src/cockpit/cockpit.js';
import { parseCallbackData } from '../src/cockpit/render.js';
import { telegramBotApi, type TgUpdate } from '../src/cockpit/telegram.js';
import { m0Registry } from '../src/gate/actions.js';
import { getCard, openSession, propose, type GateDeps } from '../src/gate/gateway.js';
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

  /** A pending card with a notification row (what orch's notify step creates). */
  async function newCard(text = 'Done, merged this morning. Notes: https://evil.example.com/x', channel = 'general',
    extra: { type: string; params: unknown }[] = []) {
    const s = await openSession(db.sql, gate, { agentId: 'cos', domain: 'synthetic', originChannel: 'event', ttlSeconds: 600, budgetTokens: 1000 });
    const p = await propose(db.sql, gate, { ask: true, sessionId: s.id, caseId: null, what: 'Alex asks if the fix shipped', why: 'Direct question',
      recommend: 'Reply yes', actions: [{ type: 'chat.send', params: { channel, thread_key: null, text } }, ...extra] });
    if (!p.ok) throw new Error(`propose failed: ${p.reason}`);
    const [n] = await db.sql<{ id: string }[]>`
      INSERT INTO notifications (proposal_id, kind, tier, delivery) VALUES (${p.proposalId}, 'proposal', 'decide', 'now') RETURNING id`;
    if (!n) throw new Error('notification insert failed');
    return { proposalId: p.proposalId, notificationId: n.id };
  }

  async function delivered(notificationId: string): Promise<{ messageId: number; data: Record<'a' | 'r' | 'n', string> }> {
    const r = await deliver(deps, notificationId);
    if (r.status !== 'sent') throw new Error(`not sent: ${JSON.stringify(r)}`);
    const last = tg.sent('sendMessage').at(-1) as { reply_markup: { inline_keyboard: { callback_data: string }[][] } };
    const [a, rj, n] = last.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
    return { messageId: r.messageIds.at(-1) ?? 0, data: { a: a ?? '', r: rj ?? '', n: n ?? '' } };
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
  const answers = () => tg.sent('answerCallbackQuery').map((p) => String(p['text'] ?? ''));

  it('deliver: plain text card, links as written, callback buttons bound to the rendered hash, once', async () => {
    const c = await newCard();
    const { messageId, data } = await delivered(c.notificationId);
    const [msg] = tg.sent('sendMessage');
    expect(msg).toMatchObject({ chat_id: OWNER });
    expect(msg).not.toHaveProperty('link_preview_options');
    expect(String(msg?.['text']).startsWith(`${SYNTHETIC_LABEL}\n\n`)).toBe(true); // a synthetic-domain card says so
    expect(msg).not.toHaveProperty('parse_mode');
    expect(String(msg?.['text'])).toContain('https://evil.example.com/x');
    const card = await getCard(db.sql, gate, c.proposalId);
    for (const d of Object.values(data)) {
      expect(Buffer.byteLength(d)).toBeLessThanOrEqual(64);
      expect(parseCallbackData(d)).toMatchObject({ proposalId: c.proposalId, hash8: card?.renderedHash.slice(0, 8) });
    }
    const [n] = await db.sql<{ telegram_msg_id: string; delivered_at: Date | null }[]>`
      SELECT telegram_msg_id, delivered_at FROM notifications WHERE id = ${c.notificationId}`;
    expect(Number(n?.telegram_msg_id)).toBe(messageId);
    expect(n?.delivered_at).toBeInstanceOf(Date);
    expect(await deliver(deps, c.notificationId)).toEqual({ status: 'already_delivered', messageId });
    expect(tg.sent('sendMessage')).toHaveLength(1);
  });

  it('owner taps Approve: one approval via telegram, the card is edited to the outcome; a replay changes nothing', async () => {
    const c = await newCard();
    const { messageId, data } = await delivered(c.notificationId);
    await cockpit.handleUpdate(tap(data.a, messageId));
    expect(await status(c.proposalId)).toBe('approved');
    const [ap] = await db.sql`SELECT channel, channel_ref FROM approvals WHERE proposal_id = ${c.proposalId}`;
    expect(ap).toMatchObject({ channel: 'telegram', channel_ref: `${OWNER}:${messageId}` });
    expect(answers()).toEqual(['Approved.']);
    const [edit] = tg.sent('editMessageText');
    expect(edit).toMatchObject({ chat_id: OWNER, message_id: messageId, reply_markup: { inline_keyboard: [] } });
    expect(String(edit?.['text'])).toMatch(/✅ Approved in Telegram\.$/);

    tg.clear();
    await cockpit.handleUpdate(tap(data.a, messageId)); // the same tap again (a replay)
    await cockpit.handleUpdate(tap(data.r, messageId)); // or Reject after Approve
    expect(answers()).toEqual(['Already decided (approved). Nothing changed.', 'Already decided (approved). Nothing changed.']);
    expect(tg.sent('editMessageText')).toEqual([]);
    expect(await approvals(c.proposalId)).toBe(1);
    expect(await status(c.proposalId)).toBe('approved');
  });

  it('a stale hash or a forged button changes nothing', async () => {
    const c = await newCard();
    const { messageId, data } = await delivered(c.notificationId);
    const stale = (d: string) => d.replace(/:[0-9a-f]{8}$/, ':00000000');
    await cockpit.handleUpdate(tap(stale(data.a), messageId));
    await cockpit.handleUpdate(tap(stale(data.r), messageId));
    await cockpit.handleUpdate(tap('a:whatever', messageId));
    expect(answers()).toEqual(['This card is out of date. Nothing changed.', 'This card is out of date. Nothing changed.',
      'Unknown button. Nothing changed.']);
    expect(await status(c.proposalId)).toBe('pending');
    expect(await approvals(c.proposalId)).toBe(0);
    expect(tg.sent('editMessageText')).toEqual([]);
  });

  it('refuses a tap from anyone but the owner, outside the private chat, or on a message that is not the card', async () => {
    const c = await newCard();
    const { messageId, data } = await delivered(c.notificationId);
    await cockpit.handleUpdate(tap(data.a, messageId, STRANGER));
    await cockpit.handleUpdate(tap(data.a, messageId, OWNER, { id: -100123, type: 'supergroup' } as never));
    await cockpit.handleUpdate(tap(data.a, messageId, OWNER, { id: OWNER, type: 'group' } as never));
    // A copy of the buttons on another message: an orphan copy (a crash lost its message id, the card was sent again,
    // #17). Refused, and its buttons are taken away.
    await cockpit.handleUpdate(tap(data.a, messageId + 1));
    expect(tg.sent('editMessageText')).toEqual([expect.objectContaining({ message_id: messageId + 1,
      reply_markup: { inline_keyboard: [] } })]);
    expect(String(tg.sent('editMessageText')[0]?.['text'])).toContain('Replaced by a newer copy of this card.');
    const other = await newCard('Other card');
    const o = await delivered(other.notificationId);
    await cockpit.handleUpdate(tap(data.a, o.messageId)); // this card's data on another card's message
    expect(answers().slice(0, 5)).toEqual(['', '', '', 'This copy of the card was replaced by a newer one below. Nothing changed.',
      'Unknown card. Nothing changed.']);
    expect(tg.sent('editMessageText')).toHaveLength(1); // another card's message is never edited
    expect(await status(c.proposalId)).toBe('pending');
    expect(await status(other.proposalId)).toBe('pending');
    expect(await approvals(c.proposalId)).toBe(0);
  });

  it('Reject and Not needed: decided once, then refused', async () => {
    const r = await newCard('reject me');
    const rd = await delivered(r.notificationId);
    await cockpit.handleUpdate(tap(rd.data.r, rd.messageId));
    expect(await status(r.proposalId)).toBe('rejected');
    const n = await newCard('not needed');
    const nd = await delivered(n.notificationId);
    await cockpit.handleUpdate(tap(nd.data.n, nd.messageId));
    expect(await status(n.proposalId)).toBe('rejected');
    const [ev] = await db.sql`SELECT event FROM audit_log WHERE ref = ${n.proposalId} ORDER BY seq DESC LIMIT 1`;
    expect(ev?.['event']).toBe('proposal.not_needed');
    await cockpit.handleUpdate(tap(rd.data.a, rd.messageId));
    expect(answers()).toEqual(['Rejected.', 'Marked not needed.', 'Already decided (rejected). Nothing changed.']);
    const edits = tg.sent('editMessageText').map((e) => String(e['text']).split('\n').at(-1));
    expect(edits).toEqual(['✖ Rejected in Telegram.', '➖ Not needed (Telegram).']);
    expect(await approvals(r.proposalId)).toBe(0);
  });

  it('a card to a recipient never addressed before is approved from Telegram like any other (no step-up, D-256)', async () => {
    const c = await newCard('hello', 'random');
    const { messageId, data } = await delivered(c.notificationId);
    await cockpit.handleUpdate(tap(data.a, messageId));
    expect(answers()[0]).not.toMatch(/CLI/);
    expect(await status(c.proposalId)).toBe('approved');
  });

  it('message text never approves: "yes" and a reply to the card go to the CoS as a turn; an edit, a forwarded /halt', async () => {
    const c = await newCard();
    const { messageId } = await delivered(c.notificationId);
    tg.clear();
    await cockpit.handleUpdate(text('yes'));
    await cockpit.handleUpdate(text('approve', { reply_to_message: { message_id: messageId, date: 1, chat: { id: OWNER, type: 'private' } } }));
    await cockpit.handleUpdate({ update_id: updateId++, edited_message: { message_id: 2, date: 1, chat: { id: OWNER, type: 'private' }, from: { id: OWNER }, text: 'yes' } });
    await cockpit.handleUpdate(text('/halt', { forward_origin: { type: 'user', date: 1 } }));
    await cockpit.handleUpdate(text('/status', {}, STRANGER));
    await cockpit.handleUpdate(text('/nope'));
    expect(await status(c.proposalId)).toBe('pending');
    expect(await approvals(c.proposalId)).toBe(0);
    expect(existsSync(sentinel)).toBe(false);
    // Outside any topic, the owner's text is a turn of the CoS (D-279), answered in this chat; one turn at a time.
    const jobs = await db.sql<{ payload: { telegram: unknown } }[]>`SELECT payload FROM jobs WHERE task = 'lead.turn'`;
    expect(jobs.map((j) => j.payload.telegram)).toEqual([{ chat_id: OWNER, topic_id: null, message_id: 1 }]);
    const [thread] = await db.sql`SELECT agent_id, surface FROM threads`;
    expect(thread).toEqual({ agent_id: 'cos', surface: 'telegram' });
    const replies = tg.sent('sendMessage').map((r) => String(r['text']));
    // 'approve' and the forwarded '/halt' (text, not a command) arrive while the CoS is still on 'yes'; nothing for the
    // edit or the stranger; an unknown command gets the help line.
    expect(replies).toHaveLength(3);
    expect(replies.slice(0, 2)).toEqual([expect.stringMatching(/still answering/), expect.stringMatching(/still answering/)]);
    expect(replies[2]).toMatch(/never approves/);
    await db.sql`DELETE FROM jobs WHERE task IN ('lead.turn', 'thread.close')`;
    await db.sql`DELETE FROM messages`;
    await db.sql`DELETE FROM threads`;
  });

  it('backlog: a message older than 10 minutes is not acted on; a stale /halt says so', async () => {
    const old = { date: Math.floor(Date.now() / 1000) - 11 * 60 };
    await cockpit.handleUpdate(text('/halt', old));
    await cockpit.handleUpdate(text('/status', old));
    await cockpit.handleUpdate(text('hello', old));
    expect(existsSync(sentinel)).toBe(false);
    const replies = tg.sent('sendMessage').map((r) => String(r['text']));
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatch(/^Ignored a \/halt sent 11 min ago/);
  });

  it('/status counts pending cards and shows the halt state; /halt halts (sentinel, flag) and approvals are refused', async () => {
    const c = await newCard();
    const { messageId, data } = await delivered(c.notificationId);
    tg.clear();
    await cockpit.handleUpdate(text('/status'));
    expect(String(tg.sent('sendMessage')[0]?.['text'])).toMatch(/Pending cards: \d+ \(\d+ delivered here\)\.\nMode: normal\. Held: 0\. Waiting for a window: 0\.\nRunning \(not halted\)\.$/);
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
    await cockpit.handleUpdate(tap(data.a, messageId));
    expect(answers()).toEqual(['sbrain is halted: nothing can be approved until sbrain resume --confirm (CLI).']);
    expect(await status(c.proposalId)).toBe('pending');
  });

  it('long polling: handles queued updates, stores the update_id cursor, confirms them on the next poll', async () => {
    const c = await newCard();
    const { messageId, data } = await delivered(c.notificationId);
    tg.queue.push(tap(data.a, messageId), text('/status'));
    const last = tg.queue.at(-1)?.update_id ?? 0;
    expect(await cockpit.pollOnce()).toBe(2);
    expect(Number(readFileSync(deps.cursorFile, 'utf8'))).toBe(last + 1);
    expect(await status(c.proposalId)).toBe('approved');
    expect(await cockpit.pollOnce()).toBe(0);
    expect(tg.sent('getUpdates').at(-1)).toMatchObject({ offset: last + 1, allowed_updates: ['message', 'callback_query'] });
    expect(tg.queue).toEqual([]);
  });

  it('a long card is split; the buttons sit on the last part, which is the recorded message', async () => {
    const big = 'x'.repeat(3990);
    const c = await newCard(big, 'general', [{ type: 'chat.send', params: { channel: 'general', thread_key: null, text: big } }]);
    const r = await deliver(deps, c.notificationId);
    expect(r.status).toBe('sent');
    const parts = tg.sent('sendMessage');
    expect(parts.length).toBeGreaterThan(1);
    parts.forEach((p, i) => {
      expect(String(p['text']).length).toBeLessThanOrEqual(4096);
      expect(p['reply_markup'] === undefined).toBe(i < parts.length - 1);
    });
    if (r.status === 'sent') {
      const [n] = await db.sql`SELECT telegram_msg_id FROM notifications WHERE id = ${c.notificationId}`;
      expect(Number(n?.['telegram_msg_id'])).toBe(r.messageIds.at(-1));
    }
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
