// The Telegram cockpit (issue #11; D-121; ACTIONS.md §9.3, §9.5; ARCHITECTURE.md §11.2). No LLM.
//
//   deliver(notificationId)  notification row → its renderer → sendMessage → delivery fields; with a forum (D-279)
//                            in the notification's topic (an agent's; System for alerts; else Main)
//   long polling             getUpdates with a stored update_id cursor → handleUpdate
//   callback (button tap)    owner + owner-chat checks → memory cards, the brief, feedback, and the review cards of
//                            send mode review (D-353): Send, Edit, Redo, Drop on a draft of a message to a person, the one
//                            approval step the owner asked for. Every other action runs without the owner (D-318).
//   message                  owner only, in the private chat or the forum: commands first (/halt never waits for a
//                            topic lookup or the DB); a reply to a review card after Edit or Redo is the owner's text or
//                            feedback for it (D-353); other text goes to the topic's agent (outside any topic: the main
//                            agent) as a `lead.turn`, answered in place by reply().
//
// The cockpit writes only the delivery fields of `notifications` (docs/m0-runtime.md). Everything else goes
// through gate functions; halting goes through src/halt.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Db, Sql } from '../core/db.js';
import type { Logger } from '../core/log.js';
import { isHalted, type GateDeps } from '../gate/gateway.js';
import { decideClaim, decideRecap, getClaimCard, getRecapCard } from '../gate/claims.js';
import { haltFlag } from '../gate/halt.js';
import { haltAll, resumeAll } from '../halt/halt.js';
import { lanesText, readHeadroom, type HeadroomConfig } from '../llmproxy/headroom.js';
import { sentinelPresent } from '../halt/sentinel.js';
import { syncStatusText } from '../ops/knowledge-sync.js';
import type { JsonObject } from '../core/hash.js';
import type { NotifierResult } from '../orch/ports.js';
import { clearPause, setPause } from '../gate/halt.js';
import { getOwnerSetting, setOwnerSetting, type OwnerSettingKey, type SetOwnerSettingResult } from '../gate/settings.js';
import { effectiveMode, loadAttention } from '../orch/notifier.js';
import { getSendMode, setSendMode, SEND_MODES, type SendMode } from '../gate/settings.js';
import { cardView, draftOfCardKey } from '../gate/review.js';
import { ownerTap, type TapAction } from '../orch/review.js';
import { outcomeText, parseReviewCallback, refusalText, renderReviewCard, renderReviewNotification, type ReviewButton } from './review.js';
import { onBriefTap, parseBriefCallback } from './brief.js';
import { parseFocus, parseQuiet, parseWindows, shortLocal } from './commands.js';
import { endTopicThread, postTopicMessage, type TelegramTarget } from '../orch/ownerturn.js';
import { FEEDBACK_VERDICT, parseFeedbackData, parseMemoryCallbackData, plainMessage, renderMemoryCard,
  renderPlainNotification, textParts, type ParsedMemoryCallback, type TelegramOutgoing } from './render.js';
import { TelegramError, type TelegramApi, type TgCallbackQuery, type TgChat, type TgMessage, type TgUpdate, type TgUser } from './telegram.js';
import { ensureMissionTopic, isForumChatId, MAIN_TOPIC, missionOfTopic, SYSTEM_TOPIC, topicKeyOf, topicThreadOf } from './topics.js';

/** Renders a notification kind that has its own card (the brief); null: nothing to send. */
export type KindRenderer = (tx: Db, notificationId: string) => Promise<TelegramOutgoing[] | null>;

export interface DeliverDeps {
  sql: Sql;
  gate: GateDeps;
  api: TelegramApi;
  /** Renderers for kinds other modules own (the brief, issue #28). */
  renderers?: Readonly<Record<string, KindRenderer>>;
  /** The owner's private chat with the bot (equals the owner's user id for a private chat). */
  ownerChatId: number;
  /**
   * The cockpit's forum supergroup (SBRAIN_TELEGRAM_FORUM_CHAT_ID, D-279): deliveries go to its topics, and the owner
   * talks to the agents there. Absent or null: the private chat does everything (the fallback).
   */
  forumChatId?: number | null;
  /**
   * SBRAIN_TELEGRAM_FORUM_CHAT_ID was set but could not be read (forumChatId is then null): the cockpit runs on the
   * private chat and says why there at start, like a forum that fails its check.
   */
  forumError?: string | null;
  now?: () => Date;
  log?: Logger;
}

export interface CockpitDeps extends DeliverDeps {
  /** The owner's Telegram user id: the only `from.id` the cockpit acts for. */
  ownerId: number;
  /** File holding the next getUpdates offset (D-135). */
  cursorFile: string;
  /** Halt sentinel path (src/halt/sentinel.ts). */
  haltSentinel: string;
  /** This process's child registry (src/core/children.ts); default: its killAll. */
  killAll?: () => number;
  /** getUpdates long-poll timeout in seconds (default 25). */
  pollTimeoutSec?: number;
  /** The configured lanes and shed policy for /status's Lanes line (D-295); absent: the observed lanes. */
  lanes?: HeadroomConfig | null;
  /** Delay after a failed poll, before backoff (default 1 s). */
  retryMs?: number;
}

export type DeliverResult =
  | { status: 'sent'; messageIds: number[] }
  | { status: 'already_delivered'; messageId: number | null }
  | { status: 'skipped'; reason: string };

/** The orch Notifier port's view of a delivery. */
export function notifierResult(r: DeliverResult): NotifierResult {
  return r.status === 'sent' ? { status: 'sent' } : r.status === 'already_delivered' ? { status: 'already_delivered' }
    : { status: 'skipped', reason: r.reason };
}

/**
 * A /halt or /resume older than this is backlog (the cockpit was down) and is not acted on: replayed late, it would
 * undo a halt or resume made meanwhile elsewhere. Every other message is processed however old (D-322).
 */
export const STALE_MESSAGE_MS = 10 * 60_000;

const HELP = 'sbrain cockpit. Write to an agent in its topic (outside any topic: the main agent); /done or /new ends that '
  + 'conversation (your next message starts a new one). '
  + 'Commands: /status, /focus 2h | until 15:30 | off, /quiet 19:00-08:00 [weekends] | off, '
  + '/windows 09:30,13:30,17:30, /vip add|remove <handle>, /send review|auto, /pause [reason], /unpause, /halt [reason], '
  + '/resume [reason].';

// ─────────────────────────────── deliver ───────────────────────────────

/**
 * Sends the card of a notification's proposal to the owner's private chat and records `telegram_msg_id` (the part
 * carrying the buttons) and `delivered_at`. Idempotent: a delivered notification is not sent again. The row stays
 * locked while sending, so two concurrent calls send once. A send failure throws (the caller's job retries).
 */
export async function deliver(deps: DeliverDeps, notificationId: string): Promise<DeliverResult> {
  const now = deps.now ?? (() => new Date());
  return deps.sql.begin(async (tx): Promise<DeliverResult> => {
    const [n] = await tx<{ id: string; kind: string; proposal_id: string | null; delivered_at: Date | null; telegram_msg_id: string | null;
      body: JsonObject | null; badges: string[]; topic: string | null }[]>`
      SELECT id, kind, proposal_id, delivered_at, telegram_msg_id, body, badges, topic FROM notifications WHERE id = ${notificationId} FOR UPDATE`;
    if (!n) return { status: 'skipped', reason: 'not_found' };
    if (n.delivered_at !== null) {
      return { status: 'already_delivered', messageId: n.telegram_msg_id === null ? null : Number(n.telegram_msg_id) };
    }
    const where = await deliveryTarget(tx, deps, n.topic ?? (SYSTEM_KINDS.includes(n.kind) ? SYSTEM_TOPIC : MAIN_TOPIC));
    // Kinds with their own renderer (the daily brief).
    const special = deps.renderers?.[n.kind] ?? (n.kind === 'send' ? renderReviewNotification : undefined);
    if (special) {
      const parts = await special(tx, n.id);
      if (parts === null) return { status: 'skipped', reason: `${n.kind}_empty` };
      const ids: number[] = [];
      for (const part of parts) ids.push((await send(deps.api, where, part)).message_id);
      await tx`UPDATE notifications SET telegram_msg_id = ${ids.at(-1) ?? null}, delivered_at = ${now()} WHERE id = ${n.id}`;
      return { status: 'sent', messageIds: ids };
    }
    // Plain notifications written by code or an agent: an alert, an agent's note, a stack header, a collapse line.
    if (n.body !== null && n.proposal_id === null) {
      const ids: number[] = [];
      for (const part of renderPlainNotification(n.body, { badges: n.badges, feedbackFor: n.kind === 'system' ? n.id : null })) {
        ids.push((await send(deps.api, where, part)).message_id);
      }
      await tx`UPDATE notifications SET telegram_msg_id = ${ids.at(-1) ?? null}, delivered_at = ${now()} WHERE id = ${n.id}`;
      return { status: 'sent', messageIds: ids };
    }
    // Memory cards (M2): a thread's recap, or one capture that needs its own tap.
    if (n.proposal_id === null) return deliverMemory(deps, tx, n.id, now, n.topic);
    // A row of a proposal card or an outcome line, kinds no longer written (D-318, D-330): nothing to send.
    return { status: 'skipped', reason: 'no_card' };
  });
}

async function deliverMemory(deps: DeliverDeps, tx: Db, notificationId: string, now: () => Date, topic: string | null)
  : Promise<DeliverResult> {
  // The conversation: the recap's thread, or for a capture on its own card the thread it was captured from.
  const [n] = await tx<{ recap_id: string | null; claim_id: string | null; domain: string | null; agent_id: string | null }[]>`
    SELECT n.recap_id, n.claim_id, coalesce(t.domain, c.domain) AS domain, t.agent_id
    FROM notifications n LEFT JOIN recaps r ON r.id = n.recap_id LEFT JOIN claims c ON c.id = n.claim_id
    LEFT JOIN threads t ON t.id = coalesce(r.thread_id, CASE WHEN c.attrs->>'thread_id' ~* '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$'
                                                             THEN (c.attrs->>'thread_id')::uuid END)
    WHERE n.id = ${notificationId}`;
  if (!n || (n.recap_id === null && n.claim_id === null)) return { status: 'skipped', reason: 'no_proposal' };
  const target = n.recap_id !== null ? 'recap' : 'claim';
  const id = (n.recap_id ?? n.claim_id) as string;
  const card = target === 'recap' ? await getRecapCard(tx, id) : await getClaimCard(tx, id);
  if (!card) return { status: 'skipped', reason: 'no_card' };
  if (target === 'recap' ? card.status !== 'pending' : !['observed', 'inferred', 'proposed'].includes(card.status)) {
    return { status: 'skipped', reason: `${target}_${card.status}` };
  }
  const ids: number[] = [];
  // A conversation's recap and its own-tap captures go to the topic of the agent the owner talked to.
  const where = await deliveryTarget(tx, deps, topic ?? n.agent_id ?? MAIN_TOPIC);
  for (const part of renderMemoryCard(card, target, id, { label: n.domain === 'synthetic' ? SYNTHETIC_LABEL : null })) {
    ids.push((await send(deps.api, where, part)).message_id);
  }
  await tx`UPDATE notifications SET telegram_msg_id = ${ids.at(-1) ?? null}, delivered_at = ${now()} WHERE id = ${notificationId}`;
  deps.log?.info('memory card delivered', { notification: notificationId, target, parts: ids.length });
  return { status: 'sent', messageIds: ids };
}

/** Shown above a synthetic-world card, so made-up people and messages are never mistaken for real ones. */
export const SYNTHETIC_LABEL = '[synthetic world] sbrain demo: made-up people and messages, nothing real is sent.';

/** Where a message goes: a chat, and in a forum a topic (null: General). */
export interface Where {
  chatId: number;
  topicId: number | null;
}

/** Notification kinds that go to the System topic. */
const SYSTEM_KINDS: readonly string[] = ['system'];

/**
 * The private chat, or with a forum the topic of `key` (an agent id or `system`; else the Main topic, else General). A
 * mission's topic is created on its first line (D-281); when that fails the line goes to the Main topic.
 */
async function deliveryTarget(sql: Db, deps: DeliverDeps, key: string): Promise<Where> {
  const forum = deps.forumChatId ?? null;
  if (forum === null) return { chatId: deps.ownerChatId, topicId: null };
  if (missionOfTopic(key) !== null) {
    const thread = await ensureMissionTopic(deps.sql, deps.api, forum, key).catch((err: unknown) => {
      deps.log?.warn('mission topic not created', { key, error: err instanceof Error ? err.name : 'Error' });
      return null;
    });
    if (thread !== null) return { chatId: forum, topicId: thread };
  }
  return { chatId: forum, topicId: await topicThreadOf(sql, forum, key) };
}

/**
 * sendMessage in a chat or topic. A topic the owner deleted ("message thread not found") gets the message in General
 * instead, so a notification is never stuck on a missing topic.
 */
async function send(api: TelegramApi, where: Where, m: TelegramOutgoing & { reply_parameters?: Record<string, unknown> })
  : Promise<TgMessage> {
  const params = { chat_id: where.chatId, ...(where.topicId === null ? {} : { message_thread_id: where.topicId }), ...m };
  try {
    return await api.call<TgMessage>('sendMessage', params);
  } catch (err) {
    if (where.topicId === null || !(err instanceof TelegramError) || err.code !== 400 || !/thread/i.test(err.description)) throw err;
    const { message_thread_id: _gone, ...general } = params;
    return api.call<TgMessage>('sendMessage', general);
  }
}

// ─────────────────────────────── updates ───────────────────────────────

export interface Cockpit {
  deliver(notificationId: string): Promise<DeliverResult>;
  /** Handles one update. Never throws for a bad update; throws only when a Telegram/DB call fails. */
  handleUpdate(u: TgUpdate): Promise<void>;
  /** One getUpdates round from the stored cursor; returns how many updates were handled. */
  pollOnce(signal?: AbortSignal): Promise<number>;
  /**
   * An agent's reply to the owner's Telegram message (the owner-turn port's `replied`, D-279): in the chat and topic the
   * owner wrote in, quoting their message. Only to the owner's private chat or the forum. Throws when Telegram fails.
   */
  reply(target: TelegramTarget, text: string): Promise<number[]>;
}

export function createCockpit(deps: CockpitDeps): Cockpit {
  const log = deps.log;
  const forum = deps.forumChatId ?? null;
  // In memory only: /halt from the forum never waits for the DB.
  const isOwnerChat = (from: TgUser | undefined, chat: TgChat | undefined): boolean =>
    from !== undefined && chat !== undefined && from.id === deps.ownerId && from.is_bot !== true
    && ((chat.id === deps.ownerChatId && chat.type === 'private') || (forum !== null && chat.id === forum && chat.type === 'supergroup'));
  /** Where an answer to this message goes: its chat, and its topic when it was sent in one. */
  const whereOf = (m: TgMessage): Where => ({ chatId: m.chat.id,
    topicId: m.is_topic_message === true && typeof m.message_thread_id === 'number' ? m.message_thread_id : null });

  async function answer(q: TgCallbackQuery, text: string, alert = false): Promise<void> {
    try {
      await deps.api.call('answerCallbackQuery', { callback_query_id: q.id, ...(text ? { text, show_alert: alert } : {}) });
    } catch (err) {
      // An old query can't be answered ("query is too old"); the decision itself is already recorded.
      log?.warn('answerCallbackQuery failed', { error: err instanceof TelegramError ? err.code : 'unknown' });
    }
  }

  async function reply(where: Where, text: string): Promise<void> {
    await send(deps.api, where, plainMessage(text));
  }

  async function onCallback(q: TgCallbackQuery): Promise<void> {
    const msg = q.message;
    if (!isOwnerChat(q.from, msg?.chat) || !msg) {
      log?.warn('callback refused: not the owner or not the owner\'s chat', { from: q.from.id, chat: msg?.chat.id ?? null });
      await answer(q, '');
      return;
    }
    const fb = parseFeedbackData(q.data);
    if (fb) return onFeedback(q, msg, fb);
    const br = parseBriefCallback(q.data);
    if (br) {
      // A button on the daily brief (issue #28): ok / fix / handle / Confirm, bound to the brief's hash.
      const r = await onBriefTap({ sql: deps.sql, gate: deps.gate, ...(deps.now ? { now: deps.now } : {}) }, msg, br);
      log?.info('brief tap', { brief: br.briefId, item: br.n, action: br.action });
      await answer(q, r.answer, r.alert);
      if (r.edit) {
        await deps.api.call('editMessageText', { chat_id: msg.chat.id, message_id: msg.message_id, ...r.edit })
          .catch((err: unknown) => log?.warn('brief edit failed', { error: err instanceof TelegramError ? err.code : 'unknown' }));
      }
      return;
    }
    const mem = parseMemoryCallbackData(q.data);
    if (mem) return onMemory(q, msg, mem);
    const rv = parseReviewCallback(q.data);
    if (rv) return onReview(q, msg, rv);
    await answer(q, 'Unknown button. Nothing changed.');
  }

  /** Edits a review card in place: its outcome line, no buttons (best effort: the decision is already recorded). */
  async function closeCard(chatId: number, messageId: number, draftId: string, outcome: string): Promise<void> {
    try {
      const v = await cardView(deps.sql, draftId);
      const last = v ? renderReviewCard(v, { outcome }).at(-1) : undefined;
      if (last) await deps.api.call('editMessageText', { chat_id: chatId, message_id: messageId, ...last });
    } catch (err) {
      log?.warn('review card edit failed', { draft: draftId, error: err instanceof TelegramError ? err.code : 'unknown' });
    }
  }

  /** A button on a review card (D-353), from the message that card was delivered as. */
  async function onReview(q: TgCallbackQuery, msg: TgMessage, cb: { action: ReviewButton; draftId: string }): Promise<void> {
    const [n] = await deps.sql<{ telegram_msg_id: string | null }[]>`
      SELECT telegram_msg_id FROM notifications WHERE kind = 'send' AND dedup_key = ${`send:${cb.draftId}`} AND delivered_at IS NOT NULL`;
    if (n?.telegram_msg_id !== String(msg.message_id)) {
      await answer(q, 'Unknown card. Nothing changed.');
      return;
    }
    const action: TapAction = cb.action === 's' ? 'send' : cb.action === 'd' ? 'drop' : cb.action === 'e' ? 'await_edit' : 'await_redo';
    const r = await ownerTap({ sql: deps.sql, gate: deps.gate, now: nowFn }, { draftId: cb.draftId, action, via: 'telegram' });
    log?.info('review tap', { draft: cb.draftId, action, ok: r.ok, reason: r.ok ? null : r.reason });
    if (!r.ok) {
      await answer(q, refusalText(r.reason), true);
      if (r.reason === 'newer_inbound') await closeCard(msg.chat.id, msg.message_id, cb.draftId, '↻ A newer message arrived: not sent. A rewritten card follows.');
      return;
    }
    if (r.outcome === 'await') {
      await answer(q, action === 'await_edit' ? 'Reply to this card with your own text: it is sent exactly as you write it.'
        : 'Reply to this card with what to change: the Writer writes a new version.', true);
      return;
    }
    const line = outcomeText(r.outcome, 'Telegram');
    await answer(q, line.replace(/^\S+ /, ''));
    await closeCard(msg.chat.id, msg.message_id, cb.draftId, line);
  }

  /** The owner's reply to a review card: after Edit, their own text (sent as written); after Redo, the Writer's feedback. */
  async function onCardReply(m: TgMessage, where: Where, draftId: string, cardMessageId: number, text: string): Promise<void> {
    const v = await cardView(deps.sql, draftId);
    if (!v) return reply(where, refusalText('unknown'));
    if (v.review !== 'waiting') return reply(where, refusalText(`state:${v.review ?? 'none'}`));
    if (v.review_await === null) {
      return reply(where, 'Tap Edit (your own text) or Redo (what to change) on the card first, then reply to it. Nothing changed.');
    }
    const action: TapAction = v.review_await === 'edit' ? 'edit' : 'redo';
    const r = await ownerTap({ sql: deps.sql, gate: deps.gate, now: nowFn }, { draftId, action, via: 'telegram', text });
    log?.info('review reply', { draft: draftId, action, ok: r.ok, reason: r.ok ? null : r.reason });
    if (!r.ok) {
      if (r.reason === 'newer_inbound') await closeCard(m.chat.id, cardMessageId, draftId, '↻ A newer message arrived: not sent. A rewritten card follows.');
      return reply(where, refusalText(r.reason));
    }
    const line = outcomeText(r.outcome, 'Telegram');
    await closeCard(m.chat.id, cardMessageId, draftId, line);
    return reply(where, line);
  }

  /** A feedback tap (§11.3): recorded against the notification the card was delivered as; it decides nothing. */
  async function onFeedback(q: TgCallbackQuery, msg: TgMessage, fb: { action: keyof typeof FEEDBACK_VERDICT; notificationId: string }): Promise<void> {
    const [n] = await deps.sql<{ telegram_msg_id: string | null }[]>`
      SELECT telegram_msg_id FROM notifications WHERE id = ${fb.notificationId} AND delivered_at IS NOT NULL`;
    if (n?.telegram_msg_id !== String(msg.message_id)) {
      await answer(q, 'Unknown card. Nothing recorded.');
      return;
    }
    const verdict = FEEDBACK_VERDICT[fb.action];
    await deps.sql`INSERT INTO notification_feedback (notification_id, verdict, channel) VALUES (${fb.notificationId}, ${verdict}, 'telegram')`;
    log?.info('feedback', { notification: fb.notificationId, verdict });
    await answer(q, `Noted: ${verdict.replaceAll('_', ' ')}.`);
  }

  /** A tap on a memory card (recap or single claim), from the message that card was delivered as. */
  async function onMemory(q: TgCallbackQuery, msg: TgMessage, cb: ParsedMemoryCallback): Promise<void> {
    const [n] = cb.target === 'recap'
      ? await deps.sql<{ telegram_msg_id: string | null }[]>`
          SELECT telegram_msg_id FROM notifications WHERE recap_id = ${cb.id} AND delivered_at IS NOT NULL`
      : await deps.sql<{ telegram_msg_id: string | null }[]>`
          SELECT telegram_msg_id FROM notifications WHERE claim_id = ${cb.id} AND delivered_at IS NOT NULL`;
    if (n?.telegram_msg_id !== String(msg.message_id)) {
      await answer(q, 'Unknown card. Nothing changed.');
      return;
    }
    const r = cb.target === 'recap'
      ? await decideRecap(deps.sql, deps.gate, { recapId: cb.id, hash8: cb.hash8, action: cb.action === 'c' ? 'confirm' : 'discard', channel: 'telegram' })
      : await decideClaim(deps.sql, deps.gate, { claimId: cb.id, hash8: cb.hash8, action: cb.action === 'y' ? 'confirm' : 'reject', channel: 'telegram' });
    log?.info('memory tap', { target: cb.target, id: cb.id, action: cb.action, ok: r.ok, reason: r.ok ? null : r.reason });
    if (!r.ok) {
      await answer(q, r.reason === 'stale_card' ? 'This card is out of date. Nothing changed.'
        : r.reason.startsWith('status:') ? `Already decided (${r.reason.slice(7)}). Nothing changed.` : 'Unknown card. Nothing changed.', true);
      return;
    }
    const outcome = cb.action === 'c' ? `✅ Confirmed ${r.confirmed} in Telegram${r.skipped > 0 ? ` (${r.skipped} need their own tap)` : ''}.`
      : cb.action === 'd' ? `✖ Discarded ${r.rejected} in Telegram${r.skipped > 0 ? ` (${r.skipped} on their own cards)` : ''}.`
        : cb.action === 'y' ? '✅ Confirmed in Telegram.' : '✖ Rejected in Telegram.';
    await answer(q, outcome.replace(/^\S+ /, ''));
    try {
      const card = cb.target === 'recap' ? await getRecapCard(deps.sql, cb.id) : await getClaimCard(deps.sql, cb.id);
      const last = card ? renderMemoryCard(card, cb.target, cb.id, { outcome }).at(-1) : undefined;
      if (last) await deps.api.call('editMessageText', { chat_id: msg.chat.id, message_id: msg.message_id, ...last });
    } catch (err) {
      log?.warn('memory card edit failed', { id: cb.id, error: err instanceof TelegramError ? err.code : 'unknown' });
    }
  }

  async function onMessage(m: TgMessage): Promise<void> {
    if (!isOwnerChat(m.from, m.chat)) {
      log?.warn('message ignored: not the owner or not the owner\'s chat', { from: m.from?.id ?? null, chat: m.chat.id });
      return;
    }
    const where = whereOf(m);
    const text = (m.text ?? '').trim();
    // Any owner message is parsed, forwarded ones included (D-322).
    const cmd = /^\/([a-z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text);
    const name = cmd?.[1]?.toLowerCase();
    const age = (deps.now ?? (() => new Date()))().getTime() - m.date * 1000;
    if ((name === 'halt' || name === 'resume') && age > STALE_MESSAGE_MS) {
      // Backlog from while the cockpit was down: a late /halt or /resume could undo one made meanwhile elsewhere.
      // Everything else in the backlog is processed (D-322).
      log?.info('stale halt or resume ignored', { ageSec: Math.round(age / 1000), command: name });
      return reply(where, `Ignored a /${name} sent ${Math.round(age / 60_000)} min ago (the cockpit was not running). `
        + `Send /${name} again if you still mean it.`);
    }
    const arg = cmd?.[2] ?? '';
    // Commands first, in any chat or topic: /halt needs no topic lookup (and no DB) before it acts.
    switch (name) {
      case 'halt':
        return onHalt(where, cmd?.[2] ?? null);
      case 'status':
        return onStatus(where);
      case 'focus':
        return onFocus(where, arg);
      case 'quiet':
        return onQuiet(where, arg);
      case 'windows':
        return onWindows(where, arg);
      case 'vip':
        return onVip(where, arg);
      case 'send':
        return onSendMode(where, arg);
      case 'pause':
        return onPause(where, cmd?.[2] ?? null);
      case 'unpause':
        return onUnpause(where);
      case 'resume':
        return onResume(where, cmd?.[2] ?? null);
      case 'done':
      case 'new': // an alias (D-339): the next message opens a new thread, a fresh session from a new pack
        return onDone(m, where);
      case 'help':
      case 'start':
        return reply(where, HELP);
      case undefined:
        return onText(m, where, text);
      default:
        return reply(where, HELP);
    }
  }

  /**
   * The agent a message in this chat and topic goes to: the topic's agent; in a mission's topic the agent that owns the
   * mission (D-281); outside any topic (or System) the main agent.
   */
  async function agentOf(m: TgMessage, where: Where): Promise<string> {
    if (forum === null || m.chat.id !== forum || where.topicId === null) return MAIN_TOPIC;
    const key = await topicKeyOf(deps.sql, forum, where.topicId);
    if (key === null || key === SYSTEM_TOPIC) return MAIN_TOPIC;
    const mission = missionOfTopic(key);
    if (mission === null) return key;
    const [owner] = await deps.sql<{ owner_agent: string }[]>`SELECT owner_agent FROM missions WHERE id = ${mission}`;
    return owner?.owner_agent ?? MAIN_TOPIC;
  }

  /** The owner's text to an agent (§5.6): one turn of its Telegram conversation, answered in place (reply()). */
  async function onText(m: TgMessage, where: Where, text: string): Promise<void> {
    if (text === '') return reply(where, 'Text only for now: files, photos and voice notes are not read here yet.');
    // A reply to a review card is for that card (D-353), not for the agent.
    const replied = m.reply_to_message?.message_id;
    if (typeof replied === 'number') {
      const [card] = await deps.sql<{ dedup_key: string | null }[]>`
        SELECT dedup_key FROM notifications WHERE kind = 'send' AND telegram_msg_id = ${String(replied)} AND delivered_at IS NOT NULL
        ORDER BY created_at DESC LIMIT 1`;
      const draftId = draftOfCardKey(card?.dedup_key ?? null);
      if (draftId !== null) return onCardReply(m, where, draftId, replied, text);
    }
    const agentId = await agentOf(m, where);
    const r = await postTopicMessage(deps.sql, deps.gate, { agentId, text, now: nowFn(),
      telegram: { chat_id: m.chat.id, topic_id: where.topicId, message_id: m.message_id } });
    log?.info('owner message to agent', { agent: agentId, ok: r.ok, reason: r.ok ? null : r.reason });
    if (!r.ok) return reply(where, TEXT_REFUSED[r.reason]?.(agentId) ?? `Not sent to ${agentId} (${r.reason}).`);
    // A pause does not hold the owner's own conversations (control.ts PAUSE_TASKS): the turn runs now.
    await deps.api.call('sendChatAction', { chat_id: where.chatId, action: 'typing',
      ...(where.topicId === null ? {} : { message_thread_id: where.topicId }) }).catch(() => undefined);
  }

  /**
   * /done (alias /new, D-339): ends the conversation with this topic's agent; its recap card follows (§5.5). While it
   * answers, after its reply.
   */
  async function onDone(m: TgMessage, where: Where): Promise<void> {
    const agentId = await agentOf(m, where);
    const r = await endTopicThread(deps.sql, agentId);
    return reply(where, r === 'ended' ? `Conversation with ${agentId} ended; its recap follows.`
      : r === 'after_turn' ? `Conversation with ${agentId} ends once it has replied; its recap follows.`
        : `No open conversation with ${agentId}.`);
  }

  const tz = async (): Promise<string> => (await loadAttention(deps.sql, deps.gate.timeZone)).timeZone;
  const nowFn = deps.now ?? (() => new Date());
  const set = (key: OwnerSettingKey, value: Parameters<typeof setOwnerSetting>[1]['value']): Promise<SetOwnerSettingResult> =>
    setOwnerSetting(deps.sql, { key, value, actor: 'owner:telegram', channel: 'telegram' });
  const refused = (r: SetOwnerSettingResult): string => (r.ok ? '' : `Not changed (${r.reason}).`);

  async function onFocus(chatId: Where, arg: string): Promise<void> {
    const zone = await tz();
    const now = nowFn();
    const c = parseFocus(arg, now, zone);
    if (c.kind === 'error') return reply(chatId, c.message);
    const r = c.kind === 'focus_off' ? await set('mode', 'normal') : await set('mode', { mode: 'deep', until: c.until.toISOString() });
    if (!r.ok) return reply(chatId, refused(r));
    const [held] = await deps.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM notifications WHERE delivered_at IS NULL AND delivery = 'held'`;
    return reply(chatId, c.kind === 'focus_off'
      ? `Focus ended.${(held?.n ?? 0) > 0 ? ` ${held?.n} held item(s) arrive now unless quiet hours hold them.` : ''}`
      : `Focus until ${shortLocal(c.until, zone)}. Decisions are held and arrive as one stack at the end; one whose `
        + 'reply is due within the hour after it breaks through; interrupts only by rule.');
  }

  async function onQuiet(chatId: Where, arg: string): Promise<void> {
    const c = parseQuiet(arg);
    if (c.kind === 'error') return reply(chatId, c.message);
    const r = await set('quiet_hours', c.value);
    if (!r.ok) return reply(chatId, refused(r));
    const v = c.value;
    return reply(chatId, v === null ? 'Quiet hours off.'
      : `Quiet hours: ${[v.start && v.end ? `${v.start}-${v.end} daily` : null, v.weekends ? 'weekends' : null].filter(Boolean).join(', ')}. `
        + 'Only system alerts and after-hours senders come through then.');
  }

  async function onWindows(chatId: Where, arg: string): Promise<void> {
    const c = parseWindows(arg);
    if (c.kind === 'error') return reply(chatId, c.message);
    const r = await set('decision_windows', c.value);
    return reply(chatId, r.ok ? `Decision windows: ${c.value.join(', ')}.` : refused(r));
  }

  async function onVip(chatId: Where, arg: string): Promise<void> {
    const m = /^(add|remove)\s+([a-z][a-z0-9_-]{0,39})$/i.exec(arg.trim());
    if (!m) return reply(chatId, 'Use /vip add <handle> or /vip remove <handle>.');
    const handle = (m[2] ?? '').toLowerCase();
    const cur = await getOwnerSetting(deps.sql, 'interrupt_senders');
    const list = Array.isArray(cur) ? cur.filter((x): x is string => typeof x === 'string') : [];
    if (m[1]?.toLowerCase() === 'add') {
      if (list.includes(handle)) return reply(chatId, `${handle} is already an interrupt sender.`);
      const r = await set('interrupt_senders', [...list, handle]);
      return reply(chatId, r.ok ? `${handle} may now interrupt you (a deadline under 4 h).` : refused(r));
    }
    if (!list.includes(handle)) return reply(chatId, `${handle} is not an interrupt sender.`);
    const r = await set('interrupt_senders', list.filter((h) => h !== handle));
    return reply(chatId, r.ok ? `${handle} no longer interrupts you.` : refused(r));
  }

  /** /send [review|auto] (D-353): shows or switches the send mode. */
  async function onSendMode(chatId: Where, arg: string): Promise<void> {
    const want = arg.trim().toLowerCase();
    if (want === '') return reply(chatId, sendModeText(await getSendMode(deps.sql)));
    if (!(SEND_MODES as readonly string[]).includes(want)) return reply(chatId, 'Use /send review or /send auto (/send alone shows it).');
    const r = await setSendMode(deps.sql, want as SendMode, 'telegram');
    return reply(chatId, r.ok ? sendModeText(want as SendMode) : refused(r));
  }

  async function onPause(chatId: Where, reason: string | null): Promise<void> {
    const r = await setPause(deps.sql, { actor: 'owner:telegram', reason });
    log?.warn('pause from telegram', { ok: r.ok, reason: r.ok ? null : r.reason });
    return reply(chatId, r.ok ? 'Paused: no new work starts (no Q-read, Lead, main agent or Writer run); what is running finishes '
      + 'and what is queued still runs. Your own messages to agents are still answered. /unpause ends it.'
      : r.reason === 'already_paused' ? 'Already paused. /unpause ends it.' : 'sbrain is halted, which is stronger than a pause.');
  }

  /** Ends a pause from Telegram (D-196): a pause stops autonomous drafting, not actions. */
  async function onUnpause(chatId: Where): Promise<void> {
    const r = await clearPause(deps.sql, { actor: 'owner:telegram' });
    return reply(chatId, r.ok ? 'Unpaused: new work starts again.' : r.reason === 'not_paused' ? 'Not paused.'
      : 'sbrain is halted: /resume ends it.');
  }

  async function onHalt(chatId: Where, reason: string | null): Promise<void> {
    const r = await haltAll({ sentinel: deps.haltSentinel, sql: deps.sql, ...(deps.killAll ? { killAll: deps.killAll } : {}) },
      { actor: 'owner:telegram', reason });
    log?.warn('halt from telegram', { sentinel: r.sentinel, flag: r.flag, revoked: r.revokedApprovals, killed: r.killed });
    const lines = r.sentinel === 'written'
      ? ['Halted.']
      : [`⚠ HALT SENTINEL NOT WRITTEN (${r.errors.join(', ')}). Run sbrain halt on the server.`];
    lines.push(`Sentinel: ${r.sentinel}. DB flag: ${r.flag}. Approved actions stopped: ${r.revokedApprovals}. Child processes killed: ${r.killed}.`);
    lines.push('/resume ends it (or sbrain resume --confirm).');
    await reply(chatId, lines.join('\n'));
  }

  /** Ends a halt from Telegram (D-322): the same path as `sbrain resume --confirm`. */
  async function onResume(chatId: Where, reason: string | null): Promise<void> {
    const r = await resumeAll({ sentinel: deps.haltSentinel, sql: deps.sql }, { actor: 'owner:telegram', reason });
    log?.warn('resume from telegram', { flag: r.flag, sentinel: r.sentinel, errors: r.errors.join(',') });
    await reply(chatId, r.flag === 'cleared' && r.sentinel === 'cleared'
      ? `Resumed: sbrain runs again.${r.revokedApprovals > 0 ? ` Approved actions the halt could not reach, stopped: ${r.revokedApprovals}.` : ''} `
        + 'Cases the halt paused wait for you on their card.'
      : `The resume did not complete (DB flag: ${r.flag}, sentinel: ${r.sentinel}${r.errors.length > 0 ? `; ${r.errors.join(', ')}` : ''}). `
        + 'sbrain is still halted: try again, or sbrain resume --confirm on the server.');
  }

  async function onStatus(chatId: Where): Promise<void> {
    const halted = await isHalted(deps.sql, deps.gate);
    const flag = await haltFlag(deps.sql).catch(() => null);
    const a = await loadAttention(deps.sql, deps.gate.timeZone);
    const now = nowFn();
    const mode = await effectiveMode(deps.sql, a, now);
    const [h] = await deps.sql<{ held: number; waiting: number }[]>`
      SELECT count(*) FILTER (WHERE delivery = 'held')::int AS held, count(*) FILTER (WHERE delivery = 'window')::int AS waiting
      FROM notifications WHERE delivered_at IS NULL`;
    const lines = [
      `Mode: ${mode.mode}${mode.modeEnds ? ` until ${shortLocal(mode.modeEnds, a.timeZone)}` : ''}${mode.source === 'none' ? '' : ` (${mode.source.replace('_', ' ')})`}. `
        + `Held: ${h?.held ?? 0}. Waiting for a window: ${h?.waiting ?? 0}.`,
      halted
        ? `HALTED (sentinel: ${sentinelPresent(deps.haltSentinel) ? 'present' : 'absent'}, DB flag: ${flag?.level ?? 'unreadable'}). /resume ends it.`
        : flag?.level === 'soft' ? 'PAUSED: no new work starts; what is queued still runs. /unpause ends it.'
          : 'Running (not halted).',
    ];
    // The brief's Lanes line, read now (llmproxy/headroom.ts); omitted while no lane was observed.
    const lanes = lanesText(await readHeadroom(deps.sql, deps.lanes ?? {}), a.timeZone);
    if (lanes !== null) lines.push(`Lanes: ${lanes}`);
    // knowledge/ with the owner's remote (D-357); omitted while it never ran.
    const sync = await syncStatusText(deps.sql, now).catch(() => null);
    if (sync !== null) lines.push(`Knowledge sync: ${sync}`);
    await reply(chatId, lines.join('\n'));
  }

  async function handleUpdate(u: TgUpdate): Promise<void> {
    if (u.callback_query) return onCallback(u.callback_query);
    if (u.message) return onMessage(u.message);
    // edited messages, reactions, member updates: nothing to do (an edit never approves either)
  }

  async function pollOnce(signal?: AbortSignal): Promise<number> {
    const offset = readCursor(deps.cursorFile);
    const timeout = deps.pollTimeoutSec ?? 25;
    const updates = await deps.api.call<TgUpdate[]>('getUpdates', {
      ...(offset === null ? {} : { offset }), timeout, allowed_updates: ['message', 'callback_query'],
    }, { timeoutMs: (timeout + 10) * 1000, ...(signal ? { signal } : {}) });
    for (const u of updates) {
      try {
        await handleUpdate(u);
      } catch (err) {
        // Skip it rather than wedge the loop on one update; the owner can tap again.
        log?.error('update failed', { update: u.update_id, error: err instanceof Error ? err.name : 'unknown' });
        if (u.callback_query) {
          await deps.api.call('answerCallbackQuery', { callback_query_id: u.callback_query.id,
            text: 'Error: nothing was decided. Try again.', show_alert: true }).catch(() => undefined);
        }
      }
      writeCursor(deps.cursorFile, u.update_id + 1);
    }
    return updates.length;
  }

  async function replyTo(target: TelegramTarget, text: string): Promise<number[]> {
    if (!(target.chat_id === deps.ownerChatId || (forum !== null && target.chat_id === forum))) {
      throw new Error('a reply goes only to the owner\'s private chat or the forum');
    }
    const where: Where = { chatId: target.chat_id, topicId: target.topic_id };
    const ids: number[] = [];
    for (const [i, part] of textParts(text).entries()) {
      ids.push((await send(deps.api, where, { ...part,
        ...(i === 0 ? { reply_parameters: { message_id: target.message_id, allow_sending_without_reply: true } } : {}) })).message_id);
    }
    return ids;
  }

  return { deliver: (id) => deliver(deps, id), handleUpdate, pollOnce, reply: replyTo };
}

/** The send mode in one line (D-353): `/send`, the web cockpit, `sbrain send-mode`. */
export function sendModeText(mode: SendMode): string {
  return mode === 'review'
    ? 'Send mode: review. Every message to someone else waits on a card for you: Send, Edit, Redo or Drop. /send auto sends at once.'
    : 'Send mode: auto. Messages to others go out as soon as the agent sends them; cards already waiting stay until you act. '
      + '/send review puts them on cards again.';
}

/** What the owner is told when their text could not go to the agent. */
const TEXT_REFUSED: Readonly<Record<string, (agent: string) => string>> = {
  halted: () => 'sbrain is halted: no agent runs until /resume.',
  no_agent: (a) => `${a} is not running (paused, or not loaded yet).`,
  no_repo: (a) => `${a}'s project has no repo (sbrain project add … --repo).`,
  no_project: (a) => `${a}'s project is not active.`,
};

// ─────────────────────────────── cursor ───────────────────────────────

/** The next getUpdates offset, or null when none is stored yet. */
export function readCursor(file: string): number | null {
  try {
    const v = Number(readFileSync(file, 'utf8').trim());
    return Number.isSafeInteger(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}

export function writeCursor(file: string, offset: number): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${offset}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

// ─────────────────────────────── loop ───────────────────────────────

export interface CockpitHandle {
  /** Resolves once the private-chat preflight passed; rejects (and the loop does not start) otherwise. */
  ready: Promise<void>;
  deliver(notificationId: string): Promise<DeliverResult>;
  /** Cockpit.reply, once ready. */
  reply(target: TelegramTarget, text: string): Promise<number[]>;
  /** The forum in use after the preflight (null: the private chat only). */
  forum(): number | null;
  stop(): Promise<void>;
}

/**
 * Starts long polling. Preflight: `getChat(ownerChatId)` must be a private chat whose id is the owner's id, so the
 * cockpit never posts cards anywhere else. A forum (D-279) must be a supergroup with topics; when it is not (or the
 * check fails), the cockpit runs on the private chat alone and says why there, so /halt from the phone keeps working.
 */
export function startCockpit(deps: CockpitDeps): CockpitHandle {
  let cockpit: Cockpit | null = null;
  let forum: number | null = null;
  const ac = new AbortController();
  let stopped = false;
  const ready = (async () => {
    const chat = await deps.api.call<TgChat>('getChat', { chat_id: deps.ownerChatId });
    if (chat.type !== 'private' || chat.id !== deps.ownerId || deps.ownerChatId !== deps.ownerId) {
      throw new Error('owner chat is not the private chat with the owner');
    }
    forum = await checkForum(deps);
    cockpit = createCockpit({ ...deps, forumChatId: forum });
  })();
  const live = async (): Promise<Cockpit> => {
    await ready;
    if (!cockpit) throw new Error('cockpit not started');
    return cockpit;
  };
  const loop = (async () => {
    let c: Cockpit;
    try {
      c = await live();
    } catch (err) {
      deps.log?.error('cockpit preflight failed', { error: err instanceof Error ? err.message.slice(0, 120) : 'unknown' });
      return;
    }
    deps.log?.info('cockpit polling', { forum: forum !== null });
    let delay = deps.retryMs ?? 1000;
    while (!stopped) {
      try {
        await c.pollOnce(ac.signal);
        delay = deps.retryMs ?? 1000;
      } catch (err) {
        if (stopped) break;
        const retry = err instanceof TelegramError && err.retryAfter !== null ? err.retryAfter * 1000 : delay;
        deps.log?.warn('poll failed', { error: err instanceof TelegramError ? `${err.code} ${err.description}` : 'unknown', retryMs: retry });
        await sleep(retry, ac.signal);
        delay = Math.min(delay * 2, 30_000);
      }
    }
  })();
  ready.catch(() => undefined); // observed by the loop; callers may await it too
  return {
    ready,
    deliver: async (id) => (await live()).deliver(id),
    reply: async (target, text) => (await live()).reply(target, text),
    forum: () => forum,
    async stop() {
      stopped = true;
      ac.abort();
      await loop;
    },
  };
}

/**
 * The forum to use, or null: it must be a supergroup with topics. Anything else (a setting that is not a chat id, a
 * wrong id, the bot not in it, a network error) leaves the cockpit on the private chat, where the owner is told; it
 * never stops the cockpit. The notice is the cockpit's own boot notice, sent directly (no notifier in a standalone
 * cockpit; the second exemption of INTERFACE §11, D-280).
 */
async function checkForum(deps: CockpitDeps): Promise<number | null> {
  const id = deps.forumChatId ?? null;
  if (id === null && !deps.forumError) return null;
  let why: string | null = null;
  if (id === null) {
    why = deps.forumError ?? 'unreadable';
  } else if (!isForumChatId(id)) {
    why = 'it is not a supergroup chat id (-100…)';
  } else {
    try {
      const chat = await deps.api.call<TgChat>('getChat', { chat_id: id });
      if (chat.type !== 'supergroup' || chat.is_forum !== true) why = 'it is not a supergroup with topics';
    } catch (err) {
      why = err instanceof TelegramError ? `getChat failed (${err.code} ${err.description})` : 'getChat failed';
    }
  }
  if (why === null) return id;
  deps.log?.error('forum unusable: the cockpit runs on the private chat', { reason: why });
  await deps.api.call('sendMessage', { chat_id: deps.ownerChatId,
    ...plainMessage(`The forum ${id ?? '(SBRAIN_TELEGRAM_FORUM_CHAT_ID)'} is not usable (${why}): cards and agents stay in `
      + 'this chat until it is fixed and sbrain serve restarts. sbrain topics setup checks it.') }).catch(() => undefined);
  return null;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });
}
