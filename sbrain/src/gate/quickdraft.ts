// A quick answer the owner sends (D-428; the /quick page, orch/quick.ts): the gate's side. A quick answer is written by
// the warm tool-less Claude session in the owner's voice and stored as its run's output (runs, trigger `quick`); it
// reaches a person only through the owner's Send tap, as a review card the owner decides on at once (D-353):
//
//   quickDraft   stores the answer as a `message_drafts` row in review state `waiting`: id from draftIdOf with the
//                activation `quick:<run id>` (one draft per answer, so a second Send finds the same row; ON CONFLICT DO
//                NOTHING), `reply_to` the message answered, `seen_at` the thread's newest inbound message the answer was
//                written against, `text`/`text_hash` the model's words (the executors check the text against them,
//                registry.ts assertWriterDraft). Inserted in a short session of the run's agent, opened and closed in
//                its transaction. Nothing is stored while halted or when a message arrived in the thread after the
//                answer: the owner asks again, with the newer message in the conversation.
//   then         the caller (orch/quick.ts quickSend, the web layer) runs the existing reviewSend: the halt flag, the
//                thread lock, newer_inbound again, idem `review:<draft id>`, at most once, crash points
//                gate.review.before_send and after_send. An owner edit is an Edit (final_text, a send_lessons row the
//                curator learns the voice from).
//
// Slack and Telegram only (QUICK_SEND_TYPES): WhatsApp has no executor (the sidecar is read-only, D-369), so its answers
// are copied by hand. A quick draft never gets a Telegram card of its own (gate/review.ts unpostedCards skips the
// `quick:` activation): the owner is already looking at it, and a card would be a push they did not ask for.

import type { Sql } from '../core/db.js';
import { canonicalJson, sha256 } from '../core/hash.js';
import { draftIdOf, replyTarget } from './drafts.js';
import { isHalted, openSessionTx, type GateDeps } from './gateway.js';

/** The reply actions a quick answer may be sent as (Slack thread or DM, the owner's Telegram account). */
export const QUICK_SEND_TYPES: ReadonlySet<string> = new Set(['slack.message.reply', 'telegram.message.send']);

/** The activation of a quick answer's draft: one per answer (its run). */
export const quickActivation = (runId: string): string => `quick:${runId}`;

export type QuickDraftResult =
  | { ok: true; draftId: string; edited: boolean }
  | { ok: false; reason: 'unknown' | 'unknown_event' | 'no_reply_target' | 'halted' | 'newer_inbound' | 'empty' };

interface AnswerRow {
  agent_id: string;
  tree_id: string;
  domain: string;
  text: string | null;
  event_id: string | null;
  seen_at: string | null;
  question: string | null;
}

/**
 * The draft of a quick answer (see the header). `text`: what the owner is sending, when the page has it; a text other
 * than the answer is the owner's edit (`edited`: the caller sends it as an Edit). Returns the draft's id.
 */
export async function quickDraft(deps: { sql: Sql; gate: GateDeps }, input: { answerId: string; text?: string | null })
  : Promise<QuickDraftResult> {
  const { sql, gate } = deps;
  if (!/^[0-9a-f-]{36}$/i.test(input.answerId)) return { ok: false, reason: 'unknown' };
  const [a] = await sql<AnswerRow[]>`
    SELECT r.agent_id, r.tree_id::text, s.domain, r.output->>'text' AS text, r.context_manifest->>'event_id' AS event_id,
           r.context_manifest->>'seen_at' AS seen_at, r.context_manifest->>'question' AS question
    FROM runs r JOIN sessions s ON s.id = r.session_id
    WHERE r.id = ${input.answerId} AND r.trigger_kind = 'quick' AND r.status = 'ok'`;
  if (!a || a.text === null || a.text.trim() === '') return { ok: false, reason: 'unknown' };
  const own = typeof input.text === 'string' ? input.text.trim() : null;
  if (own === '') return { ok: false, reason: 'empty' };
  const edited = own !== null && own !== a.text.trim();
  if (a.event_id === null) return { ok: false, reason: 'no_reply_target' }; // a question asked in person: Copy only
  const [e] = await sql<{ thread_key: string | null; conversation: string | null }[]>`
    SELECT e.thread_key, ns.result->'conversation'->>'key' AS conversation
    FROM events e LEFT JOIN event_stages ns ON ns.event_id = e.id AND ns.stage = 'normalize'
    WHERE e.id = ${a.event_id} AND e.erased_at IS NULL`;
  if (!e) return { ok: false, reason: 'unknown_event' };
  if (e.thread_key === null || e.conversation === null) return { ok: false, reason: 'no_reply_target' };
  const target = await replyTarget(sql, a.event_id);
  if (target === null || !QUICK_SEND_TYPES.has(target.type)) return { ok: false, reason: 'no_reply_target' };
  const activation = quickActivation(input.answerId);
  const slot = `s:${sha256(canonicalJson({ conversation: e.conversation, reply_to: a.event_id, idem: null })).toString('hex')}`;
  const draftId = draftIdOf(a.agent_id, activation, slot, 1);
  // A second Send: the draft is there; reviewSend says what became of it (sent, or why not).
  const [had] = await sql`SELECT 1 FROM message_drafts WHERE id = ${draftId}`;
  if (had) return { ok: true, draftId, edited };
  if (await isHalted(sql, gate)) return { ok: false, reason: 'halted' };
  const seen = a.seen_at; // ISO with microseconds (orch/quick.ts): compared and stored by the database, never as a JS Date
  const newer = await sql`
    SELECT 1 FROM events WHERE thread_key = ${e.thread_key} AND direction = 'in' AND erased_at IS NULL
      AND (${seen}::timestamptz IS NULL OR occurred_at > ${seen}::timestamptz) LIMIT 1`;
  if (newer.length > 0) return { ok: false, reason: 'newer_inbound' };
  const text = a.text;
  await sql.begin(async (tx) => {
    // The draft's session: a short one of the answer's agent, in the answer's tree (a revoked tree sends nothing).
    const s = await openSessionTx(tx, gate, { agentId: a.agent_id, domain: a.domain, originChannel: 'web', treeId: a.tree_id,
      priority: 'owner' });
    await tx`
      INSERT INTO message_drafts (id, session_id, agent_id, activation, slot, version, conversation, thread_key, reply_to, brief,
                                  text, text_hash, seen_at, run_id, review)
      VALUES (${draftId}, ${s.id}, ${a.agent_id}, ${activation}, ${slot}, 1, ${e.conversation}, ${e.thread_key}, ${a.event_id},
              ${a.question ?? 'quick answer'}, ${text}, ${sha256(text)}, ${seen}::timestamptz, ${input.answerId}, 'waiting')
      ON CONFLICT DO NOTHING`;
    await tx`UPDATE sessions SET closed_at = now() WHERE id = ${s.id} AND closed_at IS NULL`;
  });
  return { ok: true, draftId, edited };
}
