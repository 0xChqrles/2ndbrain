// Review cards (D-353; issue #83 "Two send modes: review and auto"; ACTIONS §9.3, INTERFACE §11.2): in review mode
// (owner setting `send_mode`, gate/settings.ts) `message_send` queues nothing; the draft becomes a card the owner
// decides on in Telegram or the web cockpit. The owner asked for this approval step (2026-12-08): the one exception to
// D-315/D-318. This module owns the card's state on `message_drafts` (columns of migration 0044) and `send_lessons`.
//
//   waiting ──Send──────▶ sent        the Writer's text, queued once: idem `review:<draft id>`, under the draft's row lock
//           ──Edit──────▶ edited      the owner's own text, queued once as written (final_hash binds it, registry.ts)
//           ──Redo──────▶ redrafting  orch's `send.redraft` job asks the Writer for the next version with the feedback;
//                                     replaceCard then supersedes this card with the new version's
//           ──Drop──────▶ dropped     nothing is sent; orch writes the main agent's note
//           newer inbound ▶ redrafting  (orch's normalize stage, staleCardsTx; or a Send that finds one)
//
// A tap on a card that is not `waiting` changes nothing (a second tap, a tap on the other surface, a tap on a replaced
// card). A tap while halted sends nothing and leaves the card waiting. No expiry: a card waits until the owner acts.
// Every Edit, Redo and Drop is a `send_lessons` row: the knowledge curator reads them (orch/curator.ts).
//
// The jobs (redraft, note) are orch's: the caller passes ReviewHooks that enqueue them in the same transaction, so a
// crash never leaves a card redrafting without its job, or dropped without its note.

import { crashPoint } from '../core/crash.js';
import type { Db, Sql } from '../core/db.js';
import { sha256 } from '../core/hash.js';
import { sendTarget } from './drafts.js';
import { audit, isHalted, lockHaltFlag, lockThread, openSessionTx, proposeTx, type GateDeps } from './gateway.js';
import { slackEscape } from './slack.js';

export type ReviewVia = 'telegram' | 'web';
export type CardState = 'waiting' | 'redrafting' | 'superseded' | 'sent' | 'edited' | 'dropped';

/** The jobs a tap starts, enqueued by orch in the tap's transaction. */
export interface ReviewHooks {
  /** The Writer's next version of the card (`send.redraft`). */
  redraft(tx: Db, draftId: string): Promise<unknown>;
  /** The main agent's note of a dropped draft (`note`, kind `send`). */
  dropped(tx: Db, draftId: string, agentId: string): Promise<unknown>;
}

/** What a newer inbound message tells the Writer (its input holds the whole thread, the new message included). */
export const NEWER_FEEDBACK = 'Someone wrote in the conversation after this draft was written: write it again so it '
  + 'fits the conversation as it is now, the newer messages included.';

/** What the card shows. */
export interface CardView {
  draft_id: string;
  version: number;
  review: CardState | null;
  review_await: 'edit' | 'redo' | null;
  /** Why this card replaced an earlier one (null: the first card of its message). */
  reason: 'redo' | 'newer_inbound' | null;
  agent_id: string;
  domain: string;
  conversation: string;
  conversation_title: string | null;
  recipient: string | null;
  answering: { author: string | null; text: string | null } | null;
  text: string;
  final_text: string | null;
}

const VIEW = `
  SELECT d.id::text AS draft_id, d.version, d.review, d.review_await,
         CASE WHEN d.replaces IS NOT NULL THEN d.review_reason END AS reason, d.agent_id, s.domain,
         d.conversation,
         (SELECT ns.result->'conversation'->>'title' FROM events e JOIN event_stages ns ON ns.event_id = e.id AND ns.stage = 'normalize'
          WHERE ns.result->'conversation'->>'key' = d.conversation ORDER BY e.occurred_at DESC LIMIT 1) AS conversation_title,
         (SELECT a.name FROM events e JOIN entities a ON a.id = e.author_id
          WHERE (d.reply_to IS NOT NULL AND e.id = d.reply_to)
             OR (d.reply_to IS NULL AND e.thread_key = d.thread_key AND e.direction = 'in' AND e.erased_at IS NULL)
          ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1) AS recipient,
         q.author AS answering_author, q.text AS answering_text, (d.reply_to IS NOT NULL) AS answers,
         d.text, d.final_text
  FROM message_drafts d JOIN sessions s ON s.id = d.session_id
    LEFT JOIN LATERAL (SELECT a.name AS author, e.text FROM events e LEFT JOIN entities a ON a.id = e.author_id
                       WHERE e.id = d.reply_to) q ON true`;

interface ViewRow extends Omit<CardView, 'answering'> {
  answering_author: string | null;
  answering_text: string | null;
  answers: boolean;
}

const toView = (r: ViewRow): CardView => {
  const { answering_author, answering_text, answers, ...rest } = r;
  return { ...rest, answering: answers ? { author: answering_author, text: answering_text } : null };
};

/** One card, or null (no such draft: forgotten, or never one). */
export async function cardView(sql: Db, draftId: string): Promise<CardView | null> {
  const [r] = await sql.unsafe<ViewRow[]>(`${VIEW} WHERE d.id = $1`, [draftId]);
  return r ? toView(r) : null;
}

/** The cards waiting on the owner (and those being rewritten), oldest first: the web inbox. */
export async function openCards(sql: Db): Promise<CardView[]> {
  const rows = await sql.unsafe<ViewRow[]>(`${VIEW} WHERE d.review IN ('waiting', 'redrafting') ORDER BY d.created_at, d.id`);
  return rows.map(toView);
}

/**
 * The drafts the owner's turns of one cockpit thread wrote (D-434): those of the runs `run:<agent>:message:<owner
 * message>` of the thread (gate/activation.ts; a Redo keeps its base's activation, gate/drafts.ts). Every card with a
 * review state but the superseded ones, oldest first, with the owner message whose turn wrote it. Light enough to run
 * every second (the unique slot index on agent and activation): no join to events.
 */
const THREAD_DRAFTS = `
  SELECT d.id::text AS draft_id, d.review, m.id::text AS message_id
  FROM threads t JOIN messages m ON m.thread_id = t.id AND m.author = 'owner'
    JOIN message_drafts d ON d.agent_id = t.agent_id AND d.activation = 'run:' || t.agent_id || ':message:' || m.id::text
  WHERE t.id = $1 AND d.review IS NOT NULL AND d.review <> 'superseded'
  ORDER BY d.created_at, d.id`;

/** The thread's cards as (draft, state, message): what changes when a card appears or is decided. */
export async function threadCardStates(sql: Db, threadId: string): Promise<{ draft_id: string; review: CardState; message_id: string }[]> {
  return sql.unsafe(THREAD_DRAFTS, [threadId]);
}

/** The thread's cards, each with the owner message whose turn wrote it: shown inline on the thread's page. */
export async function threadCards(sql: Db, threadId: string): Promise<(CardView & { message_id: string })[]> {
  const ids = await threadCardStates(sql, threadId);
  if (ids.length === 0) return [];
  const rows = await sql.unsafe<ViewRow[]>(`${VIEW} WHERE d.id = ANY($1::uuid[]) ORDER BY d.created_at, d.id`, [ids.map((r) => r.draft_id)]);
  const of = new Map(ids.map((r) => [r.draft_id, r.message_id]));
  return rows.map((r) => ({ ...toView(r), message_id: of.get(r.draft_id) ?? '' }));
}

export type ReviewResult =
  | { ok: true; outcome: 'sent' | 'edited' | 'redrafting' | 'dropped' | 'await'; proposal_id?: string }
  | { ok: false; reason: string };

interface TapRow {
  id: string;
  agent_id: string;
  session_id: string;
  version: number;
  conversation: string;
  thread_key: string;
  reply_to: string | null;
  brief: string;
  text: string;
  subject: string | null;
  seen_at: Date | null;
  review: CardState | null;
  domain: string;
  tree_id: string;
  revoked: boolean;
}

/** The draft's row, locked for the tap (the thread's lock is taken first by the caller when it sends). */
async function lockCard(tx: Db, draftId: string): Promise<TapRow | null> {
  const [d] = await tx<TapRow[]>`
    SELECT d.id::text, d.agent_id, d.session_id::text, d.version, d.conversation, d.thread_key, d.reply_to::text, d.brief,
           d.text, d.subject, d.seen_at, d.review, s.domain, s.tree_id::text, s.revoked_at IS NOT NULL AS revoked
    FROM message_drafts d JOIN sessions s ON s.id = d.session_id WHERE d.id = ${draftId} FOR UPDATE OF d`;
  return d ?? null;
}

/** The person a draft goes to: the author of the message answered, else of the thread's newest inbound message. */
async function recipientOf(tx: Db, d: Pick<TapRow, 'reply_to' | 'thread_key'>): Promise<string | null> {
  const [to] = await tx<{ id: string }[]>`
    SELECT e.author_id::text AS id FROM events e
    WHERE e.author_id IS NOT NULL
      AND ((${d.reply_to}::uuid IS NOT NULL AND e.id = ${d.reply_to}::uuid)
           OR (${d.reply_to}::uuid IS NULL AND e.thread_key = ${d.thread_key} AND e.direction = 'in' AND e.erased_at IS NULL))
    ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1`;
  return to?.id ?? null;
}

async function lesson(tx: Db, d: TapRow, l: { kind: 'edit' | 'redo' | 'drop'; final?: string; feedback?: string }): Promise<void> {
  await tx`
    INSERT INTO send_lessons (kind, draft_id, agent_id, domain, conversation, thread_key, reply_to, recipient_id, brief,
                              draft_text, final_text, feedback)
    VALUES (${l.kind}, ${d.id}, ${d.agent_id}, ${d.domain}, ${d.conversation}, ${d.thread_key}, ${d.reply_to},
            ${await recipientOf(tx, d)}, ${d.brief}, ${d.text}, ${l.final ?? null}, ${l.feedback ?? null})
    ON CONFLICT (draft_id, kind) DO NOTHING`;
}

/** Thrown inside a tap's transaction to roll it back and answer with the reason. */
class Refused extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * Send (the Writer's text) or Edit (`text`: the owner's own words, sent exactly as written). Queues the outbox action
 * for exactly this draft, at most once: the row lock and the `waiting` state make a second tap, a tap on the other
 * surface or a crash's redelivered tap a no-op, and the proposal's idem is bound to the draft id. A newer inbound
 * message on the thread since the draft: nothing is sent, the card is redrafted. Halted: nothing changes.
 */
export async function reviewSend(sql: Sql, deps: GateDeps, hooks: ReviewHooks,
  input: { draftId: string; via: ReviewVia; text?: string | null }): Promise<ReviewResult> {
  const edit = typeof input.text === 'string';
  const own = edit ? (input.text as string).trim() : '';
  if (edit && own === '') return { ok: false, reason: 'empty' };
  const [pre] = await sql<{ thread_key: string }[]>`SELECT thread_key FROM message_drafts WHERE id = ${input.draftId}`;
  if (!pre) return { ok: false, reason: 'unknown' };
  // restart: nothing is queued and the card still waits; the tap (redelivered, or tapped again) sends it once
  crashPoint('gate.review.before_send');
  let r: ReviewResult;
  try {
    r = await sql.begin(async (tx): Promise<ReviewResult> => {
      await lockHaltFlag(tx); // lock order: halt flag → thread → draft → proposal
      await lockThread(tx, pre.thread_key);
      const d = await lockCard(tx, input.draftId);
      if (!d) return { ok: false, reason: 'unknown' };
      if (d.review !== 'waiting') return { ok: false, reason: `state:${d.review ?? 'none'}` };
      if (await isHalted(tx, deps)) return { ok: false, reason: 'halted' };
      if (d.revoked) return { ok: false, reason: 'session_revoked' };
      const newer = await tx`
        SELECT 1 FROM events WHERE thread_key = ${d.thread_key} AND direction = 'in' AND erased_at IS NULL
          AND (${d.seen_at}::timestamptz IS NULL OR occurred_at > ${d.seen_at}::timestamptz) LIMIT 1`;
      if (newer.length > 0) {
        await toRedraft(tx, hooks, d.id, 'newer_inbound', edit ? editFeedback(own) : NEWER_FEEDBACK);
        return { ok: false, reason: 'newer_inbound' };
      }
      const target = await sendTarget(tx, d);
      if (target === null) return { ok: false, reason: 'no_reply_target' };
      const [agent] = await tx<{ status: string }[]>`SELECT status FROM agents WHERE id = ${d.agent_id}`;
      if (agent?.status !== 'active') return { ok: false, reason: 'agent_inactive' };
      // The owner's send runs in a session of the draft's agent, in its tree (a revoked tree sends nothing), opened and
      // closed in this transaction.
      const s = await openSessionTx(tx, deps, { agentId: d.agent_id, domain: d.domain, originChannel: input.via,
        treeId: d.tree_id, priority: 'owner' });
      const body = edit ? own : d.text;
      if (edit) await tx`UPDATE message_drafts SET final_text = ${own}, final_hash = ${sha256(own)} WHERE id = ${d.id}`;
      const where = `${d.reply_to === null ? 'message' : 'reply'} in ${d.conversation}`;
      const p = await proposeTx(tx, deps, { sessionId: s.id, idem: `review:${d.id}`,
        actions: [{ type: target.type, params: { ...target.params, text: target.type.startsWith('slack.') ? slackEscape(body) : body,
          draft_id: d.id } }],
        what: `${d.agent_id}: ${where}, ${edit ? 'in the owner\'s words' : 'sent by the owner'} from its review card`,
        why: edit ? `The owner rewrote Writer draft ${d.id} (v${d.version}) on its card (${input.via})`
          : `Writer draft ${d.id} (v${d.version}), sent by the owner from its card (${input.via})`,
        recommend: 'Ran on the owner\'s tap (send mode review, D-353)' });
      await tx`UPDATE sessions SET closed_at = now() WHERE id = ${s.id} AND closed_at IS NULL`;
      if (!p.ok) throw new Refused(p.denied[0]?.reason ?? p.reason);
      const outcome = edit ? 'edited' : 'sent';
      await tx`UPDATE message_drafts SET review = ${outcome}, review_await = NULL, send_proposal = ${p.proposalId},
                 reviewed_at = now(), reviewed_via = ${input.via} WHERE id = ${d.id}`;
      if (edit) await lesson(tx, d, { kind: 'edit', final: own });
      await audit(tx, { actor: `owner:${input.via}`, event: 'draft.review', ref: d.id, sessionId: s.id,
        payload: { outcome, proposal: p.proposalId } });
      return { ok: true, outcome, proposal_id: p.proposalId };
    });
  } catch (err) {
    if (err instanceof Refused) return { ok: false, reason: err.reason };
    throw err;
  }
  // restart: the send is queued once; a redelivered tap finds the card sent and queues nothing
  if (r.ok) crashPoint('gate.review.after_send');
  return r;
}

const editFeedback = (own: string): string => `${NEWER_FEEDBACK} The owner had rewritten it as follows before the newer `
  + `message arrived; keep what they meant:\n${own}`;

async function toRedraft(tx: Db, hooks: ReviewHooks, draftId: string, reason: 'redo' | 'newer_inbound', feedback: string)
  : Promise<void> {
  await tx`UPDATE message_drafts SET review = 'redrafting', review_await = NULL, review_reason = ${reason},
             review_feedback = ${feedback} WHERE id = ${draftId}`;
  await hooks.redraft(tx, draftId);
}

/** Redo: the Writer writes the next version with the owner's feedback; its card replaces this one. */
export async function reviewRedo(sql: Sql, hooks: ReviewHooks, input: { draftId: string; via: ReviewVia; feedback: string })
  : Promise<ReviewResult> {
  const feedback = input.feedback.trim();
  if (feedback === '') return { ok: false, reason: 'empty' };
  return sql.begin(async (tx): Promise<ReviewResult> => {
    const d = await lockCard(tx, input.draftId);
    if (!d) return { ok: false, reason: 'unknown' };
    if (d.review !== 'waiting') return { ok: false, reason: `state:${d.review ?? 'none'}` };
    await toRedraft(tx, hooks, d.id, 'redo', feedback);
    await lesson(tx, d, { kind: 'redo', feedback });
    await tx`UPDATE message_drafts SET reviewed_at = now(), reviewed_via = ${input.via} WHERE id = ${d.id}`;
    await audit(tx, { actor: `owner:${input.via}`, event: 'draft.review', ref: d.id, payload: { outcome: 'redo' } });
    return { ok: true, outcome: 'redrafting' };
  });
}

/** Drop: nothing is sent; the main agent's note says so (hooks.dropped). */
export async function reviewDrop(sql: Sql, hooks: ReviewHooks, input: { draftId: string; via: ReviewVia }): Promise<ReviewResult> {
  return sql.begin(async (tx): Promise<ReviewResult> => {
    const d = await lockCard(tx, input.draftId);
    if (!d) return { ok: false, reason: 'unknown' };
    if (d.review !== 'waiting') return { ok: false, reason: `state:${d.review ?? 'none'}` };
    await tx`UPDATE message_drafts SET review = 'dropped', review_await = NULL, reviewed_at = now(), reviewed_via = ${input.via}
             WHERE id = ${d.id}`;
    await lesson(tx, d, { kind: 'drop' });
    await hooks.dropped(tx, d.id, d.agent_id);
    await audit(tx, { actor: `owner:${input.via}`, event: 'draft.review', ref: d.id, payload: { outcome: 'drop' } });
    return { ok: true, outcome: 'dropped' };
  });
}

/** Edit or Redo tapped in Telegram: the owner's next reply to the card is read as that. */
export async function reviewAwait(sql: Sql, input: { draftId: string; mode: 'edit' | 'redo' }): Promise<ReviewResult> {
  const rows = await sql<{ review: string | null }[]>`
    UPDATE message_drafts SET review_await = ${input.mode} WHERE id = ${input.draftId} AND review = 'waiting' RETURNING review`;
  if (rows.length > 0) return { ok: true, outcome: 'await' };
  const [d] = await sql<{ review: string | null }[]>`SELECT review FROM message_drafts WHERE id = ${input.draftId}`;
  return { ok: false, reason: d ? `state:${d.review ?? 'none'}` : 'unknown' };
}

/**
 * A newer inbound message on a thread (orch's normalize stage, in the transaction that stores it and kills the stale
 * sends, after invalidateByInboundTx took the thread's lock): every waiting card on the thread written before it, and
 * every card whose owner send that message just killed (`killed`: proposal ids), goes back to the Writer. Returns their
 * draft ids.
 */
export async function staleCardsTx(tx: Db, hooks: ReviewHooks, input: { threadKey: string; occurredAt: Date; killed: readonly string[] })
  : Promise<string[]> {
  const rows = await tx<{ id: string; final_text: string | null }[]>`
    SELECT id::text, final_text FROM message_drafts
    WHERE thread_key = ${input.threadKey}
      AND ((review = 'waiting' AND (seen_at IS NULL OR seen_at < ${input.occurredAt}))
           OR (review IN ('sent', 'edited') AND send_proposal = ANY(${input.killed as string[]}::uuid[])))
    ORDER BY id FOR UPDATE`;
  for (const r of rows) {
    await toRedraft(tx, hooks, r.id, 'newer_inbound', r.final_text === null ? NEWER_FEEDBACK : editFeedback(r.final_text));
  }
  return rows.map((r) => r.id);
}

/**
 * The redraft's end (orch's `send.redraft` job, once the Writer wrote version `newId` of the slot of `baseId`): the base
 * card is superseded and the new one waits, saying why. A re-run (the new card already waits) changes nothing.
 */
export async function replaceCard(sql: Sql, input: { baseId: string; newId: string }): Promise<'replaced' | 'already' | 'gone'> {
  return sql.begin(async (tx) => {
    const [base] = await tx<{ review: string | null; reason: string | null }[]>`
      SELECT review, review_reason AS reason FROM message_drafts WHERE id = ${input.baseId} FOR UPDATE`;
    const [next] = await tx<{ review: string | null }[]>`SELECT review FROM message_drafts WHERE id = ${input.newId} FOR UPDATE`;
    if (!base || !next) return 'gone';
    if (base.review !== 'redrafting') return 'already';
    await tx`UPDATE message_drafts SET review = 'superseded' WHERE id = ${input.baseId}`;
    await tx`UPDATE message_drafts SET review = 'waiting', replaces = ${input.baseId}, review_reason = ${base.reason}
             WHERE id = ${input.newId} AND review IS NULL`;
    return 'replaced';
  });
}

/**
 * The cards with no notification yet (orch's outbox tick posts them). A quick answer's draft (activation `quick:`,
 * gate/quickdraft.ts, D-428) is never posted: the owner made it with a Send tap on the page they are looking at.
 */
export async function unpostedCards(sql: Db): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    SELECT d.id::text FROM message_drafts d
    WHERE d.review = 'waiting' AND d.activation NOT LIKE 'quick:%'
      AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.kind = 'send' AND n.dedup_key = 'send:' || d.id::text)
    ORDER BY d.created_at, d.id`;
  return rows.map((r) => r.id);
}

/** The draft a card notification shows (its dedup key `send:<draft id>`), or null. */
export function draftOfCardKey(key: string | null): string | null {
  const m = /^send:([0-9a-f-]{36})$/.exec(key ?? '');
  return m?.[1] ?? null;
}
