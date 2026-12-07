// The cockpit's forum topics (ROADMAP §16 step 2, commit 16; ARCHITECTURE §5.6; plan A10, T8; D-279), against a mock
// Bot API and a live database: `sbrain topics setup`, an owner message in a topic becoming that agent's turn, the
// reply in place (its own retried job, D-280), deliveries in topics, /halt before any topic lookup, the private-chat
// fallback.

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createCockpit, deliver, startCockpit, type CockpitDeps } from '../src/cockpit/cockpit.js';
import { forumChatIdFromEnv, ownerIdsFromEnv } from '../src/cockpit/main.js';
import { parseCallbackData } from '../src/cockpit/render.js';
import { telegramBotApi, type TgUpdate } from '../src/cockpit/telegram.js';
import { listTopics, setupTopics } from '../src/cockpit/topics.js';
import { runTopics } from '../src/cli/topics.js';
import { createPool } from '../src/core/db.js';
import { loadModeCard } from '../src/core/modes.js';
import { m0Registry } from '../src/gate/actions.js';
import { getOwnerSetting } from '../src/gate/settings.js';
import { openSession, propose, type GateDeps } from '../src/gate/gateway.js';
import { claimableTasks } from '../src/orch/control.js';
import { DeferJobError, drainJobs } from '../src/orch/jobs.js';
import { closeIdleTopicThreads, leadTurnStage, postTopicMessage, TELEGRAM_REPLY_ATTEMPTS, telegramReplyStage, threadCloseReady,
  type TelegramTarget } from '../src/orch/ownerturn.js';
import { appendMessage, openThread } from '../src/orch/threads.js';
import type { OwnerTurnInput, OwnerTurnPort } from '../src/orch/ports.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { MOCK_TOKEN, TelegramBotMock } from './support/telegram-bot-mock.js';

const OWNER = 777_000_111;
const STRANGER = 555_000_222;
const FORUM = -1001234567890;
const BOT = Number(MOCK_TOKEN.split(':')[0]);
const SYSTEM_DIR = fileURLToPath(new URL('../../system/', import.meta.url));

describe.skipIf(!TEST_DB_URL)('cockpit forum topics (mock Telegram, live database)', () => {
  let db: FreshDb;
  let tg: TelegramBotMock;
  let deps: CockpitDeps;
  let topics: Record<string, number> = {};
  const tmp = mkdtempSync(join(tmpdir(), 'sbrain-topics-'));
  const sentinel = join(tmp, 'halt', 'HALT');
  let now = new Date();
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'Europe/Paris', haltSentinel: sentinel, now: () => now };
  let updateId = 1;
  let messageId = 100;

  beforeAll(async () => {
    db = await freshDb();
    const def = (scope: string | null) => db.sql.json({ default_mode: 'quick', scope });
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES
      ('cos', 'cos', 'agent', ${def(null)}, ${'0'.repeat(64)}),
      ('lead:pro', 'lead', 'agent', ${def('pro')}, ${'0'.repeat(64)}),
      ('lead:perso', 'lead', 'agent', ${def('perso')}, ${'0'.repeat(64)}),
      ('pl:alpha', 'lead', 'agent', ${def(null)}, ${'0'.repeat(64)}),
      ('pl:old', 'lead', 'agent', ${def(null)}, ${'0'.repeat(64)}),
      ('qreader', 'step', 'step', '{}', ${'0'.repeat(64)})`;
    await db.sql`UPDATE agents SET status = 'paused' WHERE id = 'pl:old'`;
    tg = new TelegramBotMock(OWNER);
    tg.forums.add(FORUM);
    await tg.start();
    deps = {
      sql: db.sql, gate, api: telegramBotApi({ token: MOCK_TOKEN, baseUrl: tg.baseUrl }), ownerId: OWNER, ownerChatId: OWNER,
      forumChatId: FORUM, cursorFile: join(tmp, 'cockpit', 'telegram.offset'), haltSentinel: sentinel, killAll: () => 0,
      pollTimeoutSec: 0, retryMs: 10, now: () => now,
    };
  });
  afterAll(async () => {
    await tg.stop();
    await db.drop();
    rmSync(tmp, { recursive: true, force: true });
  });
  beforeEach(async () => {
    now = new Date();
    tg.clear();
    rmSync(sentinel, { force: true });
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
    await db.sql`UPDATE jobs SET status = 'done' WHERE status IN ('queued', 'running')`;
  });

  const say = (text: string, where: { chat?: number; topic?: number | null | undefined; from?: number; extra?: Record<string, unknown> } = {}): TgUpdate => {
    const chat = where.chat ?? FORUM;
    return { update_id: updateId++, message: { message_id: ++messageId, date: Math.floor(now.getTime() / 1000),
      chat: { id: chat, type: chat === OWNER ? 'private' : 'supergroup' }, from: { id: where.from ?? OWNER }, text,
      ...(where.topic ? { message_thread_id: where.topic, is_topic_message: true } : {}), ...where.extra } };
  };
  const turns = async () => db.sql<{ agent_id: string; surface: string; scope: string | null; text: string; telegram: TelegramTarget;
    thread_id: string }[]>`
    SELECT t.agent_id, t.surface, t.scope, m.text, j.payload->'telegram' AS telegram, t.id::text AS thread_id
    FROM jobs j JOIN threads t ON t.id = (j.payload->>'thread_id')::uuid JOIN messages m ON m.id = (j.payload->>'message_id')::uuid
    WHERE j.task = 'lead.turn' AND j.status = 'queued' ORDER BY j.id`;
  const texts = () => tg.sent('sendMessage').map((p) => String(p['text']));

  it('topics setup checks the forum, creates one topic per agent and System once, and mutes the cockpit chats', async () => {
    const api = deps.api;
    expect(await setupTopics({ sql: db.sql, api, ownerId: OWNER, chatId: OWNER })).toMatchObject({ ok: false, reason: expect.stringMatching(/supergroup/) });
    expect(await setupTopics({ sql: db.sql, api, ownerId: OWNER, chatId: -1009999999999 }))
      .toMatchObject({ ok: false, reason: expect.stringMatching(/not a forum/) });
    tg.members.set(BOT, { status: 'member' });
    expect(await setupTopics({ sql: db.sql, api, ownerId: OWNER, chatId: FORUM }))
      .toMatchObject({ ok: false, reason: expect.stringMatching(/administrator/) });
    tg.members.delete(BOT);
    tg.members.set(OWNER, { status: 'left' });
    expect(await setupTopics({ sql: db.sql, api, ownerId: OWNER, chatId: FORUM }))
      .toMatchObject({ ok: false, reason: expect.stringMatching(/owner is not a member/) });
    tg.members.delete(OWNER);
    expect(tg.sent('createForumTopic')).toHaveLength(0);

    const r = await setupTopics({ sql: db.sql, api, ownerId: OWNER, chatId: FORUM });
    if (!r.ok) throw new Error(r.reason);
    expect(r.created.map((t) => [t.key, t.title])).toEqual([['cos', 'CoS'], ['lead:pro', 'Pro'], ['lead:perso', 'Perso'],
      ['pl:alpha', 'alpha'], ['system', 'System']]); // not the paused pl:old
    expect(tg.sent('createForumTopic').map((p) => p['name'])).toEqual(['CoS', 'Pro', 'Perso', 'alpha', 'System']);
    expect(r.muted).toEqual([`telegram:${FORUM}`, `telegram:${BOT}`]);
    expect(await getOwnerSetting(db.sql, 'muted_conversations')).toEqual([`telegram:${FORUM}`, `telegram:${BOT}`]);
    topics = Object.fromEntries((await listTopics(db.sql, FORUM)).map((t) => [t.key, t.thread_id]));

    tg.clear();
    const again = await setupTopics({ sql: db.sql, api, ownerId: OWNER, chatId: FORUM });
    expect(again).toMatchObject({ ok: true, created: [], muted: [] });
    expect(tg.sent('createForumTopic')).toHaveLength(0);

    // The CLI: list, and setup without a forum configured.
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(`E ${l}`) };
    const cli = { sql: db.sql, api: async () => api, ownerId: () => OWNER, forumChatId: FORUM };
    expect(await runTopics(['list'], cli, io)).toBe(0);
    expect(out).toContain(`Perso  lead:perso  thread ${topics['lead:perso']}`);
    expect(await runTopics(['setup'], { ...cli, forumChatId: null }, io)).toBe(64);
  });

  it('an owner message in a topic is that agent\'s turn; General, System and the private chat go to the CoS', async () => {
    const cockpit = createCockpit(deps);
    await cockpit.handleUpdate(say('Book the dentist for next week', { topic: topics['lead:perso'] }));
    await cockpit.handleUpdate(say('Prep my 1:1 notes', { topic: topics['lead:pro'] }));
    await cockpit.handleUpdate(say('What is on today?')); // General
    const first = await turns();
    expect(first.map((t) => [t.agent_id, t.surface, t.scope, t.text, t.telegram])).toEqual([
      ['lead:perso', 'telegram', 'perso', 'Book the dentist for next week', { chat_id: FORUM, topic_id: topics['lead:perso'], message_id: messageId - 2 }],
      ['lead:pro', 'telegram', 'pro', 'Prep my 1:1 notes', { chat_id: FORUM, topic_id: topics['lead:pro'], message_id: messageId - 1 }],
      ['cos', 'telegram', null, 'What is on today?', { chat_id: FORUM, topic_id: null, message_id: messageId }],
    ]);
    expect(tg.sent('sendChatAction')).toHaveLength(3);
    expect(texts()).toEqual([]);

    // A message while the agent answers is queued in its thread, never refused (D-317); System is the CoS too; the
    // private chat stays a way to reach the CoS.
    await cockpit.handleUpdate(say('and tomorrow?', { topic: topics['system'] }));
    expect(texts()).toEqual([]);
    const queued = (await turns()).filter((t) => t.agent_id === 'cos');
    expect(queued.map((t) => t.text)).toEqual(['What is on today?', 'and tomorrow?']);
    expect(new Set(queued.map((t) => t.thread_id)).size).toBe(1);
    await db.sql`UPDATE jobs SET status = 'done' WHERE status = 'queued'`;
    tg.clear();
    await cockpit.handleUpdate(say('From the private chat', { chat: OWNER }));
    expect((await turns()).map((t) => [t.agent_id, t.telegram])).toEqual([['cos', { chat_id: OWNER, topic_id: null, message_id: messageId }]]);

    // A Project Lead without a project, a stranger, another group: nothing runs.
    await cockpit.handleUpdate(say('How is alpha?', { topic: topics['pl:alpha'] }));
    expect(texts()).toEqual([expect.stringMatching(/alpha's project is not active/)]);
    await cockpit.handleUpdate(say('hi', { from: STRANGER, topic: topics['lead:perso'] }));
    await cockpit.handleUpdate(say('hi', { chat: -1005555555555 }));
    expect(texts()).toHaveLength(1);
    expect(await turns()).toHaveLength(1);

    // Paused: a pause does not hold the owner's own conversations, so the turn runs now (no "after /unpause" line).
    await db.sql`UPDATE system_flags SET value = '{"level": "soft"}' WHERE key = 'halt'`;
    tg.clear();
    await cockpit.handleUpdate(say('Later is fine', { topic: topics['lead:pro'] }));
    expect(texts()).toEqual([]);
    expect(tg.sent('sendChatAction')).toEqual([expect.objectContaining({ chat_id: FORUM, message_thread_id: topics['lead:pro'] })]);
    expect((await turns()).map((t) => t.agent_id)).toEqual(['cos', 'lead:pro']);
    const ran: string[] = [];
    expect(await drainJobs(db.sql, { handlers: { 'lead.turn': async (j) => { ran.push(String(j.payload['message_id'])); } },
      taskFilter: claimableTasks({ sql: db.sql, gate }) })).toBe(2);
    expect(ran).toHaveLength(2);
    expect(await turns()).toEqual([]);
  });

  it('/halt in a topic halts at once with no topic lookup and no database, and answers in that topic', async () => {
    const dead = createPool({ url: db.url, role: 'sbrain_cockpit', max: 1 });
    await dead.end();
    const cockpit = createCockpit({ ...deps, sql: dead });
    await cockpit.handleUpdate(say('/halt stop everything', { topic: topics['lead:perso'] }));
    expect(existsSync(sentinel)).toBe(true);
    const [m] = tg.sent('sendMessage');
    expect(m).toMatchObject({ chat_id: FORUM, message_thread_id: topics['lead:perso'] });
    expect(String(m?.['text'])).toMatch(/^Halted\.\nSentinel: written\. DB flag: failed\./);
    // Once halted, text to an agent is refused (the live cockpit).
    tg.clear();
    await createCockpit(deps).handleUpdate(say('still there?', { topic: topics['lead:perso'] }));
    expect(texts()).toEqual([expect.stringMatching(/halted/)]);
  });

  it('deliver posts in the topic: an agent\'s note in its own, alerts in System, cards in CoS; a deleted topic falls back to General', async () => {
    const insert = async (kind: string, topic: string | null) => (await db.sql<{ id: string }[]>`
      INSERT INTO notifications (kind, tier, delivery, body, topic) VALUES (${kind}, 'decide', 'now', ${db.sql.json({ what: `${kind} note` })}, ${topic})
      RETURNING id`)[0]?.id ?? '';
    await deliver(deps, await insert('agent', 'lead:perso'));
    await deliver(deps, await insert('system', null));
    await deliver(deps, await insert('agent', 'lead:nobody')); // no such topic: the CoS's
    expect(tg.sent('sendMessage').map((p) => [p['chat_id'], p['message_thread_id']])).toEqual([
      [FORUM, topics['lead:perso']], [FORUM, topics['system']], [FORUM, topics['cos']]]);

    // A card goes to the CoS topic, and its buttons work from the forum.
    tg.clear();
    const s = await openSession(db.sql, gate, { agentId: 'cos', domain: 'synthetic', originChannel: 'event' });
    const p = await propose(db.sql, gate, { ask: true, sessionId: s.id, caseId: null, what: 'Reply to Alex', why: 'Asked', recommend: 'Send',
      actions: [{ type: 'chat.send', params: { channel: 'general', thread_key: null, text: 'Yes, shipped.' } }] });
    if (!p.ok) throw new Error(p.reason);
    const [n] = await db.sql<{ id: string }[]>`
      INSERT INTO notifications (proposal_id, kind, tier, delivery) VALUES (${p.proposalId}, 'proposal', 'decide', 'now') RETURNING id`;
    const r = await deliver(deps, n?.id ?? '');
    if (r.status !== 'sent') throw new Error(r.status);
    const card = tg.sent('sendMessage').at(-1) as { message_thread_id: number; reply_markup: { inline_keyboard: { callback_data: string }[][] } };
    expect(card.message_thread_id).toBe(topics['cos']);
    const approve = card.reply_markup.inline_keyboard.flat().map((b) => b.callback_data).find((d) => parseCallbackData(d)?.action === 'a') ?? '';
    await createCockpit(deps).handleUpdate({ update_id: updateId++, callback_query: { id: 'cq1', from: { id: OWNER }, chat_instance: 'ci',
      data: approve, message: { message_id: r.messageIds.at(-1) ?? 0, date: 1, chat: { id: FORUM, type: 'supergroup' } } } });
    expect((await db.sql`SELECT status FROM proposals WHERE id = ${p.proposalId}`)[0]).toEqual({ status: 'approved' });

    // The owner deleted the topic: the note lands in General instead of failing forever.
    tg.clear();
    tg.failNext.set('sendMessage', { code: 400, description: 'Bad Request: message thread not found' });
    expect(await deliver(deps, await insert('agent', 'lead:pro'))).toMatchObject({ status: 'sent' });
    expect(tg.sent('sendMessage').map((m) => m['message_thread_id'] ?? null)).toEqual([topics['lead:pro'], null]);

    // A capture on its own card (no recap) goes to the topic of the conversation it was captured from.
    tg.clear();
    const th = await openThread(db.sql, { agentId: 'lead:perso', surface: 'telegram', mode: 'quick', domain: 'synthetic', projectId: null,
      scope: 'perso' });
    const om = await appendMessage(db.sql, th, { author: 'owner', text: 'Call the plumber on Monday' });
    const [claim] = await db.sql<{ id: string }[]>`SELECT claim_insert('orch:capture', ${db.sql.json({ author: 'lead:perso',
      kind: 'decision', status: 'proposed', text: 'Call the plumber on Monday', domain: 'synthetic', project_id: null, scope: 'perso',
      attrs: { thread_id: th }, evidence: [{ message_id: om.id, quote: 'Call the plumber on Monday' }] })}) AS id`;
    const [cn] = await db.sql<{ id: string }[]>`
      INSERT INTO notifications (claim_id, kind, tier, delivery) VALUES (${claim?.id ?? null}, 'claim', 'decide', 'now') RETURNING id`;
    expect(await deliver(deps, cn?.id ?? '')).toMatchObject({ status: 'sent' });
    expect(tg.sent('sendMessage').map((m) => m['message_thread_id'])).toEqual([topics['lead:perso']]);

    // Without a forum, everything stays in the private chat.
    tg.clear();
    await deliver({ ...deps, forumChatId: null }, await insert('agent', 'lead:perso'));
    expect(tg.sent('sendMessage')[0]).toMatchObject({ chat_id: OWNER });
    expect(tg.sent('sendMessage')[0]).not.toHaveProperty('message_thread_id');
  });

  it('a mission\'s lines go to its own topic, created on the first one; the owner writing there talks to its owner (D-281)', async () => {
    const [m] = await db.sql<{ id: string }[]>`
      INSERT INTO missions (owner_agent, created_by_agent, brief, idem_key)
      VALUES ('lead:perso', 'cos', ${db.sql.json({ v: 1, title: 'Compare energy contracts', brief: 'Compare and switch.', repo: null })}, 'k-topic')
      RETURNING id`;
    const key = `mission:${m?.id ?? ''}`;
    const insert = async () => (await db.sql<{ id: string }[]>`
      INSERT INTO notifications (kind, tier, delivery, body, topic) VALUES ('agent', 'decide', 'now', ${db.sql.json({ what: 'mission line' })}, ${key})
      RETURNING id`)[0]?.id ?? '';
    expect(await deliver(deps, await insert())).toMatchObject({ status: 'sent' });
    expect(await deliver(deps, await insert())).toMatchObject({ status: 'sent' });
    expect(tg.sent('createForumTopic').map((p) => p['name'])).toEqual(['Mission: Compare energy contracts']);
    const thread = (await listTopics(db.sql, FORUM)).find((t) => t.key === key)?.thread_id;
    expect(thread).toBeGreaterThan(0);
    expect(tg.sent('sendMessage').map((p) => p['message_thread_id'])).toEqual([thread, thread]);
    // The owner answers in the mission's topic: a turn of the agent that owns the mission.
    await createCockpit(deps).handleUpdate(say('Go with the cheapest green one', { topic: thread }));
    expect((await turns()).map((t) => [t.agent_id, t.text, t.telegram.topic_id])).toEqual([['lead:perso', 'Go with the cheapest green one', thread]]);
    // A mission whose topic cannot be created: its line goes to the CoS topic rather than nowhere.
    tg.clear();
    const [m2] = await db.sql<{ id: string }[]>`
      INSERT INTO missions (owner_agent, created_by_agent, brief, idem_key)
      VALUES ('cos', 'cos', ${db.sql.json({ v: 1, title: null, brief: 'Tidy the downloads folder', repo: null })}, 'k-topic-2') RETURNING id`;
    tg.failNext.set('createForumTopic', { code: 400, description: 'Bad Request: not enough rights to create a topic' });
    await deliver(deps, (await db.sql<{ id: string }[]>`
      INSERT INTO notifications (kind, tier, delivery, body, topic) VALUES ('agent', 'decide', 'now', ${db.sql.json({ what: 'x' })}, ${`mission:${m2?.id ?? ''}`})
      RETURNING id`)[0]?.id ?? '');
    expect(tg.sent('sendMessage').map((p) => p['message_thread_id'])).toEqual([topics['cos']]);
  });

  it('reply() answers where the owner wrote, quoting the message, in as many parts as it takes; never anywhere else', async () => {
    const cockpit = createCockpit(deps);
    const long = `${'a'.repeat(3000)}\n${'b'.repeat(3000)}`;
    const ids = await cockpit.reply({ chat_id: FORUM, topic_id: topics['lead:perso'] ?? 0, message_id: 42 }, long);
    expect(ids).toHaveLength(2);
    const sent = tg.sent('sendMessage');
    expect(sent.map((p) => [p['chat_id'], p['message_thread_id'], p['reply_parameters'] ?? null, String(p['text']).length])).toEqual([
      [FORUM, topics['lead:perso'], { message_id: 42, allow_sending_without_reply: true }, 3000],
      [FORUM, topics['lead:perso'], null, 3000]]);
    await expect(cockpit.reply({ chat_id: -1005555555555, topic_id: null, message_id: 1 }, 'hi')).rejects.toThrow(/only to the owner/);
  });

  it('startCockpit: a forum that is not usable leaves the cockpit on the private chat and says so there', async () => {
    const bad = startCockpit({ ...deps, forumChatId: -1009999999999 });
    await bad.ready;
    expect(bad.forum()).toBeNull();
    expect(tg.sent('sendMessage')).toEqual([expect.objectContaining({ chat_id: OWNER, text: expect.stringMatching(/not usable/) })]);
    await bad.stop();
    const good = startCockpit(deps);
    await good.ready;
    expect(good.forum()).toBe(FORUM);
    await good.stop();

    // A forum setting that is not a chat id never stops the cockpit: the private chat, and the owner is told there.
    const env = { SBRAIN_TELEGRAM_OWNER_ID: String(OWNER), SBRAIN_TELEGRAM_OWNER_CHAT_ID: '', SBRAIN_TELEGRAM_FORUM_CHAT_ID: 'sbrain' };
    const ids = ownerIdsFromEnv(env);
    expect(ids).toEqual({ ownerId: OWNER, ownerChatId: OWNER, forumChatId: null, forumError: expect.stringMatching(/not a chat id/) });
    expect(() => forumChatIdFromEnv(env)).toThrow(/not a chat id/); // `sbrain topics` keeps the hard error
    tg.clear();
    const unread = startCockpit({ ...deps, forumChatId: ids.forumChatId, forumError: ids.forumError });
    await unread.ready;
    expect(unread.forum()).toBeNull();
    expect(tg.sent('sendMessage')).toEqual([expect.objectContaining({ chat_id: OWNER, text: expect.stringMatching(/not usable \(SBRAIN_TELEGRAM_FORUM_CHAT_ID is not a chat id\)/) })]);
    await unread.stop();
  });

  it('a Telegram turn: the agent runs once; its reply is pushed where the owner wrote by its own job, retried until Telegram takes it', async () => {
    const calls: OwnerTurnInput[] = [];
    const pushed: { text: string; telegram: unknown }[] = [];
    let failPushes = 3; // longer than lead.turn's two attempts
    const port: OwnerTurnPort = {
      loadMode: (m) => loadModeCard(m, SYSTEM_DIR),
      async turn(i) {
        calls.push(i);
        return { text: 'Booked Tuesday 9:30.', engineSessionId: '0193a5c4-0000-7000-8000-0000000000aa' };
      },
      async replied(r) {
        if (failPushes > 0) {
          failPushes--;
          throw new Error('telegram down');
        }
        pushed.push({ text: r.text, telegram: r.telegram });
      },
    };
    // The injected clock runs two hours behind the database's (the dev sim clock, the replay harness).
    await db.sql`UPDATE threads SET closed_at = now() WHERE closed_at IS NULL`;
    now = new Date(Date.now() - 2 * 3600_000);
    const target = { chat_id: FORUM, topic_id: topics['lead:perso'] ?? null, message_id: 777 };
    const m = await postTopicMessage(db.sql, gate, { agentId: 'lead:perso', text: 'Book the dentist', now, telegram: target });
    if (!m.ok) throw new Error(m.reason);
    const odeps = { sql: db.sql, gate, ownerTurn: port };
    await leadTurnStage(odeps, m.threadId, m.messageId, target);
    await leadTurnStage(odeps, m.threadId, m.messageId, target); // a re-run (a crash before the job completed)
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ agentId: 'lead:perso', projectId: null, message: 'Book the dentist' });
    expect(pushed).toEqual([]); // the turn never pushes; its reply job does
    const jobs = await db.sql<{ job_key: string; max_attempts: number; payload: Record<string, unknown> }[]>`
      SELECT job_key, max_attempts, payload FROM jobs WHERE task = 'telegram.reply' AND status = 'queued'`;
    expect(jobs).toEqual([{ job_key: `thread:${m.threadId}:reply:${m.messageId}`, max_attempts: TELEGRAM_REPLY_ATTEMPTS,
      payload: { thread_id: m.threadId, message_id: m.messageId, telegram: target } }]);

    // Telegram is down for three attempts; the job keeps trying and the fourth pushes the stored reply, once.
    const handlers = { 'telegram.reply': async (j: { payload: Record<string, unknown> }) => {
      await telegramReplyStage(odeps, String(j.payload['thread_id']), String(j.payload['message_id']), j.payload['telegram'] as TelegramTarget);
    } };
    expect(await drainJobs(db.sql, { handlers, backoffMs: () => 0 })).toBe(4);
    expect(pushed).toEqual([{ text: 'Booked Tuesday 9:30.', telegram: target }]);
    expect(await db.sql`SELECT status, attempts FROM jobs WHERE task = 'telegram.reply'`).toEqual([{ status: 'done', attempts: 4 }]);
    await leadTurnStage(odeps, m.threadId, m.messageId, target); // a late re-run queues no second push
    expect(await db.sql`SELECT 1 FROM jobs WHERE task = 'telegram.reply'`).toHaveLength(1);

    const [t] = await db.sql`SELECT engine_session_id, surface FROM threads WHERE id = ${m.threadId}`;
    expect(t).toEqual({ engine_session_id: '0193a5c4-0000-7000-8000-0000000000aa', surface: 'telegram' });
    expect(await db.sql`SELECT origin_channel FROM sessions s JOIN runs r ON r.session_id = s.id WHERE r.trigger_ref = ${m.messageId}`)
      .toEqual([{ origin_channel: 'telegram' }]);
    // One clock: the thread, the owner's message and the reply are on the injected clock, so the sweep closes it 45 min
    // later on that clock.
    expect(await db.sql`SELECT author, at FROM messages WHERE thread_id = ${m.threadId} ORDER BY seq`)
      .toEqual([{ author: 'owner', at: now }, { author: 'agent', at: now }]);
    expect(await db.sql`SELECT opened_at FROM threads WHERE id = ${m.threadId}`).toEqual([{ opened_at: now }]);
    await db.sql`UPDATE jobs SET status = 'done' WHERE task = 'lead.turn' AND status = 'queued'`; // ran above, by hand
    expect(await closeIdleTopicThreads(db.sql, new Date(now.getTime() + 44 * 60_000))).toBe(0);
    expect(await closeIdleTopicThreads(db.sql, new Date(now.getTime() + 46 * 60_000))).toBe(1);
  });

  it('a turn a halt killed is not run again after the resume: the owner is told where they wrote (D-284)', async () => {
    const calls: OwnerTurnInput[] = [];
    const port: OwnerTurnPort = {
      loadMode: (m) => loadModeCard(m, SYSTEM_DIR),
      async turn(i) {
        calls.push(i);
        await db.sql`UPDATE system_flags SET value = '{"level": "hard"}' WHERE key = 'halt'`; // the owner halts mid-turn
        throw new Error('session killed');
      },
    };
    await db.sql`UPDATE threads SET closed_at = now() WHERE closed_at IS NULL`;
    const target = { chat_id: FORUM, topic_id: topics['lead:pro'] ?? null, message_id: 778 };
    const m = await postTopicMessage(db.sql, gate, { agentId: 'lead:pro', text: 'Delete the old deploy branches and push', now, telegram: target });
    if (!m.ok) throw new Error(m.reason);
    const odeps = { sql: db.sql, gate, ownerTurn: port };
    await expect(leadTurnStage(odeps, m.threadId, m.messageId, target)).rejects.toThrow(/halted/); // deferred, no attempt spent
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`; // resume
    await leadTurnStage(odeps, m.threadId, m.messageId, target); // the job claimed again after the resume
    expect(calls).toHaveLength(1);
    expect(await db.sql`SELECT author, text FROM messages WHERE thread_id = ${m.threadId} ORDER BY seq`).toEqual([
      { author: 'owner', text: 'Delete the old deploy branches and push' },
      { author: 'agent', text: expect.stringMatching(/^Stopped by the halt/) }]);
    expect(await db.sql`SELECT job_key FROM jobs WHERE task = 'telegram.reply' AND status = 'queued'`)
      .toEqual([{ job_key: `thread:${m.threadId}:reply:${m.messageId}` }]);
    await leadTurnStage(odeps, m.threadId, m.messageId, target); // answered: a re-run does nothing
    expect(calls).toHaveLength(1);
  });

  it('Lead Perso talks in the personal domain and Lead Pro in work, whatever other sources exist (D-284)', async () => {
    await db.sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by) VALUES
      ('slack-dom', 'slack', 'T0SYNTH01/U0OWNER01', 'work', ARRAY['in'], 'active', 'owner'),
      ('tg-dom', 'telegram_user', '5000000001', 'personal', ARRAY['in'], 'active', 'owner')`;
    try {
      await db.sql`UPDATE threads SET closed_at = now() WHERE closed_at IS NULL`;
      const domains: Record<string, string> = {};
      for (const agentId of ['lead:perso', 'lead:pro', 'cos']) {
        const m = await postTopicMessage(db.sql, gate, { agentId, text: 'hello', now, telegram: { chat_id: FORUM, topic_id: null, message_id: 1 } });
        if (!m.ok) throw new Error(m.reason);
        const [t] = await db.sql<{ domain: string }[]>`SELECT domain FROM threads WHERE id = ${m.threadId}`;
        domains[agentId] = t?.domain ?? '';
      }
      expect(domains).toEqual({ 'lead:perso': 'personal', 'lead:pro': 'work', cos: 'work' });
    } finally {
      await db.sql`UPDATE sources SET status = 'revoked' WHERE id IN ('slack-dom', 'tg-dom')`;
      await db.sql`UPDATE threads SET closed_at = now() WHERE closed_at IS NULL`;
    }
  });

  it('a conversation idle 45 min closes on the sweep, the next message opens a new one, and /done ends it', async () => {
    const target = { chat_id: FORUM, topic_id: topics['lead:pro'] ?? null, message_id: 1 };
    await db.sql`UPDATE threads SET closed_at = now() WHERE closed_at IS NULL`;
    const a = await postTopicMessage(db.sql, gate, { agentId: 'lead:pro', text: 'first', now, telegram: target });
    if (!a.ok) throw new Error(a.reason);
    await db.sql`UPDATE jobs SET status = 'done' WHERE status = 'queued'`;
    expect(await closeIdleTopicThreads(db.sql, new Date(now.getTime() + 44 * 60_000))).toBe(0);
    const later = new Date(now.getTime() + 46 * 60_000);
    const b = await postTopicMessage(db.sql, gate, { agentId: 'lead:pro', text: 'second', now: later, telegram: target });
    if (!b.ok) throw new Error(b.reason);
    expect(b.threadId).not.toBe(a.threadId);
    const closed = await db.sql`SELECT closed_at IS NOT NULL AS closed FROM threads WHERE id = ${a.threadId}`;
    expect(closed).toEqual([{ closed: true }]);
    expect(await db.sql`SELECT 1 FROM jobs WHERE task = 'thread.close' AND payload->>'thread_id' = ${a.threadId}`).toHaveLength(1);
    await db.sql`UPDATE jobs SET status = 'done' WHERE status = 'queued'`;
    expect(await closeIdleTopicThreads(db.sql, new Date(later.getTime() + 46 * 60_000))).toBe(1);

    const c = await postTopicMessage(db.sql, gate, { agentId: 'lead:perso', text: 'third', now, telegram: target });
    if (!c.ok) throw new Error(c.reason);
    // While the agent answers, /done is never refused (D-317): the close is queued and waits for the turn, so its
    // reply lands and the recap has it; a new message meanwhile opens a new thread.
    tg.clear();
    await createCockpit(deps).handleUpdate(say('/done', { topic: topics['lead:perso'] }));
    expect(texts()).toEqual(['Conversation with lead:perso ends once it has replied; its recap follows.']);
    expect(await db.sql`SELECT closed_at IS NOT NULL AS closed FROM threads WHERE id = ${c.threadId}`).toEqual([{ closed: false }]);
    await expect(threadCloseReady(db.sql, c.threadId)).rejects.toBeInstanceOf(DeferJobError);
    const d = await postTopicMessage(db.sql, gate, { agentId: 'lead:perso', text: 'fourth', now, telegram: target });
    if (!d.ok) throw new Error(d.reason);
    expect(d.threadId).not.toBe(c.threadId);
    await db.sql`UPDATE jobs SET status = 'done' WHERE task = 'lead.turn' AND status = 'queued'`;
    await expect(threadCloseReady(db.sql, c.threadId)).resolves.toBeUndefined();
    await db.sql`UPDATE jobs SET status = 'done' WHERE status = 'queued'`;
    await db.sql`UPDATE threads SET closed_at = now() WHERE closed_at IS NULL AND id <> ${c.threadId}`;
    await db.sql`UPDATE threads SET closed_at = NULL WHERE id = ${c.threadId}`;
    tg.clear();
    await createCockpit(deps).handleUpdate(say('/done', { topic: topics['lead:perso'] }));
    expect(texts()).toEqual(['Conversation with lead:perso ended; its recap follows.']);
    expect(await db.sql`SELECT closed_at IS NOT NULL AS closed FROM threads WHERE id = ${c.threadId}`).toEqual([{ closed: true }]);
  });

  it('a message while the agent answers is queued (D-317): its turn waits for the running one, each reply follows its message', async () => {
    const calls: OwnerTurnInput[] = [];
    const target = { chat_id: FORUM, topic_id: topics['lead:pro'] ?? null, message_id: 901 };
    const second = { ...target, message_id: 902 };
    let b: { threadId: string; messageId: string } | null = null;
    let deferred: unknown = null;
    const port: OwnerTurnPort = {
      loadMode: (m) => loadModeCard(m, SYSTEM_DIR),
      async turn(i) {
        calls.push(i);
        if (i.message === 'first') {
          // While the first turn runs, the owner writes again: accepted, and its turn waits for this one.
          const r = await postTopicMessage(db.sql, gate, { agentId: 'lead:pro', text: 'second', now, telegram: second });
          if (!r.ok) throw new Error(r.reason);
          b = r;
          deferred = await leadTurnStage(odeps, r.threadId, r.messageId, second).catch((e: unknown) => e);
        }
        return { text: `Re: ${i.message}` };
      },
    };
    const odeps = { sql: db.sql, gate, ownerTurn: port };
    await db.sql`UPDATE threads SET closed_at = now() WHERE closed_at IS NULL`;
    await db.sql`UPDATE jobs SET status = 'done', lease_until = NULL WHERE status IN ('queued', 'running')`;
    const a = await postTopicMessage(db.sql, gate, { agentId: 'lead:pro', text: 'first', now, telegram: target });
    if (!a.ok) throw new Error(a.reason);
    // The first turn's job is running (a worker claimed it).
    await db.sql`UPDATE jobs SET status = 'running', attempts = 1, lease_until = now() + interval '1 minute'
                WHERE task = 'lead.turn' AND payload->>'message_id' = ${a.messageId}`;
    await leadTurnStage(odeps, a.threadId, a.messageId, target);
    expect(deferred).toBeInstanceOf(DeferJobError);
    const queued = b as { threadId: string; messageId: string } | null;
    if (queued === null) throw new Error('second message not posted');
    expect(queued.threadId).toBe(a.threadId);
    await db.sql`UPDATE jobs SET status = 'done', lease_until = NULL WHERE task = 'lead.turn' AND payload->>'message_id' = ${a.messageId}`;
    await leadTurnStage(odeps, queued.threadId, queued.messageId, second);
    expect(calls.map((c) => [c.message, c.history.map((h) => h.text)])).toEqual([['first', []], ['second', ['first', 'Re: first']]]);
    // Each reply right after the message it answers, so the Telegram push of each finds its own.
    expect(await db.sql`SELECT author, text FROM messages WHERE thread_id = ${a.threadId} ORDER BY seq`).toEqual([
      { author: 'owner', text: 'first' }, { author: 'agent', text: 'Re: first' },
      { author: 'owner', text: 'second' }, { author: 'agent', text: 'Re: second' }]);
  });
});
