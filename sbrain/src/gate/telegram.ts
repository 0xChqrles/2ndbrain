// The Telegram account send executor (ROADMAP §16 step 2; plan commit 12, H1/H3; ACTIONS §9.3, §9.6; D-271):
// `telegram.message.send`, as the owner, through the process's shared mtcute client (conn/telegram/account.ts).
//
// Idempotency. messages.sendMessage takes a `random_id` that Telegram uses to deduplicate the call: here it is the
// first 8 bytes of the idem key (never random), so a resend of the same request (mtcute after a reconnect) posts
// once. The executor makes one attempt and never retries, not even a flood wait: a refusal (400/401/403/404/406/420,
// or a chat this process can't resolve) is NotSentError (→ failed); anything that may have posted (a timeout, which
// mtcute reports as 400 TIMEOUT, D-272; an internal error, RANDOM_ID_DUPLICATE, an answer without the message) is a
// plain error (→ unknown). A halt that lands
// after the claim stops it before the request (D-268). A stored message does not carry its random_id and a lost
// answer cannot be recovered, so reconcile looks the message up, never sending:
//   1. the capture stream: a message the connector already stored in that chat, the owner's (`out`), dated from just
//      before the attempt, with exactly this text (trimmed), in the same topic;
//   2. the provider: messages.getHistory of the chat back to the same date (up to 5 pages of 100), the same match;
//   3. a match another execution already recorded as its own is that send's; while an older send of this text to this
//      chat is unsettled, no verdict (it may own the match, D-272); one free match → sent; two → unknown
//      (a hand-typed twin costs a missed send, never a duplicate); none in a fully listed window → `not_sent` only once
//      the attempt is older than the settling window, else `unknown` (looked up again on the next sweep).
//
// The params carry the Writer draft the text comes from (`draft_id`, ACTIONS §9.3, D-334): proposed only by
// `message_send` (gate/drafts.ts); execute refuses, before any request, a text that does not hash to the draft's.
//
// The own-echo contract (ARCHITECTURE §7.7, D-262, D-264): recipients name the normalizer's conversation key
// `telegram:<peer>`; external_ref is its object key `telegram:<peer>:<message id>`; `params.text` is the text posted.
//
// No send cap and no recipient restriction (D-318): any chat or user the account can resolve. Telegram's own limits
// (FLOOD_WAIT, PEER_FLOOD) come back as a clean not_sent.

import { z } from 'zod';
import type { Db } from '../core/db.js';
import { TelegramSendError, type TelegramSendApi, type TgOwnMessage } from '../conn/telegram/api.js';
import { assertWriterDraft, extractMentions, extractUrls, HaltedNotSentError, NotSentError, type ActionSpec, type ReconcileVerdict } from './registry.js';

// ─────────────────────────────── params ───────────────────────────────

/** The connector's conversation key (conn/telegram/normalize.ts): `telegram:<marked peer id>`. */
export const TelegramConversationKey = z.string().regex(/^telegram:-?[1-9]\d{0,19}$/);
const MessageId = z.number().int().positive().max(2_147_483_647);
/** Telegram's limit is 4096 characters a message. */
const TelegramText = z.string().min(1).max(4096).refine((t) => t.trim().length > 0, 'blank');

export const TelegramMessageSendParams = z.strictObject({
  conversation: TelegramConversationKey,
  /** The forum topic to post in (its top message id, the `t<id>` of a thread key), or null. */
  topic_id: MessageId.nullable(),
  /** The message this one replies to (Telegram's reply quote), or null. */
  reply_to_msg_id: MessageId.nullable(),
  /** Plain text, posted verbatim. */
  text: TelegramText,
  /** The Writer draft the text comes from (message_send, D-334): execute refuses a text that is not the draft's. */
  draft_id: z.uuid(),
});
export type TelegramMessageSendParams = z.infer<typeof TelegramMessageSendParams>;

// ─────────────────────────────── helpers ───────────────────────────────

/** messages.sendMessage `random_id` from the idem key: bytes 0–7 as a signed 64-bit integer (8–15 if those are 0). */
export function telegramRandomId(idemKey: Buffer): bigint {
  if (idemKey.length < 16) throw new Error('idem key too short');
  const a = idemKey.readBigInt64LE(0);
  return a !== 0n ? a : idemKey.readBigInt64LE(8);
}

/** The connector's object key for a message (conn/telegram/normalize.ts): the own-echo external_ref. */
export function telegramObjectKey(peer: string, messageId: number): string {
  return `telegram:${peer}:${messageId}`;
}

export function peerOf(conversation: string): string {
  return conversation.slice('telegram:'.length);
}

/**
 * Where a reply to an event in this thread goes: a forum topic's thread key `<conversation>:t<top>` gives its topic;
 * the conversation key itself, no topic. Null when the thread key is not in this conversation.
 */
export function telegramTopicOf(conversationKey: string, threadKey: string): { topic_id: number | null } | null {
  if (threadKey === conversationKey) return { topic_id: null };
  const m = /^:t(\d+)$/.exec(threadKey.slice(conversationKey.length));
  if (!threadKey.startsWith(conversationKey) || !m) return null;
  const id = MessageId.safeParse(Number(m[1]));
  return id.success ? { topic_id: id.data } : null;
}

/** How long after an attempt started a message absent from the chat counts as not sent (the settling window). */
export const TELEGRAM_SETTLE_MS = 2 * 60_000;
/** How far before the attempt's start reconcile looks (clock skew between us and Telegram). */
const LOOKBACK_S = 10 * 60;
const DAY_MS = 24 * 3_600_000;
/** How long getting the shared client may take before the send fails as not sent (a connect never retried forever). */
const ACCOUNT_TIMEOUT_MS = 30_000;
/** How long reconcile's provider lookup may take (a throw is `unknown`): one reconcile never holds the sweep. */
const LOOKUP_TIMEOUT_MS = 90_000;

export interface TelegramExecutorConfig {
  /** The owner account's sending surface on the process's shared client (connects on first use; throws if it can't). */
  account(): Promise<TelegramSendApi>;
  /** Gives the shared client back (serve's teardown). */
  close?(): Promise<void>;
  /** How many pages of history (100 messages each) reconcile lists before giving up with `unknown`. */
  reconcilePages?: number;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  })]).finally(() => clearTimeout(timer));
}

const comparable = (text: string): string => text.trim();

/** Same chat, the owner's, this text, in this topic (no constraint without one: a reply lands in its target's topic). */
function matches(p: TelegramMessageSendParams, m: TgOwnMessage): boolean {
  return comparable(m.text) === comparable(p.text) && (p.topic_id === null || m.topicId === p.topic_id);
}

const Stored = z.looseObject({
  id: z.number().int(),
  date: z.number().int(),
  out: z.boolean().nullish(),
  message: z.string().nullish(),
  replyTo: z.looseObject({ forumTopic: z.boolean().nullish(), replyToMsgId: z.number().int().nullish(),
    replyToTopId: z.number().int().nullish() }).nullish(),
});

/** Step 1: the owner's messages in the chat the connector already stored (originals, not edits), from `since`. */
async function captured(sql: Db, peer: string, since: number): Promise<TgOwnMessage[]> {
  const rows = await sql<{ message: unknown }[]>`
    SELECT r.payload -> 'message' AS message FROM raw_inbound r JOIN sources s ON s.id = r.source_id
    WHERE s.connector = 'telegram_user' AND r.payload #>> '{message,_}' = 'Message'
      AND r.external_id = ${peer} || ':' || (r.payload #>> '{message,id}')
      AND r.payload #>> '{message,out}' = 'true'
      AND (r.payload #>> '{message,date}')::bigint >= ${since}`;
  return rows.flatMap((r) => {
    const m = Stored.safeParse(r.message);
    if (!m.success) return [];
    const top = m.data.replyTo?.forumTopic === true ? m.data.replyTo.replyToTopId ?? m.data.replyTo.replyToMsgId ?? null : null;
    return [{ id: m.data.id, date: m.data.date, text: m.data.message ?? '', topicId: top }];
  });
}

/**
 * Whether an older send of this text to this chat is still unsettled (executing or unknown, no external_ref): its
 * message, if posted, is its own to claim first (D-272). Ordered by (started_at, idem_key), so exactly one of two
 * twins goes first and the other waits for it.
 */
async function olderTwinUnsettled(sql: Db, p: TelegramMessageSendParams, idemKey: Buffer, start: Date): Promise<boolean> {
  const rows = await sql<{ text: string | null }[]>`
    SELECT a.params ->> 'text' AS text FROM executions e JOIN actions a ON a.id = e.action_id
    WHERE a.type = 'telegram.message.send' AND e.status IN ('executing', 'unknown') AND e.external_ref IS NULL
      AND a.params ->> 'conversation' = ${p.conversation} AND e.idem_key <> ${idemKey}
      AND (coalesce(e.started_at, e.queued_at), e.idem_key) < (${start}::timestamptz, ${idemKey}::bytea)`;
  return rows.some((r) => typeof r.text === 'string' && comparable(r.text) === comparable(p.text));
}

/** The matches no other execution recorded as its own. */
async function unclaimed(sql: Db, peer: string, ids: readonly number[]): Promise<number[]> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  const keys = unique.map((id) => telegramObjectKey(peer, id));
  const claimed = await sql<{ external_ref: string }[]>`SELECT external_ref FROM executions WHERE external_ref = ANY(${keys}::text[])`;
  const taken = new Set(claimed.map((c) => c.external_ref));
  return unique.filter((id) => !taken.has(telegramObjectKey(peer, id)));
}

async function reconcileSend(cfg: TelegramExecutorConfig | null, p: TelegramMessageSendParams,
  ctx: { sql: Db; idemKey: Buffer; startedAt: Date | null; now: Date }): Promise<ReconcileVerdict> {
  const peer = peerOf(p.conversation);
  // From before the attempt (clock skew), never later than the wall clock allows (a dev clock ahead of it).
  const startMs = ctx.startedAt?.getTime() ?? ctx.now.getTime() - DAY_MS;
  const since = Math.floor(Math.min(startMs, Date.now()) / 1000) - LOOKBACK_S;
  const verdict = async (found: TgOwnMessage[]): Promise<ReconcileVerdict | null> => {
    const free = await unclaimed(ctx.sql, peer, found.filter((m) => matches(p, m)).map((m) => m.id));
    // An older unsettled twin may own the match: wait for it rather than take its message (and leave it not_sent).
    if (free.length > 0 && await olderTwinUnsettled(ctx.sql, p, ctx.idemKey, new Date(startMs))) return { status: 'unknown' };
    if (free.length === 1) return { status: 'sent', externalRef: telegramObjectKey(peer, free[0]!) };
    if (free.length > 1) return { status: 'unknown' }; // twins can't be told apart: no verdict rather than another's ref
    return null;
  };
  const fromCapture = await verdict(await captured(ctx.sql, peer, since));
  if (fromCapture !== null) return fromCapture;
  if (!cfg) return { status: 'unknown' };
  const api = await withTimeout(cfg.account(), ACCOUNT_TIMEOUT_MS);
  const listed = await withTimeout(api.ownMessagesSince(peer, since, cfg.reconcilePages ?? 5), LOOKUP_TIMEOUT_MS); // throws → unknown
  const fromHistory = await verdict(listed.messages);
  if (fromHistory !== null) return fromHistory;
  if (!listed.complete) return { status: 'unknown' }; // the window is longer than we list: no verdict
  const settled = ctx.startedAt !== null && ctx.now.getTime() - ctx.startedAt.getTime() >= TELEGRAM_SETTLE_MS;
  return settled ? { status: 'not_sent' } : { status: 'unknown' };
}

function quoteBlock(text: string): string {
  return text
    .split(/\r\n|\r|\n/)
    .map((l) => `> ${l}`)
    .join('\n');
}

// ─────────────────────────────── the action ───────────────────────────────

/** Registered whether or not a session is configured: without one, a send fails cleanly (`telegram_not_configured`). */
export function telegramMessageSend(cfg: TelegramExecutorConfig | null): ActionSpec<TelegramMessageSendParams> {
  return {
    type: 'telegram.message.send',
    version: 1,
    schema: TelegramMessageSendParams,
    derive(p) {
      return { recipients: [p.conversation], urls: extractUrls(p.text), mentions: extractMentions(p.text) };
    },
    render(p) {
      const where = [p.topic_id === null ? null : `topic ${p.topic_id}`, p.reply_to_msg_id === null ? null : `replying to message ${p.reply_to_msg_id}`]
        .filter((x) => x !== null);
      return [`Send on Telegram to ${p.conversation}${where.length === 0 ? '' : ` (${where.join(', ')})`}:`, quoteBlock(p.text)];
    },
    // The chat, or its forum topic `<conversation>:t<id>` (normalize's thread key, D-327).
    threadKey(p) {
      return p.topic_id === null ? p.conversation : `${p.conversation}:t${p.topic_id}`;
    },
    // Synthetic content never reaches the owner's real account (test hygiene, like Slack's, D-267).
    unavailable(_p, _d, ctx) {
      return ctx.domain === 'synthetic' ? 'no_executor_for_domain' : null;
    },
    async execute(p, { sql, idemKey, halted }) {
      await assertWriterDraft(sql, p.draft_id, p.text); // the Writer's text, as it wrote it (D-334)
      if (!cfg) throw new NotSentError('telegram_not_configured');
      let api: TelegramSendApi;
      try {
        api = await withTimeout(cfg.account(), ACCOUNT_TIMEOUT_MS);
      } catch {
        throw new NotSentError('telegram_session_unavailable'); // nothing was sent: the request was never made
      }
      const peer = peerOf(p.conversation);
      let sent: { id: number; date: number };
      try {
        sent = await api.sendText(peer, p.text, { randomId: telegramRandomId(idemKey), replyTo: p.reply_to_msg_id, topicId: p.topic_id,
          beforeSend: async () => (await halted?.()) ?? false });
      } catch (err) {
        if (err instanceof TelegramSendError && err.notSent) {
          throw err.code === 'halted' ? new HaltedNotSentError() : new NotSentError(`telegram: ${err.code}`);
        }
        throw new Error('telegram: the send may have happened', { cause: err });
      }
      // Never the text: forget clears executions.result, and the message lives on at Telegram.
      return { externalRef: telegramObjectKey(peer, sent.id),
        result: { peer, message_id: sent.id, date: sent.date, topic_id: p.topic_id, reply_to_msg_id: p.reply_to_msg_id } };
    },
    async reconcile(p, ctx) {
      return reconcileSend(cfg, p, ctx);
    },
  };
}
