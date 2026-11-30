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
import { parseCallbackData, parseMemoryCallbackData, plainMessage, renderMemoryCard, renderTelegramCard, type ParsedCallback,
  type ParsedMemoryCallback, type TelegramOutgoing } from './render.js';
import { TelegramError, type TelegramApi, type TgCallbackQuery, type TgChat, type TgMessage, type TgUpdate, type TgUser } from './telegram.js';

export interface DeliverDeps {
  sql: Sql;
  gate: GateDeps;
  api: TelegramApi;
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

/** A message older than this is backlog (the cockpit was down): not acted on (D-135). */
export const STALE_MESSAGE_MS = 10 * 60_000;

const HELP = 'sbrain cockpit. Commands: /status, /halt [reason]. Decide on cards with their buttons; '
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
    const [n] = await tx<{ id: string; proposal_id: string | null; delivered_at: Date | null; telegram_msg_id: string | null }[]>`
      SELECT id, proposal_id, delivered_at, telegram_msg_id FROM notifications WHERE id = ${notificationId} FOR UPDATE`;
    if (!n) return { status: 'skipped', reason: 'not_found' };
    if (n.delivered_at !== null) {
      return { status: 'already_delivered', messageId: n.telegram_msg_id === null ? null : Number(n.telegram_msg_id) };
    }
    // Memory cards (M2): a thread's recap, or one capture that needs its own tap.
    if (n.proposal_id === null) return deliverMemory(deps, tx, n.id, now);
    const [p] = await tx<{ status: string }[]>`SELECT status FROM proposals WHERE id = ${n.proposal_id}`;
    if (!p) return { status: 'skipped', reason: 'proposal_not_found' };
    if (p.status !== 'pending') return { status: 'skipped', reason: `proposal_${p.status}` };
    const card = await getCard(tx, deps.gate, n.proposal_id);
    if (!card) return { status: 'skipped', reason: 'no_card' };

    const ids: number[] = [];
    for (const part of renderTelegramCard(card, n.proposal_id, { label: await domainLabel(tx, n.proposal_id) })) {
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
    switch (name) {
      case 'halt':
        return onHalt(m.chat.id, cmd?.[2] ?? null);
      case 'status':
        return onStatus(m.chat.id);
      default:
        return reply(m.chat.id, HELP);
    }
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
    const lines = [
      `Pending cards: ${c?.pending ?? 0} (${c?.delivered ?? 0} delivered here).`,
      halted
        ? `HALTED (sentinel: ${sentinelPresent(deps.haltSentinel) ? 'present' : 'absent'}, DB flag: ${flag?.level ?? 'unreadable'}). Resume: sbrain resume --confirm (CLI).`
        : 'Running (not halted).',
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
