// The Action Gateway's database operations (ACTIONS.md §9.2–9.6; issue #6). This module is the only code path that
// writes proposals, actions, approvals, approval_uses, executions, sessions and the audit log (test/writers.test.ts),
// and the only one that runs executors. Nothing here calls a model.
//
//   openSession ─▶ propose ─┬─ (default, D-241) members queued `auto` ──────────────────────────▶ runOutbox ─▶ executor
//                           └─ (ask: true) card shown ─▶ approve | reject ─▶ members queued `approval` ─┘
//
// Invariants (zero-tolerance tests in test/gate.test.ts):
//   • every action executes at most once: one executions row per action, claimed `queued → executing` under its row
//     lock and never re-queued; its idem_key is stable across crash re-runs (an `auto` key is anchored on the
//     proposal's dedup key, D-258), so a re-run of `propose` finds the live proposal instead of making a second;
//   • an asked action executes only with an approval bound to its proposal's bundle_hash and to the exact card text
//     (rendered_hash), at most once (approval_uses), before the approval expires and while it is not revoked;
//   • at execution the params are re-parsed, the recipients re-derived and the action_hash recomputed: any change
//     invalidates the bundle; so does an action that became unavailable (halt → schema → availability, §9.5 v2: no
//     capabilities, tiers, step-up or known recipients since D-256);
//   • an all_or_nothing bundle runs in seq order and stops at the first failure;
//   • halt stops execution and approval, and cancels every member not yet started (G6); an ambiguous executor failure
//     is `unknown`, never retried blindly: only `reconcile` (a provider lookup by idem_key) may turn it into
//     `succeeded` or `failed`;
//   • a newer inbound message on the thread, a superseding proposal, a revocation or an expiry kills every member
//     of the bundle that has not started; a dead member keeps every other unstarted member from running (D-81); a
//     case reply decided on an older thread (a newer inbound message the CoS never saw) is invalidated at birth (D-259);
//   • propose and approve hold a share lock on the halt flag: a halt waits for them, then cancels what they queued.

import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { crashPoint } from '../core/crash.js';
import type { Db, Sql, TxSql } from '../core/db.js';
import { actionHash, autoIdemKey, bundleHash, canonicalJson, idemKey, renderedHash, sha256, type JsonObject, type JsonValue } from '../core/hash.js';
import { checkSinkText, formatFlags } from '../core/containment.js';
import type { Lane } from '../core/lanes.js';
import type { ContentSpec } from '../core/protocol.js';
import { bindCommitments } from './claims.js';
import { bundleDecision, evaluate, type DecisionKind, type EvalSession, type Evaluated } from './policy.js';
import { SLACK_SEND_TYPES, slackUnescape } from './slack.js';
import { TELEGRAM_SEND_TYPES } from './telegram.js';
import { HaltedNotSentError, NotSentError, type ActionSpec, type Derived, type ExecuteResult, type ReconcileVerdict, type Registry } from './registry.js';

type Tx = Db;
const H = 3_600_000;
const MIN = 60_000;

export interface GateDeps {
  registry: Registry;
  timeZone: string;
  /**
   * Writer containment at the sink (D-38 call site b, issue #24): `require` (serve) refuses a bundle with a
   * `chat.send` unless it comes with the ContentSpec it was written from; `check` (default) checks when one is
   * given. Either way a given spec is enforced: no new facts or commitments in the text. A Slack or Telegram send's
   * flags are audited warnings, never a refusal (D-267, D-271).
   */
  containment?: 'require' | 'check';
  /** Root-owned sentinel file: its presence halts everything even if the DB flag can't be read (§9.8). */
  haltSentinel?: string;
  now?: () => Date;
  /** The per-network send caps (default SEND_CAPS); tests set their own. */
  sendCaps?: Readonly<Record<string, SendCap>>;
}

/**
 * A network's send cap (ACTIONS §9.3, D-271): at most `perHour` executions of its action types claimed in any hour
 * (the gate's clock), and, with `existingConversationsOnly`, only into a conversation someone else already wrote in
 * (an inbound event in it). Applied by the outbox before the claim: over the cap the action waits `queued` for the
 * window to free; a new conversation fails the proposal (`new_conversation`, nothing sent). Account survival, not
 * permission: Telegram watches automated accounts and a banned account is a lost channel.
 */
export interface SendCap {
  perHour: number;
  existingConversationsOnly: boolean;
}

/** Telegram: 30 sends an hour, replies in existing conversations only (plan H3). Slack is not watched (plan H2). */
export const SEND_CAPS: Readonly<Record<string, SendCap>> = { telegram: { perHour: 30, existingConversationsOnly: true } };

// ─────────────────────────────── audit ───────────────────────────────

export interface AuditEntry {
  actor: string;
  event: string;
  ref?: string | null;
  sessionId?: string | null;
  /** ids, hashes, counts and reasons only: never message content (§13.1). */
  payload?: JsonObject | null;
}

export async function audit(tx: Tx, e: AuditEntry): Promise<void> {
  const payload = e.payload ?? null;
  await tx`
    INSERT INTO audit_log (actor, session_id, event, ref, payload)
    VALUES (${e.actor}, ${e.sessionId ?? null}, ${e.event}, ${e.ref ?? null}, ${payload === null ? null : tx.json(payload)})`;
}

// ─────────────────────────────── halt ───────────────────────────────

export async function isHalted(tx: Tx, deps: GateDeps): Promise<boolean> {
  if (deps.haltSentinel !== undefined && existsSync(deps.haltSentinel)) return true;
  try {
    const [row] = await tx<{ level: string | null }[]>`SELECT value->>'level' AS level FROM system_flags WHERE key = 'halt'`;
    // A missing flag row halts (fail closed). `soft` is the pause (§9.8): it stops new activations in orch, never the
    // gate, so the owner can still approve and execute cards that were already pending (D-196).
    return row === undefined || (row.level !== 'none' && row.level !== 'soft');
  } catch {
    return true;
  }
}

/**
 * Takes a share lock on the halt flag row for the rest of the transaction (G6, D-259). A halt's upsert of the flag
 * waits for every proposal or approval that read the flag as clear, so its `cancelUnstarted`, which runs after the
 * upsert, sees their rows: nothing queued before a halt survives it. Taken before any proposal lock (lock order:
 * halt flag → thread → proposal → execution → approval).
 */
async function lockHaltFlag(tx: Tx): Promise<void> {
  await tx`SELECT 1 FROM system_flags WHERE key = 'halt' FOR SHARE`;
}

/**
 * Serializes, per thread, the storing of a new inbound message (invalidateByInboundTx) with the making of a case
 * proposal on that thread (propose's staleness check): whichever commits second sees the other, so a reply drafted
 * before a newer message never escapes both checks (S-stale, D-259).
 */
async function lockThread(tx: Tx, threadKey: string): Promise<void> {
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`thread:${threadKey}`}, 0))`;
}

/**
 * The owner's `ask_actions` setting (D-258, D-259): the action types (or `*`) whose proposals wait for a card, whoever
 * made them (a case reply or `action_submit`). The one `ask` the owner can set until owner rules exist (D-247).
 */
export async function ownerAskTypes(db: Db): Promise<Set<string>> {
  const [r] = await db<{ value: JsonValue }[]>`SELECT value FROM owner_settings WHERE key = 'ask_actions'`;
  const v = r?.value;
  return new Set(Array.isArray(v) ? v.filter((t): t is string => typeof t === 'string') : []);
}

// ─────────────────────────────── sessions ───────────────────────────────

export interface OpenSessionInput {
  agentId: string;
  domain: string;
  originChannel: 'telegram' | 'cli' | 'web' | 'event' | 'consult';
  caseId?: string | null;
  treeId?: string;
  parentId?: string | null;
  runId?: string | null;
  ttlSeconds: number;
  budgetTokens: number;
  /** Shedding class at the metering proxy (D-104): owner-triggered work outlives event-driven work. */
  priority?: 'owner' | 'event';
  /** The lane the session was picked onto (sessions.lane, plan L8): the proxy admits and sheds its calls there. */
  lane?: Lane | null;
}

export interface OpenedSession {
  id: string;
  treeId: string;
  token: string;
}

/**
 * Mints a session. The token is returned once and only its hash is stored. It identifies the run for the trace, the
 * ledger and the proxy; it is not a capability (ARCHITECTURE §6, D-256): every session may call every tool.
 */
export async function openSession(sql: Sql, deps: GateDeps, input: OpenSessionInput): Promise<OpenedSession> {
  return sql.begin((tx) => openSessionTx(tx, deps, input));
}

/** openSession inside the caller's transaction (the consult handler mints the callee session with its request). */
export async function openSessionTx(tx: Tx, deps: GateDeps, input: OpenSessionInput): Promise<OpenedSession> {
  const now = clock(deps);
  if (!(input.ttlSeconds > 0 && input.ttlSeconds <= 24 * 3600)) throw new Error('ttlSeconds out of range');
  {
    const [agent] = await tx<{ status: string }[]>`SELECT status FROM agents WHERE id = ${input.agentId}`;
    if (!agent) throw new Error('unknown agent');
    if (agent.status !== 'active') throw new Error('agent not active');
    let depth = 0;
    let treeId = input.treeId ?? null;
    if (input.parentId) {
      const [parent] = await tx<{ depth: number; tree_id: string }[]>`
        SELECT depth, tree_id FROM sessions WHERE id = ${input.parentId} AND revoked_at IS NULL`;
      if (!parent) throw new Error('parent session not found or revoked');
      depth = parent.depth + 1;
      treeId = parent.tree_id;
    }
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(now.getTime() + input.ttlSeconds * 1000);
    const [row] = await tx<{ id: string; tree_id: string }[]>`
      INSERT INTO sessions (tree_id, parent_id, run_id, agent_id, domain, depth, case_id, origin_channel,
                            token_hash, budget_tokens, priority, expires_at, created_at, lane)
      VALUES (coalesce(${treeId}::uuid, uuidv7()), ${input.parentId ?? null}, ${input.runId ?? null}, ${input.agentId},
              ${input.domain}, ${depth}, ${input.caseId ?? null}, ${input.originChannel},
              ${sha256(token)}, ${input.budgetTokens}, ${input.priority ?? 'event'}, ${expiresAt}, ${now}, ${input.lane ?? null})
      RETURNING id, tree_id`;
    if (!row) throw new Error('session insert failed');
    await audit(tx, { actor: 'gate', event: 'session.open', ref: row.id, sessionId: row.id,
      payload: { agent: input.agentId, depth } });
    return { id: row.id, treeId: row.tree_id, token };
  }
}

/** Resolves a presented session token (MCP tools, consult replies) to its session id, or null. */
export async function sessionByToken(sql: Sql, deps: GateDeps, token: string): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const [row] = await sql<{ id: string }[]>`
    SELECT id FROM sessions WHERE token_hash = ${sha256(token)}
      AND revoked_at IS NULL AND closed_at IS NULL AND expires_at > ${clock(deps)}`;
  return row?.id ?? null;
}

/**
 * Moves a live session to another lane (sessions.lane): a tool-less step that fell over inside its activation, or a
 * consult callee picked after the MCP tool opened its session (D-293). The proxy reads it per request.
 */
export async function setSessionLane(sql: Sql, sessionId: string, lane: Lane): Promise<void> {
  await sql`UPDATE sessions SET lane = ${lane} WHERE id = ${sessionId} AND closed_at IS NULL`;
}

export async function closeSession(sql: Sql, sessionId: string): Promise<void> {
  await sql`UPDATE sessions SET closed_at = now() WHERE id = ${sessionId} AND closed_at IS NULL`;
}

/** Revokes a session and every session in its tree (`sbrain revoke session|tree`, §9.5). */
export async function revokeTree(sql: Sql, treeId: string, actor: string): Promise<number> {
  return sql.begin(async (tx) => {
    const rows = await tx`UPDATE sessions SET revoked_at = now() WHERE tree_id = ${treeId} AND revoked_at IS NULL RETURNING id`;
    await audit(tx, { actor, event: 'session.revoke_tree', ref: treeId, payload: { count: rows.length } });
    return rows.length;
  });
}

// ─────────────────────────────── propose ───────────────────────────────

export interface ProposeInput {
  sessionId: string;
  caseId: string | null;
  what: string;
  why: string;
  recommend: string;
  actions: readonly { type: string; params: unknown }[];
  /**
   * The pending proposal of the same case this one replaces (an edit instruction, §9.5). Without it, a second
   * proposal for the same case revision is treated as a crash re-run and returns the existing card (dedup_key).
   */
  supersedes?: string | null;
  /**
   * The ContentSpec a reply was written from, and what else it may draw on (D-38, issue #24). The gate checks every
   * `chat.send` text against it (no new dates, numbers, URLs, mentions, people or commitments) and requires the
   * bundle's `commitment.record` members to be exactly the spec's commitments.
   */
  content?: ProposeContent | null;
  /**
   * Ask the owner first (D-241's `ask`, D-258): the proposal is a pending card and its members wait for an approval.
   * Without it the gate approves the proposal itself and queues its members at once (`authorization_kind = 'auto'`).
   */
  ask?: boolean;
  /**
   * The caller's idempotency key for a proposal outside a case (`action_submit`'s `idem`, ≤ 200 chars): a second call
   * with the same agent and idem returns the first proposal (deduped) instead of making a new one. A case proposal is
   * keyed on its case revision instead.
   */
  idem?: string | null;
  /**
   * What the case reply was decided on (S-stale, D-259): the thread events the CoS saw, and, when its thread window was
   * full, the oldest message's time (older events were out of view on purpose). A newer inbound message on the thread
   * that is not among them makes the proposal stale at birth: it is stored and at once invalidated (`newer_inbound`),
   * so nothing runs and orch rechecks the case, as when the message lands after the proposal.
   */
  seen?: { eventIds: readonly string[]; since: string | null } | null;
}

export interface ProposeContent {
  spec: ContentSpec;
  thread: readonly { text: string; author?: string | null }[];
  people?: readonly string[];
  recipient?: string | null;
  dates?: readonly string[];
}

export type ProposeResult =
  | { ok: true; proposalId: string; deduped: boolean; decision: DecisionKind; cardText: string;
    /** `pending` (a card waiting for the owner) or `approved` (queued, or already run); a deduped re-run may find a dead one. */
    status: string; actionIds: string[] }
  | { ok: false; reason: string; denied: { seq: number; reason: string }[] };

interface SessionRow {
  id: string;
  agent_id: string;
  domain: string;
  expires_at: Date;
  closed_at: Date | null;
  revoked_at: Date | null;
}

export async function propose(sql: Sql, deps: GateDeps, input: ProposeInput): Promise<ProposeResult> {
  const now = clock(deps);
  if (input.actions.length === 0 || input.actions.length > 10) {
    return { ok: false, reason: 'bundle_size', denied: [] };
  }
  for (const line of [input.what, input.why, input.recommend]) {
    if (line.length < 1 || line.length > 200 || /[\r\n]/.test(line)) return { ok: false, reason: 'card_lines', denied: [] };
  }
  const idem = input.idem ?? null;
  if (idem !== null && (idem.length < 1 || idem.length > 200)) return { ok: false, reason: 'idem', denied: [] };
  return sql.begin(async (tx): Promise<ProposeResult> => {
    await lockHaltFlag(tx);
    const session = await loadSession(tx, input.sessionId);
    if (!session) return { ok: false, reason: 'session_invalid', denied: [] };
    // The caller's ask, or the owner's `ask_actions` naming one of the bundle's types (D-258, D-259).
    const askFor = input.ask === true ? null : await ownerAskTypes(tx);
    const ask = askFor === null || input.actions.some((a) => askFor.has('*') || askFor.has(a.type));
    const halted = await isHalted(tx, deps);
    const ctx = { now, halted, phase: 'propose' as const, domain: session.domain };
    const evaluated = input.actions.map((a) => evaluate(deps.registry, evalSession(session), a, ctx));
    const decision = bundleDecision(evaluated.map((e) => e.kind), ask);

    if (decision === 'deny') {
      const denied = evaluated.flatMap((e, seq) => (e.kind === 'deny' ? [{ seq, reason: e.reason }] : []));
      for (const [seq, e] of evaluated.entries()) {
        if (e.kind !== 'deny') continue;
        const a = input.actions[seq];
        await tx`
          INSERT INTO actions (proposal_id, session_id, type, type_version, params, derived, domain, seq,
                               action_hash, decision, decision_trace, status)
          VALUES (NULL, ${session.id}, ${a?.type.slice(0, 100) ?? ''}, ${e.spec?.version ?? 1},
                  ${tx.json({})}, ${tx.json({})}, ${session.domain}, ${seq}, ${sha256(`denied:${seq}`)},
                  'deny', ${tx.json(e.trace as unknown as JsonValue)}, 'denied')`;
      }
      await audit(tx, { actor: 'gate', event: 'proposal.denied', sessionId: session.id, ref: input.caseId,
        payload: { denied: denied.map((d) => `${d.seq}:${d.reason}`) } });
      return { ok: false, reason: 'denied', denied };
    }

    // Writer containment at the sink (D-38 b): deterministic, whatever the runner did.
    const { refusal: contained, warnings } = containmentCheck(deps, input);
    if (contained !== null) {
      await audit(tx, { actor: 'gate', event: 'proposal.denied', sessionId: session.id, ref: input.caseId,
        payload: { denied: [contained.reason], ...(contained.flags ? { flags: contained.flags } : {}) } });
      return { ok: false, reason: contained.reason, denied: [{ seq: contained.seq, reason: contained.reason }] };
    }

    let caseRow: { revision: number; respond_by: Date | null; thread_key: string; state: string } | undefined;
    if (input.caseId !== null) {
      // The case row is locked for the proposal (D-278): an agent's `case_update` close takes the same lock and refuses
      // once a live proposal exists, so a close and a proposal are serialized, and a case closed first proposes nothing.
      [caseRow] = await tx<{ revision: number; respond_by: Date | null; thread_key: string; state: string }[]>`
        SELECT revision, respond_by, thread_key, state FROM cases WHERE id = ${input.caseId} FOR UPDATE`;
      if (!caseRow) return { ok: false, reason: 'unknown_case', denied: [] };
      if (caseRow.state === 'closed_silent') return { ok: false, reason: 'case_closed', denied: [] };
    }
    const stale = caseRow !== undefined && input.caseId !== null && input.seen
      ? await newerUnseen(tx, input.caseId, caseRow.thread_key, input.seen, now) : false;

    // Supersession (§9.5 Edit): the target must be a pending card of the same case. It is marked superseded
    // before the insert, so the new card can take its dedup slot; its card can never be approved again.
    const supersedes = input.supersedes ?? null;
    if (supersedes !== null) {
      if (input.caseId === null) return { ok: false, reason: 'supersede_needs_case', denied: [] };
      const [target] = await tx<{ case_id: string | null; status: string }[]>`
        SELECT case_id, status FROM proposals WHERE id = ${supersedes} FOR UPDATE`;
      if (!target || target.case_id !== input.caseId) return { ok: false, reason: 'supersede_target_unknown', denied: [] };
      if (target.status !== 'pending') return { ok: false, reason: `supersede_target:${target.status}`, denied: [] };
    }

    const [{ id: proposalId } = { id: '' }] = await tx<{ id: string }[]>`SELECT uuidv7()::text AS id`;
    const members = evaluated.map((e, seq) => {
      const spec = e.spec, params = e.params, derived = e.derived;
      if (!spec || !params || !derived) throw new Error('evaluated action is missing its spec');
      const hash = actionHash({ type: spec.type, type_version: spec.version, params, recipients: derived.recipients,
        domain: session.domain });
      return { seq, spec, params, derived, hash, evaluated: e };
    });
    const bundle = bundleHash({ proposalId, actionHashes: members.map((m) => m.hash), semantics: 'all_or_nothing' });
    const cardText = renderCard(deps, { what: input.what, why: input.why, recommend: input.recommend },
      members.map((m) => ({ type: m.spec.type, params: m.params, derived: m.derived })));
    const respondBy = caseRow?.respond_by ?? null;
    const expiresAt = pendingExpiry(hasRecipients(members.map((m) => m.derived)), respondBy, now);
    // The dedup slot (one live proposal per key) and, for `auto` members, the idempotency anchor: the case revision,
    // else the caller's idem, else this proposal alone (a caller that gave no idem asked for no dedup).
    const dedupKey = input.caseId !== null ? sha256(`${input.caseId}|${caseRow?.revision ?? 0}|${session.agent_id}`)
      : idem !== null ? sha256(`submit|${session.agent_id}|${idem}`)
        : sha256(`proposal:${proposalId}`);
    const autoKeys = ask ? [] : members.map((m) => autoIdemKey(m.hash, dedupKey, m.seq));
    if (!ask) {
      // A crash re-run whose first proposal has since died (halted, invalidated) frees the dedup slot but not its idem
      // keys: hand back that proposal rather than queue the same effect again (never re-sent blindly, §9.6).
      for (const key of autoKeys) {
        const [done] = await tx<{ id: string; card_text: string; status: string }[]>`
          SELECT p.id, p.card_text, p.status FROM executions x JOIN actions a ON a.id = x.action_id
            JOIN proposals p ON p.id = a.proposal_id
          WHERE x.idem_key = ${key}`;
        if (done) return deduped(tx, done);
      }
    }

    if (supersedes !== null) {
      // Another live card already holds this case revision's slot: superseding one card must not stack a second.
      const [holder] = await tx<{ id: string }[]>`
        SELECT id FROM proposals WHERE dedup_key = ${dedupKey} AND status IN ('pending', 'approved') AND id <> ${supersedes}`;
      if (holder) return { ok: false, reason: 'supersede_conflict', denied: [] };
      await killProposal(tx, supersedes, 'superseded', 'superseded', { by: proposalId });
    }

    const status = ask ? 'pending' : 'approved';
    const inserted = await tx<{ id: string }[]>`
      INSERT INTO proposals (id, case_id, session_id, agent, what, why, recommend, semantics, bundle_hash, card_text,
                             rendered_hash, respond_by, thread_key, status, supersedes, dedup_key, expires_at, decided_at,
                             created_at)
      VALUES (${proposalId}, ${input.caseId}, ${session.id}, ${session.agent_id}, ${input.what}, ${input.why},
              ${input.recommend}, 'all_or_nothing', ${bundle}, ${cardText}, ${renderedHash(cardText)}, ${respondBy},
              ${caseRow?.thread_key ?? null}, ${status}, ${supersedes}, ${dedupKey}, ${expiresAt}, ${ask ? null : now}, ${now})
      ON CONFLICT (dedup_key) WHERE status IN ('pending', 'approved') DO NOTHING
      RETURNING id`;
    if (inserted.length === 0) {
      if (supersedes !== null) throw new Error('dedup slot taken after supersession'); // rolls the supersession back
      const [existing] = await tx<{ id: string; card_text: string; status: string }[]>`
        SELECT id, card_text, status FROM proposals WHERE dedup_key = ${dedupKey} AND status IN ('pending', 'approved')`;
      if (!existing) throw new Error('dedup conflict without a live proposal');
      return deduped(tx, existing);
    }

    const insertedMembers: { actionId: string; type: string; params: JsonObject }[] = [];
    for (const m of members) {
      const [row] = await tx<{ id: string }[]>`
        INSERT INTO actions (proposal_id, session_id, type, type_version, params, derived, domain, seq,
                             action_hash, decision, decision_trace, status)
        VALUES (${proposalId}, ${session.id}, ${m.spec.type}, ${m.spec.version}, ${tx.json(m.params)},
                ${tx.json(m.derived as unknown as JsonValue)}, ${session.domain}, ${m.seq}, ${m.hash},
                ${decision}, ${tx.json(m.evaluated.trace as unknown as JsonValue)}, ${ask ? 'awaiting_approval' : 'approved'})
        RETURNING id`;
      if (!row) throw new Error('action insert failed');
      insertedMembers.push({ actionId: row.id, type: m.spec.type, params: m.params });
      if (!ask) {
        // Queued at once (D-241): the outbox claims it like an approved action, minus the approval checks.
        await tx`
          INSERT INTO executions (action_id, authorization_kind, authorization_id, idem_key, status, queued_at)
          VALUES (${row.id}, 'auto', NULL, ${autoKeys[m.seq] ?? null}, 'queued', ${now})`;
      }
    }
    if (input.content) {
      const spec = input.content.spec as unknown as JsonValue;
      await tx`
        INSERT INTO content_specs (proposal_id, session_id, case_id, spec, spec_hash, allowance)
        VALUES (${proposalId}, ${session.id}, ${input.caseId}, ${tx.json(spec)}, ${sha256(canonicalJson(spec))},
                ${tx.json({ thread: input.content.thread.map((m) => ({ text: m.text, author: m.author ?? null })),
                  people: [...(input.content.people ?? [])], recipient: input.content.recipient ?? null,
                  dates: [...(input.content.dates ?? [])] })})`;
    }
    // Bound claims (D-58): computed here from the commitment.record members, never listed by the agent. The card
    // already renders each of those members as its own line, so rendered_hash covers them.
    await bindCommitments(tx, { proposalId, sessionId: session.id, caseId: input.caseId, members: insertedMembers });
    crashPoint('gate.propose.after_bind_claims'); // inside the propose transaction: no proposal, no bound claim survives
    await audit(tx, { actor: 'gate', event: 'proposal.create', sessionId: session.id, ref: proposalId,
      payload: { bundle_hash: bundle.toString('hex'), actions: members.length, decision, mode: ask ? 'ask' : 'auto' } });
    if (warnings.length > 0) {
      // Containment flags on a real send (D-267): recorded, never a refusal. Flag kinds and counts only, no text.
      await audit(tx, { actor: 'gate', event: 'proposal.containment_warning', sessionId: session.id, ref: proposalId,
        payload: { warnings: warnings.map((w) => `${w.seq}:${w.flags}`) } });
    }
    if (stale) {
      // Decided on an older thread (S-stale): dead before anything could run; orch's syncCases rechecks the case.
      await killProposal(tx, proposalId, 'invalidated', 'newer_inbound', { at: 'propose' });
      return { ok: true, proposalId, deduped: false, decision, cardText, status: 'invalidated',
        actionIds: insertedMembers.map((m) => m.actionId) };
    }
    return { ok: true, proposalId, deduped: false, decision, cardText, status,
      actionIds: insertedMembers.map((m) => m.actionId) };
  });
}

/**
 * Whether the thread holds an inbound message newer than the one the case answers that the proposer did not see
 * (`seen`, D-259). The same rule as invalidateByInboundTx, at birth; the same messages threadMessages shows (text, not
 * erased), so a recheck that sees them all is never stale again. Takes the thread lock first.
 */
async function newerUnseen(tx: Tx, caseId: string, threadKey: string, seen: NonNullable<ProposeInput['seen']>, now: Date)
  : Promise<boolean> {
  await lockThread(tx, threadKey);
  const [newer] = await tx<{ id: string }[]>`
    SELECT e.id FROM events e
    WHERE e.thread_key = ${threadKey} AND e.direction = 'in' AND e.text IS NOT NULL AND e.erased_at IS NULL
      AND e.occurred_at > coalesce((SELECT s.occurred_at FROM cases c JOIN events s ON s.id = c.source_event
                                    WHERE c.id = ${caseId}), ${now}::timestamptz)
      AND (${seen.since}::timestamptz IS NULL OR e.occurred_at > ${seen.since}::timestamptz)
      AND NOT (e.id = ANY(${[...seen.eventIds]}::uuid[]))
    LIMIT 1`;
  return newer !== undefined;
}

/** The answer to a re-run that found its proposal already made: the first one, as it stands now. */
async function deduped(tx: Tx, p: { id: string; card_text: string; status: string }): Promise<ProposeResult> {
  const actions = await tx<{ id: string; decision: DecisionKind }[]>`SELECT id, decision FROM actions WHERE proposal_id = ${p.id} ORDER BY seq`;
  return { ok: true, proposalId: p.id, deduped: true, decision: actions[0]?.decision ?? 'allow', cardText: p.card_text, status: p.status,
    actionIds: actions.map((a) => a.id) };
}

/**
 * D-38 call site (b): every `chat.send` text passes containment against the spec ∪ thread, and the bundle's
 * commitment.record members are exactly the spec's commitments (same texts, each once). Returns the refusal, or null.
 * A real channel's send (`slack.message.send` / `.reply`, D-267; `telegram.message.send`, D-271) is checked the same
 * way but never refused: its flags are warnings (ACTIONS §9.3: containment is about accuracy, not permission; orch
 * redrafts before it proposes).
 */
function containmentCheck(deps: GateDeps, input: ProposeInput): {
  refusal: { seq: number; reason: string; flags?: string } | null; warnings: { seq: number; flags: string }[] } {
  const sends = input.actions.flatMap((a, seq) => (a.type === 'chat.send' ? [{ seq, a }] : []));
  const warned = input.actions.flatMap((a, seq) => (SLACK_SEND_TYPES.has(a.type) || TELEGRAM_SEND_TYPES.has(a.type) ? [{ seq, a }] : []));
  const c = input.content ?? null;
  if (c === null) {
    const first = sends[0];
    // `require` is about Writer drafts (a case reply): a caseless `action_submit` has no draft to check (D-259).
    return { refusal: deps.containment === 'require' && input.caseId !== null && first
      ? { seq: first.seq, reason: 'containment:no_content_spec' } : null, warnings: [] };
  }
  const flagsOf = (text: string) => checkSinkText(text, { spec: c.spec, thread: c.thread, ...(c.people ? { people: c.people } : {}),
    ...(c.recipient !== undefined ? { recipient: c.recipient } : {}), ...(c.dates ? { dates: c.dates } : {}) });
  for (const { seq, a } of sends) {
    const text = (a.params as { text?: unknown } | null)?.text;
    if (typeof text !== 'string') continue; // the schema check denies it
    const flags = flagsOf(text);
    if (flags.length > 0) return { refusal: { seq, reason: 'containment:text', flags: formatFlags(flags) }, warnings: [] };
  }
  const warnings: { seq: number; flags: string }[] = [];
  for (const { seq, a } of warned) {
    const text = (a.params as { text?: unknown } | null)?.text;
    if (typeof text !== 'string') continue;
    const flags = flagsOf(SLACK_SEND_TYPES.has(a.type) ? slackUnescape(text) : text); // what the reader sees, not mrkdwn escapes
    if (flags.length > 0) warnings.push({ seq, flags: formatFlags(flags) });
  }
  const want = c.spec.commitments.map((k) => k.what).sort();
  const records = input.actions.flatMap((a, seq) => (a.type === 'commitment.record' ? [{ seq, text: String((a.params as { text?: unknown }).text) }] : []));
  const got = records.map((r) => r.text).sort();
  if (want.length !== got.length || want.some((w, i) => w !== got[i])) {
    return { refusal: { seq: records[0]?.seq ?? 0, reason: 'containment:commitments_not_in_spec' }, warnings };
  }
  return { refusal: null, warnings };
}

// ─────────────────────────────── card ───────────────────────────────

interface CardHead {
  what: string;
  why: string;
  recommend: string;
}

/** The exact text the owner approves. Deterministic: same rows, same registry, same time zone → same bytes. */
export function renderCard(deps: GateDeps, head: CardHead, members: readonly { type: string; params: JsonObject; derived: Derived }[]): string {
  const lines = [head.what, `Why: ${head.why}`, `Recommend: ${head.recommend}`, ''];
  for (const [i, m] of members.entries()) {
    const spec = deps.registry.get(m.type);
    if (!spec) throw new Error(`unregistered action on card: ${m.type}`);
    const [first = '', ...rest] = spec.render(m.params, m.derived, { timeZone: deps.timeZone });
    lines.push(`${i + 1}. ${first}`, ...rest);
    for (const u of m.derived.urls) lines.push(`   link: ${u}`);
  }
  return lines.join('\n');
}

interface ProposalRow {
  id: string;
  session_id: string;
  what: string;
  why: string;
  recommend: string;
  bundle_hash: Buffer;
  card_text: string;
  rendered_hash: Buffer;
  respond_by: Date | null;
  status: string;
  expires_at: Date;
}

interface ActionRow {
  id: string;
  type: string;
  type_version: number;
  params: JsonObject;
  derived: Derived;
  domain: string;
  seq: number;
  action_hash: Buffer;
  decision: DecisionKind;
  status: string;
}

/** Re-renders a stored proposal from its rows (used on every tap: a mismatch means the card is stale). */
export function rerender(deps: GateDeps, p: ProposalRow, actions: readonly ActionRow[]): string {
  return renderCard(deps, { what: p.what, why: p.why, recommend: p.recommend },
    actions.map((a) => ({ type: a.type, params: a.params, derived: a.derived })));
}

export async function getCard(sql: Db, deps: GateDeps, proposalId: string): Promise<{ text: string; renderedHash: string } | null> {
  const [p] = await sql<ProposalRow[]>`SELECT * FROM proposals WHERE id = ${proposalId}`;
  if (!p) return null;
  const actions = await sql<ActionRow[]>`SELECT * FROM actions WHERE proposal_id = ${proposalId} ORDER BY seq`;
  const text = rerender(deps, p, actions);
  return { text, renderedHash: renderedHash(text).toString('hex') };
}

// ─────────────────────────────── approve / reject ───────────────────────────────

export interface ApproveInput {
  proposalId: string;
  /** Hex prefix (≥ 8 chars) of the rendered_hash the owner saw, e.g. from Telegram callback data. */
  renderedHash: string;
  channel: 'telegram' | 'cli' | 'web';
  channelRef?: string | null;
}

export type ApproveResult =
  | { ok: true; approvalId: string; expiresAt: Date }
  | { ok: false; reason: string; currentCard?: string };

export async function approve(sql: Sql, deps: GateDeps, input: ApproveInput): Promise<ApproveResult> {
  const now = clock(deps);
  if (!/^[0-9a-f]{8,64}$/.test(input.renderedHash)) return { ok: false, reason: 'bad_hash' };
  const result = await sql.begin(async (tx): Promise<ApproveResult> => {
    await lockHaltFlag(tx); // before the proposal lock: a halt waits for this approval, then cancels what it queued
    const [p] = await tx<ProposalRow[]>`SELECT * FROM proposals WHERE id = ${input.proposalId} FOR UPDATE`;
    if (!p) return { ok: false, reason: 'not_found' };
    if (p.status === 'superseded') {
      // A tap on a replaced card: refuse, and hand back the live card that replaced it (§9.5 callback data).
      const [next] = await tx<{ id: string }[]>`
        SELECT id FROM proposals WHERE supersedes = ${p.id} AND status = 'pending'`;
      const card = next ? await getCard(tx, deps, next.id) : null;
      return card ? { ok: false, reason: 'status:superseded', currentCard: card.text } : { ok: false, reason: 'status:superseded' };
    }
    if (p.status !== 'pending') return { ok: false, reason: `status:${p.status}` };
    const actions = await tx<ActionRow[]>`SELECT * FROM actions WHERE proposal_id = ${p.id} ORDER BY seq FOR UPDATE`;
    if (p.expires_at <= now) {
      await expireProposal(tx, p.id, 'pending_ttl');
      return { ok: false, reason: 'expired' };
    }
    if (await isHalted(tx, deps)) return { ok: false, reason: 'halted' };

    const current = rerender(deps, p, actions);
    if (!renderedHash(current).equals(p.rendered_hash)) {
      await invalidateProposal(tx, p.id, 'card_changed');
      return { ok: false, reason: 'card_changed' };
    }
    if (!p.rendered_hash.toString('hex').startsWith(input.renderedHash)) {
      return { ok: false, reason: 'stale_card', currentCard: current };
    }
    const expiresAt = approvalExpiry(hasRecipients(actions.map((a) => a.derived)), p.respond_by, now);
    if (expiresAt === null) return { ok: false, reason: 'too_late' };

    const [ap] = await tx<{ id: string }[]>`
      INSERT INTO approvals (proposal_id, bundle_hash, approved_action_ids, rendered_hash, channel, channel_ref,
                             decided_at, expires_at)
      VALUES (${p.id}, ${p.bundle_hash}, ${actions.map((a) => a.id)}::uuid[], ${p.rendered_hash}, ${input.channel},
              ${input.channelRef ?? null}, ${now}, ${expiresAt})
      RETURNING id`;
    if (!ap) throw new Error('approval insert failed');
    await tx`UPDATE proposals SET status = 'approved', decided_at = ${now} WHERE id = ${p.id}`;
    await tx`UPDATE actions SET status = 'approved' WHERE proposal_id = ${p.id}`;
    for (const a of actions) {
      await tx`
        INSERT INTO executions (action_id, authorization_kind, authorization_id, idem_key, status, queued_at)
        VALUES (${a.id}, 'approval', ${ap.id}, ${idemKey(a.action_hash, ap.id)}, 'queued', ${now})`;
    }
    await audit(tx, { actor: `owner:${input.channel}`, event: 'approval.create', ref: ap.id,
      payload: { proposal: p.id, bundle_hash: p.bundle_hash.toString('hex'), rendered_hash: p.rendered_hash.toString('hex'),
        actions: actions.length } });
    crashPoint('gate.approve.before_commit'); // rolled back: no approval; the redelivered tap approves
    return { ok: true, approvalId: ap.id, expiresAt };
  });
  return result;
}

export async function reject(sql: Sql, deps: GateDeps, input: { proposalId: string; channel: string; notNeeded?: boolean }): Promise<boolean> {
  const now = clock(deps);
  return sql.begin(async (tx) => {
    const rows = await tx`
      UPDATE proposals SET status = 'rejected', decided_at = ${now} WHERE id = ${input.proposalId} AND status = 'pending'
      RETURNING id`;
    if (rows.length === 0) return false;
    await tx`UPDATE actions SET status = 'cancelled' WHERE proposal_id = ${input.proposalId}`;
    await audit(tx, { actor: `owner:${input.channel}`, event: input.notNeeded ? 'proposal.not_needed' : 'proposal.reject',
      ref: input.proposalId });
    return true;
  });
}

/** Revokes an approval: nothing it authorized and not yet started will execute (§9.5 revocation). */
export async function revokeApproval(sql: Sql, approvalId: string, actor: string): Promise<boolean> {
  return sql.begin(async (tx) => {
    const [ap] = await tx<{ proposal_id: string }[]>`SELECT proposal_id FROM approvals WHERE id = ${approvalId}`;
    if (!ap) return false;
    await tx`SELECT id FROM proposals WHERE id = ${ap.proposal_id} FOR UPDATE`;
    const rows = await tx`UPDATE approvals SET revoked_at = now() WHERE id = ${approvalId} AND revoked_at IS NULL RETURNING id`;
    if (rows.length === 0) return false;
    await invalidateProposal(tx, ap.proposal_id, 'approval_revoked');
    await audit(tx, { actor, event: 'approval.revoke', ref: approvalId });
    return true;
  });
}

/**
 * Invalidates a proposal (a newer inbound on its thread, a superseding proposal, a changed card): pending or
 * approved-but-unstarted members never execute, and the approval is revoked. Caller holds the proposal row lock.
 */
export async function invalidateProposal(tx: Tx, proposalId: string, reason: string): Promise<void> {
  await killProposal(tx, proposalId, 'invalidated', reason);
}

/**
 * The one way a live bundle dies (D-81): the proposal takes `status`, every member that has not started takes the
 * matching action status (or `memberStatus`), queued executions fail and the approval is revoked. Members already
 * claimed (executing or finished) are left alone: their effect may have happened. Caller holds the proposal row lock.
 */
async function killProposal(tx: Tx, proposalId: string, status: 'invalidated' | 'expired' | 'superseded', reason: string,
  extra: JsonObject = {}, memberStatus?: 'cancelled'): Promise<void> {
  const actionStatus = memberStatus ?? (status === 'superseded' ? 'cancelled' : status);
  await tx`UPDATE proposals SET status = ${status} WHERE id = ${proposalId} AND status IN ('pending', 'approved')`;
  await tx`UPDATE actions SET status = ${actionStatus}
           WHERE proposal_id = ${proposalId} AND status IN ('awaiting_approval', 'approved')`;
  await tx`UPDATE executions SET status = 'failed', error = ${`${memberStatus ?? status}:${reason}`}, finished_at = now()
           WHERE status = 'queued' AND action_id IN (SELECT id FROM actions WHERE proposal_id = ${proposalId})`;
  await tx`UPDATE approvals SET revoked_at = now() WHERE proposal_id = ${proposalId} AND revoked_at IS NULL`;
  const event = status === 'invalidated' ? 'proposal.invalidate' : status === 'expired' ? 'proposal.expire' : 'proposal.supersede';
  await audit(tx, { actor: 'gate', event, ref: proposalId, payload: { reason, ...extra } });
}

/**
 * Halt (§9.8, plan G6): every approved bundle with a member not yet started dies; its unstarted members are
 * `cancelled` (their queued executions fail `cancelled:halted`) and its approval, if it was asked, is revoked. Executing
 * members are left to finish or be reconciled. Nothing queued before a halt runs after the resume: an auto bundle is
 * never re-queued, and orch parks its case for the owner to restart (D-198, D-258). Returns the proposal ids.
 */
export async function cancelUnstarted(tx: Tx): Promise<string[]> {
  const rows = await tx<{ id: string }[]>`
    SELECT p.id FROM proposals p
    WHERE p.status = 'approved'
      AND EXISTS (SELECT 1 FROM actions a WHERE a.proposal_id = p.id AND a.status = 'approved')
    ORDER BY p.id FOR UPDATE OF p`;
  for (const r of rows) await killProposal(tx, r.id, 'invalidated', 'halted', {}, 'cancelled');
  return rows.map((r) => r.id);
}

/**
 * A newer inbound message on a thread (§9.5 invalidation): orch calls this for every new inbound event, with the
 * event's thread_key and occurred_at. Every pending card on that thread, and every approved bundle with a member
 * not yet started, is invalidated when the message is newer than the one the case answers (the case's
 * source_event; the proposal's creation time when the case has none). A reply drafted at 10:00 does not go out
 * unchanged after a 10:05 message, even if that message is ingested late. Bundles already fully started are not
 * touched. Returns the invalidated proposal ids (orch routes their cases to recheck).
 */
export async function invalidateByInbound(sql: Sql, input: { threadKey: string; occurredAt: Date }): Promise<string[]> {
  return sql.begin((tx) => invalidateByInboundTx(tx, input));
}

/**
 * invalidateByInbound inside the caller's transaction: orch stores the event, invalidates and records its normalize
 * stage atomically, so a crash can't store the message without killing the cards it makes stale (#17).
 */
export async function invalidateByInboundTx(tx: Tx, input: { threadKey: string; occurredAt: Date }): Promise<string[]> {
  await lockThread(tx, input.threadKey); // a propose on this thread commits first and is seen, or sees this message
  const rows = await tx<{ id: string }[]>`
    SELECT p.id FROM proposals p
      LEFT JOIN cases c ON c.id = p.case_id
      LEFT JOIN events e ON e.id = c.source_event
    WHERE p.thread_key = ${input.threadKey} AND p.status IN ('pending', 'approved')
      AND ${input.occurredAt}::timestamptz > coalesce(e.occurred_at, p.created_at)
    ORDER BY p.id
    FOR UPDATE OF p`;
  const out: string[] = [];
  for (const r of rows) {
    const [live] = await tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM actions WHERE proposal_id = ${r.id} AND status IN ('awaiting_approval', 'approved')`;
    if (!live || live.n === 0) continue;
    await killProposal(tx, r.id, 'invalidated', 'newer_inbound');
    out.push(r.id);
  }
  return out;
}

/**
 * Withdraws a card the owner has not decided yet (S-async: the Lead answered after the CoS went on without it, so
 * the card was made without the answer). Only a `pending` card: an approved one stays the owner's decision. Returns
 * whether it was withdrawn (orch's syncCases then rechecks the case).
 */
export async function invalidatePending(sql: Sql, proposalId: string, reason: string): Promise<boolean> {
  return sql.begin(async (tx) => {
    const [p] = await tx<{ status: string }[]>`SELECT status FROM proposals WHERE id = ${proposalId} FOR UPDATE`;
    if (p?.status !== 'pending') return false;
    await killProposal(tx, proposalId, 'invalidated', reason);
    return true;
  });
}

async function expireProposal(tx: Tx, proposalId: string, reason: string): Promise<void> {
  await killProposal(tx, proposalId, 'expired', reason);
}

/** Expires pending proposals past their TTL. Returns the expired ids (orch routes their cases to recheck). */
export async function expirePending(sql: Sql, deps: GateDeps): Promise<string[]> {
  const now = clock(deps);
  return sql.begin(async (tx) => {
    const rows = await tx<{ id: string }[]>`
      SELECT id FROM proposals WHERE status = 'pending' AND expires_at <= ${now} ORDER BY id FOR UPDATE SKIP LOCKED`;
    for (const r of rows) await expireProposal(tx, r.id, 'pending_ttl');
    return rows.map((r) => r.id);
  });
}

/**
 * Expires approved bundles whose approval ran out before every member started (§9.5 approval expiry). The outbox
 * already refuses them at execution; this sweep makes the expiry visible so orch can route the case to recheck.
 */
export async function expireApprovals(sql: Sql, deps: GateDeps): Promise<string[]> {
  const now = clock(deps);
  return sql.begin(async (tx) => {
    const rows = await tx<{ id: string }[]>`
      SELECT p.id FROM proposals p JOIN approvals ap ON ap.proposal_id = p.id AND ap.revoked_at IS NULL
      WHERE p.status = 'approved' AND ap.expires_at <= ${now}
        AND EXISTS (SELECT 1 FROM actions a WHERE a.proposal_id = p.id AND a.status = 'approved')
      ORDER BY p.id FOR UPDATE OF p SKIP LOCKED`;
    for (const r of rows) await killProposal(tx, r.id, 'expired', 'approval_expired');
    return rows.map((r) => r.id);
  });
}

// ─────────────────────────────── outbox ───────────────────────────────

export type ExecOutcome =
  | { actionId: string; status: 'succeeded'; externalRef: string }
  | { actionId: string; status: 'failed' | 'unknown' | 'skipped'; reason: string };

/**
 * Runs every queued execution whose turn has come, in bundle order. Safe to call concurrently: rows are claimed
 * under lock and an action can be claimed only once (the `queued → executing` move; approval_uses for an asked one).
 */
export async function runOutbox(sql: Sql, deps: GateDeps, limit = 50): Promise<ExecOutcome[]> {
  const out: ExecOutcome[] = [];
  // The types of a network found over its send cap in this pass: their queued rows wait for a later pass, so they
  // never hold up anything behind them.
  const capped = new Set<string>();
  for (let i = 0; i < limit; i++) {
    const [next] = await sql<{ action_id: string; proposal_id: string }[]>`
      SELECT e.action_id, a.proposal_id FROM executions e JOIN actions a ON a.id = e.action_id
      WHERE e.status = 'queued' AND NOT (a.type = ANY(${[...capped]}::text[]))
        AND NOT EXISTS (SELECT 1 FROM actions b WHERE b.proposal_id = a.proposal_id AND b.seq < a.seq
                        AND b.status <> 'succeeded')
      ORDER BY e.queued_at, a.seq LIMIT 1`;
    if (!next) {
      out.push(...(await abortBrokenBundles(sql)));
      break;
    }
    const r = await executeOne(sql, deps, next.proposal_id, next.action_id);
    out.push(r);
    if (r.status === 'skipped' && r.reason === 'halted') break;
    if (r.status === 'skipped' && r.reason.startsWith('send_cap:')) {
      for (const t of networkTypes(deps.registry, r.reason.slice('send_cap:'.length))) capped.add(t);
    }
  }
  return out;
}

/** The registered action types that post on `network`. */
function networkTypes(registry: Registry, network: string): string[] {
  return registry.types().filter((t) => registry.get(t)?.network === network);
}

/**
 * The network's send cap (SEND_CAPS), checked in the claim transaction before the claim: `null` when the action may
 * run, else the outcome. The count and the claim are serialized per network (an advisory lock held to commit), so
 * concurrent outbox passes never claim past the cap.
 */
async function sendCapCheck(tx: Tx, deps: GateDeps, network: string | undefined, recipients: readonly string[], now: Date)
  : Promise<'new_conversation' | 'over_cap' | null> {
  const cap = network === undefined ? undefined : (deps.sendCaps ?? SEND_CAPS)[network];
  if (network === undefined || cap === undefined) return null;
  if (cap.existingConversationsOnly) {
    // A conversation exists once someone else wrote in it: an inbound event in that conversation or one of its threads.
    const [r] = await tx<{ known: number }[]>`
      SELECT count(*)::int AS known FROM unnest(${[...new Set(recipients)]}::text[]) AS c(key)
      WHERE EXISTS (SELECT 1 FROM events e WHERE e.direction = 'in'
                    AND (e.thread_key = c.key OR starts_with(e.thread_key, c.key || ':')))`;
    if ((r?.known ?? 0) < new Set(recipients).size) return 'new_conversation';
  }
  await tx`SELECT pg_advisory_xact_lock(hashtext(${`sbrain.send_cap:${network}`}))`;
  const [c] = await tx<{ n: number }[]>`
    SELECT count(*)::int AS n FROM executions e JOIN actions a ON a.id = e.action_id
    WHERE a.type = ANY(${networkTypes(deps.registry, network)}::text[]) AND e.started_at > ${new Date(now.getTime() - H)}`;
  return (c?.n ?? 0) >= cap.perHour ? 'over_cap' : null;
}

/** Queued members behind a failed member of an all_or_nothing bundle never run. */
async function abortBrokenBundles(sql: Sql): Promise<ExecOutcome[]> {
  const rows = await sql<{ action_id: string }[]>`
    UPDATE executions e SET status = 'failed', error = 'bundle_aborted', finished_at = now()
    FROM actions a
    WHERE a.id = e.action_id AND e.status = 'queued'
      AND EXISTS (SELECT 1 FROM actions b WHERE b.proposal_id = a.proposal_id AND b.seq < a.seq
                  AND b.status IN ('failed', 'unknown', 'cancelled', 'invalidated', 'expired'))
    RETURNING e.action_id`;
  if (rows.length > 0) {
    await sql`UPDATE actions SET status = 'cancelled' WHERE id = ANY(${rows.map((r) => r.action_id)}::uuid[])`;
  }
  return rows.map((r) => ({ actionId: r.action_id, status: 'failed', reason: 'bundle_aborted' }));
}

/** Member states that end an all_or_nothing bundle. */
const DEAD_MEMBER: ReadonlySet<string> = new Set(['invalidated', 'expired', 'cancelled', 'denied', 'failed', 'unknown']);

interface Claimed {
  action: ActionRow;
  idem: Buffer;
  params: JsonObject;
}

/**
 * The executions this process is running now (claimed, effect not yet recorded). The stuck sweep never reconciles
 * one of them: it is in flight, not stuck, and a lookup could find nothing yet and settle it as not sent just before
 * it lands (D-268). One process runs the outbox per database (D-113), so this set is every live execution.
 */
const executingHere = new Set<string>();

async function executeOne(sql: Sql, deps: GateDeps, proposalId: string, actionId: string): Promise<ExecOutcome> {
  const now = clock(deps);
  // Phase 1 (one transaction): every check, then the single-use claim. Lock order: proposal → execution → approval.
  const claim = await sql.begin(async (tx): Promise<Claimed | ExecOutcome> => {
    const skip = (reason: string): ExecOutcome => ({ actionId, status: 'skipped', reason });
    const [p] = await tx<ProposalRow[]>`SELECT * FROM proposals WHERE id = ${proposalId} FOR UPDATE`;
    const [e] = await tx<{ authorization_kind: string; authorization_id: string | null; idem_key: Buffer; status: string }[]>`
      SELECT authorization_kind, authorization_id, idem_key, status FROM executions WHERE action_id = ${actionId} FOR UPDATE SKIP LOCKED`;
    if (!p || !e || e.status !== 'queued') return skip('not_queued');
    if (await isHalted(tx, deps)) return skip('halted');

    const fail = async (reason: string): Promise<ExecOutcome> => {
      await invalidateProposal(tx, p.id, reason);
      return { actionId, status: 'failed', reason };
    };
    if (p.status !== 'approved') return fail(`proposal_${p.status}`);
    // An asked action runs only on its approval (§9.2); an `auto` one (D-241) has none: the gate approved its proposal
    // when it was made, and its single use is the executions row itself (locked above, moved off `queued` once below).
    let ap: { id: string; bundle_hash: Buffer; approved_action_ids: string[]; rendered_hash: Buffer; channel: string;
      expires_at: Date; revoked_at: Date | null } | undefined;
    if (e.authorization_kind === 'approval') {
      [ap] = await tx<NonNullable<typeof ap>[]>`SELECT * FROM approvals WHERE id = ${e.authorization_id} FOR UPDATE`;
      if (!ap) return fail('approval_missing');
      if (!ap.bundle_hash.equals(p.bundle_hash)) return fail('bundle_hash_mismatch');
      if (!ap.rendered_hash.equals(p.rendered_hash)) return fail('rendered_hash_mismatch');
      if (!ap.approved_action_ids.includes(actionId)) return fail('action_not_approved');
      if (ap.revoked_at !== null) return fail('approval_revoked');
      if (ap.expires_at <= now) return fail('approval_expired');
    } else if (e.authorization_kind !== 'auto') {
      return fail(`authorization_${e.authorization_kind}`);
    }

    const [action] = await tx<ActionRow[]>`SELECT * FROM actions WHERE id = ${actionId} FOR UPDATE`;
    const session = await loadSession(tx, p.session_id);
    if (!action || !session) return fail('missing_rows');

    // Recompute the bundle hash from the stored action hashes, and each action hash from what will be sent.
    const siblings = await tx<{ id: string; action_hash: Buffer; status: string }[]>`
      SELECT id, action_hash, status FROM actions WHERE proposal_id = ${p.id} ORDER BY seq`;
    if (!bundleHash({ proposalId: p.id, actionHashes: siblings.map((s) => s.action_hash), semantics: 'all_or_nothing' })
      .equals(p.bundle_hash)) return fail('bundle_hash_recompute');
    // all_or_nothing (D-81): one dead member, whatever its seq and however it died, keeps the others from starting.
    const dead = siblings.find((s) => s.id !== actionId && DEAD_MEMBER.has(s.status));
    if (dead) return fail(`bundle_member_${dead.status}`);

    const ev: Evaluated = evaluate(deps.registry, evalSession(session), { type: action.type, params: action.params },
      { now, halted: false, phase: 'execute', domain: action.domain });
    if (ev.kind === 'deny' || !ev.spec || !ev.params || !ev.derived) return fail(`recheck:${ev.reason}`);
    if (ev.spec.version !== action.type_version) return fail('action_spec_changed');
    const recomputed = actionHash({ type: ev.spec.type, type_version: ev.spec.version, params: ev.params,
      recipients: ev.derived.recipients, domain: action.domain });
    if (!recomputed.equals(action.action_hash)) return fail('action_hash_mismatch');
    // The network's send cap (ACTIONS §9.3, D-271), before an asked action's approval is consumed.
    const capped = await sendCapCheck(tx, deps, ev.spec.network, ev.derived.recipients, now);
    if (capped === 'new_conversation') return fail('new_conversation');
    if (capped === 'over_cap') return skip(`send_cap:${ev.spec.network ?? ''}`); // stays queued: runs once the hour frees

    if (ap) {
      const used = await tx`
        INSERT INTO approval_uses (approval_id, action_id, consumed_at) VALUES (${ap.id}, ${actionId}, ${now})
        ON CONFLICT DO NOTHING RETURNING action_id`;
      if (used.length === 0) {
        // Already consumed: refuse without touching the proposal (its first use may have succeeded), and don't
        // throw, so one bad row can't block the outbox.
        await tx`UPDATE executions SET status = 'failed', error = 'approval_already_used', finished_at = ${now}
                 WHERE action_id = ${actionId}`;
        await audit(tx, { actor: 'gate', event: 'execution.reuse_refused', ref: actionId, payload: { approval: ap.id } });
        return { actionId, status: 'failed', reason: 'approval_already_used' };
      }
      crashPoint('gate.outbox.after_use_insert'); // inside the claim transaction: rolled back, the action stays queued
    } else {
      crashPoint('gate.outbox.after_auto_checks'); // inside the claim transaction: rolled back, the action stays queued
    }
    // The single-use claim: only the worker that moves the row off `queued` runs it (belt and braces over the lock).
    const claimed = await tx`UPDATE executions SET status = 'executing', started_at = ${now}
                             WHERE action_id = ${actionId} AND status = 'queued'`;
    if (claimed.count !== 1) throw new Error('execution claimed twice'); // rolls the claim back; never runs it
    await tx`UPDATE actions SET status = 'executing' WHERE id = ${actionId}`;
    await audit(tx, { actor: 'gate', event: 'execution.start', ref: actionId,
      payload: { ...(ap ? { approval: ap.id } : { authorization: 'auto' }), idem_key: e.idem_key.toString('hex') } });
    if (ev.spec.transactional === true) return executeInClaim(tx, ev.spec, action, e.idem_key, ev.params);
    return { action, idem: e.idem_key, params: ev.params };
  });
  if (!('idem' in claim)) return claim;
  // restart: the execution is `executing` and nothing was sent; reconciliation finds it not sent (never a re-run)
  crashPoint('gate.outbox.after_claim');

  // Phase 2: the external effect, outside any transaction. Phase 3 records the outcome.
  const spec = deps.registry.get(claim.action.type);
  if (!spec) throw new Error('spec vanished between claim and execute');
  let outcome: ExecOutcome;
  let result: JsonValue = null;
  executingHere.add(actionId);
  try {
    const r = await spec.execute(claim.params, { sql, idemKey: claim.idem, domain: claim.action.domain,
      halted: () => isHalted(sql, deps) });
    // restart: the effect happened but the execution is still `executing`; reconciliation finds it sent
    crashPoint('gate.outbox.after_execute');
    outcome = { actionId, status: 'succeeded', externalRef: r.externalRef };
    result = r.result;
  } catch (err) {
    // The executor's own halt check (D-268) is the halt's cancellation, after the claim: `cancelled:halted` (D-284).
    outcome = err instanceof HaltedNotSentError ? { actionId, status: 'failed', reason: 'cancelled:halted' }
      : err instanceof NotSentError
      ? { actionId, status: 'failed', reason: 'not_sent' }
      : { actionId, status: 'unknown', reason: 'ambiguous_failure' }; // at-most-once: never retried blindly
  }
  try {
    await recordOutcome(sql, claim.action, outcome, result);
  } finally {
    executingHere.delete(actionId);
  }
  return outcome;
}

/**
 * A `transactional` action (its effect is rows in this database): it executes inside the claim transaction, under a
 * savepoint, and its outcome commits with the claim. A crash anywhere in here rolls the claim back, so the action
 * is still queued and runs again (exactly once, #17); an executor error rolls back to the savepoint and is a clean
 * failure, never `unknown`.
 */
async function executeInClaim(tx: TxSql, spec: ActionSpec, action: ActionRow, idem: Buffer, params: JsonObject)
  : Promise<ExecOutcome> {
  crashPoint('gate.outbox.after_claim');
  let outcome: ExecOutcome;
  let result: JsonValue = null;
  try {
    const r = await tx.savepoint((sp) => spec.execute(params, { sql: sp, idemKey: idem, domain: action.domain, actionId: action.id })) as ExecuteResult;
    crashPoint('gate.outbox.after_execute');
    outcome = { actionId: action.id, status: 'succeeded', externalRef: r.externalRef };
    result = r.result;
  } catch (err) {
    outcome = { actionId: action.id, status: 'failed', reason: err instanceof NotSentError ? 'not_sent' : 'executor_error' };
  }
  await recordOutcomeTx(tx, action, outcome, result, ['executing']);
  return outcome;
}

/** Records an outcome for an execution in one of `from`; a no-op (returns false) if another worker got there first. */
async function recordOutcome(sql: Sql, action: ActionRow, outcome: ExecOutcome, result: JsonValue,
  from: readonly ('executing' | 'unknown')[] = ['executing']): Promise<boolean> {
  return sql.begin((tx) => recordOutcomeTx(tx, action, outcome, result, from));
}

async function recordOutcomeTx(tx: Tx, action: ActionRow, outcome: ExecOutcome, result: JsonValue,
  from: readonly ('executing' | 'unknown')[]): Promise<boolean> {
  const ok = outcome.status === 'succeeded';
  const updated = await tx`
    UPDATE executions SET status = ${outcome.status}, finished_at = now(),
      external_ref = ${ok ? outcome.externalRef : null}, result = ${tx.json(result)},
      error = ${ok ? null : outcome.reason}
    WHERE action_id = ${action.id} AND status = ANY(${[...from]}::text[])`;
  if (updated.count === 0) return false;
  await tx`UPDATE actions SET status = ${outcome.status} WHERE id = ${action.id}`;
  await audit(tx, { actor: 'gate', event: `execution.${outcome.status}`, ref: action.id,
    payload: ok ? { external_ref: outcome.externalRef } : { reason: outcome.reason } });
  return true;
}

export interface BootRecovery {
  sessions: number;
  consults: number;
  reconciled: ExecOutcome[];
}

/**
 * Boot recovery (#17), for `sbrain serve` only and only while it holds the single-instance lock (D-113: one process
 * per database, so everything below belongs to a process that died):
 *   • sessions minted for event-driven work (step, proposal and consult-callee sessions) are closed: their holder
 *     died, and an agent session that outlived it can no longer act through the gate with its token;
 *   • open consult requests are cancelled (their callee can't answer any more); the consult's re-run asks again;
 *   • executions left `executing` are reconciled now, without waiting for the 5-minute sweep: a provider lookup by
 *     idem_key, never a re-run (§9.6).
 */
export async function recoverAtBoot(sql: Sql, deps: GateDeps): Promise<BootRecovery> {
  const { sessions, consults } = await sql.begin(async (tx) => {
    const s = await tx`
      UPDATE sessions SET closed_at = now()
      WHERE closed_at IS NULL AND revoked_at IS NULL AND origin_channel IN ('event', 'consult') RETURNING id`;
    const c = await tx`
      UPDATE agent_messages SET status = 'cancelled' WHERE kind = 'consult.request' AND status = 'open' RETURNING id`;
    if (s.length + c.length > 0) {
      await audit(tx, { actor: 'gate', event: 'boot.recover', payload: { sessions: s.length, consults: c.length } });
    }
    return { sessions: s.length, consults: c.length };
  });
  return { sessions, consults, reconciled: await reconcileStuck(sql, deps, 0) };
}

/**
 * Reconciliation (§9.6), never a re-run. It covers two cases:
 *   • an execution left `executing` by a crash (older than `olderThanMs`);
 *   • an execution that ended `unknown` (an ambiguous executor failure), for up to `unknownMaxAgeMs` after it
 *     ended (finished_at is written by the database clock, so the window is measured on it too).
 * `spec.reconcile` looks the send up at the provider by idem_key: found → succeeded, provably absent → failed,
 * otherwise unknown (the CoS is told and must make a fresh proposal). An `unknown` that stays unknown is not
 * rewritten. Returns only the executions whose status changed.
 */
export async function reconcileStuck(sql: Sql, deps: GateDeps, olderThanMs = 5 * MIN, unknownMaxAgeMs = 24 * H)
  : Promise<ExecOutcome[]> {
  // 0 (boot recovery): every `executing` row belongs to a dead process, whatever clock wrote its started_at.
  const cutoff = olderThanMs === 0 ? null : new Date(clock(deps).getTime() - olderThanMs);
  const stuck = await sql<(ActionRow & { idem_key: Buffer; exec_status: 'executing' | 'unknown'; started_at: Date | null })[]>`
    SELECT a.*, e.idem_key, e.status AS exec_status, e.started_at FROM executions e JOIN actions a ON a.id = e.action_id
    WHERE (e.status = 'executing' AND (${cutoff}::timestamptz IS NULL OR e.started_at <= ${cutoff}))
       OR (e.status = 'unknown' AND e.finished_at >= now() - ${unknownMaxAgeMs} * interval '1 millisecond')
    ORDER BY e.started_at`;
  const out: ExecOutcome[] = [];
  for (const a of stuck) {
    if (a.exec_status === 'executing' && executingHere.has(a.id)) continue; // in flight here, not stuck
    const spec = deps.registry.get(a.type);
    let verdict: ReconcileVerdict = { status: 'unknown' };
    try {
      const parsed = spec?.schema.safeParse(a.params);
      if (spec?.reconcile && parsed?.success) {
        verdict = await spec.reconcile(parsed.data, { sql, idemKey: a.idem_key, domain: a.domain, startedAt: a.started_at,
          now: clock(deps) });
      }
    } catch {
      verdict = { status: 'unknown' };
    }
    if (verdict.status === 'unknown' && a.exec_status === 'unknown') continue; // nothing learned
    const outcome: ExecOutcome = verdict.status === 'sent'
      ? { actionId: a.id, status: 'succeeded', externalRef: verdict.externalRef }
      : { actionId: a.id, status: verdict.status === 'not_sent' ? 'failed' : 'unknown', reason: `reconcile:${verdict.status}` };
    if (await recordOutcome(sql, a, outcome, null, [a.exec_status])) out.push(outcome);
  }
  return out;
}

// ─────────────────────────────── helpers ───────────────────────────────

function clock(deps: GateDeps): Date {
  return deps.now?.() ?? new Date();
}

async function loadSession(tx: Tx, id: string): Promise<SessionRow | undefined> {
  const [s] = await tx<SessionRow[]>`
    SELECT id, agent_id, domain, expires_at, closed_at, revoked_at FROM sessions WHERE id = ${id}`;
  return s;
}

function evalSession(s: SessionRow): EvalSession {
  return { id: s.id, expiresAt: s.expires_at, closedAt: s.closed_at, revokedAt: s.revoked_at };
}

/**
 * Pending TTL (§9.5): a card with an external member (one that has recipients) lives until its case's respond_by,
 * 48 h if none; an internal-only card (a lone commitment.record, a memory write) lives 48 h whatever the case's
 * respond_by. At least 10 min. No tier floors (D-241, D-256, D-257).
 */
export function pendingExpiry(external: boolean, respondBy: Date | null, now: Date): Date {
  const t = now.getTime();
  const raw = external ? (respondBy?.getTime() ?? t + 48 * H) : t + 48 * H;
  return new Date(Math.max(raw, t + 10 * MIN));
}

/**
 * Approval expiry (§9.5): decided + 24 h; for a card with an external member, respond_by − 1 h when the case has an
 * earlier one. At least 10 min from now, or the approval is refused (null). Internal-only cards ignore respond_by, so
 * a commitment on an overdue case can still be recorded. No tier floors (D-241, D-256, D-257).
 */
export function approvalExpiry(external: boolean, respondBy: Date | null, now: Date): Date | null {
  const t = now.getTime();
  let exp = t + 24 * H;
  if (external && respondBy !== null) exp = Math.min(exp, respondBy.getTime() - H);
  return exp - t < 10 * MIN ? null : new Date(exp);
}

/** A bundle is external when any member reaches someone (§9.5): only those are bound to the case's respond_by. */
function hasRecipients(derived: readonly Derived[]): boolean {
  return derived.some((d) => d.recipients.length > 0);
}
