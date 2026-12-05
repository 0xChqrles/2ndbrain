// Conversations the owner holds with an agent from the web cockpit (M3, issue #44; D-203): a Project Lead, or an
// agent without a repository, the CoS first (plan A7, D-277). Same model as `sbrain chat` (§5.5): our tables are
// canonical, every turn is a `messages` row, and the mode card and the L0 directives go with every turn; a reply that
// breaks the mode card's machine parts is redone once. A Project Lead's turn is a fresh activation seeded with the
// conversation so far; the CoS resumes the thread's engine session (threads.engine_session_id). The turn runs in
// serve, as the `lead.turn` job.
//
//   openAppThread      a thread (surface `app`) plus its presence session (origin `web`, priority `owner`, no budget):
//                      while it is open the notifier holds everything else (implicit `deep`, §11.3)
//   postOwnerMessage   the owner's turn → `lead.turn {thread_id, message_id}`
//   leadTurnStage      one agent activation, a run (agent, `message`, the owner's message id) under a session of its
//                      own; the reply is appended; the owner is told
//   endAppThread       closes the presence session and the thread → `thread.close` (the recap card)
//
// Idempotent: the turn is a run (runStep), so a re-run after the reply was produced reuses it, and the agent's
// effecting tools are keyed on that run's trigger (gate/mcp.ts, D-277); a re-run finds the reply stored and stops; a
// turn for an older message stops when a newer owner message is there (that message's job answers both).

import { z } from 'zod';
import type { Db, Sql } from '../core/db.js';
import type { JsonObject } from '../core/hash.js';
import { DEFAULT_MODE, isMode, redoInstruction, validateReply } from '../core/modes.js';
import { l0Directives } from '../gate/claims.js';
import { closeSession, isHalted, openSession, type GateDeps } from '../gate/gateway.js';
import { enqueue, PermanentJobError } from './jobs.js';
import type { OwnerTurnPort } from './ports.js';
import { runStep } from './support.js';
import { appendMessage, enqueueThreadClose, openThread } from './threads.js';

/** Turns given to each activation (`sbrain chat`'s CHAT_HISTORY_TURNS) [ASSUMPTION: 20]. */
export const OWNER_TURN_HISTORY = 20;
/** How long a cockpit conversation may stay open (the presence session's TTL, like `sbrain chat`). */
export const APP_THREAD_TTL_SECONDS = 8 * 3600;
const TURN_TTL_SECONDS = 30 * 60;
const TURN_BUDGET_TOKENS = 3_000_000;
export const MAX_OWNER_MESSAGE = 8000;

export interface OwnerTurnDeps {
  sql: Sql;
  gate: GateDeps;
  ownerTurn?: OwnerTurnPort | undefined;
  log?: import('../core/log.js').Logger | undefined;
}

/**
 * The domain of the owner's conversations with an agent that has no project (the CoS): a real one when the instance
 * ingests a real source (memory_search then reads all real memory, D-240), else the synthetic world (dev, tests).
 */
export async function ownerConversationDomain(sql: Db): Promise<string> {
  const [r] = await sql<{ domain: string }[]>`
    SELECT domain FROM sources WHERE status = 'active' AND domain <> 'synthetic' ORDER BY domain DESC LIMIT 1`;
  return r?.domain ?? 'synthetic';
}

/**
 * Opens a cockpit conversation with a project's Lead (`projectName`) or with an agent session that has no repository
 * (`agentId`, e.g. `cos`).
 */
export async function openAppThread(sql: Sql, gate: GateDeps, input: { projectName?: string; agentId?: string; mode?: string })
  : Promise<{ ok: true; threadId: string } | { ok: false; reason: string }> {
  const mode = input.mode && isMode(input.mode) ? input.mode : DEFAULT_MODE;
  if (input.agentId !== undefined && !input.agentId.startsWith('pl:')) {
    const agentId = input.agentId;
    const [agent] = await sql<{ status: string; runtime: string }[]>`SELECT status, runtime FROM agents WHERE id = ${agentId}`;
    if (agent?.status !== 'active' || agent.runtime !== 'agent') return { ok: false, reason: 'no_agent' };
    if (await isHalted(sql, gate)) return { ok: false, reason: 'halted' };
    const domain = await ownerConversationDomain(sql);
    const presence = await openSession(sql, gate, { agentId, domain, originChannel: 'web', priority: 'owner',
      ttlSeconds: APP_THREAD_TTL_SECONDS, budgetTokens: 0 });
    const threadId = await openThread(sql, { agentId, surface: 'app', mode, domain, projectId: null });
    await sql`UPDATE threads SET session_id = ${presence.id} WHERE id = ${threadId}`;
    return { ok: true, threadId };
  }
  const projectName = input.projectName ?? input.agentId?.slice('pl:'.length) ?? '';
  const [p] = await sql<{ id: string; domain: string | null; repo: string | null }[]>`
    SELECT e.id, e.attrs->>'domain' AS domain, e.attrs->>'repo' AS repo
    FROM entity_aliases a JOIN entities e ON e.id = a.entity_id
    WHERE a.alias_kind = 'project' AND a.value = ${projectName} AND e.kind = 'project' AND e.status = 'active'`;
  if (!p) return { ok: false, reason: 'no_project' };
  if (!p.repo) return { ok: false, reason: 'no_repo' };
  const agentId = `pl:${projectName}`;
  const [agent] = await sql<{ status: string }[]>`SELECT status FROM agents WHERE id = ${agentId}`;
  if (agent?.status !== 'active') return { ok: false, reason: 'no_lead' };
  if (await isHalted(sql, gate)) return { ok: false, reason: 'halted' };
  const domain = p.domain ?? 'synthetic';
  const presence = await openSession(sql, gate, { agentId, domain, originChannel: 'web', priority: 'owner',
    ttlSeconds: APP_THREAD_TTL_SECONDS, budgetTokens: 0 });
  const threadId = await openThread(sql, { agentId, surface: 'app', mode, domain, projectId: p.id });
  await sql`UPDATE threads SET session_id = ${presence.id} WHERE id = ${threadId}`;
  return { ok: true, threadId };
}

export interface AppThreadState {
  id: string;
  agent_id: string;
  surface: string;
  mode: string;
  domain: string;
  project_id: string | null;
  closed_at: Date | null;
  session_id: string | null;
  /** The conversation's resumable engine session (§5.5), or null. */
  engine_session_id: string | null;
  /** The presence session is still live (an app thread whose session expired is ended on the next read). */
  live: boolean;
}

export async function appThread(sql: Sql, threadId: string, now: Date): Promise<AppThreadState | null> {
  const [t] = await sql<AppThreadState[]>`
    SELECT t.id, t.agent_id, t.surface, t.mode, t.domain, t.project_id, t.closed_at, t.session_id, t.engine_session_id,
           coalesce(s.closed_at IS NULL AND s.revoked_at IS NULL AND s.expires_at > ${now}, false) AS live
    FROM threads t LEFT JOIN sessions s ON s.id = t.session_id WHERE t.id = ${threadId}`;
  return t ?? null;
}

/** The owner's message in an open cockpit thread, and the job that answers it. */
export async function postOwnerMessage(sql: Sql, threadId: string, input: { text: string; mode?: string | null; now: Date })
  : Promise<{ ok: true; messageId: string } | { ok: false; reason: string }> {
  const text = input.text.trim();
  if (text === '') return { ok: false, reason: 'empty' };
  if (text.length > MAX_OWNER_MESSAGE) return { ok: false, reason: 'too_long' };
  const t = await appThread(sql, threadId, input.now);
  if (!t || t.surface !== 'app') return { ok: false, reason: 'not_found' };
  if (t.closed_at !== null) return { ok: false, reason: 'closed' };
  if (!t.live) {
    await endAppThread(sql, threadId);
    return { ok: false, reason: 'expired' };
  }
  const mode = input.mode && isMode(input.mode) ? input.mode : t.mode;
  // One turn at a time (a second tab or device could post while a turn runs): the reply to the earlier message would
  // land after the newer one, and the newer one's job would then find it "answered". Checked and written under the
  // thread's row lock, with the job, in one transaction.
  return sql.begin(async (tx) => {
    const [row] = await tx<{ closed: boolean }[]>`SELECT closed_at IS NOT NULL AS closed FROM threads WHERE id = ${threadId} FOR UPDATE`;
    if (!row || row.closed) return { ok: false as const, reason: 'closed' };
    const [busy] = await tx`SELECT 1 FROM jobs WHERE task = 'lead.turn' AND payload->>'thread_id' = ${threadId}
                            AND status IN ('queued', 'running') LIMIT 1`;
    if (busy) return { ok: false as const, reason: 'turn_in_progress' };
    await tx`UPDATE threads SET mode = ${mode} WHERE id = ${threadId}`;
    const [m] = await tx<{ id: string }[]>`
      INSERT INTO messages (thread_id, seq, author, text, mode, at)
      VALUES (${threadId}, (SELECT coalesce(max(seq), 0) + 1 FROM messages WHERE thread_id = ${threadId}), 'owner', ${text},
              ${mode}, ${input.now}) RETURNING id`;
    if (!m) throw new Error('message insert failed');
    await enqueue(tx, 'lead.turn', { thread_id: threadId, message_id: m.id }, { jobKey: `thread:${threadId}:turn:${m.id}`, maxAttempts: 2 });
    return { ok: true as const, messageId: m.id };
  });
}

/** Ends a cockpit conversation: the presence session closes and `thread.close` makes the recap card. */
export async function endAppThread(sql: Sql, threadId: string): Promise<void> {
  const [t] = await sql<{ session_id: string | null }[]>`SELECT session_id FROM threads WHERE id = ${threadId} AND surface = 'app'`;
  if (!t) return;
  if (t.session_id) await closeSession(sql, t.session_id);
  await enqueueThreadClose(sql, threadId);
}

const TurnOutput = z.object({ text: z.string(), engine_session_id: z.uuid().nullable() });

/** The `lead.turn` job. */
export async function leadTurnStage(deps: OwnerTurnDeps, threadId: string, messageId: string): Promise<void> {
  const { sql } = deps;
  const port = deps.ownerTurn;
  if (!port) throw new PermanentJobError('no owner-turn runner in this process');
  const now = deps.gate.now?.() ?? new Date();
  const t = await appThread(sql, threadId, now);
  if (!t || t.surface !== 'app') throw new PermanentJobError('thread not found');
  if (t.closed_at !== null) return; // the owner ended the conversation first
  const msgs = await sql<{ id: string; seq: number; author: 'owner' | 'agent'; text: string; mode: string | null }[]>`
    SELECT id, seq, author, text, mode FROM messages WHERE thread_id = ${threadId} ORDER BY seq`;
  const at = msgs.findIndex((m) => m.id === messageId);
  const msg = msgs[at];
  if (!msg || msg.author !== 'owner') throw new PermanentJobError('message not found');
  if (msgs.slice(at + 1).length > 0) return; // answered already, or a newer owner message's job answers both
  if (await isHalted(sql, deps.gate)) throw new PermanentJobError('halted');

  const card = port.loadMode(msg.mode ?? t.mode);
  const directives = (await l0Directives(sql, { domain: t.domain, projectId: t.project_id })).map((d) => d.text);
  const history = msgs.slice(0, at).slice(-OWNER_TURN_HISTORY).map((m) => ({ author: m.author, text: m.text }));
  // One run per owner message (agent, `message`, its id): its output is reused by a re-run, and its trigger keys the
  // agent's effecting tools (D-277). The session is the run's: origin `web`, priority `owner`, closed after the turn.
  const out = TurnOutput.parse(await runStep(deps, { agent: t.agent_id, runtime: 'agent', triggerKind: 'message', triggerRef: messageId,
    treeId: messageId, caseId: null, domain: t.domain, budgetTokens: TURN_BUDGET_TOKENS, originChannel: 'web', priority: 'owner',
    ttlSeconds: TURN_TTL_SECONDS, crashAt: null, manifest: { thread: threadId, message: messageId, mode: card.id, history: history.length } },
  async (auth) => {
    let engineSessionId = t.engine_session_id;
    const base = { threadId, agentId: t.agent_id, projectId: t.project_id, domain: t.domain, sessionToken: auth.sessionToken,
      history, message: msg.text, mode: card, directives };
    const ask = async (redo: string | null): Promise<string> => {
      const r = await port.turn({ ...base, redo, engineSessionId });
      if (r.engineSessionId !== undefined && r.engineSessionId !== null) engineSessionId = r.engineSessionId;
      return r.text;
    };
    let text = await ask(null);
    const problems = validateReply(card, text);
    if (problems.length > 0) {
      text = await ask(redoInstruction(card, problems));
      const still = validateReply(card, text);
      if (still.length > 0) deps.log?.warn('reply still breaks the mode card', { thread: threadId, mode: card.id, problems: still.length });
    }
    return { text, engine_session_id: engineSessionId };
  }, (o) => TurnOutput.parse(o) as unknown as JsonObject));
  // A re-run after a crash here finds the reply and stops above.
  if (out.engine_session_id !== null) {
    await sql`UPDATE threads SET engine_session_id = ${out.engine_session_id} WHERE id = ${threadId}`;
  }
  const text = out.text;
  await appendMessage(sql, threadId, { author: 'agent', text, mode: card.id });
  try {
    await port.replied?.({ threadId, agentId: t.agent_id, text });
  } catch (err) {
    deps.log?.warn('reply push failed', { thread: threadId, error: err instanceof Error ? err.name : 'Error' });
  }
}
