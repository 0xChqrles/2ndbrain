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

import { z } from 'zod';
import type { Sql } from '../core/db.js';
import { crashPoint } from '../core/crash.js';
import { canonicalJson, sha256 } from '../core/hash.js';
import { activationOf } from './activation.js';

export const MessageDraftArgs = z.strictObject({
  /** What the message must say: the facts, the answer, the commitments, in plain words. The Writer decides how. */
  brief: z.string().min(1).optional(),
  /** The event id of the message being answered (a reply goes where that message is). */
  reply_to: z.uuid().optional(),
  /** A conversation key (`slack:<team>:<channel>`, `telegram:<peer>`, …) for a new message; implied by reply_to. */
  conversation: z.string().min(1).optional(),
  /** A draft to write again, with `feedback` saying what to change. */
  redo_of: z.uuid().optional(),
  feedback: z.string().min(1).optional(),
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
}

const view = (d: DraftRow, deduped: boolean): DraftView =>
  ({ draft_id: d.id, version: d.version, text: d.text, conversation: d.conversation, reply_to: d.reply_to, deduped });

/** A UUID from a hash (its first 16 bytes, RFC 4122 version 8 bits): the same slot and version give the same id. */
function uuidOf(h: Buffer): string {
  const b = Buffer.from(h.subarray(0, 16));
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x80;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const x = b.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

export function draftIdOf(agentId: string, activation: string, slot: string, version: number): string {
  return uuidOf(sha256(canonicalJson({ agent: agentId, activation, slot, version })));
}

const COLS = 'id::text, agent_id, activation, slot, version, conversation, thread_key, reply_to::text, brief, text';

/** The `message_draft` tool (see the header). Halt is checked by the caller (the MCP endpoint). */
export async function draftMessage(sql: Sql, writer: WriterHook | undefined,
  session: { id: string; agentId: string; domain: string }, args: MessageDraftArgs)
  : Promise<({ ok: true } & DraftView) | { ok: false; error: string }> {
  let slotOf: { activation: string; slot: string; conversation: string; threadKey: string; replyTo: string | null };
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
      replyTo: base.reply_to };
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
      conversation = args.conversation;
      threadKey = args.conversation; // a new message, at the conversation's top level
    } else {
      return { ok: false, error: 'reply_to_or_conversation_required' };
    }
    const replyTo = args.reply_to ?? null;
    const activation = await activationOf(sql, session.id);
    const slot = `s:${sha256(canonicalJson({ conversation, reply_to: replyTo, idem: args.idem ?? null })).toString('hex')}`;
    const [latest] = await sql.unsafe<DraftRow[]>(`SELECT ${COLS} FROM message_drafts
      WHERE agent_id = $1 AND activation = $2 AND slot = $3 ORDER BY version DESC LIMIT 1`, [session.agentId, activation, slot]);
    if (latest) return { ok: true, ...view(latest, true) };
    slotOf = { activation, slot, conversation, threadKey, replyTo };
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
                                feedback, text, text_hash, seen_at, run_id)
    VALUES (${draftId}, ${session.id}, ${session.agentId}, ${slotOf.activation}, ${slotOf.slot}, ${version}, ${slotOf.conversation},
            ${slotOf.threadKey}, ${slotOf.replyTo}, ${brief}, ${feedback}, ${w.text}, ${sha256(w.text)}, ${seen?.at ?? null}, ${w.runId})
    ON CONFLICT DO NOTHING`;
  // restart: the draft is stored; the re-run's same call finds it in its slot and the Writer is not called again
  crashPoint('gate.draft.after_store');
  const [row] = await sql.unsafe<DraftRow[]>(`SELECT ${COLS} FROM message_drafts WHERE id = $1`, [draftId]);
  if (!row) throw new Error('draft insert failed');
  return { ok: true, ...view(row, row.text !== w.text) };
}
