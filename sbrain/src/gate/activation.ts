// The activation a gate session belongs to, for the idempotency of the effecting MCP tools (ARCHITECTURE §5.1; D-277,
// D-278). A crashed activation's re-run mints new sessions, so the key must come from something the re-run shares with
// the crashed attempt, never from a session id.

import type { Db } from '../core/db.js';
import { canonicalJson, sha256 } from '../core/hash.js';

/**
 * What a caller may name as its activation (the `x-sbrain-activation` header, D-439): the Claude Code bridge
 * (`sbrain mcp`, harness/plug.ts) sends `<Claude Code session id>:<prompt id>`, one owner turn of a long conversation.
 */
export const ACTIVATION_HEADER = 'x-sbrain-activation';
export const NAMED_ACTIVATION_RE = /^[A-Za-z0-9._:-]{1,200}$/;

/**
 * The activation of a session:
 * - the one its caller named for this request (`named`, the bridge's owner turn, D-439: the same turn's repeated call
 *   is the same effect, the next turn's a new one; prefixed `turn:` so it never meets a run's or a session's);
 * - the run it is running now: a warm quick-answer process (orch/quick.ts, D-438) answers one question after another
 *   in one session, each question a run whose trigger_ref is the question's id, so each question is its own
 *   activation and the same question asked again on another lane (a new session, the same trigger) finds its first
 *   effects;
 * - else the run it was minted for (its agent and trigger: a re-run after a crash has the same);
 * - else the session itself (an owner's `attach` session, one conversation).
 */
export async function activationOf(sql: Db, sessionId: string, named: string | null = null): Promise<string> {
  if (named !== null) return `turn:${named}`;
  const [run] = await sql<{ agent_id: string; trigger_kind: string; trigger_ref: string }[]>`
    SELECT agent_id, trigger_kind, trigger_ref::text FROM runs WHERE session_id = ${sessionId}
    ORDER BY (status = 'running') DESC, started_at, id LIMIT 1`;
  if (run) return `run:${run.agent_id}:${run.trigger_kind}:${run.trigger_ref}`;
  return `session:${sessionId}`;
}

/** The idempotency key of one effecting call: the agent, its activation, the tool and the call's own key. */
export function effectKey(agentId: string, activation: string, tool: string, call: string): string {
  return `k:${sha256(canonicalJson({ agent: agentId, activation, tool, call })).toString('hex')}`;
}
