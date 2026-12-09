// Orch's side of the owner controls (M3, issue #31; ACTIONS.md §9.8, §9.5; ROADMAP §15.1 S-halt; as built: D-195,
// D-196, D-198). Deterministic, no model.
//
//   claimableTasks      a hard halt claims only normalize, route and telegram.reply; a soft pause also lets
//                       the owner's own conversations run (lead.turn, knowledge.commit, thread.close, note) and the absorb
//                       pass (absorb, D-350) and the import of an AI data export that feeds it (import, D-362); every other task (Q-read, an inbound session, a heartbeat, a mission, the
//                       knowledge curator) is an activation and waits (D-196, D-346). What a halt stopped is listed
//                       by orch/inbound.ts (stoppedByHalt, D-328), never restarted by code
//   setAgentStatus      `sbrain agent pause|resume` (agents is orch-owned, D-119): the gate opens no session for a
//                       paused agent, its jobs wait (DeferJobError) (D-195)

import type { Sql } from '../core/db.js';
import { audit } from '../gate/gateway.js';
import { controlLevel } from '../gate/halt.js';
import type { TaskName } from './jobs.js';
import type { OrchDeps } from './support.js';

/**
 * Deterministic tasks that keep running under a halt: they store and route what arrives, and deliver the replies
 * agents already wrote to the owner's own messages (`telegram.reply`, D-280: no model, no third party).
 */
export const HALT_TASKS: readonly TaskName[] = ['normalize', 'route', 'telegram.reply'];
/**
 * A pause also lets the owner's own conversations run: a cockpit turn, its knowledge commit (D-342), the recap of a
 * conversation the owner ended and its note (D-343) (§9.8: a pause stops autonomous activations, not the owner's work;
 * `sbrain chat` keeps working too). And the absorb pass (D-350): it reads history into knowledge/ and sends nothing, so
 * a live instance's history is absorbed while the pause keeps everything that acts (Q-read, inbound sessions) waiting; and
 * the `import` job that routes an AI data export to it (D-362), which only stores and routes.
 * A halt stops the commits and the pass too: no git process starts while halted.
 */
export const PAUSE_TASKS: readonly TaskName[] = [...HALT_TASKS, 'thread.close', 'lead.turn', 'knowledge.commit', 'note', 'absorb', 'import'];

/** The worker's task filter: what may be claimed under the current halt level. */
export function claimableTasks(deps: Pick<OrchDeps, 'sql' | 'gate'>): (tasks: readonly TaskName[]) => Promise<readonly TaskName[]> {
  return async (tasks) => {
    const level = await controlLevel(deps.sql, deps.gate.haltSentinel);
    if (level === 'none') return tasks;
    const allowed = level === 'hard' ? HALT_TASKS : PAUSE_TASKS;
    return tasks.filter((t) => allowed.includes(t));
  };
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
