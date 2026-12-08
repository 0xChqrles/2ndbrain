// Orch's side of the agent session tools (ARCHITECTURE §5.1; plan A7, G10; D-277). The gate's MCP endpoint validates a
// call, checks halt and derives the idempotency key from the calling activation; these hooks then write orch's own
// tables (missions, jobs, notifications, cases), so the writer matrix (test/writers.test.ts) keeps one writer per table.
//
//   missionStart   a `missions` row (queued) and its `mission.run` job in one transaction, once per idempotency key;
//                  orch/missions.ts runs it (D-281). A mission (or its reviewer) that starts another one gives it the
//                  reviewed mission's owner
//   notifyOwner    a notifier item of kind `agent` (urgent: an interrupt, the agent's call, D-322), once per key,
//                  posted in the calling agent's Telegram topic (a mission's or its reviewer's: the mission's, `mission:<id>`)
//   caseGet        a case as an agent reads it
//   caseUpdate     close silently (before any live proposal), guarded on the revision; the close and the gate's propose
//                  lock the case row, so a reply is never queued for a closed case. A case a halt stopped (halted,
//                  paused) is the owner's to restart or close (D-284 (4))

import type { Sql } from '../core/db.js';
import type { JsonObject, JsonValue } from '../core/hash.js';
import { QReadOutput } from '../core/protocol.js';
import { cancelCaseConsults } from '../gate/control.js';
import type { AgentTools } from '../gate/mcp.js';
import { askHash } from './cases.js';
import { enqueue } from './jobs.js';
import { MISSION_AGENT, MISSION_RUN_ATTEMPTS, missionTopic, REVIEWER_AGENT } from './missions.js';
import { notifierDeps, notify } from './notifier.js';
import { getStage, threadMessages, type CaseState, type OrchDeps } from './support.js';
import type { QReadStage } from './stages.js';

/** States a case may be closed from by an agent: before any proposal, or parked by a halt (nothing ran, D-198). */
const CLOSABLE: readonly CaseState[] = ['new', 'investigating', 'awaiting_consult', 'drafting'];

/**
 * The per-mission agents: one agent row for many activations, each triggered by (`mission`, <mission id>) and owning
 * nothing (the mission's own session, D-281, and its cross-vendor reviewer, D-309): their notes go to the mission's
 * topic and a mission they start reports to the mission's owner (D-310 (3)).
 */
const PER_MISSION_AGENTS: ReadonlySet<string> = new Set([MISSION_AGENT, REVIEWER_AGENT]);

export function agentTools(deps: OrchDeps): Required<Omit<AgentTools, 'runConsult'>> {
  return {
    async missionStart(i) {
      // A mission's (or its reviewer's) own mission_start: the new one reports to the same owner as the mission it runs
      // in (neither owns anything).
      const parent = PER_MISSION_AGENTS.has(i.agentId) ? await missionOfSession(deps.sql, i.sessionId, i.agentId) : null;
      const ownerAgent = PER_MISSION_AGENTS.has(i.ownerAgent) ? parent?.owner_agent ?? 'main' : i.ownerAgent;
      return missionStart(deps.sql, { ...i, ownerAgent });
    },
    async notifyOwner(i) {
      const firstLine = i.text.split(/\r?\n/).find((l) => l.trim() !== '')?.trim() ?? i.text.trim();
      const before = await deps.sql`SELECT 1 FROM notifications WHERE kind = 'agent' AND dedup_key = ${i.dedupKey}`;
      // In the agent's own topic (D-279); a mission's, or its reviewer's, goes to the mission's topic (D-281, D-310 (3)).
      const mission = PER_MISSION_AGENTS.has(i.agentId) ? await missionOfSession(deps.sql, i.sessionId, i.agentId) : null;
      const who = mission ? `${i.agentId === MISSION_AGENT ? '' : `${i.agentId} of `}mission ${mission.id.slice(0, 8)}` : i.agentId;
      const r = await notify(notifierDeps(deps), { kind: 'agent', tier: i.when === 'brief' ? 'brief' : i.urgent ? 'interrupt' : 'decide', dedupKey: i.dedupKey,
        body: { what: `${who}: ${firstLine}`, text: i.text, session: i.sessionId }, // session: an inbound re-run's seed (D-327)
        topic: mission ? missionTopic(mission.id) : i.agentId });
      if (!r) return { ok: false, error: 'not_written' };
      return { ok: true, notification_id: r.id, delivery: r.delivery, deduped: before.length > 0 };
    },
    caseGet: (caseId) => caseGet(deps, caseId),
    async caseUpdate(i) {
      const actor = `agent:${i.agentId}`;
      const [c] = await deps.sql<{ state: CaseState; revision: number }[]>`SELECT state, revision FROM cases WHERE id = ${i.caseId}`;
      if (!c) return { ok: false, error: 'not_found' };
      if (i.revision !== null && c.revision !== i.revision) return { ok: false, error: `revision:${c.revision}` };
      // A paused case is one a halt stopped: only the owner restarts or closes it (ACTIONS §9.8, ORGANIZATION §4.3;
      // D-284 (4)), from the paused-cases card or `sbrain case restart|close`.
      if (c.state === 'paused' || c.state === 'halted') return { ok: false, error: 'paused_by_halt:owner_decides' };
      const closed = await closeSilently(deps.sql, i.caseId, i.revision, actor);
      if (!closed.ok) return closed;
      await cancelCaseConsults(deps.sql, i.caseId, actor); // a Lead still working on it has nobody to answer
      return closed;
    },
  };
}

/**
 * Closes a case silently under its row lock (D-278). The gate's `propose` takes the same lock, so the two are
 * serialized: a case with a live proposal (pending, or approved and queued at once, D-241) is not closable, because
 * its reply may already be on its way; a case closed first makes `propose` refuse (`case_closed`).
 */
async function closeSilently(sql: Sql, caseId: string, revision: number | null, actor: string)
  : Promise<{ ok: true; state: string; revision: number } | { ok: false; error: string }> {
  return sql.begin(async (tx) => {
    const [c] = await tx<{ state: CaseState; revision: number }[]>`SELECT state, revision FROM cases WHERE id = ${caseId} FOR UPDATE`;
    if (!c) return { ok: false as const, error: 'not_found' };
    if (revision !== null && c.revision !== revision) return { ok: false as const, error: `revision:${c.revision}` };
    if (c.state === 'closed_silent') return { ok: true as const, state: c.state, revision: c.revision }; // a re-run: done already
    if (!CLOSABLE.includes(c.state)) return { ok: false as const, error: `state:${c.state}` };
    const [live] = await tx`SELECT 1 FROM proposals WHERE case_id = ${caseId} AND status IN ('pending', 'approved') LIMIT 1`;
    if (live) return { ok: false as const, error: 'proposed' };
    await tx`SELECT set_config('sbrain.actor', ${actor}, true)`; // the case_transitions row's `by` (transitionCase does the same)
    await tx`UPDATE cases SET state = 'closed_silent' WHERE id = ${caseId}`;
    return { ok: true as const, state: 'closed_silent', revision: c.revision };
  });
}

/** The mission a session of a per-mission agent (`mission`, `reviewer`) runs in (its run's trigger), or null. */
async function missionOfSession(sql: Sql, sessionId: string, agentId: string): Promise<{ id: string; owner_agent: string } | null> {
  const [m] = await sql<{ id: string; owner_agent: string }[]>`
    SELECT m.id::text, m.owner_agent FROM runs r JOIN missions m ON m.id = r.trigger_ref
    WHERE r.session_id = ${sessionId} AND r.agent_id = ${agentId} AND r.trigger_kind = 'mission' LIMIT 1`;
  return m ?? null;
}

/** The mission and its job, once per idempotency key (a re-run of the calling activation finds the first one). */
export async function missionStart(sql: Sql, i: { sessionId: string; agentId: string; ownerAgent: string; brief: JsonObject;
  idemKey: string }): Promise<{ ok: true; mission_id: string; status: string; deduped: boolean } | { ok: false; error: string }> {
  return sql.begin(async (tx) => {
    const [owner] = await tx<{ status: string; runtime: string }[]>`SELECT status, runtime FROM agents WHERE id = ${i.ownerAgent}`;
    if (!owner || owner.status !== 'active' || owner.runtime !== 'agent') return { ok: false as const, error: 'unknown_owner_agent' };
    const [m] = await tx<{ id: string }[]>`
      INSERT INTO missions (owner_agent, created_by_agent, created_by_session, brief, idem_key)
      VALUES (${i.ownerAgent}, ${i.agentId}, ${i.sessionId}, ${tx.json(i.brief)}, ${i.idemKey})
      ON CONFLICT (idem_key) DO NOTHING RETURNING id`;
    if (!m) {
      const [old] = await tx<{ id: string; status: string }[]>`SELECT id, status FROM missions WHERE idem_key = ${i.idemKey}`;
      if (!old) throw new Error('mission conflict without a row');
      return { ok: true as const, mission_id: old.id, status: old.status, deduped: true };
    }
    await enqueue(tx, 'mission.run', { mission_id: m.id }, { jobKey: `mission:${m.id}`, maxAttempts: MISSION_RUN_ATTEMPTS });
    return { ok: true as const, mission_id: m.id, status: 'queued', deduped: false };
  });
}

async function caseGet(deps: OrchDeps, caseId: string): Promise<{ ok: true; case: JsonObject } | { ok: false; error: string }> {
  const { sql } = deps;
  const [c] = await sql<{ id: string; state: string; revision: number; scope: string; domain: string; thread_key: string;
    consult_status: string; deadline: Date | null; respond_by: Date | null; created_at: Date; source_event: string | null;
    sender: string | null; project: string | null; ask_hash: Buffer }[]>`
    SELECT c.id, c.state, c.revision, c.scope, c.domain, c.thread_key, c.consult_status, c.deadline, c.respond_by, c.created_at,
           c.source_event, s.name AS sender, p.name AS project, c.ask_hash
    FROM cases c LEFT JOIN entities s ON s.id = c.sender_id LEFT JOIN entities p ON p.id = c.project_id WHERE c.id = ${caseId}`;
  if (!c) return { ok: false, error: 'not_found' };
  const q = c.source_event === null ? null : await getStage<QReadStage>(sql, c.source_event, 'qread');
  const out = q?.output ? QReadOutput.safeParse(q.output) : null;
  const ask = out?.success ? out.data.asks.find((a) => askHash(a.quote).equals(c.ask_hash)) ?? null : null;
  const thread = await threadMessages(sql, c.thread_key);
  const consults = await sql<{ id: string; to_agent: string; status: string; answer: string | null; verdict: string | null }[]>`
    SELECT q.id, q.to_agent, q.status, r.body->>'answer' AS answer, r.body->>'verdict' AS verdict
    FROM agent_messages q LEFT JOIN agent_messages r ON r.parent_id = q.id AND r.kind = 'consult.reply'
    WHERE q.case_id = ${caseId} AND q.kind = 'consult.request' ORDER BY q.created_at`;
  const proposals = await sql<{ id: string; status: string; what: string; created_at: Date;
    actions: { type: string; status: string }[] }[]>`
    SELECT p.id, p.status, p.what, p.created_at,
           coalesce((SELECT jsonb_agg(jsonb_build_object('type', a.type, 'status', a.status) ORDER BY a.seq)
                     FROM actions a WHERE a.proposal_id = p.id), '[]'::jsonb) AS actions
    FROM proposals p WHERE p.case_id = ${caseId} ORDER BY p.created_at`;
  const iso = (d: Date | null): string | null => d?.toISOString() ?? null;
  const json = {
    id: c.id, state: c.state, revision: c.revision, scope: c.scope, domain: c.domain, project: c.project, sender: c.sender,
    ask: ask ? { text: ask.text, quote: ask.quote, due_text: ask.due_text } : null,
    deadline: iso(c.deadline), respond_by: iso(c.respond_by), opened_at: c.created_at.toISOString(),
    consult_status: c.consult_status,
    thread: thread.map((m) => ({ event_id: m.eventId, author: m.author, direction: m.direction, at: m.occurredAt, text: m.text })),
    consults: consults.map((x) => ({ id: x.id, to: x.to_agent, status: x.status, verdict: x.verdict, answer: x.answer })),
    proposals: proposals.map((p) => ({ id: p.id, status: p.status, what: p.what, at: p.created_at.toISOString(), actions: p.actions })),
  };
  return { ok: true, case: JSON.parse(JSON.stringify(json)) as Record<string, JsonValue> };
}
