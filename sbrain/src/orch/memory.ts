// Orch's memory writes (M2; MEMORY.md §8.4; D-21, D-67). Orch is the only module that calls claim_insert with an
// `orch:*` actor (test/writers.test.ts):
//
//   • orch:dispatch  the owner's own commitments, read by the Q-reader from an owner-authored event (S-own): an
//                    `observed` commitment claim (evidence: the event and the verbatim quote) and its `commitments`
//                    row (side `me`), dated by deadline.ts or, undated, with a follow-up 3 working days later.
//                    Silent: no case, no card. Code verified authorship through provider fields at normalize (§7.4),
//                    and the SQL function checks it again (owner origin, quote ⊆ text).
//   • orch:capture   a thread's captures (decisions, preferences, … with quotes from its turns) at recap time.

import type { Sql } from '../core/db.js';
import type { JsonObject } from '../core/hash.js';
import type { QReadCommitment } from '../core/protocol.js';
import { addDays, localParts, resolveDeadline, weekday, zonedTime, DEFAULT_DECISION_WINDOWS } from './deadline.js';

/** An undated owner commitment is followed up this many working days later (§15.1 S-own) [ASSUMPTION: Mon–Fri]. */
export const UNDATED_FOLLOWUP_WORKING_DAYS = 3;

/** `at` + n working days (Mon–Fri), at the first decision window, owner-local. */
export function addWorkingDays(at: Date, n: number, timeZone: string, windows: readonly string[] = DEFAULT_DECISION_WINDOWS): Date {
  const l = localParts(at, timeZone);
  let c = { y: l.y, m: l.m, d: l.d };
  let left = n;
  while (left > 0) {
    c = addDays(c, 1);
    const wd = weekday(c);
    if (wd !== 0 && wd !== 6) left--;
  }
  const [h, mi] = (windows[0] ?? '09:30').split(':').map(Number);
  return zonedTime(c, h ?? 9, mi ?? 30, timeZone);
}

export interface OwnerCommitmentResult extends JsonObject {
  recorded: number;
  dated: number;
  skipped: number;
}

/**
 * Records the owner's commitments found in one owner-authored event, once (the `extract` stage is written in the
 * same transaction, so a re-run records nothing twice). Only `who: owner` items whose quote is in the text reach
 * here (the resolve step dropped the others).
 */
export async function recordOwnerCommitments(sql: Sql, input: { eventId: string; commitments: readonly QReadCommitment[];
  occurredAt: Date; timeZone: string; domain: string; scope: string; projectId: string | null; threadKey: string | null;
  windows?: readonly string[] }): Promise<OwnerCommitmentResult> {
  return sql.begin(async (tx) => {
    const res: OwnerCommitmentResult = { recorded: 0, dated: 0, skipped: 0 };
    const [claimed] = await tx<{ event_id: string }[]>`
      INSERT INTO event_stages (event_id, stage, result, at) VALUES (${input.eventId}, 'extract', '{}', clock_timestamp())
      ON CONFLICT (event_id, stage) DO NOTHING RETURNING event_id`;
    if (!claimed) return (await tx<{ result: OwnerCommitmentResult }[]>`
      SELECT result FROM event_stages WHERE event_id = ${input.eventId} AND stage = 'extract'`)[0]?.result ?? res;
    for (const k of input.commitments) {
      if (k.who !== 'owner') { res.skipped++; continue; }
      const d = k.due_text === null ? null : resolveDeadline(k.due_text, input.occurredAt, input.timeZone);
      const dueAt = d?.status === 'resolved' ? d.at : null;
      const followupAt = dueAt === null ? addWorkingDays(input.occurredAt, UNDATED_FOLLOWUP_WORKING_DAYS, input.timeZone, input.windows) : null;
      const [c] = await tx<{ id: string }[]>`
        SELECT claim_insert('orch:dispatch', ${tx.json({
          author: 'owner', kind: 'commitment', status: 'observed', text: k.text, domain: input.domain,
          project_id: input.projectId, scope: input.scope,
          attrs: { side: 'me', due_at: dueAt?.toISOString() ?? null, due_text: k.due_text },
          valid_from: input.occurredAt.toISOString(),
          evidence: [{ event_id: input.eventId, quote: k.quote }],
        })}) AS id`;
      if (!c) throw new Error('claim_insert returned nothing');
      await tx`
        INSERT INTO commitments (side, text, due_at, dated, status, followup_at, thread_key, source_event, domain,
                                 claim_id, project_id, scope)
        VALUES ('me', ${k.text.slice(0, 500)}, ${dueAt}, ${dueAt !== null}, 'open', ${followupAt}, ${input.threadKey},
                ${input.eventId}, ${input.domain}, ${c.id}, ${input.projectId}, ${input.scope})`;
      res.recorded++;
      if (dueAt !== null) res.dated++;
    }
    await tx`UPDATE event_stages SET result = ${tx.json(res)} WHERE event_id = ${input.eventId} AND stage = 'extract'`;
    return res;
  });
}
