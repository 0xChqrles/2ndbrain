// The Telegram cockpit (issue #11; D-121; ACTIONS.md §9.3, §9.5; ARCHITECTURE.md §11.2). No LLM.
//
//   deliver(notificationId)  notification row → gate.getCard → renderTelegramCard → sendMessage → delivery fields;
//                            with a forum (D-279) in the notification's topic (an agent's; System for alerts; else CoS)
//   long polling             getUpdates with a stored update_id cursor → handleUpdate
//   callback (button tap)    owner + owner-chat checks → the card must be the one delivered for that proposal →
//                            gate.approve (channel 'telegram') / gate.reject → answer → edit the card to the outcome
//   message                  owner only, in the private chat or the forum: commands first (/halt never waits for a
//                            topic lookup or the DB); other text goes to the topic's agent (outside any topic: the CoS)
//                            as a `lead.turn`, answered in place by reply(). Text never approves a card (D-121).
//
// The cockpit writes only the delivery fields of `notifications` (docs/m0-runtime.md). Everything else goes
// through gate functions; halting goes through src/halt.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { crashPoint } from '../core/crash.js';
import type { Db, Sql } from '../core/db.js';
import type { Logger } from '../core/log.js';
import { approve, getCard, isHalted, reject, type ApproveResult, type GateDeps } from '../gate/gateway.js';
import { decideClaim, decideRecap, getClaimCard, getRecapCard } from '../gate/claims.js';
import { haltFlag } from '../gate/halt.js';
import { haltAll } from '../halt/halt.js';
import { lanesText, readHeadroom, type HeadroomConfig } from '../llmproxy/headroom.js';
import { sentinelPresent } from '../halt/sentinel.js';
import type { JsonObject } from '../core/hash.js';
import type { NotifierResult } from '../orch/ports.js';
import { clearPause, setPause } from '../gate/halt.js';
import { closeCase, restartCase } from '../orch/control.js';
import { parseCaseCallbackData, pausedCasesRenderer, renderPausedCases } from './control.js';
import { getOwnerSetting, setOwnerSetting, type OwnerSettingKey, type SetOwnerSettingResult } from '../gate/settings.js';
import { effectiveMode, loadAttention } from '../orch/notifier.js';
import { onBriefTap, parseBriefCallback } from './brief.js';
import { parseFocus, parseQuiet, parseWindows, shortLocal } from './commands.js';
import { endTopicThread, postTopicMessage, type TelegramTarget } from '../orch/ownerturn.js';
import { FEEDBACK_VERDICT, parseCallbackData, parseFeedbackData, parseMemoryCallbackData, plainMessage, renderMemoryCard,
  renderPlainNotification, renderTelegramCard, textParts, type ParsedCallback, type ParsedMemoryCallback, type TelegramOutgoing } from './render.js';
import { TelegramError, type TelegramApi, type TgCallbackQuery, type TgChat, type TgMessage, type TgUpdate, type TgUser } from './telegram.js';
import { ensureMissionTopic, isForumChatId, missionOfTopic, SYSTEM_TOPIC, topicKeyOf, topicThreadOf } from './topics.js';

/** Renders a notification kind that has its own card (the brief, the paused-cases card); null: nothing to send. */
export type KindRenderer = (tx: Db, notificationId: string) => Promise<TelegramOutgoing[] | null>;

export interface DeliverDeps {
  sql: Sql;
  gate: GateDeps;
  api: TelegramApi;
  /** Renderers for kinds other modules own (the brief, issue #28; the paused-cases card, issue #31). */
  renderers?: Readonly<Record<string, KindRenderer>>;
  /** The web cockpit's public base URL (SBRAIN_COCKPIT_URL, an https URL): cards get an "Open" button (D-205). */
  cockpitUrl?: string | null;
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

/**
 * The card's "Open" link (D-205), only for an https cockpit address that is not loopback: Telegram refuses URL buttons
 * to localhost and loopback IPs (BUTTON_URL_INVALID) [UNVERIFIED], and a refused send would hold the card back. A dev
 * address (http://localhost:8792) gets no button.
 */
export function telegramOpenUrl(base: string | null, proposalId: string): string | null {
  if (!base) return null;
  let u: URL;
  try {
    u = new URL(base);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (u.protocol !== 'https:' || host === 'localhost' || host.endsWith('.localhost') || /^127\./.test(host) || host === '::1') return null;
  return `${base.replace(/\/+$/, '')}/card/${proposalId}`;
}

/** The orch Notifier port's view of a delivery. */
export function notifierResult(r: DeliverResult): NotifierResult {
  return r.status === 'sent' ? { status: 'sent' } : r.status === 'already_delivered' ? { status: 'already_delivered' }
    : { status: 'skipped', reason: r.reason };
}

/** Renderers for kinds this module owns (the paused-cases card, D-198); `deps.renderers` adds or overrides. */
const BUILTIN_RENDERERS: Readonly<Record<string, KindRenderer>> = { paused_cases: (tx) => pausedCasesRenderer(tx) };

/** A message older than this is backlog (the cockpit was down): not acted on (D-135). */
export const STALE_MESSAGE_MS = 10 * 60_000;

const HELP = 'sbrain cockpit. Write to an agent in its topic (outside any topic: the CoS); /done ends that conversation. '
  + 'Commands: /status, /focus 2h | until 15:30 | off, /quiet 19:00-08:00 [weekends] | off, '
  + '/windows 09:30,13:30,17:30, /vip remove <handle>, /pause [reason], /unpause, /halt [reason]. Decide on cards with '
  + 'their buttons; a text message never approves anything.';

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
    const where = await deliveryTarget(tx, deps, n.topic ?? (SYSTEM_KINDS.includes(n.kind) ? SYSTEM_TOPIC : 'cos'));
    // Kinds with their own renderer (the daily brief, the paused-cases card).
    const special = deps.renderers?.[n.kind] ?? BUILTIN_RENDERERS[n.kind];
    if (special) {
      const parts = await special(tx, n.id);
      if (parts === null) return { status: 'skipped', reason: `${n.kind}_empty` };
      const ids: number[] = [];
      for (const part of parts) ids.push((await send(deps.api, where, part)).message_id);
      await tx`UPDATE notifications SET telegram_msg_id = ${ids.at(-1) ?? null}, delivered_at = ${now()} WHERE id = ${n.id}`;
      return { status: 'sent', messageIds: ids };
    }
    // Plain notifications written by code: an alert, a late consult reply, a stack header, a collapse line, what an
    // auto-executed proposal did (`done`, which names its proposal but is no card).
    if (n.body !== null && (n.proposal_id === null || n.kind === 'done')) {
      const feedback = n.kind === 'system' || n.kind === 'consult_late' || n.kind === 'done';
      const label = n.kind === 'done' && n.proposal_id !== null ? await domainLabel(tx, n.proposal_id) : null;
      const sent = await send(deps.api, where, renderPlainNotification(n.body, { badges: n.badges,
        feedbackFor: feedback ? n.id : null, label }));
      await tx`UPDATE notifications SET telegram_msg_id = ${sent.message_id}, delivered_at = ${now()} WHERE id = ${n.id}`;
      return { status: 'sent', messageIds: [sent.message_id] };
    }
    // Memory cards (M2): a thread's recap, or one capture that needs its own tap.
    if (n.proposal_id === null) return deliverMemory(deps, tx, n.id, now, n.topic);
    const [p] = await tx<{ status: string }[]>`SELECT status FROM proposals WHERE id = ${n.proposal_id}`;
    if (!p) return { status: 'skipped', reason: 'proposal_not_found' };
    if (p.status !== 'pending') return { status: 'skipped', reason: `proposal_${p.status}` };
    const card = await getCard(tx, deps.gate, n.proposal_id);
    if (!card) return { status: 'skipped', reason: 'no_card' };

    const ids: number[] = [];
    const label = [await domainLabel(tx, n.proposal_id), n.badges.length > 0 ? n.badges.map((b) => `[${b}]`).join(' ') : null]
      .filter((l): l is string => l !== null).join('\n') || null;
    const openUrl = telegramOpenUrl(deps.cockpitUrl ?? null, n.proposal_id);
    for (const part of renderTelegramCard(card, n.proposal_id, { label, feedbackFor: n.id, openUrl })) {
      const sent = await send(deps.api, where, part);
      ids.push(sent.message_id);
    }
    const buttons = ids.at(-1) ?? null;
    // The Telegram resend rule (#17; ARCHITECTURE.md §13.2): a crash here rolls the row back, so the next attempt
    // sends the card again. The copy sent now is an orphan: only the message id recorded below accepts taps.
    crashPoint('cockpit.deliver.after_send');
    await tx`UPDATE notifications SET telegram_msg_id = ${buttons}, delivered_at = ${now()} WHERE id = ${n.id}`;
    deps.log?.info('card delivered', { notification: n.id, proposal: n.proposal_id, parts: ids.length });
    return { status: 'sent', messageIds: ids };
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
  const where = await deliveryTarget(tx, deps, topic ?? n.agent_id ?? 'cos');
  for (const part of renderMemoryCard(card, target, id, { label: n.domain === 'synthetic' ? SYNTHETIC_LABEL : null })) {
    ids.push((await send(deps.api, where, part)).message_id);
  }
  await tx`UPDATE notifications SET telegram_msg_id = ${ids.at(-1) ?? null}, delivered_at = ${now()} WHERE id = ${notificationId}`;
  deps.log?.info('memory card delivered', { notification: notificationId, target, parts: ids.length });
  return { status: 'sent', messageIds: ids };
}

/** Shown above a synthetic-world card, so made-up people and messages are never mistaken for real ones. */
export const SYNTHETIC_LABEL = '[synthetic world] sbrain demo: made-up people and messages, nothing real is sent.';

/** The label for a proposal's domain: only `synthetic` gets one. */
async function domainLabel(sql: Db, proposalId: string): Promise<string | null> {
  const [row] = await sql<{ domain: string }[]>`
    SELECT s.domain FROM proposals p JOIN sessions s ON s.id = p.session_id WHERE p.id = ${proposalId}`;
  return row?.domain === 'synthetic' ? SYNTHETIC_LABEL : null;
}

/** Where a message goes: a chat, and in a forum a topic (null: General). */
export interface Where {
  chatId: number;
  topicId: number | null;
}

/** Notification kinds that go to the System topic. */
const SYSTEM_KINDS: readonly string[] = ['system', 'paused_cases'];

/**
 * The private chat, or with a forum the topic of `key` (an agent id or `system`; else the CoS topic, else General). A
 * mission's topic is created on its first line (D-281); when that fails the line goes to the CoS topic.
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
    const cc = parseCaseCallbackData(q.data);
    if (cc) return onCaseControl(q, msg, cc);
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
    const cb = parseCallbackData(q.data);
    if (!cb) {
      await answer(q, 'Unknown button. Nothing changed.');
      return;
    }
    // The tap must come from the message this proposal's card was delivered as (not a copy, not another card).
    const [n] = await deps.sql<{ telegram_msg_id: string | null }[]>`
      SELECT telegram_msg_id FROM notifications WHERE proposal_id = ${cb.proposalId} AND delivered_at IS NOT NULL`;
    if (n?.telegram_msg_id !== String(msg.message_id)) {
      log?.warn('callback refused: not a delivered card', { proposal: cb.proposalId, message: msg.message_id });
      const [other] = await deps.sql`SELECT 1 FROM notifications WHERE telegram_msg_id = ${msg.message_id}`;
      if (n?.telegram_msg_id != null && !other) {
        // An orphan copy: the send succeeded but a crash lost its message id, and the card was sent again (the resend
        // rule). Refuse, and take its buttons away so it can't be mistaken for the live copy.
        await answer(q, 'This copy of the card was replaced by a newer one below. Nothing changed.', true);
        await editOutcome(msg, cb.proposalId, 'Replaced by a newer copy of this card. Nothing changed.');
        return;
      }
      await answer(q, 'Unknown card. Nothing changed.');
      return;
    }
    if (cb.action === 'a') await onApprove(q, msg, cb);
    else await onReject(q, msg, cb);
  }

  /** Restart or Close on the paused-cases card (D-198), from the message that card was delivered as. */
  async function onCaseControl(q: TgCallbackQuery, msg: TgMessage, cc: { action: 'restart' | 'close'; caseId: string }): Promise<void> {
    const [n] = await deps.sql`SELECT 1 FROM notifications WHERE kind = 'paused_cases' AND telegram_msg_id = ${msg.message_id}`;
    if (!n) {
      await answer(q, 'Unknown card. Nothing changed.');
      return;
    }
    const cdeps = { sql: deps.sql, gate: deps.gate };
    const r = cc.action === 'restart' ? await restartCase(cdeps, cc.caseId, 'owner:telegram') : await closeCase(cdeps, cc.caseId, 'owner:telegram');
    log?.info('case control tap', { case: cc.caseId, action: cc.action, ok: r.ok, reason: r.ok ? null : r.reason });
    if (!r.ok) {
      await answer(q, r.reason === 'halted' ? 'sbrain is halted: resume from the CLI first.' : `Nothing changed (${r.reason.replace('state:', 'the case is ')}).`, true);
      return;
    }
    await answer(q, cc.action === 'restart' ? 'Restarted: the case picks up where it stopped.' : 'Closed.');
    try {
      const next = await renderPausedCases(deps.sql);
      await deps.api.call('editMessageText', { chat_id: msg.chat.id, message_id: msg.message_id,
        ...(next ?? { ...plainMessage('Every paused case was restarted or closed.'), reply_markup: { inline_keyboard: [] } }) });
    } catch (err) {
      log?.warn('paused card edit failed', { error: err instanceof TelegramError ? err.code : 'unknown' });
    }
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
      const [text, alert] = refusal(r.reason);
      await answer(q, text, alert);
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

  async function onApprove(q: TgCallbackQuery, msg: TgMessage, cb: ParsedCallback): Promise<void> {
    // restart (both points): the update cursor wasn't advanced, so Telegram delivers the tap again; the gate approves
    // it once (a second approve finds the card approved)
    crashPoint('cockpit.approve.before_gate');
    const r: ApproveResult = await approve(deps.sql, deps.gate, {
      proposalId: cb.proposalId, renderedHash: cb.hash8, channel: 'telegram', channelRef: `${msg.chat.id}:${msg.message_id}`,
    });
    crashPoint('cockpit.approve.after_gate');
    log?.info('approve tap', { proposal: cb.proposalId, ok: r.ok, reason: r.ok ? null : r.reason });
    if (r.ok) {
      await answer(q, 'Approved.');
      await editOutcome(msg, cb.proposalId, '✅ Approved in Telegram.');
      return;
    }
    const [text, alert] = refusal(r.reason);
    await answer(q, text, alert);
  }

  async function onReject(q: TgCallbackQuery, msg: TgMessage, cb: ParsedCallback): Promise<void> {
    // gate.reject is keyed by proposal only, so the hash is checked here: a stale card changes nothing.
    const card = await getCard(deps.sql, deps.gate, cb.proposalId);
    if (!card) {
      await answer(q, 'Unknown card. Nothing changed.');
      return;
    }
    if (!card.renderedHash.startsWith(cb.hash8)) {
      await answer(q, 'This card is out of date. Nothing changed.', true);
      return;
    }
    const notNeeded = cb.action === 'n';
    const done = await reject(deps.sql, deps.gate, { proposalId: cb.proposalId, channel: 'telegram', notNeeded });
    log?.info('reject tap', { proposal: cb.proposalId, notNeeded, ok: done });
    if (!done) {
      const [p] = await deps.sql<{ status: string }[]>`SELECT status FROM proposals WHERE id = ${cb.proposalId}`;
      await answer(q, `Already decided (${p?.status ?? 'unknown'}). Nothing changed.`, true);
      return;
    }
    await answer(q, notNeeded ? 'Marked not needed.' : 'Rejected.');
    await editOutcome(msg, cb.proposalId, notNeeded ? '➖ Not needed (Telegram).' : '✖ Rejected in Telegram.');
  }

  /** Re-renders the card part that carried the buttons, with the outcome line and no buttons. */
  async function editOutcome(msg: TgMessage, proposalId: string, outcome: string): Promise<void> {
    try {
      const card = await getCard(deps.sql, deps.gate, proposalId);
      if (!card) return;
      const last = renderTelegramCard(card, proposalId, { outcome, label: await domainLabel(deps.sql, proposalId) }).at(-1);
      if (!last) return;
      await deps.api.call('editMessageText', { chat_id: msg.chat.id, message_id: msg.message_id, ...last });
    } catch (err) {
      log?.warn('card edit failed', { proposal: proposalId, error: err instanceof TelegramError ? err.code : 'unknown' });
    }
  }

  async function onMessage(m: TgMessage): Promise<void> {
    if (!isOwnerChat(m.from, m.chat)) {
      log?.warn('message ignored: not the owner or not the owner\'s chat', { from: m.from?.id ?? null, chat: m.chat.id });
      return;
    }
    const where = whereOf(m);
    const text = (m.text ?? '').trim();
    // A command must be typed: forwarded and quoted messages carry someone else's (or an old) text.
    const cmd = m.forward_origin === undefined ? /^\/([a-z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text) : null;
    const name = cmd?.[1]?.toLowerCase();
    const age = (deps.now ?? (() => new Date()))().getTime() - m.date * 1000;
    if (age > STALE_MESSAGE_MS) {
      // Backlog from while the cockpit was down: a late /halt could undo a resume made meanwhile, and old chatter
      // needs no answer. Say so for /halt only.
      log?.info('stale message ignored', { ageSec: Math.round(age / 1000), command: name ?? null });
      if (name === 'halt') {
        await reply(where, `Ignored a /halt sent ${Math.round(age / 60_000)} min ago (the cockpit was not running). `
          + 'Send /halt again if you still mean it.');
      }
      return;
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
      case 'pause':
        return onPause(where, cmd?.[2] ?? null);
      case 'unpause':
        return onUnpause(where);
      case 'resume':
        return reply(where, 'A halt resumes from the CLI only: sbrain resume --confirm. /unpause ends a pause.');
      case 'done':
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
   * mission (D-281); outside any topic (or System) the CoS.
   */
  async function agentOf(m: TgMessage, where: Where): Promise<string> {
    if (forum === null || m.chat.id !== forum || where.topicId === null) return 'cos';
    const key = await topicKeyOf(deps.sql, forum, where.topicId);
    if (key === null || key === SYSTEM_TOPIC) return 'cos';
    const mission = missionOfTopic(key);
    if (mission === null) return key;
    const [owner] = await deps.sql<{ owner_agent: string }[]>`SELECT owner_agent FROM missions WHERE id = ${mission}`;
    return owner?.owner_agent ?? 'cos';
  }

  /** The owner's text to an agent (§5.6): one turn of its Telegram conversation, answered in place (reply()). */
  async function onText(m: TgMessage, where: Where, text: string): Promise<void> {
    if (text === '') return reply(where, 'Text only for now: files, photos and voice notes are not read here yet.');
    const agentId = await agentOf(m, where);
    const r = await postTopicMessage(deps.sql, deps.gate, { agentId, text, now: nowFn(),
      telegram: { chat_id: m.chat.id, topic_id: where.topicId, message_id: m.message_id } });
    log?.info('owner message to agent', { agent: agentId, ok: r.ok, reason: r.ok ? null : r.reason });
    if (!r.ok) return reply(where, TEXT_REFUSED[r.reason]?.(agentId) ?? `Not sent to ${agentId} (${r.reason}).`);
    // A pause does not hold the owner's own conversations (control.ts PAUSE_TASKS): the turn runs now.
    await deps.api.call('sendChatAction', { chat_id: where.chatId, action: 'typing',
      ...(where.topicId === null ? {} : { message_thread_id: where.topicId }) }).catch(() => undefined);
  }

  /** /done: ends the conversation with this topic's agent; its recap card follows (§5.5). Not while it answers. */
  async function onDone(m: TgMessage, where: Where): Promise<void> {
    const agentId = await agentOf(m, where);
    const r = await endTopicThread(deps.sql, agentId);
    return reply(where, r === 'ended' ? `Conversation with ${agentId} ended; its recap follows.`
      : r === 'busy' ? `${agentId} is still answering: send /done again once it has replied.`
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
    if (!m) return reply(chatId, 'Use /vip remove <handle>. Adding a sender who may interrupt you is done from the CLI.');
    if (m[1]?.toLowerCase() === 'add') return reply(chatId, 'That widens what can interrupt you: change it from the CLI (sbrain settings).');
    const handle = (m[2] ?? '').toLowerCase();
    const cur = await getOwnerSetting(deps.sql, 'interrupt_senders');
    const list = Array.isArray(cur) ? cur.filter((x): x is string => typeof x === 'string') : [];
    if (!list.includes(handle)) return reply(chatId, `${handle} is not an interrupt sender.`);
    const r = await set('interrupt_senders', list.filter((h) => h !== handle));
    return reply(chatId, r.ok ? `${handle} no longer interrupts you.` : refused(r));
  }

  async function onPause(chatId: Where, reason: string | null): Promise<void> {
    const r = await setPause(deps.sql, { actor: 'owner:telegram', reason });
    log?.warn('pause from telegram', { ok: r.ok, reason: r.ok ? null : r.reason });
    return reply(chatId, r.ok ? 'Paused: no new work starts (no Q-read, Lead, CoS or Writer run); what is running finishes '
      + 'and its cards wait. Cards already pending can still be decided, and your own messages to agents are still '
      + 'answered. /unpause ends it.'
      : r.reason === 'already_paused' ? 'Already paused. /unpause ends it.' : 'sbrain is halted, which is stronger than a pause.');
  }

  /**
   * Ends a pause from Telegram (D-196): a pause stops autonomous drafting, not actions (every card still needs an
   * approval), so a takeover that unpauses costs attention, not safety. A hard halt stays CLI-only.
   */
  async function onUnpause(chatId: Where): Promise<void> {
    const r = await clearPause(deps.sql, { actor: 'owner:telegram' });
    return reply(chatId, r.ok ? 'Unpaused: new work starts again.' : r.reason === 'not_paused' ? 'Not paused.'
      : 'sbrain is halted: resume from the CLI only (sbrain resume --confirm).');
  }

  async function onHalt(chatId: Where, reason: string | null): Promise<void> {
    const r = await haltAll({ sentinel: deps.haltSentinel, sql: deps.sql, ...(deps.killAll ? { killAll: deps.killAll } : {}) },
      { actor: 'owner:telegram', reason });
    log?.warn('halt from telegram', { sentinel: r.sentinel, flag: r.flag, revoked: r.revokedApprovals, killed: r.killed });
    const lines = r.sentinel === 'written'
      ? ['Halted.']
      : [`⚠ HALT SENTINEL NOT WRITTEN (${r.errors.join(', ')}). Run sbrain halt on the server.`];
    lines.push(`Sentinel: ${r.sentinel}. DB flag: ${r.flag}. Approved actions stopped: ${r.revokedApprovals}. Child processes killed: ${r.killed}.`);
    lines.push('Resume from the CLI only: sbrain resume --confirm');
    await reply(chatId, lines.join('\n'));
  }

  async function onStatus(chatId: Where): Promise<void> {
    const [c] = await deps.sql<{ pending: number; delivered: number }[]>`
      SELECT (SELECT count(*)::int FROM proposals WHERE status = 'pending') AS pending,
             (SELECT count(DISTINCT n.proposal_id)::int FROM notifications n JOIN proposals p ON p.id = n.proposal_id
               WHERE p.status = 'pending' AND n.delivered_at IS NOT NULL) AS delivered`;
    const halted = await isHalted(deps.sql, deps.gate);
    const flag = await haltFlag(deps.sql).catch(() => null);
    const a = await loadAttention(deps.sql, deps.gate.timeZone);
    const now = nowFn();
    const mode = await effectiveMode(deps.sql, a, now);
    const [h] = await deps.sql<{ held: number; waiting: number }[]>`
      SELECT count(*) FILTER (WHERE delivery = 'held')::int AS held, count(*) FILTER (WHERE delivery = 'window')::int AS waiting
      FROM notifications WHERE delivered_at IS NULL`;
    const lines = [
      `Pending cards: ${c?.pending ?? 0} (${c?.delivered ?? 0} delivered here).`,
      `Mode: ${mode.mode}${mode.modeEnds ? ` until ${shortLocal(mode.modeEnds, a.timeZone)}` : ''}${mode.source === 'none' ? '' : ` (${mode.source.replace('_', ' ')})`}. `
        + `Held: ${h?.held ?? 0}. Waiting for a window: ${h?.waiting ?? 0}.`,
      halted
        ? `HALTED (sentinel: ${sentinelPresent(deps.haltSentinel) ? 'present' : 'absent'}, DB flag: ${flag?.level ?? 'unreadable'}). Resume: sbrain resume --confirm (CLI).`
        : flag?.level === 'soft' ? 'PAUSED: no new work starts; pending cards can still be decided. /unpause ends it.'
          : 'Running (not halted).',
    ];
    // The brief's Lanes line, read now (llmproxy/headroom.ts); omitted while no lane was observed.
    const lanes = lanesText(await readHeadroom(deps.sql, deps.lanes ?? {}), a.timeZone);
    if (lanes !== null) lines.push(`Lanes: ${lanes}`);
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

/** What the owner is told when their text could not go to the agent. */
const TEXT_REFUSED: Readonly<Record<string, (agent: string) => string>> = {
  turn_in_progress: (a) => `${a} is still answering your last message: send this again once it has replied.`,
  halted: () => 'sbrain is halted: no agent runs until sbrain resume --confirm (CLI).',
  no_agent: (a) => `${a} is not running (paused, or not loaded yet).`,
  no_repo: (a) => `${a}'s project has no repo (sbrain project add … --repo).`,
  no_project: (a) => `${a}'s project is not active.`,
  too_long: () => 'Too long for one message: send it in parts.',
};

function refusal(reason: string): [string, boolean] {
  if (reason === 'halted') return ['sbrain is halted: nothing can be approved until sbrain resume --confirm (CLI).', true];
  if (reason === 'stale_card') return ['This card is out of date. Nothing changed.', true];
  if (reason === 'card_changed') return ['This card no longer matches its actions; it was withdrawn. Nothing was approved.', true];
  if (reason === 'expired') return ['This card expired. Nothing changed.', true];
  if (reason === 'too_late') return ['Too late to approve: the reply deadline is too close. Nothing changed.', true];
  if (reason === 'status:superseded') return ['A newer card replaced this one. Nothing changed.', true];
  if (reason.startsWith('status:')) return [`Already decided (${reason.slice(7)}). Nothing changed.`, true];
  return ['Unknown card. Nothing changed.', true];
}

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
