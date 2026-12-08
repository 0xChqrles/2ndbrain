// Owner conversations with any agent and their recap cards and notes (M2 S-chat; ARCHITECTURE.md §5.5, §5.7; D-13, D-21, D-58, D-343).
//
//   openThread → appendMessage (owner / agent turns) → closeThread
//     → step `recap` (captures with verbatim quotes from numbered turns)
//     → claim_insert('orch:capture') per capture: the SQL function checks every quote against its turn and computes
//       the origin (owner only when every quote is in an owner turn)
//     → one recap card (Confirm all / Discard) for every capture, delivered to Telegram (D-318: no capture is held
//       back for its own card)
//     → in the same transaction (D-343): each follow-up as an open commitment (keyed on the thread and its index), and
//       the `note` job that commits the thread's note to knowledge/ (orch/notes.ts).
//
// Our tables are canonical (§5.5): `sbrain chat` writes turns as they happen; attach and Remote Control sessions are
// harvested from the Claude Code transcript when they end.

import { sha256 } from '../core/hash.js';
import type { Db, Sql, TxSql } from '../core/db.js';
import { readRecapOutput, type Capture, type FollowUp } from '../core/protocol.js';
import { bulkConfirmable } from '../gate/claims.js';
import { resolveDeadline } from './deadline.js';
import { enqueue } from './jobs.js';
import { addWorkingDays, UNDATED_FOLLOWUP_WORKING_DAYS } from './memory.js';
import { threadNotePath, type NoteJob } from './notes.js';
import { deliverRow, notifierDeps } from './notifier.js';
import { loadOwnerSettings, quoteInText, runStep, type OrchDeps } from './support.js';

export type Surface = 'chat' | 'attach' | 'remote' | 'app' | 'telegram';

/**
 * Opens an owner conversation. Its scope (plan T4) is the caller's, else its project's, else none (owner-wide).
 * `openedAt`: the caller's clock (a Telegram thread's idle check compares it with that clock); default the DB's.
 */
export async function openThread(sql: Db, input: { agentId: string; surface: Surface; mode: string; domain: string;
  projectId: string | null; scope?: string | null; openedAt?: Date | null }): Promise<string> {
  const [t] = await sql<{ id: string }[]>`
    INSERT INTO threads (agent_id, surface, mode, domain, project_id, scope, opened_at)
    VALUES (${input.agentId}, ${input.surface}, ${input.mode}, ${input.domain}, ${input.projectId},
            coalesce(${input.scope ?? null}::text, project_scope(${input.projectId}::uuid)),
            coalesce(${input.openedAt ?? null}::timestamptz, now())) RETURNING id`;
  if (!t) throw new Error('thread insert failed');
  return t.id;
}

/**
 * Appends one turn; `seq` is the next number in the thread. `then` runs in the same transaction (a Telegram turn's
 * reply job commits with its reply, D-280).
 */
/**
 * Appends a message to an open thread. `afterSeq`: the message goes right after that one, and the later messages (the
 * owner's, queued while the agent answered, D-317) move down one, so a reply always follows the message it answers.
 */
export async function appendMessage(sql: Sql, threadId: string, m: { author: 'owner' | 'agent'; text: string;
  mode?: string | null; at?: Date | null; runId?: string | null; afterSeq?: number },
  then?: (tx: TxSql, row: { id: string; seq: number }) => Promise<void>): Promise<{ id: string; seq: number }> {
  return sql.begin(async (tx) => {
    const [t] = await tx<{ closed: boolean }[]>`SELECT closed_at IS NOT NULL AS closed FROM threads WHERE id = ${threadId} FOR UPDATE`;
    if (!t) throw new Error('thread not found');
    if (t.closed) throw new Error('thread closed');
    if (m.mode) await tx`UPDATE threads SET mode = ${m.mode} WHERE id = ${threadId}`;
    let seq: number | null = null;
    if (m.afterSeq !== undefined) {
      const [mx] = await tx<{ max: number }[]>`SELECT coalesce(max(seq), 0) AS max FROM messages WHERE thread_id = ${threadId}`;
      const max = mx?.max ?? 0;
      if (max > m.afterSeq) {
        // Two steps, so (thread_id, seq) stays unique on every row: above the current max, then back down to seq + 1.
        await tx`UPDATE messages SET seq = seq + ${max} WHERE thread_id = ${threadId} AND seq > ${m.afterSeq}`;
        await tx`UPDATE messages SET seq = seq - ${max} + 1 WHERE thread_id = ${threadId} AND seq > ${max}`;
        seq = m.afterSeq + 1;
      }
    }
    const [r] = await tx<{ id: string; seq: number }[]>`
      INSERT INTO messages (thread_id, seq, author, text, run_id, mode, at)
      VALUES (${threadId}, coalesce(${seq}::int, (SELECT coalesce(max(seq), 0) + 1 FROM messages WHERE thread_id = ${threadId})), ${m.author},
              ${m.text}, ${m.runId ?? null}, ${m.mode ?? null}, coalesce(${m.at ?? null}::timestamptz, now()))
      RETURNING id, seq`;
    if (!r) throw new Error('message insert failed');
    if (then) await then(tx, r);
    return r;
  });
}

export interface RecapResult {
  recapId: string | null;
  captures: number;
  dropped: number;
  /** Follow-ups recorded as open commitments by this call (D-343). */
  followUps?: number;
  /** Notifications created (the recap card, then one per own-tap claim), to deliver. */
  notifications: string[];
}

interface ThreadRow {
  id: string;
  agent_id: string;
  mode: string;
  domain: string;
  project_id: string | null;
  scope: string | null;
  project: string | null;
  closed_at: Date | null;
  note_committed_at: Date | null;
}

/**
 * Closes a thread and makes its recap (idempotent: a second call returns the recap it made). Without a recap step
 * (or without an owner turn) the thread just closes. The transaction that stores the captures also records the
 * follow-ups as open commitments and, with a knowledge repository, enqueues the thread's `note` job (D-343).
 */
export async function closeThread(deps: OrchDeps, threadId: string): Promise<RecapResult> {
  const { sql } = deps;
  await sql`UPDATE threads SET closed_at = now() WHERE id = ${threadId} AND closed_at IS NULL`;
  const [t] = await sql<ThreadRow[]>`
    SELECT t.id, t.agent_id, t.mode, t.domain, t.project_id, t.scope, p.name AS project, t.closed_at, t.note_committed_at
    FROM threads t LEFT JOIN entities p ON p.id = t.project_id WHERE t.id = ${threadId}`;
  if (!t) throw new Error('thread not found');
  const [existing] = await sql<{ id: string; claim_ids: string[] }[]>`SELECT id, claim_ids FROM recaps WHERE thread_id = ${threadId}`;
  if (existing) {
    const ns = await sql<{ id: string }[]>`
      SELECT id FROM notifications WHERE recap_id = ${existing.id} OR claim_id = ANY(${existing.claim_ids}::uuid[]) ORDER BY created_at, id`;
    return { recapId: existing.id, captures: existing.claim_ids.length, dropped: 0, notifications: ns.map((n) => n.id) };
  }
  const turns = await sql<{ id: string; seq: number; author: 'owner' | 'agent'; text: string; at: Date }[]>`
    SELECT id, seq, author, text, at FROM messages WHERE thread_id = ${threadId} ORDER BY seq`;
  const none: RecapResult = { recapId: null, captures: 0, dropped: 0, notifications: [] };
  if (!deps.steps.recap || !turns.some((m) => m.author === 'owner')) return none;
  const recap = deps.steps.recap;

  const out = await runStep(deps, { agent: 'recap', runtime: 'step', triggerKind: 'thread', triggerRef: threadId,
    treeId: threadId, domain: t.domain,
    manifest: { thread: threadId, turns: turns.length }, pick: { route: 'recap' } },
  (auth) => recap.capture({ thread: { agent: t.agent_id, project: t.project, mode: t.mode },
    turns: turns.map((m) => ({ seq: m.seq, author: m.author, text: m.text })) }, auth),
  (o) => readRecapOutput(o) as unknown as import('../core/hash.js').JsonObject);
  const recapOut = readRecapOutput(out);
  const captures = recapOut.captures;
  const settings = await loadOwnerSettings(sql, deps);
  // Follow-ups are dated from the conversation's last turn (its "tomorrow" is the day after it).
  const lastAt = turns.reduce((m, x) => (x.at.getTime() > m.getTime() ? x.at : m), turns[0]?.at ?? deps.now());

  return sql.begin(async (tx) => {
    const followUps = await recordFollowUps(tx, t, recapOut.follow_ups, lastAt, settings);
    if (deps.knowledgeDir && t.note_committed_at === null && t.closed_at !== null) {
      await enqueue(tx, 'note', { kind: 'thread', id: t.id, path: threadNotePath(t, t.closed_at, settings.timeZone),
        time_zone: settings.timeZone } satisfies NoteJob, { jobKey: `thread:${t.id}:note` });
    }
    const kept: { id: string; c: Capture; origin: string }[] = [];
    let dropped = 0;
    for (const c of captures) {
      const evidence = c.quotes.map((q) => {
        const m = turns.find((x) => x.seq === q.seq);
        return m && quoteInText(q.quote, m.text) ? { message_id: m.id, quote: q.quote } : null;
      });
      if (evidence.some((e) => e === null)) { dropped++; continue; }
      const id = await insertCapture(tx, t, c, evidence as { message_id: string; quote: string }[]);
      if (id === null) { dropped++; continue; }
      const [row] = await tx<{ origin: string }[]>`SELECT origin FROM claims WHERE id = ${id}`;
      kept.push({ id, c, origin: row?.origin ?? 'agent' });
    }
    if (kept.length === 0) return { recapId: null, captures: 0, dropped, followUps, notifications: [] };
    const bulk = kept.filter((k) => bulkConfirmable({ kind: claimKind(k.c.kind), origin: k.origin, status: 'proposed' }));
    const own = kept.filter((k) => !bulk.includes(k));
    const card = recapCardText(t, kept.map((k) => ({ kind: claimKind(k.c.kind), text: k.c.text, origin: k.origin, bulk: bulk.includes(k) })));
    const [r] = await tx<{ id: string }[]>`
      INSERT INTO recaps (thread_id, claim_ids, card_text, rendered_hash)
      VALUES (${threadId}, ${kept.map((k) => k.id)}::uuid[], ${card}, ${sha256(card)}) RETURNING id`;
    if (!r) throw new Error('recap insert failed');
    const notifications: string[] = [];
    if (bulk.length > 0) {
      const [n] = await tx<{ id: string }[]>`
        INSERT INTO notifications (recap_id, kind, tier, suggested_tier, delivery, deliver_at, owner_initiated, reason)
        VALUES (${r.id}, 'recap', 'decide', 'decide', 'now', ${deps.now()}, true, 'owner_initiated') RETURNING id`;
      if (n) notifications.push(n.id);
    }
    for (const k of own) {
      const [n] = await tx<{ id: string }[]>`
        INSERT INTO notifications (claim_id, kind, tier, suggested_tier, delivery, deliver_at, owner_initiated, reason)
        VALUES (${k.id}, 'claim', 'decide', 'decide', 'now', ${deps.now()}, true, 'owner_initiated') RETURNING id`;
      if (n) notifications.push(n.id);
    }
    deps.log?.info('recap', { thread: threadId, captures: kept.length, dropped, bulk: bulk.length, own: own.length, followUps });
    return { recapId: r.id, captures: kept.length, dropped, followUps, notifications };
  });
}

/**
 * A surface that has no step runner or cockpit (the `sbrain chat` and `attach` CLI processes) hands the close to
 * serve: the `thread.close` job runs closeAndNotify there.
 */
export async function enqueueThreadClose(sql: Db, threadId: string): Promise<void> {
  await sql`UPDATE threads SET closed_at = now() WHERE id = ${threadId} AND closed_at IS NULL`;
  await enqueue(sql, 'thread.close', { thread_id: threadId }, { jobKey: `thread:${threadId}:close` });
}

/**
 * Closes the thread, makes the recap and hands its cards to the notifier. They are owner-initiated (the owner just
 * ended the conversation), so the policy delivers them at once, outside windows and holds (D-185).
 */
export async function closeAndNotify(deps: OrchDeps, threadId: string): Promise<RecapResult> {
  const r = await closeThread(deps, threadId);
  const rows = r.notifications.length === 0 ? [] : await deps.sql<{ id: string; delivered: boolean }[]>`
    SELECT id, delivered_at IS NOT NULL AS delivered FROM notifications WHERE id = ANY(${r.notifications}::uuid[])
    ORDER BY created_at, id`;
  for (const n of rows) {
    if (!n.delivered) await deliverRow(notifierDeps(deps), n.id);
  }
  return r;
}

/**
 * A thread's follow-ups as open commitments of the owner's side (D-343), once each: the idempotency key is the thread
 * and the follow-up's index, so a second close records nothing. Dated by deadline.ts from the last turn; an undated
 * one is followed up three working days later, like the owner's own undated commitments (S-own).
 */
async function recordFollowUps(tx: TxSql, t: ThreadRow, followUps: readonly FollowUp[], ref: Date,
  settings: { timeZone: string; windows: readonly string[] }): Promise<number> {
  let n = 0;
  for (const [i, f] of followUps.entries()) {
    const d = f.due_text === null ? null : resolveDeadline(f.due_text, ref, settings.timeZone);
    const dueAt = d?.status === 'resolved' ? d.at : null;
    const followupAt = dueAt === null ? addWorkingDays(ref, UNDATED_FOLLOWUP_WORKING_DAYS, settings.timeZone, settings.windows) : null;
    const rows = await tx`
      INSERT INTO commitments (side, text, due_at, dated, status, followup_at, domain, idem_key, project_id, scope)
      VALUES ('me', ${f.text}, ${dueAt}, ${dueAt !== null}, 'open', ${followupAt}, ${t.domain},
              ${sha256(`thread:${t.id}:followup:${i + 1}`)}, ${t.project_id}, ${t.scope})
      ON CONFLICT (idem_key) DO NOTHING RETURNING id`;
    n += rows.length;
  }
  return n;
}

function claimKind(k: Capture['kind']): string {
  return k; // the capture kinds are claim kinds (question, correction, … are in claims.kind)
}

async function insertCapture(tx: TxSql, t: ThreadRow, c: Capture, evidence: { message_id: string; quote: string }[]): Promise<string | null> {
  try {
    const [row] = await tx.savepoint((sp: TxSql) => sp<{ id: string }[]>`
      SELECT claim_insert('orch:capture', ${sp.json({
        author: t.agent_id, kind: claimKind(c.kind), status: 'proposed', text: c.text, domain: t.domain,
        project_id: t.project_id, scope: t.scope, attrs: { thread_id: t.id }, evidence,
      })}) AS id`) as { id: string }[];
    return row?.id ?? null;
  } catch (err) {
    if ((err as { code?: string }).code === '23514') return null; // a quote the function refused
    throw err;
  }
}

const LETTER: Readonly<Record<string, string>> = { decision: 'D', preference: 'P', assumption: 'A', question: 'Q',
  correction: 'Correction', directive: 'Directive' };
const PLURAL: Readonly<Record<string, [string, string]>> = { decision: ['decision', 'decisions'],
  preference: ['preference', 'preferences'], assumption: ['assumption', 'assumptions'],
  question: ['open question', 'open questions'], correction: ['correction', 'corrections'], directive: ['directive', 'directives'] };

/**
 * The recap card (§5.7), deterministic from the captures: a count line, one line per bulk-confirmable capture, and
 * one ⚠ line per capture that needs its own tap (its own card follows). `Confirm all` confirms only the former.
 */
export function recapCardText(t: { project: string | null; agent_id: string }, items: readonly { kind: string; text: string;
  origin: string; bulk: boolean }[]): string {
  const counts = new Map<string, number>();
  for (const i of items) counts.set(i.kind, (counts.get(i.kind) ?? 0) + 1);
  const summary = [...counts].map(([k, n]) => `${n} ${(PLURAL[k] ?? [k, `${k}s`])[n === 1 ? 0 : 1]}`).join(', ');
  const who = t.project ? `${t.project[0]?.toUpperCase() ?? ''}${t.project.slice(1)}` : t.agent_id;
  const lines = [`${who} · session recap: ${summary}.`];
  for (const i of items.filter((x) => x.bulk)) lines.push(`${LETTER[i.kind] ?? i.kind}: ${oneLine(i.text)}`);
  for (const i of items.filter((x) => !x.bulk)) {
    const why = i.origin === 'owner' ? 'confirm separately' : "not in your own words: confirm separately";
    lines.push(`⚠ ${LETTER[i.kind] ?? i.kind}: ${oneLine(i.text)} (${why})`);
  }
  if (items.some((x) => x.bulk)) lines.push('', 'Confirm all confirms the unmarked lines only.');
  return lines.join('\n');
}

function oneLine(s: string): string {
  const one = s.replace(/[\r\n]+/g, ' ').trim();
  return one.length <= 200 ? one : `${one.slice(0, 199)}…`;
}
