// Orch's side of the review cards (D-353; gate/review.ts owns the card's state): the jobs a tap starts, the card's
// notification, and the Writer's next version.
//
//   reviewHooks    what a tap (or a newer inbound message) enqueues in its own transaction: `send.redraft` (the Writer's
//                  next version) and the `note` of a dropped draft (kind `send`: the main agent learns it, D-344 layout)
//   ownerTap       the one entry for the cockpits (Telegram buttons and replies, the web inbox): Send, Edit, Redo, Drop
//   postCards      the outbox tick: one notification (kind `send`, dedup `send:<draft id>`) per waiting card without one,
//                  in the Main topic (the cockpit renders it, cockpit/review.ts); a crash between the card and its post
//                  is posted by the next tick. A decision whose reply is due now (respond_by): at once, focus included;
//                  held only by off and quiet hours (INTERFACE §11.3). The web inbox lists every waiting card anyway.
//                  A card the owner's turn in a web cockpit thread wrote is shown inline there: logged, never pushed
//   redraftStage   the `send.redraft` job: message_draft's redo (gate/drafts.ts) on the card's draft with the stored
//                  feedback, run by the Writer step (orch/writer.ts) under the draft's own session, then replaceCard.
//                  A re-run finds the stored version (draftMessage dedups the redo) and the replaced card

import type { Db, Sql } from '../core/db.js';
import { draftMessage } from '../gate/drafts.js';
import type { GateDeps } from '../gate/gateway.js';
import { replaceCard, reviewAwait, reviewDrop, reviewRedo, reviewSend, unpostedCards, type ReviewHooks, type ReviewResult,
  type ReviewVia } from '../gate/review.js';
import { DeferJobError, enqueue, PermanentJobError } from './jobs.js';
import { loadAttention, notifierDeps, notify } from './notifier.js';
import { notePath, type NoteJob } from './notes.js';
import type { OrchDeps } from './support.js';
import { writerHook } from './writer.js';

/** The `send.redraft` job's payload. */
export interface RedraftJob {
  draft_id: string;
  [k: string]: string;
}

/** The hooks gate/review.ts calls inside a tap's transaction. `now` and the time zone place a drop's note. */
export function reviewHooks(o: { now: () => Date; timeZone: string }): ReviewHooks {
  return {
    async redraft(tx, draftId) {
      await enqueue(tx, 'send.redraft', { draft_id: draftId } satisfies RedraftJob, { jobKey: `redraft:${draftId}` });
    },
    async dropped(tx, draftId, agentId) {
      await enqueue(tx, 'note', { kind: 'send', id: draftId, path: notePath('send', draftId, agentId, o.now(), o.timeZone),
        time_zone: o.timeZone } satisfies NoteJob, { jobKey: `send:${draftId}:note` });
    },
  };
}

async function hooksFor(sql: Db, gate: GateDeps, now: () => Date): Promise<ReviewHooks> {
  return reviewHooks({ now, timeZone: (await loadAttention(sql, gate.timeZone)).timeZone });
}

export type TapAction = 'send' | 'edit' | 'redo' | 'drop' | 'await_edit' | 'await_redo';

/** A tap on a card from a cockpit: `text` is the owner's own message (Edit) or feedback (Redo). */
export async function ownerTap(deps: { sql: Sql; gate: GateDeps; now: () => Date },
  input: { draftId: string; action: TapAction; via: ReviewVia; text?: string }): Promise<ReviewResult> {
  const { sql, gate } = deps;
  const hooks = await hooksFor(sql, gate, deps.now);
  switch (input.action) {
    case 'send':
      return reviewSend(sql, gate, hooks, { draftId: input.draftId, via: input.via });
    case 'edit':
      return reviewSend(sql, gate, hooks, { draftId: input.draftId, via: input.via, text: input.text ?? '' });
    case 'redo':
      return reviewRedo(sql, hooks, { draftId: input.draftId, via: input.via, feedback: input.text ?? '' });
    case 'drop':
      return reviewDrop(sql, hooks, { draftId: input.draftId, via: input.via });
    case 'await_edit':
      return reviewAwait(sql, { draftId: input.draftId, mode: 'edit' });
    case 'await_redo':
      return reviewAwait(sql, { draftId: input.draftId, mode: 'redo' });
  }
}

/** The outbox tick's part: every waiting card without a notification gets one (Main topic; the cockpit renders it). */
export async function postCards(deps: Pick<OrchDeps, 'sql' | 'now' | 'gate' | 'steps' | 'log'>): Promise<number> {
  let n = 0;
  const ids = await unpostedCards(deps.sql);
  if (ids.length === 0) return 0;
  // A card the owner's own turn in a web cockpit thread wrote (D-434, the activation gate/review.ts THREAD_DRAFTS
  // reads) is shown inline on that thread, where the owner asked for it, and in the web inbox: its row is only logged
  // (tier silent), never pushed to the devices or Telegram while they look at it.
  const inThread = new Set((await deps.sql<{ id: string }[]>`
    SELECT d.id::text FROM message_drafts d
      JOIN messages m ON m.author = 'owner' AND d.activation = 'run:' || d.agent_id || ':message:' || m.id::text
      JOIN threads t ON t.id = m.thread_id AND t.agent_id = d.agent_id AND t.surface = 'app'
    WHERE d.id = ANY(${ids}::uuid[])`).map((r) => r.id));
  for (const id of ids) {
    // A decision whose reply is due now: delivered at once, also in focus; held only by off and quiet hours (§11.3).
    const r = await notify(notifierDeps(deps), inThread.has(id)
      ? { kind: 'send', tier: 'silent', dedupKey: `send:${id}`, body: { what: 'A message draft waits for your review in its thread.' } }
      : { kind: 'send', tier: 'decide', dedupKey: `send:${id}`, respondBy: deps.now(), body: { what: 'A message draft waits for your review.' } });
    if (r) n++;
  }
  return n;
}

/** The `send.redraft` job (see the header). */
export async function redraftStage(deps: OrchDeps, draftId: string): Promise<void> {
  const { sql } = deps;
  const [base] = await sql<{ review: string | null; feedback: string | null; session_id: string; agent_id: string; domain: string }[]>`
    SELECT d.review, d.review_feedback AS feedback, d.session_id::text, d.agent_id, s.domain
    FROM message_drafts d JOIN sessions s ON s.id = d.session_id WHERE d.id = ${draftId}`;
  if (!base) return; // forgotten meanwhile: nothing to redraft
  if (base.review !== 'redrafting') return; // replaced already (a re-run), or decided otherwise
  const r = await draftMessage(sql, writerHook(deps, deps.knowledgeDir ?? null),
    { id: base.session_id, agentId: base.agent_id, domain: base.domain },
    { redo_of: draftId, feedback: base.feedback ?? 'Write it again.' });
  if (!r.ok) {
    if (r.error === 'writer_paused' || r.error === 'halted') throw new DeferJobError(`redraft: ${r.error}`, 30_000);
    if (r.error === 'unknown_draft') throw new PermanentJobError('redraft: the draft is gone');
    throw new Error(`redraft: ${r.error}`); // a Writer error is retried like any step error
  }
  const done = await replaceCard(sql, { baseId: draftId, newId: r.draft_id });
  deps.log?.info('review card redrafted', { draft: draftId, next: r.draft_id, result: done });
}
