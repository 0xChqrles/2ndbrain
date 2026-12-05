// The activation a gate session belongs to, for the idempotency of the effecting MCP tools (ARCHITECTURE §5.1; D-277,
// D-278). A crashed activation's re-run mints new sessions (and, for a consult, a new `consult.request` row), so the
// key must come from something the re-run shares with the crashed attempt, never from a session or message id.

import type { Db } from '../core/db.js';
import { canonicalJson, sha256 } from '../core/hash.js';

/**
 * The activation of a session:
 * - the run it was minted for (its agent and trigger: a re-run after a crash has the same);
 * - else the consult it answers: the activation the consult request recorded (the caller's activation, the callee and
 *   the question, all the same when a re-run asks again after boot recovery cancelled the first consult); a request
 *   written before D-278 has none, and keys on its own id;
 * - else the session itself (an owner's `attach` session, one conversation).
 */
export async function activationOf(sql: Db, sessionId: string): Promise<string> {
  const [run] = await sql<{ agent_id: string; trigger_kind: string; trigger_ref: string }[]>`
    SELECT agent_id, trigger_kind, trigger_ref::text FROM runs WHERE session_id = ${sessionId} ORDER BY started_at, id LIMIT 1`;
  if (run) return `run:${run.agent_id}:${run.trigger_kind}:${run.trigger_ref}`;
  const [consult] = await sql<{ id: string; activation: string | null }[]>`
    SELECT id::text, body->'gate'->>'activation' AS activation FROM agent_messages
    WHERE kind = 'consult.request' AND body->'gate'->>'callee_session' = ${sessionId}`;
  if (consult) return consult.activation ?? `consult:${consult.id}`;
  return `session:${sessionId}`;
}

/** The activation of a consult's callee: stable across the caller's re-asks of the same question to the same agent. */
export function consultActivation(caller: string, toAgent: string, questionSha: string): string {
  return `consult:${sha256(canonicalJson({ caller, to: toAgent, question: questionSha })).toString('hex')}`;
}

/** The idempotency key of one effecting call: the agent, its activation, the tool and the call's own key. */
export function effectKey(agentId: string, activation: string, tool: string, call: string): string {
  return `k:${sha256(canonicalJson({ agent: agentId, activation, tool, call })).toString('hex')}`;
}
