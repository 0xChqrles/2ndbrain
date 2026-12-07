// Consults between agents (ORGANIZATION.md §6.1–§6.4; issue #10). Agents never talk directly: every message is an
// `agent_messages` row written here, by the gate, which stamps tree, hop path, depth and deadline from session rows the agents cannot edit. Nothing here calls a model.
//
//   consultRequest (caller: orch on the CoS session's behalf for a case's forced consult, D-52; any agent session
//                   through the MCP tool `consult_request`, D-277)
//     → bounds (§6.3) → callee session minted → `consult.request` row
//   submitConsultReply (callee: the Lead, through the MCP tool `consult_reply`)
//     → schema → `consult.reply` row → request `open → answered` (guarded, so a re-run is a no-op)
//   awaitConsultReply (caller: hold ≤ 90 s, then `pending`; the callee gone without answering → `timed_out`, §6.4)
//
// Both writes are evaluated internal actions (`consult.request`, `consult.reply`): the policy evaluator checks the
// session, halt, registry and schema (no capability set since D-256), and each allowed call leaves an `actions` row,
// a `builtin` execution and an audit entry.

import { z } from 'zod';
import type { Db, Sql } from '../core/db.js';
import type { Lane } from '../core/lanes.js';
import { actionHash, idemKey, sha256, type JsonObject, type JsonValue } from '../core/hash.js';
import { ConsultReply, ConsultReplyInput, ConsultRequest } from '../core/protocol.js';
import { activationOf, consultActivation } from './activation.js';
import { proposeClaimTx } from './claims.js';
import { audit, isHalted, openSessionTx, type GateDeps } from './gateway.js';
import { evaluate, type EvalSession, type Evaluated } from './policy.js';
import { NotSentError, Registry, type ActionSpec } from './registry.js';

// ─────────────────────────────── bounds (§6.3) ───────────────────────────────

export interface ConsultBounds {
  /** Global depth ceiling: event → CoS (0) → Lead (1) → other Lead (2) → a third (3) (ORGANIZATION §6.3). */
  maxDepth: number;
  /** Consults one session may send ("fan-out ≤ 3 per turn": a session is one turn). */
  perSession: number;
  /** Open consults per case. */
  openPerCase: number;
  /** Consults per tree (the §6.3 "≤ 12 runs per tree": each consult is one callee run). */
  perTree: number;
  /**
   * When the answer is expected (§6.3): thorough 15 min, quick 5 min. A label only (a reply after it is flagged `late`):
   * nothing times out on it and the callee works until it answers (D-317).
   */
  quickDeadlineMs: number;
  thoroughDeadlineMs: number;
  /** The caller's longest hold in awaitConsultReply (§6.4: ≤ 90 s). */
  maxHoldMs: number;
}

export const CONSULT_BOUNDS: Readonly<ConsultBounds> = {
  maxDepth: 3,
  perSession: 3,
  openPerCase: 5,
  perTree: 12,
  quickDeadlineMs: 5 * 60_000,
  thoroughDeadlineMs: 15 * 60_000,
  maxHoldMs: 90_000,
};

// ─────────────────────────────── the two internal actions ───────────────────────────────

const ConsultRequestParams = z.strictObject({
  to_agent: z.string().regex(/^[a-z][a-z0-9_.:-]{0,63}$/),
  want: ConsultRequest.shape.want,
  mode: ConsultRequest.shape.mode,
  question_sha: z.string().regex(/^[0-9a-f]{64}$/),
});
const ConsultReplyParams = z.strictObject({
  request_id: z.uuid(),
  verdict: ConsultReply.shape.verdict,
});

const internal = (type: string): ActionSpec['execute'] => async () => {
  // Never reachable through the outbox: these run inline in the handlers below, inside the gate's transaction.
  throw new NotSentError(`${type} is an internal action`);
};
const noRecipients = () => ({ recipients: [], urls: [], mentions: [] });

export const consultRequestAction: ActionSpec<z.infer<typeof ConsultRequestParams>> = {
  type: 'consult.request',
  version: 1,
  schema: ConsultRequestParams,
  derive: noRecipients,
  render: (p) => [`Consult ${p.to_agent} (${p.want}, ${p.mode})`],
  execute: internal('consult.request'),
};

export const consultReplyAction: ActionSpec<z.infer<typeof ConsultReplyParams>> = {
  type: 'consult.reply',
  version: 1,
  schema: ConsultReplyParams,
  derive: noRecipients,
  render: (p) => [`Consult reply to ${p.request_id}: ${p.verdict}`],
  execute: internal('consult.reply'),
};

/** The registry the consult handlers evaluate against (kept apart from m0Registry: these never enter a bundle). */
export function consultRegistry(): Registry {
  return new Registry().register(consultRequestAction).register(consultReplyAction);
}
const REGISTRY = consultRegistry();

// ─────────────────────────────── consultRequest ───────────────────────────────

export interface ConsultRequestInput {
  /** The caller's session (the CoS step session in the MVP; orch calls this on its behalf, D-52). */
  fromSessionId: string;
  toAgent: string;
  caseId?: string | null;
  request: ConsultRequest;
  /** The lane the callee was picked onto (its session's `lane`, D-293); absent: none named. */
  lane?: Lane | null;
}

export type ConsultRequestResult =
  | {
      ok: true;
      messageId: string;
      treeId: string;
      deadline: Date;
      /** The callee session: hand `token` to the harness (runLead); it is shown once and stored only as a hash. */
      callee: { agentId: string; sessionId: string; token: string };
    }
  /** `existing`: on `duplicate`, the request already asked (a crashed consult's re-run reads its reply). */
  | { ok: false; reason: string; existing?: string };

interface SenderRow {
  id: string;
  tree_id: string;
  agent_id: string;
  domain: string;
  depth: number;
  priority: 'owner' | 'event';
  closed_at: Date | null;
  revoked_at: Date | null;
}

export async function consultRequest(sql: Sql, deps: GateDeps, input: ConsultRequestInput,
  bounds: Readonly<ConsultBounds> = CONSULT_BOUNDS): Promise<ConsultRequestResult> {
  const now = clock(deps);
  const req = ConsultRequest.safeParse(input.request);
  if (!req.success) return { ok: false, reason: 'schema' };
  const request = req.data;
  const questionSha = sha256(request.question).toString('hex');
  const caseId = input.caseId ?? null;

  return sql.begin(async (tx): Promise<ConsultRequestResult> => {
    // The sender row lock serializes this session's consults, so the fan-out counts below hold.
    const [sender] = await tx<SenderRow[]>`
      SELECT id, tree_id, agent_id, domain, depth, priority, closed_at, revoked_at
      FROM sessions WHERE id = ${input.fromSessionId} FOR UPDATE`;
    if (!sender) return { ok: false, reason: 'session_invalid' };
    const refuse = async (reason: string, evaluated?: Evaluated): Promise<ConsultRequestResult> => {
      await audit(tx, { actor: 'gate', event: 'consult.refused', sessionId: sender.id, ref: caseId,
        payload: { to: input.toAgent, reason, ...(evaluated ? { step: evaluated.trace.at(-1)?.step ?? '' } : {}) } });
      return { ok: false, reason };
    };

    const params = { to_agent: input.toAgent, want: request.want, mode: request.mode, question_sha: questionSha };
    const ev = evaluate(REGISTRY, evalSession(sender), { type: 'consult.request', params },
      { now, halted: await isHalted(tx, deps), phase: 'propose', domain: sender.domain });
    if (ev.kind !== 'allow') return refuse(ev.reason, ev);

    // Target: any active agent that runs as an agent session (every agent may consult every agent, D-240, D-277); a
    // step has no session to answer with (`target_not_allowed`). The self and cycle checks below are loop bounds.
    const [callee] = await tx<{ status: string; runtime: string }[]>`SELECT status, runtime FROM agents WHERE id = ${input.toAgent}`;
    if (!callee || callee.status !== 'active') return refuse('unknown_or_inactive_target');
    if (callee.runtime !== 'agent') return refuse('target_not_allowed');

    // Depth and cycles: the hop path is the chain of agents from the tree root down to the sender.
    const depth = sender.depth + 1;
    if (depth > bounds.maxDepth) return refuse('depth');
    const chain = await tx<{ agent_id: string }[]>`
      WITH RECURSIVE up AS (
        SELECT id, parent_id, agent_id, 0 AS n FROM sessions WHERE id = ${sender.id}
        UNION ALL
        SELECT s.id, s.parent_id, s.agent_id, up.n + 1 FROM sessions s JOIN up ON s.id = up.parent_id WHERE up.n < 8)
      SELECT agent_id FROM up ORDER BY n DESC`;
    const hops = chain.map((c) => c.agent_id);
    if (hops.includes(input.toAgent)) return refuse('cycle');
    // The same question to the same agent in this tree is asked once; a request cancelled because its callee died
    // (boot recovery, #17) doesn't count, so the consult's re-run can ask again.
    const [counts] = await tx<{ dup: string | null; mine: number; tree: number; open_case: number }[]>`
      SELECT
        (array_agg(id::text ORDER BY created_at DESC) FILTER (WHERE tree_id = ${sender.tree_id} AND to_agent = ${input.toAgent}
                           AND body->'gate'->>'question_sha' = ${questionSha} AND status <> 'cancelled'))[1] AS dup,
        count(*) FILTER (WHERE from_session = ${sender.id})::int AS mine,
        count(*) FILTER (WHERE tree_id = ${sender.tree_id})::int AS tree,
        count(*) FILTER (WHERE ${caseId}::uuid IS NOT NULL AND case_id = ${caseId} AND status = 'open')::int AS open_case
      FROM agent_messages WHERE kind = 'consult.request'`;
    if (counts?.dup) return { ...(await refuse('duplicate')), existing: counts.dup } as ConsultRequestResult;
    if ((counts?.mine ?? 0) >= bounds.perSession) return refuse('fanout_session');
    if ((counts?.open_case ?? 0) >= bounds.openPerCase) return refuse('fanout_case');
    if ((counts?.tree ?? 0) >= bounds.perTree) return refuse('fanout_tree');

    const deadline = new Date(now.getTime() + (request.mode === 'thorough' ? bounds.thoroughDeadlineMs : bounds.quickDeadlineMs));
    const calleeSession = await openSessionTx(tx, deps, {
      agentId: input.toAgent, domain: sender.domain, originChannel: 'consult', caseId, parentId: sender.id,
      priority: sender.priority, lane: input.lane ?? null,
    });

    const [{ id: messageId } = { id: '' }] = await tx<{ id: string }[]>`SELECT uuidv7()::text AS id`;
    // The callee's activation (D-278): the caller's own activation, the callee and the question. A re-run of the caller
    // that asks again after boot recovery cancelled this consult gets a new row and a new callee session, but the same
    // activation, so the new callee's effecting tools find what the first one did.
    const activation = consultActivation(await activationOf(tx, sender.id), input.toAgent, questionSha);
    const body: JsonObject = {
      request: request as unknown as JsonValue,
      gate: { callee_session: calleeSession.id, question_sha: questionSha, activation },
    };
    await tx`
      INSERT INTO agent_messages (id, tree_id, corr_id, parent_id, kind, from_session, from_agent, to_agent, case_id,
                                  domain, hop_path, depth, deadline, body, status, created_at)
      VALUES (${messageId}, ${sender.tree_id}, ${messageId}, NULL, 'consult.request', ${sender.id}, ${sender.agent_id},
              ${input.toAgent}, ${caseId}, ${sender.domain}, ${[...hops, input.toAgent]}::text[], ${depth}, ${deadline},
              ${tx.json(body)}, 'open', ${now})`;
    await recordInternal(tx, sender, ev, messageId, now);
    await audit(tx, { actor: 'gate', event: 'consult.request', sessionId: sender.id, ref: messageId,
      payload: { to: input.toAgent, callee_session: calleeSession.id, depth,
        mode: request.mode, want: request.want } });
    return {
      ok: true, messageId, treeId: sender.tree_id, deadline,
      callee: { agentId: input.toAgent, sessionId: calleeSession.id, token: calleeSession.token },
    };
  });
}

// ─────────────────────────────── submitConsultReply ───────────────────────────────

export type ConsultReplyResult =
  | { ok: true; replyId: string; requestId: string; caseId: string | null; late: boolean }
  | { ok: false; reason: string; issues?: string[] };

interface RequestRow {
  id: string;
  tree_id: string;
  corr_id: string;
  from_agent: string;
  case_id: string | null;
  domain: string;
  hop_path: string[];
  depth: number;
  deadline: Date;
  status: string;
}

/**
 * The callee's answer, from the `consult_reply` MCP tool. The reply is bound to the consult that minted the
 * caller's session (a session answers exactly one consult, once). A reply after the deadline is accepted and
 * flagged `late` (§6.4: it bumps the case revision and triggers one recheck in orch).
 */
export async function submitConsultReply(sql: Sql, deps: GateDeps, input: { sessionId: string; reply: unknown })
  : Promise<ConsultReplyResult> {
  const now = clock(deps);
  const parsed = ConsultReplyInput.safeParse(input.reply);
  if (!parsed.success) {
    return { ok: false, reason: 'schema',
      issues: parsed.error.issues.slice(0, 10).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`) };
  }
  const { proposed_claims: proposedClaims = [], ...replyInput } = parsed.data;
  const reply: ConsultReply = ConsultReply.parse({ ...replyInput, v: 1, related_work: [] });

  return sql.begin(async (tx): Promise<ConsultReplyResult> => {
    const [session] = await tx<SenderRow[]>`
      SELECT id, tree_id, agent_id, domain, depth, priority, closed_at, revoked_at
      FROM sessions WHERE id = ${input.sessionId}`;
    if (!session) return { ok: false, reason: 'session_invalid' };
    const [req] = await tx<RequestRow[]>`
      SELECT id, tree_id, corr_id, from_agent, case_id, domain, hop_path, depth, deadline, status
      FROM agent_messages
      WHERE kind = 'consult.request' AND body->'gate'->>'callee_session' = ${session.id}
      FOR UPDATE`;
    const ev = evaluate(REGISTRY, evalSession(session),
      { type: 'consult.reply', params: { request_id: req?.id ?? '00000000-0000-0000-0000-000000000000', verdict: reply.verdict } },
      { now, halted: await isHalted(tx, deps), phase: 'propose', domain: session.domain });
    const refuse = async (reason: string): Promise<ConsultReplyResult> => {
      await audit(tx, { actor: 'gate', event: 'consult.reply_refused', sessionId: session.id, ref: req?.id ?? null,
        payload: { reason } });
      return { ok: false, reason };
    };
    if (ev.kind !== 'allow') return refuse(ev.reason);
    if (!req) return refuse('no_consult_for_session');
    if (req.status === 'answered') return refuse('already_answered');
    if (req.status !== 'open' && req.status !== 'timed_out') return refuse(`consult_${req.status}`);

    const late = req.status === 'timed_out' || req.deadline <= now;
    const [{ id: replyId } = { id: '' }] = await tx<{ id: string }[]>`SELECT uuidv7()::text AS id`;
    await tx`
      INSERT INTO agent_messages (id, tree_id, corr_id, parent_id, kind, from_session, from_agent, to_agent, case_id,
                                  domain, hop_path, depth, deadline, body, status, created_at)
      VALUES (${replyId}, ${req.tree_id}, ${req.corr_id}, ${req.id}, 'consult.reply', ${session.id}, ${session.agent_id},
              ${req.from_agent}, ${req.case_id}, ${req.domain}, ${req.hop_path}::text[], ${req.depth}, ${req.deadline},
              ${tx.json(reply as unknown as JsonValue)}, 'open', ${now})`;
    const updated = await tx`
      UPDATE agent_messages SET status = 'answered' WHERE id = ${req.id} AND status IN ('open', 'timed_out')`;
    if (updated.count !== 1) throw new Error('consult request changed under lock');
    await recordInternal(tx, session, ev, replyId, now);
    // The Lead's proposed claims (D-170): `proposed`, origin computed from the evidence (`agent` at best); one
    // the gate refuses (a bad quote, a foreign supersession) is dropped without failing the reply.
    let claims = 0;
    for (const draft of proposedClaims) {
      const r = await proposeClaimTx(tx, { sessionId: session.id, draft, viaConsultReply: replyId, at: now });
      if (r.ok) claims++;
    }
    await audit(tx, { actor: 'gate', event: 'consult.reply', sessionId: session.id, ref: replyId,
      payload: { request: req.id, verdict: reply.verdict, citations: reply.citations.length, late, claims,
        claims_dropped: proposedClaims.length - claims } });
    return { ok: true, replyId, requestId: req.id, caseId: req.case_id, late };
  });
}

// ─────────────────────────────── awaitConsultReply ───────────────────────────────

export type ConsultAwaitResult =
  | { status: 'answered'; replyId: string; reply: ConsultReply; late: boolean }
  | { status: 'pending'; deadline: Date }
  | { status: 'timed_out' | 'cancelled' | 'rejected' | 'not_found' };

/**
 * The caller's long-poll (`consult_await`, §6.3/§6.4): holds up to `holdMs` (capped at 90 s) for the reply, then
 * answers `pending`. An open consult whose callee session ended (closed or revoked) without answering becomes
 * `timed_out` (guarded, idempotent): nobody can answer it any more. The deadline never times it out (D-317). A harness
 * caller passes `holdMs: 0` (it never holds).
 */
export async function awaitConsultReply(sql: Sql, deps: GateDeps, input: { messageId: string; holdMs?: number; pollMs?: number },
  bounds: Readonly<ConsultBounds> = CONSULT_BOUNDS): Promise<ConsultAwaitResult> {
  const holdMs = Math.max(0, Math.min(input.holdMs ?? 0, bounds.maxHoldMs));
  const pollMs = Math.max(50, input.pollMs ?? 250);
  const until = Date.now() + holdMs;
  for (;;) {
    const [row] = await sql<{ status: string; deadline: Date; reply_id: string | null; reply: unknown; reply_at: Date | null;
      callee_gone: boolean }[]>`
      SELECT q.status, q.deadline, r.id AS reply_id, r.body AS reply, r.created_at AS reply_at,
             coalesce(s.closed_at IS NOT NULL OR s.revoked_at IS NOT NULL, false) AS callee_gone
      FROM agent_messages q
      LEFT JOIN agent_messages r ON r.parent_id = q.id AND r.kind = 'consult.reply'
      LEFT JOIN sessions s ON s.id = (q.body->'gate'->>'callee_session')::uuid
      WHERE q.id = ${input.messageId} AND q.kind = 'consult.request'
      ORDER BY r.created_at LIMIT 1`;
    if (!row) return { status: 'not_found' };
    if (row.status === 'answered' && row.reply_id !== null) {
      return { status: 'answered', replyId: row.reply_id, reply: ConsultReply.parse(row.reply),
        late: row.reply_at !== null && row.reply_at > row.deadline };
    }
    if (row.status === 'cancelled' || row.status === 'rejected' || row.status === 'timed_out') return { status: row.status };
    if (row.callee_gone) {
      if ((await expireConsults(sql, deps, input.messageId)).length > 0) return { status: 'timed_out' };
      continue; // lost a race with the reply or another sweep: re-read
    }
    if (Date.now() >= until) return { status: 'pending', deadline: row.deadline };
    await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(1, until - Date.now()))));
  }
}

/**
 * Marks `timed_out` the open consults whose callee session ended (closed when its run ended, or revoked by the owner)
 * without answering: no reply can come any more (orch's timer, or one message). Never on the clock (D-317). Returns the
 * ids changed.
 */
export async function expireConsults(sql: Sql, _deps: GateDeps, messageId?: string): Promise<string[]> {
  return sql.begin(async (tx) => {
    const rows = await tx<{ id: string; case_id: string | null }[]>`
      UPDATE agent_messages q SET status = 'timed_out'
      FROM sessions s
      WHERE q.kind = 'consult.request' AND q.status = 'open' AND s.id = (q.body->'gate'->>'callee_session')::uuid
        AND (s.closed_at IS NOT NULL OR s.revoked_at IS NOT NULL)
        AND (${messageId ?? null}::uuid IS NULL OR q.id = ${messageId ?? null})
      RETURNING q.id, q.case_id`;
    for (const r of rows) await audit(tx, { actor: 'gate', event: 'consult.timeout', ref: r.id });
    return rows.map((r) => r.id);
  });
}

// ─────────────────────────────── helpers ───────────────────────────────

function clock(deps: GateDeps): Date {
  return deps.now?.() ?? new Date();
}

function evalSession(s: SenderRow): EvalSession {
  return { id: s.id, closedAt: s.closed_at, revokedAt: s.revoked_at };
}

/** The trail of an allowed internal action: an `actions` row and a `builtin` execution, both already succeeded. */
async function recordInternal(tx: Db, session: SenderRow, ev: Evaluated, messageId: string, now: Date): Promise<void> {
  const { spec, params, derived } = ev;
  if (!spec || !params || !derived) throw new Error('evaluated internal action is missing its spec');
  const hash = actionHash({ type: spec.type, type_version: spec.version, params, recipients: derived.recipients,
    domain: session.domain });
  const [action] = await tx<{ id: string }[]>`
    INSERT INTO actions (proposal_id, session_id, type, type_version, params, derived, domain, seq,
                         action_hash, decision, decision_trace, status, created_at)
    VALUES (NULL, ${session.id}, ${spec.type}, ${spec.version}, ${tx.json(params)},
            ${tx.json(derived as unknown as JsonValue)}, ${session.domain}, 0, ${hash},
            'allow', ${tx.json(ev.trace as unknown as JsonValue)}, 'succeeded', ${now})
    RETURNING id`;
  if (!action) throw new Error('action insert failed');
  await tx`
    INSERT INTO executions (action_id, authorization_kind, authorization_id, idem_key, status, external_ref, queued_at,
                            started_at, finished_at)
    VALUES (${action.id}, 'builtin', NULL, ${idemKey(hash, messageId)}, 'succeeded', ${`agent_message:${messageId}`},
            ${now}, ${now}, ${now})`;
}
