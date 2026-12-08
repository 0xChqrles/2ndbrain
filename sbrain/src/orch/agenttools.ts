// Orch's side of the agent session tools (ARCHITECTURE §5.1; plan A7, G10; D-277). The gate's MCP endpoint validates a
// call, checks halt and derives the idempotency key from the calling activation; these hooks then write orch's own
// tables (missions, jobs, notifications), so the writer matrix (test/writers.test.ts) keeps one writer per table.
//
//   missionStart   a `missions` row (queued) and its `mission.run` job in one transaction, once per idempotency key;
//                  orch/missions.ts runs it (D-281). A mission (or its reviewer) that starts another one gives it the
//                  reviewed mission's owner
//   notifyOwner    a notifier item of kind `agent` (urgent: an interrupt, the agent's call, D-322), once per key,
//                  posted in the calling agent's Telegram topic (a mission's or its reviewer's: the mission's, `mission:<id>`)
//   draftMessage   the Writer step for one `message_draft` call (orch/writer.ts, D-333); the gate stores the draft
//   handoff        a `handoffs` row once per idempotency key (the calling owner conversation and its message, when the
//                  run answers one), then one line in the Lead's topic (a notifier item keyed on the row, D-340); the
//                  Lead's next thread consumes the row (orch/pack.ts threadPack)

import type { Sql } from '../core/db.js';
import type { JsonObject } from '../core/hash.js';
import type { AgentTools } from '../gate/mcp.js';
import { enqueue } from './jobs.js';
import { MISSION_AGENT, MISSION_RUN_ATTEMPTS, missionTopic, REVIEWER_AGENT } from './missions.js';
import { notifierDeps, notify } from './notifier.js';
import type { OrchDeps } from './support.js';
import { writerHook } from './writer.js';

/**
 * The per-mission agents: one agent row for many activations, each triggered by (`mission`, <mission id>) and owning
 * nothing (the mission's own session, D-281, and its cross-vendor reviewer, D-309): their notes go to the mission's
 * topic and a mission they start reports to the mission's owner (D-310 (3)).
 */
const PER_MISSION_AGENTS: ReadonlySet<string> = new Set([MISSION_AGENT, REVIEWER_AGENT]);

/** `knowledgeDir`: the knowledge repository, where the Writer reads `STYLE.md` and `people/` (none: neither). */
export function agentTools(deps: OrchDeps, opts: { knowledgeDir?: string | null } = {}): Required<AgentTools> {
  return {
    draftMessage: writerHook(deps, opts.knowledgeDir ?? null),
    async missionStart(i) {
      // A mission's (or its reviewer's) own mission_start: the new one reports to the same owner as the mission it runs
      // in (neither owns anything).
      const parent = PER_MISSION_AGENTS.has(i.agentId) ? await missionOfSession(deps.sql, i.sessionId, i.agentId) : null;
      const ownerAgent = PER_MISSION_AGENTS.has(i.ownerAgent) ? parent?.owner_agent ?? 'main' : i.ownerAgent;
      return missionStart(deps.sql, { ...i, ownerAgent });
    },
    async handoff(i) {
      const r = await recordHandoff(deps.sql, i);
      if (!r.ok) return r;
      // One line in the Lead's topic, keyed on the row: a re-run of the call finds the row and the same notification.
      const first = i.note.split(/\r?\n/).find((l) => l.trim() !== '')?.trim() ?? i.note.trim();
      const n = await notify(notifierDeps(deps), { kind: 'agent', tier: 'decide', dedupKey: `handoff:${r.handoff_id}`,
        body: { what: `${i.agentId} handed off to ${i.to}: ${first}`, text: i.note, session: i.sessionId }, topic: i.to });
      if (!n) deps.log?.warn('handoff line not written', { handoff: r.handoff_id });
      return r;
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
  };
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

/**
 * The handoff row, once per idempotency key (D-340). The conversation it comes from: the thread of the owner message the
 * calling run answers (trigger `message`), up to that message; none for a background run.
 */
export async function recordHandoff(sql: Sql, i: { sessionId: string; agentId: string; to: string; note: string; idemKey: string })
  : Promise<{ ok: true; handoff_id: string; deduped: boolean } | { ok: false; error: string }> {
  return sql.begin(async (tx) => {
    const [to] = await tx<{ status: string; runtime: string }[]>`SELECT status, runtime FROM agents WHERE id = ${i.to}`;
    if (!to || to.status !== 'active' || to.runtime !== 'agent') return { ok: false as const, error: 'unknown_agent' };
    const [from] = await tx<{ thread_id: string; message_id: string }[]>`
      SELECT m.thread_id, m.id AS message_id FROM runs r JOIN messages m ON m.id = r.trigger_ref
      WHERE r.session_id = ${i.sessionId} AND r.trigger_kind = 'message' LIMIT 1`;
    const [h] = await tx<{ id: string }[]>`
      INSERT INTO handoffs (from_agent, to_agent, session_id, from_thread, upto_message, note, idem_key)
      VALUES (${i.agentId}, ${i.to}, ${i.sessionId}, ${from?.thread_id ?? null}, ${from?.message_id ?? null}, ${i.note}, ${i.idemKey})
      ON CONFLICT (idem_key) DO NOTHING RETURNING id`;
    if (h) return { ok: true as const, handoff_id: h.id, deduped: false };
    const [old] = await tx<{ id: string }[]>`SELECT id FROM handoffs WHERE idem_key = ${i.idemKey}`;
    if (!old) throw new Error('handoff conflict without a row');
    return { ok: true as const, handoff_id: old.id, deduped: true };
  });
}
