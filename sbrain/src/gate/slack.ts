// The Slack send executors (ROADMAP §16 step 2; plan commit 10, H1/H2; ACTIONS §9.3, §9.6; D-267):
// `slack.message.send`, `slack.message.reply` and `slack.reaction.add`, as the owner, with the user token.
//
// Idempotency. Slack has no documented idempotency key for chat.postMessage, so the idem key rides on the message
// itself: `client_msg_id` (a UUID made from the key) and a message `metadata` marker (`sbrain_action`, the key in hex)
// [UNVERIFIED: that a user-token post keeps both and returns them in history and events; owner live check]. The
// executor never retries a write, not even a 429: a provable rejection is NotSentError (→ failed); anything that may
// have posted is a plain error (→ unknown). A halt that lands after the claim stops it before the write (D-268).
// Reconcile then looks the message up, never posting:
//   1. the capture stream: an outbound event the connector already stored whose raw payload carries the marker;
//   2. the provider: conversations.history (top level) or .replies (a thread) from the attempt's start, with
//      metadata: the owner's message with the marker → sent; failing that, the owner's message with this text (links
//      unwrapped, `slackComparable`) and no marker of another send → sent, unless another execution already recorded
//      it as its own; two such twins → `unknown` (a hand-typed twin costs a missed send, never a duplicate; D-268);
//   3. absent from a fully listed window: `not_sent` only once the attempt is older than the settling window
//      (a post in flight when the process died may not be listed yet: recoverAtBoot reconciles at once); before
//      that, or when the window is too long to list, `unknown` (looked up again on the next sweep).
//
// The two message types carry the Writer draft their text comes from (`draft_id`, ACTIONS §9.3, D-334): they are
// proposed only by `message_send` (gate/drafts.ts), and execute refuses, before any call, a text whose unescaped form
// does not hash to the draft's `text_hash`.
//
// The own-echo contract (ARCHITECTURE §7.7, D-262, D-264, test/echo-contract.test.ts): recipients name the
// normalizer's conversation key `slack:<team>:<channel>`; external_ref is its object key
// `slack:<team>:<channel>:<ts>`; `params.text` is the text posted (Slack mrkdwn, verbatim).
//
// Params name the conversation by that key, so an action carries everything needed to send it and to recognise its
// echo. `slack.message.send` may also name people instead (`slack:<team>:<U…>[,<U…>…]`): the executor opens (or
// reuses) the DM or group DM with conversations.open, then posts there (D-318; im:write, mpim:write). One Slack user token per
// instance (credential `slack-user-token`); the workspace in the key must be the token's (a correctness check: the
// wrong token can't reach that conversation, so the send fails cleanly instead of going `unknown`).

import { z } from 'zod';
import type { Db } from '../core/db.js';
import { Ts } from '../conn/slack/raw.js';
import { SlackApiError, type SlackMetadata, type SlackSendApi } from '../conn/slack/web.js';
import { assertWriterDraft, extractMentions, extractUrls, HaltedNotSentError, NotSentError, type ActionSpec, type ReconcileVerdict } from './registry.js';

// ─────────────────────────────── params ───────────────────────────────

/** The connector's conversation key (conn/slack/normalize.ts): `slack:<team>:<channel>`, an existing conversation. */
export const SlackConversationKey = z.string().regex(/^slack:[TE][A-Z0-9]{2,20}:[CDG][A-Z0-9]{2,20}$/);
/**
 * Where `slack.message.send` may post: a conversation key, or the people of a DM / group DM to open (`slack:<team>:` then
 * one to eight user ids, comma-separated).
 */
export const SlackSendTarget = z.string().regex(/^slack:[TE][A-Z0-9]{2,20}:(?:[CDG][A-Z0-9]{2,20}|[UW][A-Z0-9]{2,20}(?:,[UW][A-Z0-9]{2,20}){0,7})$/);
/** Slack mrkdwn as posted (escape `&`, `<`, `>` in plain text: `slackEscape`), up to Slack's own limit (40 000, D-319). */
const SlackText = z.string().min(1).max(40_000).refine((t) => t.trim().length > 0, 'blank');
const Emoji = z.string().regex(/^[a-z0-9_+'-]{1,80}(::skin-tone-[2-6])?$/);

/** The Writer draft the text comes from (message_send, D-334): execute refuses a text that is not the draft's. */
const DraftId = z.uuid();

export const SlackMessageSendParams = z.strictObject({
  conversation: SlackSendTarget,
  text: SlackText,
  draft_id: DraftId,
});
export type SlackMessageSendParams = z.infer<typeof SlackMessageSendParams>;

export const SlackMessageReplyParams = z.strictObject({
  conversation: SlackConversationKey,
  /** The thread to reply in (its parent's ts); null replies at the top level (a DM whose ask was not threaded). */
  thread_ts: Ts.nullable(),
  text: SlackText,
  draft_id: DraftId,
});
export type SlackMessageReplyParams = z.infer<typeof SlackMessageReplyParams>;

export const SlackReactionAddParams = z.strictObject({
  conversation: SlackConversationKey,
  message_ts: Ts,
  emoji: Emoji,
});
export type SlackReactionAddParams = z.infer<typeof SlackReactionAddParams>;

// ─────────────────────────────── helpers ───────────────────────────────

/** Plain text → Slack mrkdwn that shows it as written: Slack reads `&`, `<` and `>` as markup. */
export function slackEscape(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** The inverse of slackEscape: what the reader sees (the owner's done notification). */
export function slackUnescape(text: string): string {
  return text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
}

export function parseConversationKey(key: string): { team: string; channel: string } {
  const [, team = '', channel = ''] = key.split(':');
  return { team, channel };
}

/** The user ids a send target names (a DM or group DM to open), or null for a conversation key. */
export function targetUsers(key: string): string[] | null {
  const { channel } = parseConversationKey(key);
  return /^[UW]/.test(channel) ? channel.split(',') : null;
}

/**
 * Where a reply to the message whose event has this thread key goes (plan H2): in the thread of the ask for a channel
 * message or a threaded DM message (`<conversation>:<thread ts>`), at the top level for an unthreaded DM (the thread
 * key is the conversation key itself). Null when the thread key is not in this conversation.
 */
export function slackReplyTarget(conversationKey: string, threadKey: string): { thread_ts: string | null } | null {
  if (threadKey === conversationKey) return { thread_ts: null };
  const prefix = `${conversationKey}:`;
  if (!threadKey.startsWith(prefix)) return null;
  const ts = threadKey.slice(prefix.length);
  return Ts.safeParse(ts).success ? { thread_ts: ts } : null;
}

/** client_msg_id from the idem key: bytes 0–15 as an RFC 4122 version-4 UUID, so the same key always gives it. */
export function clientMsgId(idemKey: Buffer): string {
  const b = Buffer.from(idemKey.subarray(0, 16));
  if (b.length !== 16) throw new Error('idem key too short');
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export const SLACK_METADATA_EVENT = 'sbrain_action';

export function slackMetadata(idemKey: Buffer): SlackMetadata {
  return { event_type: SLACK_METADATA_EVENT, event_payload: { idem: idemKey.toString('hex') } };
}

/**
 * Text as compared to find an unmarked twin: trimmed, with Slack's link markup unwrapped (`<https://x>` and
 * `<https://x|label>` → `https://x`), since Slack wraps the bare URLs of a post when it stores it [UNVERIFIED for
 * user-token posts]. Both sides go through it. orch/stages.ts's own-echo text match does the same in SQL (D-268).
 */
export function slackComparable(text: string): string {
  return text.replace(SLACK_LINK, '$1').trim();
}
/** A Slack link: `<scheme:…>` or `<scheme:…|label>` (user and channel mentions start with `@`, `#` or `!`). */
const SLACK_LINK = /<((?:https?|mailto):[^|>\s]+)(?:\|[^>]*)?>/g;
/** SLACK_LINK for PostgreSQL's regexp_replace (ARE syntax). */
export const SLACK_LINK_SQL = '<((?:https?|mailto):[^|>[:space:]]+)(?:\\|[^>]*)?>';

/** The connector's object key for a message (conn/slack/normalize.ts): the own-echo external_ref. */
export function slackObjectKey(team: string, channel: string, ts: string): string {
  return `slack:${team}:${channel}:${ts}`;
}

/** How long after an attempt started a message absent from history counts as not sent (the settling window). */
export const SLACK_SETTLE_MS = 2 * 60_000;
/** How far before the attempt's start reconcile lists (clock skew between us and Slack). */
const LOOKBACK_MS = 10 * 60_000;
const H = 3_600_000;

export interface SlackExecutorConfig {
  client: SlackSendApi;
  /** How many pages of history (200 messages each) reconcile lists before giving up with `unknown`. */
  reconcilePages?: number;
}

/** The token's workspace and owner, from auth.test, asked once per process (a failure is asked again next time). */
function ownerOf(cfg: SlackExecutorConfig): () => Promise<{ teamId: string; userId: string }> {
  let cached: Promise<{ teamId: string; userId: string }> | null = null;
  return () => {
    cached ??= cfg.client.authTest().then((a) => ({ teamId: a.teamId, userId: a.userId }), (err: unknown) => {
      cached = null;
      throw err;
    });
    return cached;
  };
}

/** A Slack ts for a time (seconds and microseconds). */
function tsOf(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${s}.${String((ms % 1000) * 1000).padStart(6, '0')}`;
}

const Listed = z.looseObject({
  ts: z.string(),
  user: z.string().optional(),
  text: z.string().optional(),
  client_msg_id: z.string().optional(),
  metadata: z.looseObject({ event_type: z.string().optional(), event_payload: z.unknown().optional() }).optional(),
});

/** The sbrain marker a listed message carries: its idem hex or client_msg_id, or null when it has none of ours. */
function markers(m: z.infer<typeof Listed>): { idem: string | null; clientMsgId: string | null } {
  const payload = m.metadata?.event_type === SLACK_METADATA_EVENT ? m.metadata.event_payload : undefined;
  const idem = payload !== null && typeof payload === 'object' && typeof (payload as { idem?: unknown }).idem === 'string'
    ? (payload as { idem: string }).idem : null;
  return { idem, clientMsgId: m.client_msg_id ?? null };
}

/** Step 1: a stored outbound event whose raw payload carries this send's marker (the capture stream). */
async function captured(sql: Db, conversation: string, idemHex: string, msgId: string): Promise<string | null> {
  const [hit] = await sql<{ object_key: string }[]>`
    SELECT e.object_key FROM events e JOIN raw_inbound r ON r.id = e.raw_id JOIN sources s ON s.id = e.source_id
    WHERE s.connector = 'slack' AND e.direction = 'out' AND starts_with(e.object_key, ${`${conversation}:`})
      AND (r.payload #>> '{message,metadata,event_payload,idem}' = ${idemHex}
           OR r.payload #>> '{message,client_msg_id}' = ${msgId})
    ORDER BY e.occurred_at LIMIT 1`;
  return hit?.object_key ?? null;
}

interface MessageLookup {
  conversation: string;
  threadTs: string | null;
  text: string;
}

async function reconcileMessage(cfg: SlackExecutorConfig, owner: () => Promise<{ teamId: string; userId: string }>,
  p: MessageLookup, ctx: { sql: Db; idemKey: Buffer; startedAt: Date | null; now: Date }): Promise<ReconcileVerdict> {
  const { team } = parseConversationKey(p.conversation);
  const users = targetUsers(p.conversation);
  const idemHex = ctx.idemKey.toString('hex');
  const msgId = clientMsgId(ctx.idemKey);
  // The capture stream first (no Slack call); a send to people looks in the whole workspace (the marker is unique).
  const seen = await captured(ctx.sql, users === null ? p.conversation : `slack:${team}`, idemHex, msgId);
  if (seen !== null) return { status: 'sent', externalRef: seen };

  const me = await owner();
  if (me.teamId !== team) return { status: 'unknown' }; // another workspace's token now: nothing to learn here
  // A DM named by its people: the channel conversations.open gives (the same one the send posted in; it posts nothing).
  const channel = users === null ? parseConversationKey(p.conversation).channel : await cfg.client.openConversation(users);

  // From before the attempt (clock skew), and never later than the wall clock allows (a dev clock ahead of it).
  const startMs = ctx.startedAt?.getTime() ?? ctx.now.getTime() - 24 * H;
  const oldest = tsOf(Math.min(startMs, Date.now()) - LOOKBACK_MS);
  const text = slackComparable(p.text);
  const twins: string[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < (cfg.reconcilePages ?? 5); page++) {
    const r: { messages: unknown[]; next: string | null } = p.threadTs === null
      ? await cfg.client.historyFrom(channel, oldest, cursor)
      : await cfg.client.repliesFrom(channel, p.threadTs, oldest, cursor);
    for (const raw of r.messages) {
      const m = Listed.safeParse(raw);
      if (!m.success || m.data.user !== me.userId) continue;
      const mk = markers(m.data);
      if (mk.idem === idemHex || mk.clientMsgId === msgId) return { status: 'sent', externalRef: slackObjectKey(team, channel, m.data.ts) };
      // A message carrying another send's marker is that send's, never ours; a client_msg_id alone is any Slack client's.
      if (mk.idem === null && slackComparable(m.data.text ?? '') === text) twins.push(m.data.ts);
    }
    cursor = r.next;
    if (cursor === null) {
      // A twin another execution already recorded as its own is that send's (Slack kept no markers for either);
      // two twins left can't be told apart: no verdict rather than another send's ref (D-268).
      const keys = twins.map((ts) => slackObjectKey(team, channel, ts));
      const claimed = keys.length === 0 ? [] : await ctx.sql<{ external_ref: string }[]>`
        SELECT external_ref FROM executions WHERE external_ref = ANY(${keys}::text[])`;
      const free = keys.filter((k) => !claimed.some((c) => c.external_ref === k));
      if (free.length === 1) return { status: 'sent', externalRef: free[0]! };
      if (free.length > 1) return { status: 'unknown' };
      const settled = ctx.startedAt !== null && ctx.now.getTime() - ctx.startedAt.getTime() >= SLACK_SETTLE_MS;
      return settled ? { status: 'not_sent' } : { status: 'unknown' };
    }
  }
  return { status: 'unknown' }; // the window is longer than we list: no verdict
}

/** Fails cleanly (nothing was sent) unless the token is configured and belongs to the conversation's workspace. */
async function checkWorkspace(cfg: SlackExecutorConfig | null, owner: (() => Promise<{ teamId: string; userId: string }>) | null,
  conversation: string): Promise<{ team: string; channel: string; cfg: SlackExecutorConfig }> {
  if (!cfg || !owner) throw new NotSentError('slack_not_configured');
  const { team, channel } = parseConversationKey(conversation);
  let me: { teamId: string };
  try {
    me = await owner();
  } catch {
    throw new NotSentError('slack_auth_failed'); // nothing was posted: the send was never attempted
  }
  if (me.teamId !== team) throw new NotSentError('slack_wrong_workspace');
  const users = targetUsers(conversation);
  if (users === null) return { team, channel, cfg };
  try {
    return { team, channel: await cfg.client.openConversation(users), cfg };
  } catch (err) {
    // conversations.open posts nothing: whatever happened, no message went out.
    throw new NotSentError(`slack: conversations.open ${err instanceof SlackApiError ? err.error : 'failed'}`);
  }
}

/** A Slack write's failure: provably not sent → NotSentError (failed); maybe sent → a plain error (unknown). */
function classify(err: unknown): Error {
  if (err instanceof SlackApiError && err.notSent) return new NotSentError(`slack: ${err.error}`);
  return new Error('slack: the write may have happened', { cause: err });
}

function quoteBlock(text: string): string {
  return text
    .split(/\r\n|\r|\n/)
    .map((l) => `> ${l}`)
    .join('\n');
}

// ─────────────────────────────── actions ───────────────────────────────

type Owner = () => Promise<{ teamId: string; userId: string }>;

/** Synthetic content never reaches a real Slack (test hygiene, like github's synthetic repo binding, D-124). */
function unavailable(_p: unknown, _d: unknown, ctx: { domain: string }): string | null {
  return ctx.domain === 'synthetic' ? 'no_executor_for_domain' : null;
}

function messageSpec<P extends SlackMessageSendParams | SlackMessageReplyParams>(type: string, schema: z.ZodType<P>,
  threadOf: (p: P) => string | null, head: (p: P) => string, cfg: SlackExecutorConfig | null, owner: Owner | null): ActionSpec<P> {
  return {
    type,
    version: 1,
    schema,
    derive(p) {
      return { recipients: [p.conversation], urls: extractUrls(p.text), mentions: extractMentions(p.text) };
    },
    render(p) {
      return [head(p), quoteBlock(p.text)];
    },
    // The ask's thread: `<conversation>:<thread ts>`, or the conversation itself at the top level (a DM, D-327).
    threadKey(p) {
      const ts = threadOf(p);
      return ts === null ? p.conversation : `${p.conversation}:${ts}`;
    },
    unavailable,
    async execute(p, { sql, idemKey, halted }) {
      await assertWriterDraft(sql, p.draft_id, slackUnescape(p.text)); // the Writer's text, as it wrote it (D-334)
      const w = await checkWorkspace(cfg, owner, p.conversation);
      if (await halted?.()) throw new HaltedNotSentError(); // a halt that landed during auth.test (D-268)
      let posted: { channel: string; ts: string };
      try {
        posted = await w.cfg.client.postMessage({ channel: w.channel, text: p.text, threadTs: threadOf(p),
          clientMsgId: clientMsgId(idemKey), metadata: slackMetadata(idemKey) });
      } catch (err) {
        throw classify(err);
      }
      // Never the text: forget clears executions.result, and the message lives on at Slack.
      return { externalRef: slackObjectKey(w.team, posted.channel, posted.ts),
        result: { channel: posted.channel, ts: posted.ts, thread_ts: threadOf(p) } };
    },
    async reconcile(p, ctx) {
      if (!cfg || !owner) return { status: 'unknown' };
      return reconcileMessage(cfg, owner, { conversation: p.conversation, threadTs: threadOf(p), text: p.text }, ctx);
    },
  };
}

export function slackMessageSend(cfg: SlackExecutorConfig | null, owner: Owner | null): ActionSpec<SlackMessageSendParams> {
  return messageSpec('slack.message.send', SlackMessageSendParams, () => null, (p) => `Send in Slack ${p.conversation}:`, cfg, owner);
}

export function slackMessageReply(cfg: SlackExecutorConfig | null, owner: Owner | null): ActionSpec<SlackMessageReplyParams> {
  return messageSpec('slack.message.reply', SlackMessageReplyParams, (p) => p.thread_ts,
    (p) => `Reply in Slack ${p.conversation}${p.thread_ts === null ? '' : ' (in thread)'}:`, cfg, owner);
}

export function slackReactionAdd(cfg: SlackExecutorConfig | null, owner: Owner | null): ActionSpec<SlackReactionAddParams> {
  const ref = (team: string, channel: string, p: SlackReactionAddParams): string =>
    `${slackObjectKey(team, channel, p.message_ts)}:reaction:${p.emoji}`;
  return {
    type: 'slack.reaction.add',
    version: 1,
    schema: SlackReactionAddParams,
    derive(p) {
      return { recipients: [p.conversation], urls: [], mentions: [] };
    },
    render(p) {
      return [`React :${p.emoji}: in Slack ${p.conversation} to message ${p.message_ts}`];
    },
    unavailable,
    async execute(p, { halted }) {
      const w = await checkWorkspace(cfg, owner, p.conversation);
      if (await halted?.()) throw new HaltedNotSentError();
      try {
        await w.cfg.client.addReaction(w.channel, p.message_ts, p.emoji);
      } catch (err) {
        throw classify(err);
      }
      return { externalRef: ref(w.team, w.channel, p), result: { channel: w.channel, ts: p.message_ts, emoji: p.emoji } };
    },
    async reconcile(p, { startedAt, now }) {
      if (!cfg || !owner) return { status: 'unknown' };
      const { team, channel } = parseConversationKey(p.conversation);
      const me = await owner();
      if (me.teamId !== team) return { status: 'unknown' };
      const reactions = await cfg.client.reactions(channel, p.message_ts); // throws (→ unknown) if unreadable
      if (reactions.some((r) => r.name === p.emoji && r.users.includes(me.userId))) {
        return { status: 'sent', externalRef: ref(team, channel, p) };
      }
      const settled = startedAt !== null && now.getTime() - startedAt.getTime() >= SLACK_SETTLE_MS;
      return settled ? { status: 'not_sent' } : { status: 'unknown' };
    },
  };
}

/** The three Slack action specs, sharing one auth.test cache. Registered whether or not a token is configured. */
export function slackActions(cfg: SlackExecutorConfig | null): [ActionSpec<SlackMessageSendParams>,
  ActionSpec<SlackMessageReplyParams>, ActionSpec<SlackReactionAddParams>] {
  const owner = cfg ? ownerOf(cfg) : null;
  return [slackMessageSend(cfg, owner), slackMessageReply(cfg, owner), slackReactionAdd(cfg, owner)];
}
