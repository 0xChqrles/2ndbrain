// Writer drafts (ORGANIZATION §4.2 "Writer"; ACTIONS §9.3; plan step 4b W1–W3; D-333): the `message_draft` MCP tool.
// An agent never writes a message to a person itself: it gives the Writer a brief (what to say) and gets the text back
// as a stored draft. The gate owns `message_drafts`; the Writer runs in orch (the `AgentTools.draftMessage` hook), so
// the gate calls no model.
//
//   slot      (agent, activation, conversation, reply_to, idem): a call without `redo_of` returns the slot's latest
//             stored draft when there is one, whatever the brief says, so a crashed activation's re-run never makes a
//             second draft. `redo_of` + `feedback` makes the next version of the redone draft's slot (once: the same
//             redo again returns it).
//   id        derived from the slot and the version, so the Writer's run (trigger `draft`, ref the id) is the same
//             activation across a crash: runStep reuses an `ok` output, and the Writer is not called twice.
//   target    the conversation key and thread: the replied-to event's (its normalize stage), else the conversation
//             given, at its top level.
//
// `message_send` (ACTIONS §9.3, §9.5; plan W4–W6; D-334) sends a stored draft: one action of the conversation's type
// (`slack.message.reply` / `.send`, `telegram.message.send`, `chat.send` for the sim) with the draft's text and id, idem
// `send:<slot>` (one send per slot and activation). Where it goes is computed here from the message replied to, never
// given by the agent. It holds the thread's lock (the one a new inbound message takes to stop stale sends) across its
// check and the proposal: an inbound message on the thread after the draft's `seen_at` refuses it (`newer_inbound`,
// with the new event ids) and the agent asks for a redo. The executors check the text against the draft's hash
// (registry.ts assertWriterDraft), and `action_submit` refuses these four types. In review mode (D-353; gate/review.ts)
// message_send queues nothing: the draft becomes a card the owner sends, edits, redoes or drops, and a slot with a card is
// decided on its card only, whatever the mode is later.

import { z } from 'zod';
import type { Db, Sql } from '../core/db.js';
import { crashPoint } from '../core/crash.js';
import { canonicalJson, sha256, type JsonObject } from '../core/hash.js';
import { activationOf, effectKey } from './activation.js';
import { isHalted, lockHaltFlag, lockThread, proposeTx, type GateDeps } from './gateway.js';
import { getSendMode } from './settings.js';
import { slackEscape, slackReplyTarget } from './slack.js';
import { telegramTopicOf } from './telegram.js';
import { replyAddressing } from '../conn/google/gmail.js';
import { newEmailKey, parseNewEmailKey } from './gmail.js';

export const MessageDraftArgs = z.strictObject({
  /** What the message must say: the facts, the answer, the commitments, in plain words. The Writer decides how. */
  brief: z.string().min(1).optional(),
  /** The event id of the message being answered (a reply goes where that message is). */
  reply_to: z.uuid().optional(),
  /**
   * A conversation key (`slack:<team>:<channel>`, `telegram:<peer>`, `sim:<channel>`) for a new message, or
   * `slack:<team>:<user id>[,<user id>…]` to open (or reuse) a DM or group DM with those people; implied by reply_to.
   */
  conversation: z.string().min(1).optional(),
  /** A draft to write again, with `feedback` saying what to change. */
  redo_of: z.uuid().optional(),
  feedback: z.string().min(1).optional(),
  /**
   * A new email's subject (D-367): required with an email conversation `gmail:<label>:to:<address>[,…][:cc:<address>[,…]]`,
   * refused anywhere else. A reply's subject is the email's own ("Re: …").
   */
  subject: z.string().min(1).max(998).optional(),
  /** The caller's own key, for two different messages to the same place in one turn. */
  idem: z.string().min(1).max(200).optional(),
});
export type MessageDraftArgs = z.infer<typeof MessageDraftArgs>;

/** What orch's Writer hook is given (it builds the Writer's input and runs the step). */
export interface WriterCall {
  draftId: string;
  sessionId: string;
  agentId: string;
  domain: string;
  brief: string;
  conversation: string;
  threadKey: string;
  replyTo: string | null;
  previous: { text: string; feedback: string } | null;
}

export type WriterHook = (c: WriterCall) => Promise<{ ok: true; text: string; runId: string | null } | { ok: false; error: string }>;

export interface DraftView {
  draft_id: string;
  version: number;
  text: string;
  conversation: string;
  reply_to: string | null;
  deduped: boolean;
}

interface DraftRow {
  id: string;
  agent_id: string;
  activation: string;
  slot: string;
  version: number;
  conversation: string;
  thread_key: string;
  reply_to: string | null;
  brief: string;
  text: string;
  subject: string | null;
}

const view = (d: DraftRow, deduped: boolean): DraftView =>
  ({ draft_id: d.id, version: d.version, text: d.text, conversation: d.conversation, reply_to: d.reply_to, deduped });

/** A UUID from a hash (its first 16 bytes, RFC 4122 version 8 bits): the same slot and version give the same id. */
export function uuidOf(h: Buffer): string {
  const b = Buffer.from(h.subarray(0, 16));
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x80;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const x = b.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

export function draftIdOf(agentId: string, activation: string, slot: string, version: number): string {
  return uuidOf(sha256(canonicalJson({ agent: agentId, activation, slot, version })));
}

const COLS = 'id::text, agent_id, activation, slot, version, conversation, thread_key, reply_to::text, brief, text, subject';

/** The `message_draft` tool (see the header). Halt is checked by the caller (the MCP endpoint). */
export async function draftMessage(sql: Sql, writer: WriterHook | undefined,
  session: { id: string; agentId: string; domain: string; activation?: string | null }, args: MessageDraftArgs)
  : Promise<({ ok: true } & DraftView) | { ok: false; error: string }> {
  let slotOf: { activation: string; slot: string; conversation: string; threadKey: string; replyTo: string | null;
    subject: string | null };
  let version: number;
  let brief: string;
  let previous: WriterCall['previous'] = null;
  let feedback: string | null = null;
  if (args.redo_of !== undefined) {
    const [base] = await sql.unsafe<DraftRow[]>(`SELECT ${COLS} FROM message_drafts WHERE id = $1`, [args.redo_of]);
    if (!base) return { ok: false, error: 'unknown_draft' };
    if (args.feedback === undefined) return { ok: false, error: 'feedback_required' };
    const [done] = await sql.unsafe<DraftRow[]>(`SELECT ${COLS} FROM message_drafts
      WHERE agent_id = $1 AND activation = $2 AND slot = $3 AND version = $4`, [base.agent_id, base.activation, base.slot, base.version + 1]);
    if (done) return { ok: true, ...view(done, true) };
    slotOf = { activation: base.activation, slot: base.slot, conversation: base.conversation, threadKey: base.thread_key,
      replyTo: base.reply_to, subject: base.subject };
    version = base.version + 1;
    brief = args.brief ?? base.brief;
    feedback = args.feedback;
    previous = { text: base.text, feedback };
  } else {
    if (args.brief === undefined) return { ok: false, error: 'brief_required' };
    brief = args.brief;
    let conversation: string;
    let threadKey: string;
    if (args.reply_to !== undefined) {
      const [e] = await sql<{ thread_key: string | null; conversation: string | null }[]>`
        SELECT e.thread_key, ns.result->'conversation'->>'key' AS conversation
        FROM events e LEFT JOIN event_stages ns ON ns.event_id = e.id AND ns.stage = 'normalize'
        WHERE e.id = ${args.reply_to} AND e.erased_at IS NULL`;
      if (!e) return { ok: false, error: 'unknown_event' };
      if (e.conversation === null || e.thread_key === null) return { ok: false, error: 'no_reply_target' };
      if (args.conversation !== undefined && args.conversation !== e.conversation) return { ok: false, error: 'conversation_mismatch' };
      conversation = e.conversation;
      threadKey = e.thread_key;
    } else if (args.conversation !== undefined) {
      const email = parseNewEmailKey(args.conversation);
      conversation = email === null ? args.conversation : newEmailKey(email.account, email.to, email.cc); // lowercased
      threadKey = args.conversation; // a new message, at the conversation's top level
    } else {
      return { ok: false, error: 'reply_to_or_conversation_required' };
    }
    const replyTo = args.reply_to ?? null;
    // A new email needs its subject; nothing else takes one (D-367).
    const newEmail = replyTo === null && parseNewEmailKey(conversation) !== null;
    if (newEmail && args.subject === undefined) return { ok: false, error: 'subject_required' };
    if (!newEmail && args.subject !== undefined) return { ok: false, error: 'subject_not_allowed' };
    const activation = await activationOf(sql, session.id, session.activation ?? null);
    const slot = `s:${sha256(canonicalJson({ conversation, reply_to: replyTo, idem: args.idem ?? null })).toString('hex')}`;
    const [latest] = await sql.unsafe<DraftRow[]>(`SELECT ${COLS} FROM message_drafts
      WHERE agent_id = $1 AND activation = $2 AND slot = $3 ORDER BY version DESC LIMIT 1`, [session.agentId, activation, slot]);
    if (latest) return { ok: true, ...view(latest, true) };
    slotOf = { activation, slot, conversation, threadKey, replyTo, subject: args.subject ?? null };
    version = 1;
  }
  if (!writer) return { ok: false, error: 'unavailable' };
  const draftId = draftIdOf(session.agentId, slotOf.activation, slotOf.slot, version);
  // What the draft was written against: the thread's newest inbound message now (the send path compares, plan W6).
  const [seen] = await sql<{ at: Date | null }[]>`
    SELECT max(occurred_at) AS at FROM events WHERE thread_key = ${slotOf.threadKey} AND direction = 'in' AND erased_at IS NULL`;
  const w = await writer({ draftId, sessionId: session.id, agentId: session.agentId, domain: session.domain, brief,
    conversation: slotOf.conversation, threadKey: slotOf.threadKey, replyTo: slotOf.replyTo, previous });
  if (!w.ok) return w;
  await sql`
    INSERT INTO message_drafts (id, session_id, agent_id, activation, slot, version, conversation, thread_key, reply_to, brief,
                                feedback, text, text_hash, seen_at, run_id, subject)
    VALUES (${draftId}, ${session.id}, ${session.agentId}, ${slotOf.activation}, ${slotOf.slot}, ${version}, ${slotOf.conversation},
            ${slotOf.threadKey}, ${slotOf.replyTo}, ${brief}, ${feedback}, ${w.text}, ${sha256(w.text)}, ${seen?.at ?? null}, ${w.runId},
            ${slotOf.subject})
    ON CONFLICT DO NOTHING`;
  // restart: the draft is stored; the re-run's same call finds it in its slot and the Writer is not called again
  crashPoint('gate.draft.after_store');
  const [row] = await sql.unsafe<DraftRow[]>(`SELECT ${COLS} FROM message_drafts WHERE id = $1`, [draftId]);
  if (!row) throw new Error('draft insert failed');
  return { ok: true, ...view(row, row.text !== w.text) };
}

// ─────────────────────────────── message_send ───────────────────────────────

export const MessageSendArgs = z.strictObject({
  /** The draft to send, as message_draft returned it. */
  draft_id: z.uuid(),
  /** One line each for the record. */
  what: z.string().min(1).optional(),
  why: z.string().min(1).optional(),
});
export type MessageSendArgs = z.infer<typeof MessageSendArgs>;

/** Where a reply to an event goes, without its text: the action type and the params code derives (null: nowhere). */
export async function replyTarget(sql: Db, eventId: string): Promise<{ type: string; params: JsonObject } | null> {
  const [e] = await sql<{ connector: string; object_key: string; thread_key: string | null; conversation: string | null;
    ctype: string | null; title: string | null; payload: unknown }[]>`
    SELECT s.connector, e.object_key, e.thread_key, ns.result->'conversation'->>'key' AS conversation,
           ns.result->'conversation'->>'type' AS ctype, ns.result->'conversation'->>'title' AS title,
           CASE WHEN s.connector = 'gmail' THEN r.payload END AS payload
    FROM events e JOIN sources s ON s.id = e.source_id
      LEFT JOIN event_stages ns ON ns.event_id = e.id AND ns.stage = 'normalize'
      LEFT JOIN raw_inbound r ON r.id = e.raw_id
    WHERE e.id = ${eventId}`;
  if (!e || e.thread_key === null || e.conversation === null) return null;
  const conversation = e.conversation;
  if (e.connector === 'slack') {
    const t = slackReplyTarget(conversation, e.thread_key);
    return t === null ? null : { type: 'slack.message.reply', params: { conversation, thread_ts: t.thread_ts } };
  }
  if (e.connector === 'telegram_user') {
    const t = telegramTopicOf(conversation, e.thread_key);
    if (t === null) return null;
    // In a group the reply quotes the ask; a private chat gets a plain message, as a person would answer (D-271).
    const ask = e.object_key.startsWith(`${conversation}:`) ? Number(e.object_key.slice(conversation.length + 1)) : NaN;
    const quote = e.ctype !== 'user' && Number.isSafeInteger(ask) && ask > 0 ? ask : null;
    return { type: 'telegram.message.send', params: { conversation, topic_id: t.topic_id, reply_to_msg_id: quote } };
  }
  if (e.connector === 'sim') return { type: 'chat.send', params: { channel: e.title ?? '', thread_key: e.thread_key } };
  if (e.connector === 'gmail' && e.payload !== null) {
    // Reply all, the owner left out, in the email's thread (D-367).
    const a = replyAddressing(e.payload);
    return a.to.length === 0 ? null : { type: 'gmail.message.reply', params: a as unknown as JsonObject };
  }
  return null;
}

/** Where a draft goes: the place of the message it answers, else its conversation's top level. */
export async function sendTarget(sql: Db, d: { reply_to: string | null; conversation: string; subject?: string | null })
  : Promise<{ type: string; params: JsonObject } | null> {
  return d.reply_to !== null ? replyTarget(sql, d.reply_to) : newMessageTarget(d.conversation, d.subject ?? null);
}

/** Where a new message (no reply_to) goes: the conversation's top level; a new email to its people (D-367). */
function newMessageTarget(conversation: string, subject: string | null): { type: string; params: JsonObject } | null {
  const email = parseNewEmailKey(conversation);
  if (email !== null) {
    return subject === null ? null : { type: 'gmail.message.send', params: { account: email.account, to: email.to, cc: email.cc, subject } };
  }
  if (conversation.startsWith('slack:')) return { type: 'slack.message.send', params: { conversation } };
  if (conversation.startsWith('telegram:')) {
    return { type: 'telegram.message.send', params: { conversation, topic_id: null, reply_to_msg_id: null } };
  }
  if (conversation.startsWith('sim:')) return { type: 'chat.send', params: { channel: conversation.slice(4), thread_key: null } };
  return null;
}

interface SendRow extends DraftRow {
  seen_at: Date | null;
}

export type SendResult =
  | { ok: true; proposal_id: string; action_id: string | null; type: string; status: string; deduped: boolean }
  | ReviewedSend
  | { ok: false; error: string; events?: string[] };

/**
 * Review mode (D-353): the draft is on a card for the owner instead of in the outbox. `status`: `awaiting_owner` (the
 * card waits), `sent_by_owner` (the owner sent it, as written or in their own words) or `dropped_by_owner`.
 */
export interface ReviewedSend {
  ok: true;
  status: 'awaiting_owner' | 'sent_by_owner' | 'dropped_by_owner';
  draft_id: string;
  message: string;
  deduped: boolean;
}

const REVIEW_MESSAGE: Readonly<Record<ReviewedSend['status'], string>> = {
  awaiting_owner: 'Send mode is review: this draft is on a card for the owner, who sends it, edits it, asks the Writer '
    + 'for another version or drops it. Nothing was sent yet and there is nothing more to do here.',
  sent_by_owner: 'The owner already sent this message from its review card.',
  dropped_by_owner: 'The owner dropped this draft on its review card: nothing was sent.',
};

function reviewed(draftId: string, review: string, deduped: boolean): ReviewedSend {
  const status = review === 'sent' || review === 'edited' ? 'sent_by_owner' : review === 'dropped' ? 'dropped_by_owner'
    : 'awaiting_owner';
  return { ok: true, status, draft_id: draftId, message: REVIEW_MESSAGE[status], deduped };
}

/** The `message_send` tool (see the header). Halt is checked by the caller (the MCP endpoint) and again by propose. */
export async function sendDraft(sql: Sql, deps: GateDeps, session: { id: string; agentId: string }, args: MessageSendArgs)
  : Promise<SendResult> {
  const [d] = await sql.unsafe<SendRow[]>(`SELECT ${COLS}, seen_at FROM message_drafts WHERE id = $1`, [args.draft_id]);
  if (!d) return { ok: false, error: 'unknown_draft' };
  const target = await sendTarget(sql, d);
  if (target === null) return { ok: false, error: 'no_reply_target' };
  // The Writer's text as posted: Slack mrkdwn shows `&`, `<` and `>` only escaped (the executor unescapes to check it).
  const text = target.type.startsWith('slack.') ? slackEscape(d.text) : d.text;
  const idem = effectKey(d.agent_id, d.activation, 'message_send', d.slot);
  const r = await sql.begin(async (tx): Promise<SendResult> => {
    await lockHaltFlag(tx); // lock order: halt flag → thread → proposal
    await lockThread(tx, d.thread_key);
    // This draft already went to the outbox (a crashed activation's re-run): its proposal, whatever came since.
    const [done] = await tx<{ id: string; status: string; action_id: string; type: string }[]>`
      SELECT p.id::text, p.status, a.id::text AS action_id, a.type FROM proposals p JOIN actions a ON a.proposal_id = p.id
      WHERE a.params ? 'draft_id' AND a.params->>'draft_id' = ${d.id} AND p.dedup_key = ${sha256(`submit|${session.agentId}|${idem}`)}
      ORDER BY p.created_at DESC LIMIT 1`;
    if (done) return { ok: true, proposal_id: done.id, action_id: done.action_id, type: done.type, status: done.status, deduped: true };
    // A slot with a review card is decided on its card only (D-353), whatever the send mode is now.
    const [card] = await tx<{ id: string; review: string }[]>`
      SELECT id::text, review FROM message_drafts
      WHERE agent_id = ${d.agent_id} AND activation = ${d.activation} AND slot = ${d.slot} AND review IS NOT NULL
      ORDER BY version DESC LIMIT 1`;
    if (card) return reviewed(card.id, card.review, true);
    const newer = await tx<{ id: string }[]>`
      SELECT id::text FROM events
      WHERE thread_key = ${d.thread_key} AND direction = 'in' AND erased_at IS NULL
        AND (${d.seen_at}::timestamptz IS NULL OR occurred_at > ${d.seen_at}::timestamptz)
      ORDER BY occurred_at, id`;
    if (newer.length > 0) return { ok: false, error: 'newer_inbound', events: newer.map((e) => e.id) };
    // Review mode (D-353): the draft becomes a card (orch's outbox tick posts it); the owner's Send queues it.
    if (await getSendMode(tx) === 'review') {
      if (await isHalted(tx, deps)) return { ok: false, error: 'halted' };
      await tx`UPDATE message_drafts SET review = 'waiting' WHERE id = ${d.id} AND review IS NULL`;
      return reviewed(d.id, 'waiting', false);
    }
    const p = await proposeTx(tx, deps, { sessionId: session.id, idem,
      actions: [{ type: target.type, params: { ...target.params, text, draft_id: d.id } }],
      what: args.what ?? `${session.agentId}: ${d.reply_to === null ? 'message' : 'reply'} in ${d.conversation}`,
      why: args.why ?? `Writer draft ${d.id} (v${d.version}), sent with message_send`,
      recommend: 'Ran at once (D-241)' });
    if (!p.ok) return { ok: false, error: p.denied[0]?.reason ?? p.reason };
    return { ok: true, proposal_id: p.proposalId, action_id: p.actionIds[0] ?? null, type: target.type,
      status: p.status, deduped: p.deduped };
  });
  // restart: the send is queued (or its review card made); the re-run's same call finds its proposal (or its card, above)
  // and queues nothing more
  if (r.ok && !r.deduped) crashPoint('gate.send.after_propose');
  if (r.ok && !('proposal_id' in r)) return r;
  if (!r.ok || r.action_id === null) return r;
  const [a] = await sql<{ status: string }[]>`SELECT status FROM actions WHERE id = ${r.action_id}`;
  return { ...r, status: a?.status === 'approved' ? 'queued' : a?.status ?? r.status };
}
