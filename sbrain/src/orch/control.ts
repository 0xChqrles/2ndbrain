// Orch's side of the owner controls (M3, issue #31; ACTIONS.md §9.8, §9.5; ROADMAP §15.1 S-halt; as built: D-195,
// D-196, D-198). Deterministic, no model.
//
//   claimableTasks      a hard halt claims only normalize, route, notify and telegram.reply; a soft pause also lets
//                       the owner's own conversations run (lead.turn, thread.close); every other task (Q-read,
//                       case.open, the Lead consult, the CoS, the Writer, propose) is an activation and waits (D-196)
//   syncControl         every outbox tick: while halted, a case that had not reached a card (new, investigating,
//                       awaiting_consult, drafting) is parked `halted`; after the resume, every `halted` case becomes
//                       `paused` and the owner gets one card to restart or close each (D-198)
//   restartCase         paused → the stage it stopped at, at a new revision with its job: the Lead consult when it never
//                       answered, else the CoS. Completes once: jobs of the old revision are no-ops. Refused
//                       (`already_acted`) when the case's latest proposal has a member that ran or may have (D-259)
//   closeCase           paused → closed_silent
//   setAgentStatus      `sbrain agent pause|resume` (agents is orch-owned, D-119): the gate opens no session for a
//                       paused agent, its jobs wait (DeferJobError), and the consult rule skips a paused Lead (D-195)

import type { Db, Sql } from '../core/db.js';
import { sha256 } from '../core/hash.js';
import { cancelCaseConsults } from '../gate/control.js';
import { audit, isHalted } from '../gate/gateway.js';
import { controlLevel } from '../gate/halt.js';
import { caseJob, consultDecision, loadCase } from './cases.js';
import type { TaskName } from './jobs.js';
import { notifierDeps, notify } from './notifier.js';
import { transitionCase, type CaseState, type OrchDeps } from './support.js';

/**
 * Deterministic tasks that keep running under a halt: they store and route what arrives, and deliver cards and the
 * replies agents already wrote to the owner's own messages (`telegram.reply`, D-280: no model, no third party).
 */
export const HALT_TASKS: readonly TaskName[] = ['normalize', 'route', 'notify', 'telegram.reply'];
/**
 * A pause also lets the owner's own conversations run: a cockpit turn and the recap of a conversation the owner ended
 * (§9.8: a pause stops autonomous activations, not the owner's work; `sbrain chat` keeps working too).
 */
export const PAUSE_TASKS: readonly TaskName[] = [...HALT_TASKS, 'thread.close', 'lead.turn'];

/** The worker's task filter: what may be claimed under the current halt level. */
export function claimableTasks(deps: Pick<OrchDeps, 'sql' | 'gate'>): (tasks: readonly TaskName[]) => Promise<readonly TaskName[]> {
  return async (tasks) => {
    const level = await controlLevel(deps.sql, deps.gate.haltSentinel);
    if (level === 'none') return tasks;
    const allowed = level === 'hard' ? HALT_TASKS : PAUSE_TASKS;
    return tasks.filter((t) => allowed.includes(t));
  };
}

/** Case states before a card: what a halt parks. */
export const PRE_PROPOSAL: readonly CaseState[] = ['new', 'investigating', 'awaiting_consult', 'drafting'];

/**
 * Brings cases in line with the halt flag: halted → park the pre-proposal ones; not halted → `halted` ones become
 * `paused`, with one card for the owner. Idempotent; returns how many cases moved.
 */
export async function syncControl(deps: OrchDeps): Promise<number> {
  const { sql } = deps;
  const halted = await isHalted(sql, deps.gate);
  let moved = 0;
  if (halted) {
    const rows = await sql<{ id: string; state: CaseState; revision: number }[]>`
      SELECT id, state, revision FROM cases WHERE state = ANY(${[...PRE_PROPOSAL]}::text[])`;
    for (const r of rows) {
      // A drafting case whose proposal for this revision is already made (propose committed, the move to `proposed`
      // not yet) is not parked: its propose job re-runs after the resume, finds that proposal (dedup) and the case
      // follows it, so a reply that already went out is never restarted as if nothing had (D-259).
      if (r.state === 'drafting' && await proposalMade(sql, r.id, r.revision)) continue;
      if (await transitionCase(sql, r.id, [r.state], 'halted', 'orch:halt', { revision: r.revision })) moved++;
    }
    return moved;
  }
  const rows = await sql<{ id: string; revision: number }[]>`SELECT id, revision FROM cases WHERE state = 'halted'`;
  for (const r of rows) {
    if (await transitionCase(sql, r.id, ['halted'], 'paused', 'orch:resume', { revision: r.revision })) moved++;
  }
  if (moved > 0) {
    const [flag] = await sql<{ at: Date }[]>`SELECT updated_at AS at FROM system_flags WHERE key = 'halt'`;
    const [n] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM cases WHERE state = 'paused'`;
    const count = n?.n ?? moved;
    await notify(notifierDeps(deps), { kind: 'paused_cases', tier: 'decide', ownerInitiated: true,
      dedupKey: `resume:${(flag?.at ?? deps.now()).toISOString()}`,
      body: { what: `${count} case${count === 1 ? '' : 's'} paused by the halt`, why: 'Nothing restarts on its own after a resume.',
        recommend: 'Restart or close each one.' } });
  }
  return moved;
}

/** Whether the CoS's proposal for this case revision exists and is live or ran (its dedup slot, gateway.ts). */
async function proposalMade(sql: Db, caseId: string, revision: number): Promise<boolean> {
  const [p] = await sql`
    SELECT 1 FROM proposals WHERE dedup_key = ${sha256(`${caseId}|${revision}|cos`)} AND status IN ('pending', 'approved')`;
  return p !== undefined;
}

export type CaseControlResult = { ok: true; state: CaseState; revision: number } | { ok: false; reason: string };

/** Restarts a paused case where it stopped, at a new revision (its old jobs become no-ops). */
export async function restartCase(deps: Pick<OrchDeps, 'sql' | 'gate'>, caseId: string, actor: string): Promise<CaseControlResult> {
  if (await isHalted(deps.sql, deps.gate)) return { ok: false, reason: 'halted' };
  const od = deps as OrchDeps; // loadCase and consultDecision read only the database
  const c = await loadCase(od, caseId).catch(() => null);
  if (!c) return { ok: false, reason: 'not_found' };
  if (c.state !== 'paused') return { ok: false, reason: `state:${c.state}` };
  // A latest proposal with a member that ran (or may have) is not restarted: the CoS would decide again as if nothing
  // went out, and a new revision has new idempotency keys (D-259). The owner was told what was done; they close it.
  const [acted] = await deps.sql`
    SELECT 1 FROM actions a
    WHERE a.proposal_id = (SELECT id FROM proposals WHERE case_id = ${caseId} AND status <> 'superseded'
                           ORDER BY created_at DESC LIMIT 1)
      AND a.status IN ('executing', 'succeeded', 'unknown')`;
  if (acted) return { ok: false, reason: 'already_acted' };
  const d = await consultDecision(od, c);
  const target: CaseState = d.consult && c.consult_status !== 'answered' ? 'awaiting_consult' : 'drafting';
  if (target === 'awaiting_consult') await cancelCaseConsults(deps.sql, caseId, actor); // the halted Lead never answers
  const ok = await transitionCase(deps.sql, caseId, ['paused'], target, actor, { revision: c.revision, bumpRevision: true,
    ...(target === 'awaiting_consult' ? { consultStatus: 'pending' as const } : {}),
    then: caseJob(caseId, target, c.revision + 1) });
  return ok ? { ok: true, state: target, revision: c.revision + 1 } : { ok: false, reason: 'changed' };
}

/** Closes a paused case without a card. */
export async function closeCase(deps: Pick<OrchDeps, 'sql' | 'gate'>, caseId: string, actor: string): Promise<CaseControlResult> {
  const [c] = await deps.sql<{ state: CaseState; revision: number }[]>`SELECT state, revision FROM cases WHERE id = ${caseId}`;
  if (!c) return { ok: false, reason: 'not_found' };
  if (c.state !== 'paused') return { ok: false, reason: `state:${c.state}` };
  const ok = await transitionCase(deps.sql, caseId, ['paused'], 'closed_silent', actor, { revision: c.revision });
  return ok ? { ok: true, state: 'closed_silent', revision: c.revision } : { ok: false, reason: 'changed' };
}

/** The paused cases, oldest first, with a short line each (the card and `sbrain case list`). */
export async function pausedCases(sql: Db): Promise<{ id: string; line: string }[]> {
  const rows = await sql<{ id: string; sender: string | null; project: string | null; text: string | null }[]>`
    SELECT c.id, s.name AS sender, p.name AS project, e.text FROM cases c
    LEFT JOIN entities s ON s.id = c.sender_id LEFT JOIN entities p ON p.id = c.project_id
    LEFT JOIN events e ON e.id = c.source_event
    WHERE c.state = 'paused' ORDER BY c.created_at, c.id`;
  return rows.map((r) => {
    const text = (r.text ?? '').replace(/\s+/g, ' ').trim();
    const clipped = text.length > 80 ? `${text.slice(0, 79)}…` : text;
    return { id: r.id, line: `${r.sender ?? 'someone'}${r.project ? ` (${r.project})` : ''}: "${clipped}"` };
  });
}

/** `sbrain agent pause|resume <id>`: a DB override, no deploy (§4.1). Returns false for an unknown agent. */
export async function setAgentStatus(sql: Sql, agentId: string, status: 'active' | 'paused', actor: string): Promise<boolean> {
  return sql.begin(async (tx) => {
    const rows = await tx<{ was: string }[]>`
      UPDATE agents a SET status = ${status} FROM (SELECT id, status AS was FROM agents WHERE id = ${agentId} FOR UPDATE) o
      WHERE a.id = o.id RETURNING o.was`;
    if (rows.length === 0) return false;
    await audit(tx, { actor, event: status === 'paused' ? 'agent.pause' : 'agent.resume', payload: { agent: agentId, was: rows[0]?.was ?? null } });
    return true;
  });
}
