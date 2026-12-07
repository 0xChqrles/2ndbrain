// `sbrain trace <id> [--json] [--full]` (ARCHITECTURE.md §13.1 "our tables are the trace"; issue #14). Read-only: one
// `read only` repeatable-read transaction, so the trace is one consistent snapshot and Postgres itself refuses any
// write (test/writers.test.ts also keeps write statements out of this file).
//
// The id is a case, event, proposal, raw_inbound or session id, or a unique prefix of one (≥ 8 hex digits). The trace
// pivots to what that id belongs to and prints one chronological timeline of every row linked to it:
//
//   raw delivery (and redeliveries that mapped to the same message) → event + its event_stages → jobs → case and its
//   transitions → sessions → runs → ledger → agent_messages (consult request/reply) → proposals → actions (with the
//   policy decision trace) → notifications → approvals → approval_uses → executions → commitments → audit_log rows
//
// Scope: a case brings its source event and the other events of its thread (context; they don't pull in other
// cases); an event or raw row brings the cases it opened; a proposal brings its case; a session brings its case or,
// for a Q-read session, its event (the Q-read tree id is the event id).
//
// Order: every entry is placed at the time the database recorded it (a uuidv7 id, or a column defaulted to now()), to
// the microsecond. Times the gate takes from the dev sim clock (decided_at, consumed_at, queued_at, …) are shown as
// fields, never used for ordering, so a fast-forwarded demo can't scramble the timeline.

import type { Db, Sql } from '../core/db.js';
import type { JsonObject, JsonValue } from '../core/hash.js';
import { normalizeRaw } from '../orch/stages.js';

/** Message text and other free text is cut to this many characters unless `--full`. */
export const CLIP = 120;

export const TRACE_USAGE = `usage: sbrain trace <id> [--json] [--full]
  <id>    a case, event, proposal, raw_inbound or session id, or a unique prefix of one (at least 8 hex digits)
  --json  one JSON object: {v, root, full, scope, entries[{at, kind, id, summary, data}], totals}
  --full  print text fields whole (default: cut at ${CLIP} characters)`;

export const EXIT_NOT_FOUND = 1;
export const EXIT_USAGE = 64;

export type TraceRootKind = 'case' | 'event' | 'proposal' | 'raw_inbound' | 'session';

export type TraceEntryKind = 'raw' | 'raw.redelivery' | 'event' | 'stage' | 'job' | 'case' | 'case.transition' | 'session'
  | 'run' | 'ledger' | 'message' | 'proposal' | 'action' | 'notification' | 'approval' | 'approval.use' | 'execution'
  | 'commitment' | 'audit';

/** Tie-break for entries recorded in the same microsecond: the pipeline's causal order. */
const KIND_RANK: Readonly<Record<TraceEntryKind, number>> = {
  raw: 0, 'raw.redelivery': 1, event: 2, stage: 3, job: 4, case: 5, 'case.transition': 6, session: 7, run: 8, ledger: 9,
  message: 10, proposal: 11, action: 12, notification: 13, approval: 14, 'approval.use': 15, execution: 16,
  commitment: 17, audit: 18,
};

export interface TraceEntry {
  /** When the database recorded the row (ISO 8601, microseconds). */
  at: string;
  kind: TraceEntryKind;
  /** The row's id (uuid, `jobs.id`, `audit_log.seq`, `case_transitions.id`, or `<approval>:<action>` for a use). */
  id: string;
  /** The one-line description the text output prints. */
  summary: string;
  data: JsonObject;
}

export interface TraceTotals {
  entries: number;
  first: string | null;
  last: string | null;
  wall_ms: number;
  /** Weighted plan tokens (llmproxy/usage.ts) of the `settle` ledger rows in scope. */
  tokens: number;
  ledger_rows: number;
  incomplete: number;
  models: string[];
  tokens_by_agent: Record<string, number>;
}

export interface Trace {
  v: 1;
  root: { kind: TraceRootKind; id: string };
  full: boolean;
  scope: { cases: string[]; events: string[]; raw_inbound: string[]; proposals: string[]; sessions: string[] };
  entries: TraceEntry[];
  totals: TraceTotals;
}

// ─────────────────────────────── CLI ───────────────────────────────

export interface TraceIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

export async function runTrace(argv: readonly string[], sql: Sql, io: TraceIo): Promise<number> {
  const ids = argv.filter((a) => !a.startsWith('--'));
  const flags = argv.filter((a) => a.startsWith('--'));
  const [input] = ids;
  if (ids.length !== 1 || input === undefined || flags.some((f) => f !== '--json' && f !== '--full')) {
    io.err(TRACE_USAGE);
    return EXIT_USAGE;
  }
  const json = flags.includes('--json');
  const full = flags.includes('--full');
  const result = await readOnly(sql, async (tx) => {
    const root = await resolveTraceId(tx, input);
    return 'error' in root ? root : collectTrace(tx, root, { full });
  });
  if ('error' in result) {
    if (json) io.out(JSON.stringify(result));
    else if (result.error === 'bad_id') io.err(`not an id or id prefix (at least 8 hex digits): ${input}`);
    else if (result.error === 'not_found') io.err(`no case, event, proposal, raw_inbound or session matches ${input}`);
    else io.err(`${input} is ambiguous: ${result.candidates.map((c) => `${c.kind} ${c.id}`).join(', ')}${result.candidates.length > 10 ? ', …' : ''}`);
    return result.error === 'bad_id' ? EXIT_USAGE : EXIT_NOT_FOUND;
  }
  if (json) io.out(JSON.stringify(result));
  else for (const line of renderTrace(result)) io.out(line);
  return 0;
}

/** Runs `fn` in one read-only repeatable-read transaction: a consistent snapshot, and Postgres refuses any write. */
export async function readOnly<T>(sql: Sql, fn: (tx: Db) => Promise<T>): Promise<T> {
  return sql.begin('isolation level repeatable read read only', fn) as Promise<T>;
}

// ─────────────────────────────── id resolution ───────────────────────────────

export type ResolveError =
  | { error: 'bad_id' }
  | { error: 'not_found' }
  | { error: 'ambiguous'; candidates: { kind: TraceRootKind; id: string }[] };

/** A full id or a unique prefix (≥ 8 hex digits, dashes ignored) of a case, event, proposal, raw row or session. */
export async function resolveTraceId(db: Db, input: string): Promise<{ kind: TraceRootKind; id: string } | ResolveError> {
  const hex = input.trim().toLowerCase().replace(/-/g, '');
  if (!/^[0-9a-f]{8,32}$/.test(hex)) return { error: 'bad_id' };
  // A prefix is a range of the uuid order, so the primary keys answer it.
  const lo = asUuid(hex.padEnd(32, '0'));
  const hi = asUuid(hex.padEnd(32, 'f'));
  const rows = await db<{ kind: TraceRootKind; id: string }[]>`
    (SELECT 'case' AS kind, id::text AS id FROM cases WHERE id BETWEEN ${lo}::uuid AND ${hi}::uuid LIMIT 11)
    UNION ALL (SELECT 'event', id::text FROM events WHERE id BETWEEN ${lo}::uuid AND ${hi}::uuid LIMIT 11)
    UNION ALL (SELECT 'proposal', id::text FROM proposals WHERE id BETWEEN ${lo}::uuid AND ${hi}::uuid LIMIT 11)
    UNION ALL (SELECT 'raw_inbound', id::text FROM raw_inbound WHERE id BETWEEN ${lo}::uuid AND ${hi}::uuid LIMIT 11)
    UNION ALL (SELECT 'session', id::text FROM sessions WHERE id BETWEEN ${lo}::uuid AND ${hi}::uuid LIMIT 11)`;
  const [only] = rows;
  if (!only) return { error: 'not_found' };
  if (rows.length > 1) return { error: 'ambiguous', candidates: rows.slice(0, 11) };
  return only;
}

function asUuid(h: string): string {
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

// ─────────────────────────────── time ───────────────────────────────

/**
 * The creation time of a PostgreSQL 18 `uuidv7()` in microseconds since the epoch: 48 bits of milliseconds, then
 * (after the version nibble) 12 bits of sub-millisecond fraction (RFC 9562 §6.2 method 3, as PostgreSQL 18 fills
 * it). Null for a uuid of another version.
 */
export function uuidV7Micros(id: string): number | null {
  const h = id.replace(/-/g, '');
  if (h.length !== 32 || h[12] !== '7') return null;
  return parseInt(h.slice(0, 12), 16) * 1000 + Math.floor((parseInt(h.slice(13, 16), 16) * 1000) / 4096);
}

/** ISO 8601 with microseconds. */
export function isoMicros(us: number): string {
  const ms = Math.floor(us / 1000);
  return `${new Date(ms).toISOString().slice(0, -1)}${String(us - ms * 1000).padStart(3, '0')}Z`;
}

const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

// ─────────────────────────────── collection ───────────────────────────────

interface Pending {
  us: number;
  seq: number;
  entry: Omit<TraceEntry, 'at'>;
}

interface TraceTotalsAcc {
  tokens: number;
  rows: number;
  incomplete: number;
  models: Set<string>;
  byAgent: Map<string, number>;
}

/** Collects the trace of a resolved root. Every query is a SELECT; call it inside `readOnly`. */
export async function collectTrace(db: Db, root: { kind: TraceRootKind; id: string }, opts: { full?: boolean } = {})
  : Promise<Trace> {
  const full = opts.full === true;
  const clip = (s: string | null | undefined): string => {
    const one = (s ?? '').replace(/\s+/g, ' ').trim();
    return full || one.length <= CLIP ? one : `${one.slice(0, CLIP - 1)}…`;
  };
  const q = (s: string | null | undefined): string => JSON.stringify(clip(s));
  const deep = (v: JsonValue): JsonValue => (full ? v : clipDeep(v));

  const cases = new Set<string>();
  const events = new Set<string>();
  const raws = new Set<string>();
  const proposals = new Set<string>();
  const sessions = new Set<string>();
  const trees = new Set<string>();
  const seedEvents = new Set<string>();

  // 1. The root, and what it belongs to.
  switch (root.kind) {
    case 'case':
      cases.add(root.id);
      break;
    case 'event':
      seedEvents.add(root.id);
      break;
    case 'raw_inbound': {
      raws.add(root.id);
      const evs = await db<{ id: string }[]>`SELECT id FROM events WHERE raw_id = ${root.id}`;
      for (const e of evs) seedEvents.add(e.id);
      if (evs.length === 0) {
        // A redelivery: no event points at it; find the message it repeats by normalizing it again (pure code).
        const hit = await eventOfRaw(db, root.id);
        if (hit !== null) seedEvents.add(hit);
      }
      break;
    }
    case 'proposal': {
      proposals.add(root.id);
      const [p] = await db<{ case_id: string | null; session_id: string }[]>`
        SELECT case_id, session_id FROM proposals WHERE id = ${root.id}`;
      if (p?.case_id) cases.add(p.case_id);
      if (p) sessions.add(p.session_id);
      break;
    }
    case 'session': {
      sessions.add(root.id);
      const [s] = await db<{ case_id: string | null; tree_id: string }[]>`SELECT case_id, tree_id FROM sessions WHERE id = ${root.id}`;
      if (s?.case_id) cases.add(s.case_id);
      if (s) {
        trees.add(s.tree_id);
        const [e] = await db<{ id: string }[]>`SELECT id FROM events WHERE id = ${s.tree_id}`; // a Q-read tree is its event
        if (e) seedEvents.add(e.id);
      }
      break;
    }
  }
  for (const e of seedEvents) events.add(e);

  // 2. An event brings the cases it opened; a case brings its source event and its thread (context only).
  if (seedEvents.size > 0) {
    for (const c of await db<{ id: string }[]>`SELECT id FROM cases WHERE source_event = ANY(${[...seedEvents]}::uuid[])`) cases.add(c.id);
  }
  const caseRows = await db<CaseRow[]>`
    SELECT id::text, domain, scope, project_id::text, thread_key, revision, state, consult_status, respond_by, deadline,
           deadline_text, tree_id::text, sender_id::text, source_event::text, (floor(extract(epoch FROM created_at) * 1000000))::int8::text AS us
    FROM cases WHERE id = ANY(${[...cases]}::uuid[]) ORDER BY created_at`;
  for (const c of caseRows) {
    trees.add(c.tree_id);
    if (c.source_event) events.add(c.source_event);
  }
  if (caseRows.length > 0) {
    const threads = [...new Set(caseRows.map((c) => c.thread_key))];
    for (const e of await db<{ id: string }[]>`SELECT id FROM events WHERE thread_key = ANY(${threads}::text[])`) events.add(e.id);
  }

  const eventRows = await db<EventRow[]>`
    SELECT id::text, raw_id::text, source_id, domain, scope, direction, object_key, object_version, occurred_at, thread_key,
           author_id::text, project_id::text, text, origin, route_method, permalink, erased_at
    FROM events WHERE id = ANY(${[...events]}::uuid[])`;
  for (const e of eventRows) {
    if (e.raw_id) raws.add(e.raw_id);
    trees.add(e.id); // the Q-read session of an event runs in a tree named after it
  }

  // 3. Proposals and sessions.
  for (const p of await db<{ id: string; session_id: string }[]>`
    SELECT id::text, session_id::text FROM proposals WHERE case_id = ANY(${[...cases]}::uuid[])`) {
    proposals.add(p.id);
    sessions.add(p.session_id);
  }
  const sessionRows = await db<SessionRow[]>`
    SELECT id::text, tree_id::text, parent_id::text, agent_id, domain, depth, case_id::text, origin_channel,
           budget_tokens::text, priority, lane, expires_at, closed_at, revoked_at,
           (floor(extract(epoch FROM closed_at) * 1000000))::int8::text AS closed_us, (floor(extract(epoch FROM revoked_at) * 1000000))::int8::text AS revoked_us
    FROM sessions
    WHERE id = ANY(${[...sessions]}::uuid[]) OR case_id = ANY(${[...cases]}::uuid[]) OR tree_id = ANY(${[...trees]}::uuid[])`;
  for (const s of sessionRows) sessions.add(s.id);
  const agentOf = new Map(sessionRows.map((s) => [s.id, s.agent_id]));

  // 4. Everything that hangs off the scope.
  const caseIds = [...cases];
  const eventIds = [...events];
  const sessionIds = [...sessions];
  const proposalIds = [...proposals];
  const treeIds = [...trees];

  const rawRows = await db<RawRow[]>`
    SELECT r.id::text, r.source_id, r.account, r.external_id, r.received_at, (floor(extract(epoch FROM r.received_at) * 1000000))::int8::text AS us,
           (SELECT count(*)::int FROM attachments a WHERE a.raw_id = r.id) AS files
    FROM raw_inbound r WHERE r.id = ANY(${[...raws]}::uuid[])`;
  const redeliveries = await findRedeliveries(db, eventRows, rawRows, raws);
  const allRawIds = [...raws, ...redeliveries.map((r) => r.id)];

  const stageRows = await db<{ event_id: string; stage: string; result: JsonObject; us: string }[]>`
    SELECT event_id::text, stage, result, (floor(extract(epoch FROM at) * 1000000))::int8::text AS us FROM event_stages WHERE event_id = ANY(${eventIds}::uuid[])`;
  const jobRows = await db<JobRow[]>`
    SELECT id::text, task, payload, status, attempts, max_attempts, last_error,
           (floor(extract(epoch FROM created_at) * 1000000))::int8::text AS us, (floor(extract(epoch FROM updated_at) * 1000000))::int8::text AS updated_us
    FROM jobs
    WHERE payload->>'raw_id' = ANY(${allRawIds}::text[]) OR payload->>'event_id' = ANY(${eventIds}::text[])
       OR payload->>'case_id' = ANY(${caseIds}::text[]) OR payload->>'proposal_id' = ANY(${proposalIds}::text[])
    ORDER BY id`;
  const transitionRows = await db<{ id: string; case_id: string; from_state: string; to_state: string; by: string; us: string }[]>`
    SELECT id::text, case_id::text, from_state, to_state, by, (floor(extract(epoch FROM at) * 1000000))::int8::text AS us
    FROM case_transitions WHERE case_id = ANY(${caseIds}::uuid[]) ORDER BY id`;
  const runRows = await db<RunRow[]>`
    SELECT id::text, session_id::text, agent_id, runtime, engine, trigger_kind, trigger_ref::text, mode, model, status,
           attempt, error, tokens, context_manifest, (floor(extract(epoch FROM started_at) * 1000000))::int8::text AS us, (floor(extract(epoch FROM ended_at) * 1000000))::int8::text AS ended_us
    FROM runs
    WHERE session_id = ANY(${sessionIds}::uuid[]) OR trigger_ref = ANY(${[...caseIds, ...eventIds]}::uuid[])`;
  // A mission session's tool calls (mission_events, metadata only, D-308), counted per tool on its run's line.
  const toolRows = await db<{ run_id: string; tool: string; n: number }[]>`
    SELECT run_id::text, tool, count(*)::int AS n FROM mission_events
    WHERE run_id = ANY(${runRows.map((r) => r.id)}::uuid[]) AND kind = 'tool_call' AND tool IS NOT NULL
    GROUP BY run_id, tool ORDER BY run_id, n DESC, tool`;
  const toolsOf = new Map<string, Record<string, number>>();
  for (const t of toolRows) toolsOf.set(t.run_id, { ...toolsOf.get(t.run_id), [t.tool]: t.n });
  const ledgerRows = await db<LedgerRow[]>`
    SELECT id::text, session_id::text, run_id::text, provider, model, kind, tokens::text, incomplete, status, lane, account,
           (floor(extract(epoch FROM at) * 1000000))::int8::text AS us
    FROM ledger WHERE session_id = ANY(${sessionIds}::uuid[]) OR run_id = ANY(${runRows.map((r) => r.id)}::uuid[])`;
  const messageRows = await db<MessageRow[]>`
    SELECT id::text, tree_id::text, corr_id::text, parent_id::text, kind, from_session::text, from_agent, to_agent,
           case_id::text, depth, deadline, body, status, created_at
    FROM agent_messages
    WHERE case_id = ANY(${caseIds}::uuid[]) OR tree_id = ANY(${treeIds}::uuid[]) OR from_session = ANY(${sessionIds}::uuid[])`;
  const proposalRows = await db<ProposalRow[]>`
    SELECT id::text, case_id::text, session_id::text, agent, what, why, recommend, semantics, bundle_hash, rendered_hash,
           card_text, respond_by, status, supersedes::text, expires_at, decided_at, created_at
    FROM proposals WHERE id = ANY(${proposalIds}::uuid[])`;
  const actionRows = await db<ActionRow[]>`
    SELECT id::text, proposal_id::text, session_id::text, type, type_version, params, derived, seq, action_hash,
           decision, decision_trace, status
    FROM actions
    WHERE proposal_id = ANY(${proposalIds}::uuid[]) OR (proposal_id IS NULL AND session_id = ANY(${sessionIds}::uuid[]))`;
  const actionIds = actionRows.map((a) => a.id);
  const notificationRows = await db<NotificationRow[]>`
    SELECT id::text, proposal_id::text, kind, tier, suggested_tier, delivery, deliver_at, delivered_at, telegram_msg_id::text,
           topic, reason, badges, (floor(extract(epoch FROM created_at) * 1000000))::int8::text AS us
    FROM notifications WHERE proposal_id = ANY(${proposalIds}::uuid[])`;
  const approvalRows = await db<ApprovalRow[]>`
    SELECT id::text, proposal_id::text, approved_action_ids::text[] AS approved_action_ids, rendered_hash, channel,
           channel_ref, decided_at, expires_at, revoked_at
    FROM approvals WHERE proposal_id = ANY(${proposalIds}::uuid[])`;
  const useRows = await db<{ approval_id: string; action_id: string; consumed_at: Date }[]>`
    SELECT approval_id::text, action_id::text, consumed_at FROM approval_uses
    WHERE approval_id = ANY(${approvalRows.map((a) => a.id)}::uuid[]) OR action_id = ANY(${actionIds}::uuid[])`;
  const executionRows = await db<ExecutionRow[]>`
    SELECT action_id::text, authorization_kind, authorization_id::text, status, external_ref, result, error,
           queued_at, started_at, finished_at, (floor(extract(epoch FROM finished_at) * 1000000))::int8::text AS finished_us
    FROM executions WHERE action_id = ANY(${actionIds}::uuid[])`;
  const commitmentRows = await db<CommitmentRow[]>`
    SELECT id::text, side, counterparty_id::text, text, due_at, dated, status, followup_at, thread_key, case_id::text,
           source_event::text, domain
    FROM commitments
    WHERE case_id = ANY(${caseIds}::uuid[]) OR source_event = ANY(${eventIds}::uuid[])
       OR idem_key IN (SELECT idem_key FROM executions WHERE action_id = ANY(${actionIds}::uuid[]))`;
  const refIds = [...new Set([...sessionIds, ...proposalIds, ...actionIds, ...approvalRows.map((a) => a.id),
    ...messageRows.map((m) => m.id), ...caseIds, ...treeIds])];
  const auditRows = await db<AuditRow[]>`
    SELECT seq::text, actor, session_id::text, event, ref::text, payload, (floor(extract(epoch FROM at) * 1000000))::int8::text AS us
    FROM audit_log WHERE ref = ANY(${refIds}::uuid[]) OR session_id = ANY(${sessionIds}::uuid[]) ORDER BY seq`;

  const entityIds = [...new Set([...eventRows.flatMap((e) => [e.author_id, e.project_id]),
    ...caseRows.flatMap((c) => [c.project_id, c.sender_id]), ...commitmentRows.map((k) => k.counterparty_id)]
    .filter((x): x is string => x !== null))];
  const names = new Map((await db<{ id: string; name: string }[]>`
    SELECT id::text, name FROM entities WHERE id = ANY(${entityIds}::uuid[])`).map((r) => [r.id, r.name]));
  const name = (id: string | null): string | null => (id === null ? null : names.get(id) ?? short(id));

  // 5. Entries.
  const out: Pending[] = [];
  let n = 0;
  const push = (us: number, kind: TraceEntryKind, id: string, summary: string, data: Record<string, JsonValue>): void => {
    out.push({ us, seq: n++, entry: { kind, id, summary, data: deep(data) as JsonObject } });
  };
  const at = (id: string, fallbackUs: string | null): number => uuidV7Micros(id) ?? num(fallbackUs);

  const sourceOf = new Map(caseRows.filter((c) => c.source_event).map((c) => [c.source_event as string, c.id]));
  const multiCase = caseRows.length > 1;
  const caseTag = (caseId: string | null): string => (multiCase && caseId ? ` [case ${short(caseId)}]` : '');
  const multiEvent = eventRows.length > 1;

  for (const r of rawRows) {
    push(num(r.us), 'raw', r.id, `${r.id} ${r.source_id} external_id=${r.external_id}${r.files > 0 ? ` files=${r.files}` : ''}`,
      { source_id: r.source_id, account: r.account, external_id: r.external_id, received_at: iso(r.received_at), files: r.files });
  }
  for (const r of redeliveries) {
    push(num(r.us), 'raw.redelivery', r.id,
      `${r.id} ${r.source_id} external_id=${r.external_id}: the same message as event ${short(r.event_id)} (no new event)`,
      { source_id: r.source_id, external_id: r.external_id, event_id: r.event_id, received_at: iso(r.received_at) });
  }
  for (const e of eventRows) {
    const role = e.id === root.id ? 'root' : sourceOf.has(e.id) ? 'case_source' : seedEvents.has(e.id) ? 'root' : 'thread';
    push(at(e.id, null), 'event', e.id,
      `${e.id} ${e.direction} ${e.source_id} by ${name(e.author_id) ?? '-'}${e.project_id ? ` [${name(e.project_id)}]` : ''}`
        + ` ${e.origin}${role === 'thread' ? ' (thread context)' : ''}: ${e.erased_at ? '(erased)' : q(e.text)}`
        + ` · occurred ${iso(e.occurred_at)}`,
      { role, raw_id: e.raw_id, source_id: e.source_id, domain: e.domain, scope: e.scope, direction: e.direction, object_key: e.object_key,
        object_version: e.object_version, occurred_at: iso(e.occurred_at), thread_key: e.thread_key, author_id: e.author_id,
        author: name(e.author_id), project_id: e.project_id, project: name(e.project_id), origin: e.origin,
        route_method: e.route_method, permalink: e.permalink,
        text: e.erased_at ? null : e.text, erased_at: iso(e.erased_at) });
  }
  for (const s of stageRows) {
    push(num(s.us), 'stage', `${s.event_id}:${s.stage}`,
      `${stageSummary(s.stage, s.result, { clip, names: name })}${multiEvent ? ` (event ${short(s.event_id)})` : ''}`,
      { event_id: s.event_id, stage: s.stage, result: s.result });
  }
  for (const j of jobRows) {
    const took = num(j.updated_us) - num(j.us);
    push(num(j.us), 'job', j.id,
      `#${j.id} ${j.task}${jobArgs(j.payload)} ${j.status} after ${j.attempts}/${j.max_attempts} attempt${j.attempts === 1 ? '' : 's'}`
        + `${j.status === 'done' || j.status === 'failed' ? ` (${fmtDuration(took / 1e6)})` : ''}`
        + `${j.last_error ? ` last_error=${q(j.last_error)}` : ''}`,
      { task: j.task, payload: j.payload, status: j.status, attempts: j.attempts, max_attempts: j.max_attempts,
        last_error: j.last_error, updated_at: isoMicros(num(j.updated_us)) });
  }
  for (const c of caseRows) {
    push(num(c.us), 'case', c.id,
      `${c.id} opened (now ${c.state}, revision ${c.revision}) scope=${c.scope} project=${name(c.project_id) ?? '-'} sender=${name(c.sender_id) ?? '-'}`
        + ` deadline=${iso(c.deadline) ?? '-'}${c.deadline_text ? ` (${q(c.deadline_text)})` : ''} respond_by=${iso(c.respond_by) ?? '-'}`
        + ` consult=${c.consult_status}`,
      { domain: c.domain, scope: c.scope, thread_key: c.thread_key, state: c.state, revision: c.revision, consult_status: c.consult_status,
        project_id: c.project_id, project: name(c.project_id), sender_id: c.sender_id, sender: name(c.sender_id),
        deadline: iso(c.deadline), deadline_text: c.deadline_text, respond_by: iso(c.respond_by), tree_id: c.tree_id,
        source_event: c.source_event });
  }
  for (const t of transitionRows) {
    push(num(t.us), 'case.transition', t.id, `${t.from_state} → ${t.to_state} by ${t.by}${caseTag(t.case_id)}`,
      { case_id: t.case_id, from: t.from_state, to: t.to_state, by: t.by });
  }
  for (const s of sessionRows) {
    const end = s.revoked_us !== null ? `revoked after ${fmtDuration((num(s.revoked_us) - at(s.id, null)) / 1e6)}`
      : s.closed_us !== null ? `closed after ${fmtDuration((num(s.closed_us) - at(s.id, null)) / 1e6)}` : 'open';
    push(at(s.id, null), 'session', s.id,
      `${s.id} ${s.agent_id} via ${s.origin_channel} priority=${s.priority}${s.lane ? ` lane=${s.lane}` : ''} budget=${fmtInt(Number(s.budget_tokens))}`
        + `${s.depth > 0 ? ` depth=${s.depth}` : ''}${s.parent_id ? ` parent=${short(s.parent_id)} (${agentOf.get(s.parent_id) ?? '?'})` : ''}`
        + ` ${end}${caseTag(s.case_id)}`,
      { agent: s.agent_id, tree_id: s.tree_id, parent_id: s.parent_id, domain: s.domain, depth: s.depth, case_id: s.case_id,
        origin_channel: s.origin_channel, budget_tokens: Number(s.budget_tokens),
        priority: s.priority, lane: s.lane, expires_at: iso(s.expires_at), closed_at: iso(s.closed_at), revoked_at: iso(s.revoked_at) });
  }
  for (const r of runRows) {
    const took = r.ended_us === null ? null : (num(r.ended_us) - num(r.us)) / 1e6;
    const tools = toolsOf.get(r.id);
    push(num(r.us), 'run', r.id,
      `${r.agent_id} ${r.runtime} ${r.trigger_kind} ${r.status}${took === null ? '' : ` in ${fmtDuration(took)}`}`
        + `${r.attempt > 0 ? ` attempt ${r.attempt}` : ''}${r.model ? ` model=${r.model}` : ''}${r.engine ? ` engine=${r.engine}` : ''}`
        + `${r.tokens ? ` tokens=${runTokens(r.tokens)}` : ''}`
        + `${tools ? ` tools=${Object.entries(tools).map(([t, n]) => `${t}×${n}`).join(',')}` : ''}`
        + `${r.error ? ` error=${q(r.error)}` : ''} session=${r.session_id ? short(r.session_id) : '-'}`,
      { agent: r.agent_id, session_id: r.session_id, runtime: r.runtime, engine: r.engine, trigger_kind: r.trigger_kind,
        trigger_ref: r.trigger_ref, mode: r.mode, model: r.model, status: r.status, attempt: r.attempt, error: r.error, tokens: r.tokens,
        manifest: r.context_manifest, ended_at: r.ended_us === null ? null : isoMicros(num(r.ended_us)), ...(tools ? { tools } : {}) });
  }
  const totals: TraceTotalsAcc = { tokens: 0, rows: 0, incomplete: 0, models: new Set(), byAgent: new Map() };
  for (const l of ledgerRows) {
    const agent = (l.session_id && agentOf.get(l.session_id)) || '?';
    const tokens = Number(l.tokens);
    if (l.kind === 'settle') {
      totals.tokens += tokens;
      totals.byAgent.set(agent, (totals.byAgent.get(agent) ?? 0) + tokens);
    }
    totals.rows++;
    if (l.incomplete) totals.incomplete++;
    if (l.model) totals.models.add(l.model);
    push(num(l.us), 'ledger', l.id,
      `${agent} ${l.provider}/${l.model ?? '?'} ${l.kind} ${fmtInt(tokens)} tokens${l.incomplete ? ' INCOMPLETE (no final usage)' : ''}`
        + `${l.status !== null ? ` http ${l.status}` : ''}${l.lane ? ` lane=${l.lane}/${l.account ?? '?'}` : ''} session=${l.session_id ? short(l.session_id) : '-'}`,
      { agent, session_id: l.session_id, run_id: l.run_id, provider: l.provider, model: l.model, kind: l.kind, tokens, lane: l.lane, account: l.account,
        incomplete: l.incomplete, status: l.status });
  }
  for (const m of messageRows) {
    push(at(m.id, null), 'message', m.id, `${m.kind} ${m.from_agent} → ${m.to_agent} ${m.status}: ${messageSummary(m, { clip, q })}`,
      { kind: m.kind, from_session: m.from_session, from_agent: m.from_agent, to_agent: m.to_agent, case_id: m.case_id,
        tree_id: m.tree_id, corr_id: m.corr_id, parent_id: m.parent_id, depth: m.depth, deadline: iso(m.deadline),
        status: m.status, body: m.body, created_at: iso(m.created_at) });
  }
  for (const p of proposalRows) {
    push(at(p.id, null), 'proposal', p.id,
      `${p.id} ${p.status} by ${p.agent}: ${q(p.what)} · why ${q(p.why)} · recommend ${q(p.recommend)}`
        + ` · expires ${iso(p.expires_at)}${p.decided_at ? ` · decided ${iso(p.decided_at)}` : ''}`
        + `${p.supersedes ? ` · supersedes ${short(p.supersedes)}` : ''} · rendered ${p.rendered_hash.toString('hex').slice(0, 8)}${caseTag(p.case_id)}`,
      { case_id: p.case_id, session_id: p.session_id, agent: p.agent, status: p.status, what: p.what, why: p.why,
        recommend: p.recommend, semantics: p.semantics, bundle_hash: p.bundle_hash.toString('hex'),
        rendered_hash: p.rendered_hash.toString('hex'), card_text: p.card_text, respond_by: iso(p.respond_by),
        supersedes: p.supersedes, expires_at: iso(p.expires_at), decided_at: iso(p.decided_at), created_at: iso(p.created_at) });
  }
  const actionById = new Map(actionRows.map((a) => [a.id, a]));
  for (const a of actionRows) {
    const text = typeof a.params['text'] === 'string' ? ` text=${q(a.params['text'])}` : '';
    push(at(a.id, null), 'action', a.id,
      `#${a.seq} ${a.type} v${a.type_version} ${a.decision} (now ${a.status})${a.proposal_id ? '' : ' internal'}`
        + ` policy[${policySummary(a.decision_trace)}]${text}`,
      { proposal_id: a.proposal_id, session_id: a.session_id, seq: a.seq, type: a.type, type_version: a.type_version,
        params: a.params, derived: a.derived, action_hash: a.action_hash.toString('hex'), decision: a.decision,
        decision_trace: a.decision_trace, status: a.status });
  }
  for (const nt of notificationRows) {
    push(num(nt.us), 'notification', nt.id,
      `${nt.kind} tier=${nt.tier}${nt.suggested_tier && nt.suggested_tier !== nt.tier ? ` (suggested ${nt.suggested_tier})` : ''}`
        + ` delivery=${nt.delivery}${nt.delivery !== 'now' && nt.deliver_at ? ` at ${iso(nt.deliver_at)}` : ''}${nt.reason ? ` (${nt.reason})` : ''}`
        + `${nt.badges.length > 0 ? ` ${nt.badges.map((b) => `[${b}]`).join(' ')}` : ''}`
        + `${nt.delivered_at ? ` delivered ${iso(nt.delivered_at)}${nt.telegram_msg_id ? ` (telegram message ${nt.telegram_msg_id})` : ''}` : ' not delivered'}`
        + ` proposal=${short(nt.proposal_id ?? '')}`,
      { proposal_id: nt.proposal_id, kind: nt.kind, tier: nt.tier, suggested_tier: nt.suggested_tier, delivery: nt.delivery,
        deliver_at: iso(nt.deliver_at), reason: nt.reason, badges: nt.badges, delivered_at: iso(nt.delivered_at),
        telegram_msg_id: nt.telegram_msg_id, topic: nt.topic });
  }
  for (const ap of approvalRows) {
    push(at(ap.id, null), 'approval', ap.id,
      `${ap.channel}${ap.channel_ref ? ` ref=${ap.channel_ref}` : ''} approved ${ap.approved_action_ids.length} action(s)`
        + ` of proposal ${short(ap.proposal_id)} rendered=${ap.rendered_hash.toString('hex').slice(0, 8)} decided ${iso(ap.decided_at)}`
        + ` expires ${iso(ap.expires_at)}${ap.revoked_at ? ` REVOKED ${iso(ap.revoked_at)}` : ''}`,
      { proposal_id: ap.proposal_id, approved_action_ids: ap.approved_action_ids, rendered_hash: ap.rendered_hash.toString('hex'),
        channel: ap.channel, channel_ref: ap.channel_ref, decided_at: iso(ap.decided_at), expires_at: iso(ap.expires_at),
        revoked_at: iso(ap.revoked_at) });
  }
  // A use and an execution have no DB-clock column of their own (consumed_at, queued_at and started_at come from the
  // gate's clock, and so does finished_at on some paths). A use sits at its `execution.start` audit row; an execution
  // at its outcome audit row (execution.succeeded|failed|unknown|reuse_refused); an internal (builtin) one with its
  // action, written in the same transaction; one killed before it ran at finished_at (the database's now()); one
  // still queued with its approval.
  const auditAt = (ref: string, match: (event: string) => boolean): number | null => {
    const r = auditRows.findLast((x) => x.ref === ref && match(x.event));
    return r ? num(r.us) : null;
  };
  for (const u of useRows) {
    const a = actionById.get(u.action_id);
    push(auditAt(u.action_id, (e) => e === 'execution.start') ?? at(u.approval_id, null), 'approval.use', `${u.approval_id}:${u.action_id}`,
      `approval ${short(u.approval_id)} consumed by #${a?.seq ?? '?'} ${a?.type ?? short(u.action_id)} (single use) at ${iso(u.consumed_at)}`,
      { approval_id: u.approval_id, action_id: u.action_id, consumed_at: iso(u.consumed_at) });
  }
  for (const x of executionRows) {
    const a = actionById.get(x.action_id);
    const when = auditAt(x.action_id, (e) => e.startsWith('execution.') && e !== 'execution.start')
      ?? (x.authorization_kind === 'builtin' ? at(x.action_id, null) : null)
      ?? (x.status === 'queued' && x.authorization_id ? at(x.authorization_id, null) : null)
      ?? (x.finished_us !== null ? num(x.finished_us) : null)
      ?? auditAt(x.action_id, (e) => e === 'execution.start') ?? at(x.action_id, null);
    push(when, 'execution', x.action_id,
      `#${a?.seq ?? '?'} ${a?.type ?? '?'} ${x.status} (${x.authorization_kind})${x.external_ref ? ` → ${x.external_ref}` : ''}`
        + `${x.error ? ` error=${q(x.error)}` : ''}`,
      { action_id: x.action_id, type: a?.type ?? null, authorization_kind: x.authorization_kind, authorization_id: x.authorization_id,
        status: x.status, external_ref: x.external_ref, result: x.result, error: x.error, queued_at: iso(x.queued_at),
        started_at: iso(x.started_at), finished_at: x.finished_us === null ? null : isoMicros(num(x.finished_us)) });
  }
  for (const k of commitmentRows) {
    push(at(k.id, null), 'commitment', k.id,
      `${k.side === 'me' ? 'owner owes' : 'owed to owner'}: ${q(k.text)} due ${iso(k.due_at) ?? 'undated'} (${k.status})`
        + `${k.counterparty_id ? ` counterparty=${name(k.counterparty_id)}` : ''}`,
      { side: k.side, counterparty_id: k.counterparty_id, text: k.text, due_at: iso(k.due_at), dated: k.dated, status: k.status,
        followup_at: iso(k.followup_at), thread_key: k.thread_key, case_id: k.case_id, source_event: k.source_event, domain: k.domain });
  }
  for (const r of auditRows) {
    push(num(r.us), 'audit', r.seq,
      `#${r.seq} ${r.event} by ${r.actor}${r.ref ? ` ref=${short(r.ref)}` : ''}${r.payload ? ` ${clip(compactJson(r.payload))}` : ''}`,
      { seq: Number(r.seq), actor: r.actor, session_id: r.session_id, event: r.event, ref: r.ref, payload: r.payload });
  }

  out.sort((a, b) => a.us - b.us || KIND_RANK[a.entry.kind] - KIND_RANK[b.entry.kind] || a.seq - b.seq);
  const entries = out.map((p) => ({ at: isoMicros(p.us), ...p.entry }));
  const first = out[0];
  const last = out.at(-1);
  return {
    v: 1,
    root,
    full,
    scope: { cases: caseRows.map((c) => c.id), events: eventRows.map((e) => e.id), raw_inbound: rawRows.map((r) => r.id),
      proposals: proposalRows.map((p) => p.id), sessions: sessionRows.map((s) => s.id) },
    entries,
    totals: {
      entries: entries.length,
      first: first ? isoMicros(first.us) : null,
      last: last ? isoMicros(last.us) : null,
      wall_ms: first && last ? Math.round((last.us - first.us) / 1000) : 0,
      tokens: totals.tokens,
      ledger_rows: totals.rows,
      incomplete: totals.incomplete,
      models: [...totals.models].sort(),
      tokens_by_agent: Object.fromEntries([...totals.byAgent].sort((a, b) => b[1] - a[1])),
    },
  };
}

// ─────────────────────────────── redeliveries ───────────────────────────────

const REDELIVERY_WINDOW = '1 hour';
const REDELIVERY_SCAN = 500;

/**
 * Other raw rows that normalize to the same message version as an event in scope (a redelivery the raw UNIQUE key
 * could not see, e.g. a live delivery and a sweep). A delivery dropped by that UNIQUE key left no row and can't be
 * shown. Scans the source's raw rows received within an hour of the event's own raw row (at most 500).
 */
async function findRedeliveries(db: Db, events: readonly EventRow[], raws: readonly RawRow[], known: ReadonlySet<string>)
  : Promise<{ id: string; source_id: string; external_id: string; received_at: Date; us: string; event_id: string }[]> {
  const out: { id: string; source_id: string; external_id: string; received_at: Date; us: string; event_id: string }[] = [];
  for (const e of events) {
    const own = raws.find((r) => r.id === e.raw_id);
    if (!own) continue;
    const rows = await db<{ id: string; source_id: string; external_id: string; received_at: Date; us: string; payload: unknown; connector: string }[]>`
      SELECT r.id::text, r.source_id, r.external_id, r.received_at, (floor(extract(epoch FROM r.received_at) * 1000000))::int8::text AS us, r.payload, s.connector
      FROM raw_inbound r JOIN sources s ON s.id = r.source_id
      WHERE r.source_id = ${e.source_id} AND r.id <> ${own.id}
        AND r.received_at BETWEEN ${own.received_at}::timestamptz - ${REDELIVERY_WINDOW}::interval
                              AND ${own.received_at}::timestamptz + ${REDELIVERY_WINDOW}::interval
      ORDER BY r.received_at LIMIT ${REDELIVERY_SCAN}`;
    for (const r of rows) {
      if (known.has(r.id) || out.some((o) => o.id === r.id)) continue;
      const n = safeNormalize(r.connector, r.payload);
      if (n && n.objectKey === e.object_key && n.objectVersion === e.object_version) {
        out.push({ id: r.id, source_id: r.source_id, external_id: r.external_id, received_at: r.received_at, us: r.us, event_id: e.id });
      }
    }
  }
  return out;
}

async function eventOfRaw(db: Db, rawId: string): Promise<string | null> {
  const [r] = await db<{ source_id: string; payload: unknown; connector: string }[]>`
    SELECT r.source_id, r.payload, s.connector FROM raw_inbound r JOIN sources s ON s.id = r.source_id WHERE r.id = ${rawId}`;
  const n = r ? safeNormalize(r.connector, r.payload) : null;
  if (!r || !n) return null;
  const [e] = await db<{ id: string }[]>`
    SELECT id::text FROM events WHERE source_id = ${r.source_id} AND object_key = ${n.objectKey} AND object_version = ${n.objectVersion}`;
  return e?.id ?? null;
}

function safeNormalize(connector: string, payload: unknown): { objectKey: string; objectVersion: number } | null {
  try {
    return normalizeRaw(connector, payload);
  } catch {
    return null;
  }
}

// ─────────────────────────────── summaries ───────────────────────────────

const str = (v: JsonValue | undefined): string | null => (typeof v === 'string' ? v : null);
const obj = (v: JsonValue | undefined): JsonObject | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as JsonObject) : null;
const arr = (v: JsonValue | undefined): readonly JsonValue[] => (Array.isArray(v) ? v : []);

/** The compact one-line form of an event_stages result. */
export function stageSummary(stage: string, r: JsonObject, h: { clip: (s: string) => string; names: (id: string | null) => string | null })
  : string {
  switch (stage) {
    case 'normalize': {
      const author = obj(r['author']);
      const conv = obj(r['conversation']);
      const badges = arr(r['badges']).filter((b) => typeof b === 'string');
      return `normalize: ${str(r['kind']) ?? '?'} in ${str(conv?.['key']) ?? '?'}`
        + ` from ${author ? `${str(author['kind'])}:${str(author['id'])}` : '-'}`
        + `${r['mentions_owner'] === true ? ' mentions owner' : ''}${badges.length > 0 ? ` badges=[${badges.join(',')}]` : ''}`
        + `${arr(r['attachments']).length > 0 ? ` files=${arr(r['attachments']).length}` : ''}`
        + `${arr(r['invalidated']).length > 0 ? ` invalidated ${arr(r['invalidated']).length} card(s)` : ''}`;
    }
    case 'route':
      return `route: ${str(r['scope']) ? `scope=${str(r['scope'])} ` : ''}project=${h.names(str(r['project_id'])) ?? '-'} by ${str(r['method']) ?? '-'}`
        + ` author=${str(r['author_status']) ?? '-'} channel=${str(r['channel']) ?? '-'}${r['owner_member'] === true ? ' owner-member' : ''}`
        + ` → ${str(r['next']) ?? '?'}`;
    case 'qread': {
      if (str(r['skipped'])) return `qread: skipped (${str(r['skipped'])})`;
      const o = obj(r['output']);
      const dropped = obj(r['dropped']);
      const asks = arr(r['asks']).map((a) => obj(a)).filter((a): a is JsonObject => a !== null);
      const nd = dropped?.['asks'];
      const nDropped = typeof nd === 'number' ? nd : 0;
      return `qread: ${str(o?.['kind']) ?? '?'}/${str(o?.['topic']) ?? '?'} urgency=${str(o?.['claimed_urgency']) ?? '?'}`
        + ` asks=${asks.length}${nDropped > 0 ? ` (dropped ${nDropped}: quote not in text)` : ''}`
        + asks.map((a) => ` · ask ${String(a['index'])} → ${str(a['triage'])} (${str(a['reason'])})`
          + `${str(a['deadline']) ? ` due ${str(a['deadline'])}` : str(a['deadline_unparsed']) ? ` due "${str(a['deadline_unparsed'])}" (unparsed)` : ''}`).join('')
        + `${str(o?.['gist']) ? ` · gist ${JSON.stringify(h.clip(str(o?.['gist']) ?? ''))}` : ''}`;
    }
    default:
      return `${stage}: ${h.clip(compactJson(r))}`;
  }
}

function messageSummary(m: MessageRow, h: { clip: (s: string) => string; q: (s: string) => string }): string {
  const b = m.body;
  if (m.kind === 'consult.request') {
    const req = obj(b['request']);
    const gate = obj(b['gate']);
    const budget = gate?.['budget_tokens'];
    return `want=${str(req?.['want']) ?? '?'} mode=${str(req?.['mode']) ?? '?'}`
      + `${typeof budget === 'number' ? ` budget=${fmtInt(budget)}` : ''}`
      + `${str(gate?.['callee_session']) ? ` callee=${short(str(gate?.['callee_session']) ?? '')}` : ''}`
      + ` deadline ${iso(m.deadline)} question ${h.q(str(req?.['question']) ?? '')}`;
  }
  if (m.kind === 'consult.reply') {
    const confidence = b['confidence'];
    return `verdict=${str(b['verdict']) ?? '?'} confidence=${typeof confidence === 'number' ? confidence : '?'}`
      + `${str(b['est_effort']) ? ` effort=${str(b['est_effort'])}` : ''} citations=${arr(b['citations']).length}`
      + ` answer ${h.q(str(b['answer']) ?? '')}`;
  }
  return h.clip(compactJson(b));
}

/** `step✓ step✓ … step✗(reason)`: the policy evaluator's trace (gate/policy.ts TraceStep[]). */
function policySummary(trace: JsonValue): string {
  return arr(trace).map((t) => {
    const s = obj(t);
    if (!s) return '?';
    const mark = s['result'] === 'pass' ? '✓' : s['result'] === 'fail' ? '✗' : '·';
    const detail = str(s['detail']);
    return `${str(s['step']) ?? '?'}${mark}${detail && (s['result'] !== 'pass' || s['step'] === 'decision') ? `(${detail})` : ''}`;
  }).join(' ');
}

function jobArgs(p: JsonObject): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(p)) {
    if (k.endsWith('_id') && typeof v === 'string') parts.push(`${k.slice(0, -3)}=${short(v)}`);
    else if (k === 'revision' && typeof v === 'number') parts.push(`r${v}`);
    else if (typeof v === 'boolean') { if (v) parts.push(k); }
    else parts.push(`${k}=${compactJson(v)}`);
  }
  return parts.length > 0 ? ` {${parts.join(' ')}}` : '';
}

/** The last 8 hex digits of a uuid (the random part of a uuidv7: its first digits are a timestamp shared by neighbours). */
export function short(id: string): string {
  return id.length > 8 ? `…${id.slice(-8)}` : id;
}

function compactJson(v: JsonValue): string {
  return JSON.stringify(v) ?? 'null';
}

function clipDeep(v: JsonValue): JsonValue {
  if (typeof v === 'string') return v.length <= CLIP ? v : `${v.slice(0, CLIP - 1)}…`;
  if (Array.isArray(v)) return v.map((x) => clipDeep(x));
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v as JsonObject).map(([k, x]) => [k, clipDeep(x)]));
  }
  return v;
}

const num = (s: string | null): number => (s === null ? 0 : Number(s));
const fmtInt = (n: number): string => n.toLocaleString('en-US');
/** runs.tokens (orch/support.ts runStep) on one line: `1,200 in 340 out` plus cache and thinking when there are any. */
function runTokens(t: JsonObject): string {
  const n = (k: string): number => (typeof t[k] === 'number' ? t[k] : 0);
  const parts = [`${fmtInt(n('input'))} in`, `${fmtInt(n('output'))} out`];
  if (n('cache_read') > 0) parts.push(`${fmtInt(n('cache_read'))} cache-read`);
  if (n('cache_write') > 0) parts.push(`${fmtInt(n('cache_write'))} cache-write`);
  if (n('thinking') > 0) parts.push(`${fmtInt(n('thinking'))} thinking`);
  return parts.join(' ');
}

/** 0.042s · 12.345s · 4m05.120s · 3h02m05s · 2d03h04m */
export function fmtDuration(seconds: number): string {
  const s = Math.max(0, seconds);
  if (s < 60) return `${s.toFixed(3)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${(s % 60).toFixed(3).padStart(6, '0')}s`;
  const t = Math.floor(s);
  if (t < 86_400) return `${Math.floor(t / 3600)}h${String(Math.floor((t % 3600) / 60)).padStart(2, '0')}m${String(t % 60).padStart(2, '0')}s`;
  return `${Math.floor(t / 86_400)}d${String(Math.floor((t % 86_400) / 3600)).padStart(2, '0')}h${String(Math.floor((t % 3600) / 60)).padStart(2, '0')}m`;
}

// ─────────────────────────────── text rendering ───────────────────────────────

/** The text form: a header, one line per entry (offset from the first entry, kind, summary), then the totals. */
export function renderTrace(t: Trace): string[] {
  const lines: string[] = [];
  const s = t.scope;
  lines.push(`trace ${t.root.kind} ${t.root.id}`);
  lines.push(`scope: ${plural(s.cases.length, 'case')}, ${plural(s.events.length, 'event')}, ${plural(s.raw_inbound.length, 'raw delivery', 'raw deliveries')},`
    + ` ${plural(s.proposals.length, 'proposal')}, ${plural(s.sessions.length, 'session')}`);
  if (t.totals.first) lines.push(`t0 = ${t.totals.first} (database clock; offsets below are from t0)`);
  const t0 = t.entries[0] ? Date.parse(t.entries[0].at) * 1000 + micros(t.entries[0].at) : 0;
  for (const e of t.entries) {
    const off = (Date.parse(e.at) * 1000 + micros(e.at) - t0) / 1e6;
    lines.push(`${`+${fmtDuration(off)}`.padStart(12)}  ${e.kind.padEnd(15)} ${e.summary}`);
  }
  const tt = t.totals;
  const byAgent = Object.entries(tt.tokens_by_agent).map(([a, n]) => `${a} ${fmtInt(n)}`).join(', ');
  lines.push(`totals: wall ${fmtDuration(tt.wall_ms / 1000)} (first → last entry), ${plural(tt.entries, 'entry', 'entries')};`
    + ` ${fmtInt(tt.tokens)} weighted tokens in ${plural(tt.ledger_rows, 'ledger row')}`
    + `${tt.incomplete > 0 ? ` (${tt.incomplete} incomplete)` : ''}${byAgent ? ` (${byAgent})` : ''};`
    + ` models: ${tt.models.length > 0 ? tt.models.join(', ') : '-'}`);
  return lines;
}

/** The microseconds past the millisecond in an `isoMicros` string (Date.parse keeps only milliseconds). */
function micros(at: string): number {
  const m = /\.\d{3}(\d{3})Z$/.exec(at);
  return m ? Number(m[1]) : 0;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

// ─────────────────────────────── row types ───────────────────────────────

interface CaseRow {
  id: string; domain: string; scope: string; project_id: string | null; thread_key: string; revision: number; state: string;
  consult_status: string; respond_by: Date | null; deadline: Date | null; deadline_text: string | null; tree_id: string;
  sender_id: string | null; source_event: string | null; us: string;
}
interface EventRow {
  id: string; raw_id: string | null; source_id: string; domain: string; scope: string; direction: string; object_key: string;
  object_version: number; occurred_at: Date; thread_key: string | null; author_id: string | null; project_id: string | null;
  text: string | null; origin: string; route_method: string | null; permalink: string | null;
  erased_at: Date | null;
}
interface RawRow { id: string; source_id: string; account: string; external_id: string; received_at: Date; us: string; files: number }
interface JobRow {
  id: string; task: string; payload: JsonObject; status: string; attempts: number; max_attempts: number;
  last_error: string | null; us: string; updated_us: string;
}
interface SessionRow {
  id: string; tree_id: string; parent_id: string | null; agent_id: string; domain: string; depth: number;
  case_id: string | null; origin_channel: string; budget_tokens: string; priority: string; lane: string | null;
  expires_at: Date; closed_at: Date | null; revoked_at: Date | null; closed_us: string | null; revoked_us: string | null;
}
interface RunRow {
  id: string; session_id: string | null; agent_id: string; runtime: string; engine: string | null; trigger_kind: string;
  trigger_ref: string; mode: string | null; model: string | null; status: string; attempt: number; error: string | null;
  tokens: JsonObject | null; context_manifest: JsonObject; us: string; ended_us: string | null;
}
interface LedgerRow {
  id: string; session_id: string | null; run_id: string | null; provider: string; model: string | null; kind: string;
  tokens: string; incomplete: boolean; status: number | null; lane: string | null; account: string | null; us: string;
}
interface MessageRow {
  id: string; tree_id: string; corr_id: string; parent_id: string | null; kind: string; from_session: string;
  from_agent: string; to_agent: string; case_id: string | null; depth: number; deadline: Date; body: JsonObject;
  status: string; created_at: Date;
}
interface ProposalRow {
  id: string; case_id: string | null; session_id: string; agent: string; what: string; why: string; recommend: string;
  semantics: string; bundle_hash: Buffer; rendered_hash: Buffer; card_text: string; respond_by: Date | null; status: string;
  supersedes: string | null; expires_at: Date; decided_at: Date | null; created_at: Date;
}
interface ActionRow {
  id: string; proposal_id: string | null; session_id: string; type: string; type_version: number;
  params: JsonObject; derived: JsonObject; seq: number; action_hash: Buffer; decision: string; decision_trace: JsonValue;
  status: string;
}
interface NotificationRow {
  id: string; proposal_id: string | null; kind: string; tier: string; suggested_tier: string | null; delivery: string;
  deliver_at: Date | null; delivered_at: Date | null; telegram_msg_id: string | null; topic: string | null; reason: string | null;
  badges: string[]; us: string;
}
interface ApprovalRow {
  id: string; proposal_id: string; approved_action_ids: string[]; rendered_hash: Buffer; channel: string;
  channel_ref: string | null; decided_at: Date; expires_at: Date; revoked_at: Date | null;
}
interface ExecutionRow {
  action_id: string; authorization_kind: string; authorization_id: string | null; status: string; external_ref: string | null;
  result: JsonValue; error: string | null; queued_at: Date; started_at: Date | null; finished_at: Date | null;
  finished_us: string | null;
}
interface CommitmentRow {
  id: string; side: string; counterparty_id: string | null; text: string; due_at: Date | null; dated: boolean; status: string;
  followup_at: Date | null; thread_key: string | null; case_id: string | null; source_event: string | null; domain: string;
}
interface AuditRow {
  seq: string; actor: string; session_id: string | null; event: string; ref: string | null; payload: JsonObject | null; us: string;
}
