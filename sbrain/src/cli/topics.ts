// `sbrain topics setup | list` (plan A10, D-279): the cockpit's forum topics, one per agent, without SQL.
//
//   sbrain topics setup [--chat <forum chat id>]   check the forum, create the missing topics, mute the cockpit's
//                                                   chats for triage; the forum is SBRAIN_TELEGRAM_FORUM_CHAT_ID unless
//                                                   --chat names it
//   sbrain topics list [--chat <forum chat id>]    the forum's topics

import { parseArgs } from 'node:util';
import type { Sql } from '../core/db.js';
import { listTopics, setupTopics } from '../cockpit/topics.js';
import type { TelegramApi } from '../cockpit/telegram.js';

export const TOPICS_USAGE = `usage: sbrain topics setup [--chat <forum chat id>]
       sbrain topics list [--chat <forum chat id>]
  Before setup: create a Telegram group with you and the bot, turn on Topics (it becomes a forum supergroup), make the
  bot an administrator with "Manage topics". The forum's chat id (-100…) is SBRAIN_TELEGRAM_FORUM_CHAT_ID unless
  --chat names it; set that variable for sbrain serve and restart it. setup creates one topic per agent (CoS, Pro,
  Perso, one per Project Lead) and System, and stops triaging the forum and the bot's chat (muted_conversations).
  Run it again after sbrain project add to get the new Lead's topic.`;

interface Io {
  out: (l: string) => void;
  err: (l: string) => void;
}

export interface TopicsDeps {
  sql: Sql;
  /** The Bot API (setup only). */
  api: () => Promise<TelegramApi>;
  ownerId: () => number;
  /** SBRAIN_TELEGRAM_FORUM_CHAT_ID, or null. */
  forumChatId: number | null;
}

export async function runTopics(argv: readonly string[], deps: TopicsDeps, io: Io): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], allowPositionals: true, strict: true, options: { chat: { type: 'string' } } });
  } catch (e) {
    io.err(`${(e as Error).message}\n${TOPICS_USAGE}`);
    return 64;
  }
  const [sub, ...extra] = parsed.positionals;
  if ((sub !== 'setup' && sub !== 'list') || extra.length > 0) {
    io.err(TOPICS_USAGE);
    return 64;
  }
  const chat = parsed.values.chat === undefined ? deps.forumChatId : Number(parsed.values.chat);
  if (chat === null || !Number.isSafeInteger(chat)) {
    io.err(`no forum: set SBRAIN_TELEGRAM_FORUM_CHAT_ID or pass --chat <id>\n${TOPICS_USAGE}`);
    return 64;
  }
  if (sub === 'list') {
    const rows = await listTopics(deps.sql, chat);
    for (const r of rows) io.out(`${r.title}  ${r.key}  thread ${r.thread_id}`);
    if (rows.length === 0) io.out('no topics (sbrain topics setup creates them)');
    return 0;
  }
  const r = await setupTopics({ sql: deps.sql, api: await deps.api(), ownerId: deps.ownerId(), chatId: chat, out: io.out });
  if (!r.ok) {
    io.err(`forum not set up: ${r.reason}`);
    return 1;
  }
  for (const t of r.existing) io.out(`topic ${t.title} (${t.key}) already there`);
  for (const k of r.muted) io.out(`${k} muted (never triaged)`);
  io.out(`${r.created.length} topic(s) created, ${r.existing.length} already there.`);
  if (deps.forumChatId !== chat) io.out(`Set SBRAIN_TELEGRAM_FORUM_CHAT_ID=${chat} for sbrain serve and restart it.`);
  return 0;
}
