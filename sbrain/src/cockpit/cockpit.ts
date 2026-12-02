// The Telegram cockpit (issue #11; D-121; SECURITY.md §9.3, §9.5; ARCHITECTURE.md §11.2). No LLM.
//
//   deliver(notificationId)  notification row → gate.getCard → renderTelegramCard → sendMessage → delivery fields
//   long polling             getUpdates with a stored update_id cursor → handleUpdate
//   callback (button tap)    owner + private-chat checks → the card must be the one delivered for that proposal →
//                            gate.approve (channel 'telegram') / gate.reject → answer → edit the card to the outcome
//   message                  owner only: /halt, /status, anything else → a help line. Text never approves (D-121).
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
import { sentinelPresent } from '../halt/sentinel.js';
import type { JsonObject } from '../core/hash.js';
import type { NotifierResult } from '../orch/ports.js';
import { telegramLocked } from '../gate/control.js';
import { clearPause, setPause } from '../gate/halt.js';
import { closeCase, restartCase } from '../orch/control.js';
import { parseCaseCallbackData, pausedCasesRenderer, renderPausedCases } from './control.js';
import { getOwnerSetting, setOwnerSetting, type OwnerSettingKey, type SetOwnerSettingResult } from '../gate/settings.js';
import { effectiveMode, loadAttention } from '../orch/notifier.js';
import { onBriefTap, parseBriefCallback } from './brief.js';
import { parseFocus, parseQuiet, parseWindows, shortLocal } from './commands.js';
import { FEEDBACK_VERDICT, parseCallbackData, parseFeedbackData, parseMemoryCallbackData, plainMessage, renderMemoryCard,
  renderPlainNotification, renderTelegramCard, type ParsedCallback, type ParsedMemoryCallback, type TelegramOutgoing } from './render.js';
import { TelegramError, type TelegramApi, type TgCallbackQuery, type TgChat, type TgMessage, type TgUpdate, type TgUser } from './telegram.js';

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

/** Why an item no longer needs the owner (its card was decided or died, its renderer has nothing), or null. */
async function deadItem(tx: Db, n: { id: string; proposal_id: string | null }, renderer: KindRenderer | undefined): Promise<string | null> {
  if (n.proposal_id !== null) {
    const [p] = await tx<{ status: string }[]>`SELECT status FROM proposals WHERE id = ${n.proposal_id}`;
    return p?.status === 'pending' ? null : `proposal_${p?.status ?? 'not_found'}`;
  }
  if (renderer) return (await renderer(tx, n.id)) === null ? 'empty' : null;
  const [m] = await tx<{ recap: string | null; claim: string | null }[]>`
    SELECT r.status AS recap, c.status AS claim FROM notifications x LEFT JOIN recaps r ON r.id = x.recap_id
    LEFT JOIN claims c ON c.id = x.claim_id WHERE x.id = ${n.id}`;
  if (m?.recap != null) return m.recap === 'pending' ? null : `recap_${m.recap}`;
  if (m?.claim != null) return ['observed', 'inferred', 'proposed'].includes(m.claim) ? null : `claim_${m.claim}`;
  return null;
}

/** A message older than this is backlog (the cockpit was down): not acted on (D-135). */
export const STALE_MESSAGE_MS = 10 * 60_000;

const HELP = 'sbrain cockpit. Commands: /status, /focus 2h | until 15:30 | off, /quiet 19:00-08:00 [weekends] | off, '
  + '/windows 09:30,13:30,17:30, /vip remove <handle>, /pause [reason], /unpause, /halt [reason]. Decide on cards with '
  + 'their buttons; '
  + 'a text message never approves anything.';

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
      body: JsonObject | null; badges: string[] }[]>`
      SELECT id, kind, proposal_id, delivered_at, telegram_msg_id, body, badges FROM notifications WHERE id = ${notificationId} FOR UPDATE`;
    if (!n) return { status: 'skipped', reason: 'not_found' };
    if (n.delivered_at !== null) {
      return { status: 'already_delivered', messageId: n.telegram_msg_id === null ? null : Number(n.telegram_msg_id) };
    }
    // The Telegram lock (D-197): pointer lines only, no content and no buttons; decide from the CLI or the app. Only for
    // an item that still needs the owner: a card decided or dead first, or an empty brief, is skipped as when unlocked.
    if (await telegramLocked(tx)) {
      const dead = await deadItem(tx, n, deps.renderers?.[n.kind] ?? BUILTIN_RENDERERS[n.kind]);
      if (dead !== null) return { status: 'skipped', reason: dead };
      const sent = await send(deps.api, deps.ownerChatId, plainMessage(`sbrain: a ${n.kind.replace('_', ' ')} is waiting. `
        + 'Telegram is locked, so it is not shown here: decide from the CLI or the cockpit app.'));
      await tx`UPDATE notifications SET telegram_msg_id = ${sent.message_id}, delivered_at = ${now()} WHERE id = ${n.id}`;
      return { status: 'sent', messageIds: [sent.message_id] };
    }
    // Kinds with their own renderer (the daily brief, the paused-cases card).
    const special = deps.renderers?.[n.kind] ?? BUILTIN_RENDERERS[n.kind];
    if (special) {
      const parts = await special(tx, n.id);
      if (parts === null) return { status: 'skipped', reason: `${n.kind}_empty` };
      const ids: number[] = [];
      for (const part of parts) ids.push((await send(deps.api, deps.ownerChatId, part)).message_id);
      await tx`UPDATE notifications SET telegram_msg_id = ${ids.at(-1) ?? null}, delivered_at = ${now()} WHERE id = ${n.id}`;
      return { status: 'sent', messageIds: ids };
    }
    // Plain notifications written by code: an alert, a late consult reply, a stack header, a collapse line.
    if (n.proposal_id === null && n.body !== null) {
      const feedback = n.kind === 'system' || n.kind === 'consult_late';
      const sent = await send(deps.api, deps.ownerChatId, renderPlainNotification(n.body, { badges: n.badges,
        feedbackFor: feedback ? n.id : null }));
      await tx`UPDATE notifications SET telegram_msg_id = ${sent.message_id}, delivered_at = ${now()} WHERE id = ${n.id}`;
      return { status: 'sent', messageIds: [sent.message_id] };
    }
    // Memory cards (M2): a thread's recap, or one capture that needs its own tap.
    if (n.proposal_id === null) return deliverMemory(deps, tx, n.id, now);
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
      const sent = await send(deps.api, deps.ownerChatId, part);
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

async function deliverMemory(deps: DeliverDeps, tx: Db, notificationId: string, now: () => Date): Promise<DeliverResult> {
  const [n] = await tx<{ recap_id: string | null; claim_id: string | null; domain: string | null }[]>`
    SELECT n.recap_id, n.claim_id, coalesce(t.domain, c.domain) AS domain
    FROM notifications n LEFT JOIN recaps r ON r.id = n.recap_id LEFT JOIN threads t ON t.id = r.thread_id
    LEFT JOIN claims c ON c.id = n.claim_id WHERE n.id = ${notificationId}`;
  if (!n || (n.recap_id === null && n.claim_id === null)) return { status: 'skipped', reason: 'no_proposal' };
  const target = n.recap_id !== null ? 'recap' : 'claim';
  const id = (n.recap_id ?? n.claim_id) as string;
  const card = target === 'recap' ? await getRecapCard(tx, id) : await getClaimCard(tx, id);
  if (!card) return { status: 'skipped', reason: 'no_card' };
  if (target === 'recap' ? card.status !== 'pending' : !['observed', 'inferred', 'proposed'].includes(card.status)) {
    return { status: 'skipped', reason: `${target}_${card.status}` };
  }
  const ids: number[] = [];
  for (const part of renderMemoryCard(card, target, id, { label: n.domain === 'synthetic' ? SYNTHETIC_LABEL : null })) {
    ids.push((await send(deps.api, deps.ownerChatId, part)).message_id);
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

async function send(api: TelegramApi, chatId: number, m: TelegramOutgoing): Promise<TgMessage> {
  return api.call<TgMessage>('sendMessage', { chat_id: chatId, ...m });
}

// ─────────────────────────────── updates ───────────────────────────────

export interface Cockpit {
  deliver(notificationId: string): Promise<DeliverResult>;
  /** Handles one update. Never throws for a bad update; throws only when a Telegram/DB call fails. */
  handleUpdate(u: TgUpdate): Promise<void>;
  /** One getUpdates round from the stored cursor; returns how many updates were handled. */
  pollOnce(signal?: AbortSignal): Promise<number>;
}

export function createCockpit(deps: CockpitDeps): Cockpit {
  const log = deps.log;
  const isOwnerChat = (from: TgUser | undefined, chat: TgChat | undefined): boolean =>
    from !== undefined && chat !== undefined && from.id === deps.ownerId && chat.id === deps.ownerChatId
    && chat.type === 'private' && from.is_bot !== true;

  async function answer(q: TgCallbackQuery, text: string, alert = false): Promise<void> {
    try {
      await deps.api.call('answerCallbackQuery', { callback_query_id: q.id, ...(text ? { text, show_alert: alert } : {}) });
    } catch (err) {
      // An old query can't be answered ("query is too old"); the decision itself is already recorded.
      log?.warn('answerCallbackQuery failed', { error: err instanceof TelegramError ? err.code : 'unknown' });
    }
  }

  async function reply(chatId: number, text: string): Promise<void> {
    await deps.api.call('sendMessage', { chat_id: chatId, ...plainMessage(text) });
  }

  async function onCallback(q: TgCallbackQuery): Promise<void> {
    const msg = q.message;
    if (!isOwnerChat(q.from, msg?.chat) || !msg) {
      log?.warn('callback refused: not the owner or not the private chat', { from: q.from.id, chat: msg?.chat.id ?? null });
      await answer(q, '');
      return;
    }
    if (await telegramLocked(deps.sql)) {
      log?.warn('callback refused: telegram is locked', { message: msg.message_id });
      await answer(q, 'Telegram is locked: nothing is decided here. Unlock from the CLI (sbrain telegram unlock).', true);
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
    await answer(q, cc.action === 'restart' ? 'Restarted: a new card will follow.' : 'Closed.');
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
      log?.warn('message ignored: not the owner or not the private chat', { from: m.from?.id ?? null, chat: m.chat.id });
      return;
    }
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
        await reply(m.chat.id, `Ignored a /halt sent ${Math.round(age / 60_000)} min ago (the cockpit was not running). `
          + 'Send /halt again if you still mean it.');
      }
      return;
    }
    const arg = cmd?.[2] ?? '';
    switch (name) {
      case 'halt':
        return onHalt(m.chat.id, cmd?.[2] ?? null);
      case 'status':
        return onStatus(m.chat.id);
      case 'focus':
        return onFocus(m.chat.id, arg);
      case 'quiet':
        return onQuiet(m.chat.id, arg);
      case 'windows':
        return onWindows(m.chat.id, arg);
      case 'vip':
        return onVip(m.chat.id, arg);
      case 'pause':
        return onPause(m.chat.id, cmd?.[2] ?? null);
      case 'unpause':
        return onUnpause(m.chat.id);
      case 'resume':
        return reply(m.chat.id, 'A halt resumes from the CLI only: sbrain resume --confirm. /unpause ends a pause.');
      default:
        return reply(m.chat.id, HELP);
    }
  }

  const tz = async (): Promise<string> => (await loadAttention(deps.sql, deps.gate.timeZone)).timeZone;
  const nowFn = deps.now ?? (() => new Date());
  const set = (key: OwnerSettingKey, value: Parameters<typeof setOwnerSetting>[1]['value'], change: 'tighten' | 'loosen' = 'tighten')
    : Promise<SetOwnerSettingResult> => setOwnerSetting(deps.sql, { key, value, actor: 'owner:telegram', channel: 'telegram', change });
  const refused = (r: SetOwnerSettingResult): string => (r.ok ? '' : r.reason === 'loosening_needs_cli'
    ? 'That widens what can interrupt you: change it from the CLI (sbrain settings).' : `Not changed (${r.reason}).`);

  async function onFocus(chatId: number, arg: string): Promise<void> {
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

  async function onQuiet(chatId: number, arg: string): Promise<void> {
    const c = parseQuiet(arg);
    if (c.kind === 'error') return reply(chatId, c.message);
    const r = await set('quiet_hours', c.value);
    if (!r.ok) return reply(chatId, refused(r));
    const v = c.value;
    return reply(chatId, v === null ? 'Quiet hours off.'
      : `Quiet hours: ${[v.start && v.end ? `${v.start}-${v.end} daily` : null, v.weekends ? 'weekends' : null].filter(Boolean).join(', ')}. `
        + 'Only system alerts and after-hours senders come through then.');
  }

  async function onWindows(chatId: number, arg: string): Promise<void> {
    const c = parseWindows(arg);
    if (c.kind === 'error') return reply(chatId, c.message);
    const r = await set('decision_windows', c.value);
    return reply(chatId, r.ok ? `Decision windows: ${c.value.join(', ')}.` : refused(r));
  }

  async function onVip(chatId: number, arg: string): Promise<void> {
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

  async function onPause(chatId: number, reason: string | null): Promise<void> {
    const r = await setPause(deps.sql, { actor: 'owner:telegram', reason });
    log?.warn('pause from telegram', { ok: r.ok, reason: r.ok ? null : r.reason });
    return reply(chatId, r.ok ? 'Paused: no new work starts (no Q-read, Lead, CoS or Writer run); what is running finishes '
      + 'and its cards wait. Cards already pending can still be decided. /unpause ends it.'
      : r.reason === 'already_paused' ? 'Already paused. /unpause ends it.' : 'sbrain is halted, which is stronger than a pause.');
  }

  /**
   * Ends a pause from Telegram (D-196): a pause stops autonomous drafting, not actions (every card still needs an
   * approval), so a takeover that unpauses costs attention, not safety. Refused while Telegram is locked. A hard
   * halt stays CLI-only.
   */
  async function onUnpause(chatId: number): Promise<void> {
    if (await telegramLocked(deps.sql)) return reply(chatId, 'Telegram is locked: unpause from the CLI (sbrain unpause).');
    const r = await clearPause(deps.sql, { actor: 'owner:telegram' });
    return reply(chatId, r.ok ? 'Unpaused: new work starts again.' : r.reason === 'not_paused' ? 'Not paused.'
      : 'sbrain is halted: resume from the CLI only (sbrain resume --confirm).');
  }

  async function onHalt(chatId: number, reason: string | null): Promise<void> {
    const r = await haltAll({ sentinel: deps.haltSentinel, sql: deps.sql, ...(deps.killAll ? { killAll: deps.killAll } : {}) },
      { actor: 'owner:telegram', reason });
    log?.warn('halt from telegram', { sentinel: r.sentinel, flag: r.flag, revoked: r.revokedApprovals, killed: r.killed });
    const lines = r.sentinel === 'written'
      ? ['Halted.']
      : [`⚠ HALT SENTINEL NOT WRITTEN (${r.errors.join(', ')}). Run sbrain halt on the server.`];
    lines.push(`Sentinel: ${r.sentinel}. DB flag: ${r.flag}. Approvals revoked: ${r.revokedApprovals}. Child processes killed: ${r.killed}.`);
    lines.push('Resume from the CLI only: sbrain resume --confirm');
    await reply(chatId, lines.join('\n'));
  }

  async function onStatus(chatId: number): Promise<void> {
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
      ...(await telegramLocked(deps.sql) ? ['Telegram is LOCKED: nothing is decided here (sbrain telegram unlock, CLI).'] : []),
    ];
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

  return { deliver: (id) => deliver(deps, id), handleUpdate, pollOnce };
}

function refusal(reason: string): [string, boolean] {
  if (reason === 'needs_strong_confirmation') return ['This card needs the CLI (new recipient or high risk): approve it from the CLI.', true];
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
  stop(): Promise<void>;
}

/**
 * Starts long polling. Preflight: `getChat(ownerChatId)` must be a private chat whose id is the owner's id, so the
 * cockpit never posts cards anywhere else.
 */
export function startCockpit(deps: CockpitDeps): CockpitHandle {
  const cockpit = createCockpit(deps);
  const ac = new AbortController();
  let stopped = false;
  const ready = (async () => {
    const chat = await deps.api.call<TgChat>('getChat', { chat_id: deps.ownerChatId });
    if (chat.type !== 'private' || chat.id !== deps.ownerId || deps.ownerChatId !== deps.ownerId) {
      throw new Error('owner chat is not the private chat with the owner');
    }
  })();
  const loop = (async () => {
    try {
      await ready;
    } catch (err) {
      deps.log?.error('cockpit preflight failed', { error: err instanceof Error ? err.message.slice(0, 120) : 'unknown' });
      return;
    }
    deps.log?.info('cockpit polling');
    let delay = deps.retryMs ?? 1000;
    while (!stopped) {
      try {
        await cockpit.pollOnce(ac.signal);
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
    deliver: (id) => cockpit.deliver(id),
    async stop() {
      stopped = true;
      ac.abort();
      await loop;
    },
  };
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
