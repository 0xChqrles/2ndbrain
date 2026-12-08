// The cockpit's forum topics (ARCHITECTURE §5.6, INTERFACE §11, plan A10; D-279). One forum supergroup holds the owner
// and the bot (an admin that may manage topics); it has one topic per agent and one for system alerts:
//
//   Main (`main`) · one per Project Lead (`pl:<project>`, titled <project>) · System
//
// `sbrain topics setup` checks the forum, creates the topics that are missing (createForumTopic) and records them in
// `telegram_topics`; it also mutes the forum and the bot's private chat for triage (`muted_conversations`, plan T8),
// since the owner's Telegram account reads both. The cockpit routes an owner message by its topic (none, General or
// System → the main agent; a mission's → the agent that owns it) and posts a notification in its topic. A running mission
// gets its own topic (`mission:<id>`, titled after its brief) when its first line is delivered (ensureMissionTopic,
// D-281). This module is the table's only writer.

import type { Db, Sql } from '../core/db.js';
import type { JsonValue } from '../core/hash.js';
import { getOwnerSetting, setOwnerSetting } from '../gate/settings.js';
import type { TelegramApi, TgChat, TgChatMember, TgForumTopic, TgUser } from './telegram.js';

/** The topic key of system alerts (not an agent). */
export const SYSTEM_TOPIC = 'system';

/** The main agent's topic key: its agent id (D-325). */
export const MAIN_TOPIC = 'main';

/** The topics every forum has, in creation order (the System topic comes last). */
export const FIXED_TOPICS: readonly { key: string; title: string }[] = [
  { key: MAIN_TOPIC, title: 'Main' },
];

/** A forum's Bot API chat id: a supergroup's (-100…). */
export function isForumChatId(id: number): boolean {
  return Number.isSafeInteger(id) && id < -1_000_000_000_000;
}

export interface TopicRow {
  key: string;
  thread_id: number;
  title: string;
}

/** The forum's topics, in creation order. */
export async function listTopics(sql: Db, chatId: number): Promise<TopicRow[]> {
  return sql<TopicRow[]>`SELECT key, thread_id, title FROM telegram_topics WHERE chat_id = ${chatId} ORDER BY created_at, key`;
}

/** The topic key a message thread id stands for in the forum, or null (General, or a topic sbrain did not create). */
export async function topicKeyOf(sql: Db, chatId: number, threadId: number): Promise<string | null> {
  const [r] = await sql<{ key: string }[]>`SELECT key FROM telegram_topics WHERE chat_id = ${chatId} AND thread_id = ${threadId}`;
  return r?.key ?? null;
}

/** The message thread id of a topic key in the forum, else the main agent's topic's, else null (General). */
export async function topicThreadOf(sql: Db, chatId: number, key: string): Promise<number | null> {
  const rows = await sql<{ key: string; thread_id: number }[]>`
    SELECT key, thread_id FROM telegram_topics WHERE chat_id = ${chatId} AND key IN (${key}, ${MAIN_TOPIC})`;
  return rows.find((r) => r.key === key)?.thread_id ?? rows.find((r) => r.key === MAIN_TOPIC)?.thread_id ?? null;
}

/** A mission's topic key (orch/missions.ts missionTopic): `mission:<uuid>`. */
const MISSION_KEY = /^mission:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** The mission a topic key names, or null. */
export function missionOfTopic(key: string): string | null {
  return MISSION_KEY.exec(key)?.[1] ?? null;
}

/**
 * A mission's topic in the forum, created on first use (D-281): its thread id, or null when the key is not a mission's
 * or the mission is unknown. Recorded as soon as Telegram created it (on `sql`, outside the caller's transaction, so a
 * failed send after it does not forget it); two deliveries racing may create a second, unused topic (the first row
 * wins), as setupTopics' crash window may.
 */
export async function ensureMissionTopic(sql: Sql, api: TelegramApi, chatId: number, key: string): Promise<number | null> {
  const missionId = missionOfTopic(key);
  if (missionId === null) return null;
  const [have] = await sql<{ thread_id: number }[]>`SELECT thread_id FROM telegram_topics WHERE chat_id = ${chatId} AND key = ${key}`;
  if (have) return have.thread_id;
  const [m] = await sql<{ title: string | null; brief: string | null }[]>`
    SELECT brief->>'title' AS title, brief->>'brief' AS brief FROM missions WHERE id = ${missionId}`;
  if (!m) return null;
  const line = (m.title ?? m.brief?.split(/\r?\n/)[0] ?? '').trim().replace(/\s+/g, ' ');
  const title = `Mission: ${line === '' ? missionId.slice(0, 8) : line}`.slice(0, 128);
  const topic = await api.call<TgForumTopic>('createForumTopic', { chat_id: chatId, name: title });
  await sql`
    INSERT INTO telegram_topics (chat_id, key, thread_id, title) VALUES (${chatId}, ${key}, ${topic.message_thread_id}, ${title})
    ON CONFLICT DO NOTHING`;
  const [row] = await sql<{ thread_id: number }[]>`SELECT thread_id FROM telegram_topics WHERE chat_id = ${chatId} AND key = ${key}`;
  return row?.thread_id ?? topic.message_thread_id;
}

/** The topics this instance should have: the fixed ones, one per active Project Lead, then System. */
export async function wantedTopics(sql: Db): Promise<{ key: string; title: string }[]> {
  const leads = await sql<{ id: string }[]>`
    SELECT id FROM agents WHERE id LIKE 'pl:%' AND status = 'active' AND runtime = 'agent' ORDER BY id`;
  return [...FIXED_TOPICS, ...leads.map((l) => ({ key: l.id, title: l.id.slice('pl:'.length) })),
    { key: SYSTEM_TOPIC, title: 'System' }];
}

export interface SetupTopicsInput {
  sql: Sql;
  api: TelegramApi;
  /** The owner's Telegram user id. */
  ownerId: number;
  /** The forum supergroup's chat id. */
  chatId: number;
  out?: (line: string) => void;
}

export type SetupTopicsResult =
  | { ok: true; created: TopicRow[]; existing: TopicRow[]; muted: string[] }
  | { ok: false; reason: string };

const IN_CHAT: readonly TgChatMember['status'][] = ['creator', 'administrator', 'member', 'restricted'];

/**
 * Checks the forum (a supergroup with topics, the owner in it, the bot an admin that may manage topics), creates the
 * missing topics and records each one as soon as it exists, then mutes the forum and the bot's private chat for
 * triage. Idempotent: a second run creates only what is missing. A crash between a topic's creation and its row
 * leaves an extra, unused topic in the forum (delete it by hand); nothing else.
 */
export async function setupTopics(i: SetupTopicsInput): Promise<SetupTopicsResult> {
  const say = i.out ?? (() => undefined);
  if (!isForumChatId(i.chatId)) return { ok: false, reason: `${i.chatId} is not a supergroup's chat id (-100…)` };
  const me = await i.api.call<TgUser>('getMe', {});
  const chat = await i.api.call<TgChat>('getChat', { chat_id: i.chatId });
  if (chat.type !== 'supergroup' || chat.is_forum !== true) {
    return { ok: false, reason: 'the chat is not a forum: make it a supergroup and turn on Topics in its settings' };
  }
  const owner = await i.api.call<TgChatMember>('getChatMember', { chat_id: i.chatId, user_id: i.ownerId });
  if (!IN_CHAT.includes(owner.status)) return { ok: false, reason: 'the owner is not a member of the forum' };
  const bot = await i.api.call<TgChatMember>('getChatMember', { chat_id: i.chatId, user_id: me.id });
  if (bot.status !== 'administrator' || bot.can_manage_topics === false) {
    return { ok: false, reason: 'the bot must be an administrator of the forum with the right to manage topics' };
  }
  const have = await listTopics(i.sql, i.chatId);
  const created: TopicRow[] = [];
  for (const t of await wantedTopics(i.sql)) {
    if (have.some((h) => h.key === t.key)) continue;
    const topic = await i.api.call<TgForumTopic>('createForumTopic', { chat_id: i.chatId, name: t.title });
    await i.sql`
      INSERT INTO telegram_topics (chat_id, key, thread_id, title) VALUES (${i.chatId}, ${t.key}, ${topic.message_thread_id}, ${t.title})
      ON CONFLICT DO NOTHING`;
    const row = { key: t.key, thread_id: topic.message_thread_id, title: t.title };
    created.push(row);
    say(`created topic ${t.title} (${t.key}, thread ${topic.message_thread_id})`);
  }
  const muted = await muteCockpitChats(i.sql, [`telegram:${i.chatId}`, `telegram:${me.id}`]);
  return { ok: true, created, existing: have, muted };
}

/** Adds the conversation keys to `muted_conversations` (the owner's account must never triage the cockpit's chats). */
async function muteCockpitChats(sql: Sql, keys: readonly string[]): Promise<string[]> {
  const v = await getOwnerSetting(sql, 'muted_conversations');
  const before = Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : [];
  const added = keys.filter((k) => !before.includes(k));
  if (added.length === 0) return [];
  const r = await setOwnerSetting(sql, { key: 'muted_conversations', value: [...before, ...added] as JsonValue, actor: 'owner:cli',
    channel: 'cli' });
  if (!r.ok) throw new Error(`muted_conversations not written: ${r.reason}`);
  return added;
}
