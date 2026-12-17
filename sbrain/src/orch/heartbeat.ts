// The heartbeat (ORGANIZATION.md §4.2, D-245; ROADMAP §16 step 2, plan A8; as built: D-281; the main agent's since
// D-325). Deterministic and model-free up to the wake: the main agent runs only when the digest has something new.
//
//   heartbeatTick      the timer (serve only, every minute; off in tests, the replay and crash runs, like the ops
//                      monitor): once `heartbeat_minutes` (owner setting, any positive integer, default 45) have passed
//                      since the last row, at any hour (quiet hours and mode `off` only hold notifications, D-322) and
//                      with no halt or pause, it computes the digest and
//                      writes one `heartbeats` row: empty → no wake; no new event and the same standing items as the
//                      last wake the main agent handled (or will) → no wake; otherwise the row and its `heartbeat` job, in one
//                      transaction.
//   heartbeatDigest    the digest (v2, D-327) over the data step 4b has: events triaged since the last row that no
//                      inbound session handles (no ask marked for action, no session run) and are not noise or the
//                      owner's own; every open dated commitment (overdue first); the inbound items a halt stopped,
//                      which only the owner restarts (D-328). Every item is listed (no per-section cap, D-322). The full
//                      digest (stale PRs, the calendar, possibly-forgotten items) is step 7
//   heartbeatStage     the `heartbeat` job: one main agent session (runStep: agent `main`, trigger `heartbeat`, the
//                      row's id) given the digest as data; it acts with its tools and tells the owner only what matters
//                      (notify_owner). Run at most once: an attempt that started and did not finish is not run again
//                      (its shell and web effects would repeat); its sbrain tools are keyed on the trigger (D-277). The
//                      directives and the main agent's directory are prepared before the run's row (a failure retries), and the
//                      job's lease-lost signal kills the session (D-282). On route lead (the plans, then the Console
//                      key; D-316); with every lane refused by its vendor the job is deferred until the first
//                      reopening, unattempted (D-293 (2)): the wake is written, never dropped
//
// No crash point: the row and its job commit together, and the session's run is never repeated (D-281).

import { z } from 'zod';
import type { Db } from '../core/db.js';
import { canonicalJson, sha256, type JsonObject, type JsonValue } from '../core/hash.js';
import { isClaudeLane } from '../core/lanes.js';
import { l0Directives } from '../gate/claims.js';
import { SESSION_IDLE_MS } from '../harness/driver.js';
import { controlLevel } from '../gate/halt.js';
import { getAutonomy } from '../gate/settings.js';
import { enqueue, PermanentJobError } from './jobs.js';
import { loadAttention } from './notifier.js';
import { ownerConversationDomain } from './ownerturn.js';
import { activationState, runStep, type OrchDeps, type StepPick } from './support.js';

/** The agent the heartbeat wakes (D-325). */
export const HEARTBEAT_AGENT = 'main';
/** The default interval between heartbeats (owner setting `heartbeat_minutes`; any positive integer, D-322). */
export const HEARTBEAT_DEFAULT_MINUTES = 45;
/** Attempts of a `heartbeat` job: a re-run after a crash only sees the attempt and stops (heartbeatStage). */
export const HEARTBEAT_ATTEMPTS = 3;
/** The main agent's heartbeat session: a background session on route lead, any of its lanes (D-293 (5), D-316). */
export const HEARTBEAT_PICK = { route: 'lead' } as const satisfies StepPick;

const HEARTBEAT_LOCK = 0x73686274; // 'shbt': one tick at a time (one serve per database; tests may call it concurrently)

export interface HeartbeatDigest extends JsonObject {
  v: 2;
  /** The digest's window for new events (database time, as Postgres prints it) and its time on the injected clock. */
  since: string;
  at: string;
  events: { id: string; at: string; source: string; conversation: string | null; author: string | null; kind: string | null;
    urgency: string | null; gist: string | null }[];
  events_total: number;
  commitments: { id: string; side: string; text: string; due_at: string | null; status: string; counterparty: string | null }[];
  commitments_total: number;
  /** Inbound items whose session a halt stopped: never re-run by code, the owner says which to handle (D-328). */
  stopped: StoppedItem[];
  stopped_total: number;
}

export interface StoppedItem extends JsonObject {
  event: string;
  at: string;
  author: string | null;
  conversation: string | null;
  text: string | null;
}

const iso = (d: Date | null): string | null => d?.toISOString() ?? null;

/** Inbound items a halt stopped and that never ran to the end since (D-328), oldest first. */
export async function stoppedInbound(sql: Db): Promise<StoppedItem[]> {
  const rows = await sql<{ event: string; occurred_at: Date; author: string | null; thread_key: string | null; text: string | null }[]>`
    SELECT DISTINCT ON (e.occurred_at, e.id) e.id::text AS event, e.occurred_at, a.name AS author, e.thread_key, e.text
    FROM runs r JOIN events e ON e.id = r.trigger_ref LEFT JOIN entities a ON a.id = e.author_id
    WHERE r.trigger_kind = 'inbound' AND r.status = 'failed' AND r.error = 'halted' -- HALTED_RUN; a literal for the partial index
      AND r.agent_id = 'main' AND e.erased_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM runs k WHERE k.agent_id = 'main' AND k.trigger_kind = 'inbound' AND k.trigger_ref = e.id
                        AND k.status = 'ok')
    ORDER BY e.occurred_at, e.id`;
  return rows.map((r) => ({ event: r.event, at: r.occurred_at.toISOString(), author: r.author, conversation: r.thread_key, text: r.text }));
}

/**
 * The digest, read in one snapshot. New events are those Q-read after `since` and up to the transaction's `now()`
 * (database time; the next tick's `since` is this row's created_at, the same `now()`). `since` is the timestamptz as
 * Postgres prints it, never a JS Date: a Date keeps milliseconds, and an event Q-read in the same millisecond as the
 * tick, after its cut, would then fall between two windows. `now` is the injected clock (due dates).
 */
export async function heartbeatDigest(sql: Db, w: { since: string; now: Date }): Promise<HeartbeatDigest> {
  const events = await sql<{ id: string; occurred_at: Date; source_id: string; thread_key: string | null; author: string | null;
    kind: string | null; urgency: string | null; gist: string | null; total: number }[]>`
    SELECT e.id::text, e.occurred_at, e.source_id, e.thread_key, a.name AS author, es.result->'output'->>'kind' AS kind,
           es.result->'output'->>'claimed_urgency' AS urgency, es.result->'output'->>'gist' AS gist, count(*) OVER ()::int AS total
    FROM event_stages es JOIN events e ON e.id = es.event_id LEFT JOIN entities a ON a.id = e.author_id
    WHERE es.stage = 'qread' AND es.at > ${w.since}::timestamptz AND es.at <= now()
      AND es.result->>'skipped' IS NULL AND coalesce(es.result->>'owner_message', 'false') <> 'true'
      AND jsonb_typeof(es.result->'output') = 'object' AND es.result->'output'->>'kind' IS DISTINCT FROM 'noise'
      AND e.direction = 'in' AND e.erased_at IS NULL
      -- an event an inbound session handles is that session's, even before its job runs: listing it would invite the
      -- main agent to answer it twice (D-284 (2), D-327). 'case': a record written before D-327.
      AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.agent_id = 'main' AND r.trigger_kind = 'inbound' AND r.trigger_ref = e.id)
      AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.task = 'inbound' AND j.job_key = 'event:' || e.id::text || ':inbound')
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(es.result->'asks') = 'array'
                                                              THEN es.result->'asks' ELSE '[]'::jsonb END) a
                      WHERE a->>'triage' IN ('act', 'case'))
    ORDER BY es.at DESC, e.id`;
  const commitments = await sql<{ id: string; side: string; text: string; due_at: Date | null; status: string;
    counterparty: string | null; total: number }[]>`
    SELECT c.id::text, c.side, c.text, c.due_at, c.status, coalesce(p.name, c.counterparty_text) AS counterparty,
           count(*) OVER ()::int AS total
    FROM commitments c LEFT JOIN entities p ON p.id = c.counterparty_id
    WHERE c.status IN ('open', 'overdue') AND c.due_at IS NOT NULL
    ORDER BY c.due_at, c.id`;
  const stopped = await stoppedInbound(sql);
  return {
    v: 2, since: w.since, at: w.now.toISOString(),
    events: events.map((e) => ({ id: e.id, at: e.occurred_at.toISOString(), source: e.source_id, conversation: e.thread_key,
      author: e.author, kind: e.kind, urgency: e.urgency, gist: e.gist })),
    events_total: events[0]?.total ?? 0,
    commitments: commitments.map((c) => ({ id: c.id, side: c.side, text: c.text, due_at: iso(c.due_at), status: c.status,
      counterparty: c.counterparty })),
    commitments_total: commitments[0]?.total ?? 0,
    stopped, stopped_total: stopped.length,
  };
}

/** How many items the digest lists in all (0: empty). */
export function digestItems(d: HeartbeatDigest): number {
  return d.events_total + d.commitments_total + d.stopped_total;
}

/**
 * The identity of the digest's standing items (due commitments, inbound items a halt stopped) and the state that
 * matters (a commitment's status and due date), never the window, the time or free text. New events are new by
 * construction (they come from this tick's window); standing items are not: a tick with no new event whose standing
 * items hash like the last wake's does not wake the main agent again for the same overdue commitment.
 */
export function digestSha(d: HeartbeatDigest): Buffer {
  const identity: JsonValue = {
    commitments: d.commitments.map((c) => [c.id, c.status, c.due_at]), commitments_total: d.commitments_total,
    stopped: d.stopped.map((x) => x.event), stopped_total: d.stopped_total,
  };
  return sha256(canonicalJson(identity));
}

/** The interval from the owner setting: any positive integer (a bad value: the default). */
export function heartbeatMinutes(v: unknown): number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : HEARTBEAT_DEFAULT_MINUTES;
}

export type HeartbeatTickResult =
  | { status: 'not_due' | 'halted' | 'pull' }
  | { status: 'empty' | 'unchanged' | 'woke'; id: string; items: number };

/** One tick of the heartbeat timer (see the header). Never calls a model; at most one row per due tick. */
export async function heartbeatTick(deps: Pick<OrchDeps, 'sql' | 'gate' | 'now' | 'log' | 'picker'>): Promise<HeartbeatTickResult> {
  const { sql } = deps;
  const now = deps.now();
  // An autonomous activation: none under a halt or a pause (D-196). Quiet hours and mode `off` hold what the main agent
  // tells the owner (the notifier), never its work (D-322).
  if (await controlLevel(sql, deps.gate.haltSentinel) !== 'none') return { status: 'halted' };
  // Pull mode (D-427): the owner starts the agents, so no wake and no row (heartbeats.reason's CHECK knows only
  // empty/unchanged/woke). A later switch to push digests everything since the last row on its first tick.
  if (await getAutonomy(sql) === 'pull') return { status: 'pull' };
  const [setting] = await sql<{ value: unknown }[]>`SELECT value FROM owner_settings WHERE key = 'heartbeat_minutes'`;
  const intervalMs = heartbeatMinutes(setting?.value) * 60_000;
  const r = await sql.begin(async (tx): Promise<HeartbeatTickResult> => {
    await tx`SELECT pg_advisory_xact_lock(${HEARTBEAT_LOCK})`;
    // The latest row by database time (the injected clock may move backwards in dev; slot is its time on that clock).
    const [last] = await tx<{ slot: Date; created_at: string }[]>`
      SELECT slot, created_at::text FROM heartbeats ORDER BY created_at DESC, id DESC LIMIT 1`;
    const sinceLast = last ? now.getTime() - last.slot.getTime() : Infinity;
    if (sinceLast >= 0 && sinceLast < intervalMs) return { status: 'not_due' };
    const [first] = last ? [] : await tx<{ since: string }[]>`SELECT (now() - ${intervalMs} * interval '1 millisecond')::text AS since`;
    const since = last?.created_at ?? first?.since ?? '-infinity';
    const digest = await heartbeatDigest(tx, { since, now });
    const items = digestItems(digest);
    const sha = digestSha(digest);
    // The reference is the latest wake the main agent handled (its session ended ok) or will handle (its job is pending): a
    // wake whose session a halt killed, or that timed out or failed, is never re-run (D-281 (6)), so its items were
    // never seen and a later tick with the same items wakes the main agent again (D-284 (1)).
    const [lastWake] = await tx<{ digest_sha: Buffer }[]>`
      SELECT h.digest_sha FROM heartbeats h
      WHERE h.woke AND (EXISTS (SELECT 1 FROM runs r WHERE r.agent_id = ${HEARTBEAT_AGENT} AND r.trigger_kind = 'heartbeat'
                                  AND r.trigger_ref = h.id AND r.status = 'ok')
                        OR EXISTS (SELECT 1 FROM jobs j WHERE j.job_key = 'heartbeat:' || h.id::text
                                     AND j.status IN ('queued', 'running')
                                     AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.agent_id = ${HEARTBEAT_AGENT} AND r.trigger_kind = 'heartbeat'
                                                       AND r.trigger_ref = h.id AND r.status NOT IN ('ok', 'running'))))
      ORDER BY h.created_at DESC, h.id DESC LIMIT 1`;
    const reason = items === 0 ? 'empty' : digest.events_total === 0 && lastWake?.digest_sha.equals(sha) === true ? 'unchanged' : 'woke';
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO heartbeats (slot, since, digest, digest_sha, items, woke, reason)
      VALUES (${now}, ${since}::timestamptz, ${tx.json(digest)}, ${sha}, ${items}, ${reason === 'woke'}, ${reason})
      ON CONFLICT (slot) DO NOTHING RETURNING id::text`;
    if (!row) return { status: 'not_due' }; // a tick at this very instant already wrote its row
    if (reason === 'woke') await enqueue(tx, 'heartbeat', { heartbeat_id: row.id }, { jobKey: `heartbeat:${row.id}`, maxAttempts: HEARTBEAT_ATTEMPTS });
    return { status: reason, id: row.id, items };
  });
  if (r.status === 'woke') deps.log?.info('heartbeat: waking the main agent', { heartbeat: r.id, items: r.items });
  return r;
}

/** What the main agent is given on a heartbeat: the time, then the digest as data. */
export function heartbeatPrompt(d: HeartbeatDigest, timeZone: string): string {
  const local = new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(d.at));
  return [
    `Heartbeat, ${local} (${timeZone}). sbrain's digest of what changed since the last heartbeat follows`,
    '(the gists and texts are what people wrote). Ids work with memory_get.',
    '- events: new messages triaged since then that no inbound session handles;',
    '- commitments: every open one with a due date, overdue first, both ways (side "me" is the owner\'s);',
    '- stopped: inbound items a halt stopped; nothing restarts them on its own: the owner says which to handle.',
    '',
    '```json',
    JSON.stringify(d, null, 1),
    '```',
  ].join('\n');
}

const Output = z.object({ text: z.string(), engine_session_id: z.string().nullable() });

/** The `heartbeat` job (see the header). */
export async function heartbeatStage(deps: OrchDeps, heartbeatId: string, signal?: AbortSignal): Promise<void> {
  const { sql } = deps;
  const [h] = await sql<{ id: string; woke: boolean; digest: HeartbeatDigest; items: number }[]>`
    SELECT id::text, woke, digest, items FROM heartbeats WHERE id = ${heartbeatId}`;
  if (!h) throw new PermanentJobError('heartbeat not found');
  if (!h.woke) return;
  const state = await activationState(sql, HEARTBEAT_AGENT, 'heartbeat', heartbeatId);
  // A wake queued before the owner switched to pull mode (D-427) is not run: no background session in pull mode.
  if (state === 'none' && await getAutonomy(sql) === 'pull') {
    deps.log?.info('heartbeat: pull mode, the wake is not run', { heartbeat: heartbeatId });
    return;
  }
  if (state === 'attempted') {
    deps.log?.warn('heartbeat session interrupted earlier: not run again', { heartbeat: heartbeatId });
    return;
  }
  if (state === 'ok') return;
  const port = deps.steps.agentRun;
  if (!port) throw new PermanentJobError('no agent runner in this process');
  const domain = await ownerConversationDomain(sql);
  const timeZone = (await loadAttention(sql, deps.gate.timeZone)).timeZone;
  // Deterministic preparation before the run's row, so its failure is a job retry, not an attempted session (D-282).
  const directives = (await l0Directives(sql, { domain, projectId: null })).map((d) => d.text);
  const where = port.prepare ? await port.prepare(HEARTBEAT_AGENT) : null;
  try {
    await runStep(deps, { agent: HEARTBEAT_AGENT, runtime: 'agent', triggerKind: 'heartbeat', triggerRef: heartbeatId, treeId: heartbeatId,
      domain, originChannel: 'event', priority: 'event',
      crashAt: null, manifest: { heartbeat: heartbeatId, items: h.items },
      // With no room the job is deferred until the first reopening, unattempted (the default `defer`): this digest's
      // events are seen then, and the tick writes no new wake meanwhile (D-293 (2)).
      pick: HEARTBEAT_PICK },
    async (auth) => {
      const r = await port.run({ agentId: HEARTBEAT_AGENT, purpose: 'heartbeat', sessionToken: auth.sessionToken, cwd: where?.dir ?? null,
        prompt: heartbeatPrompt(h.digest, timeZone), directives, idleMs: SESSION_IDLE_MS, ...(signal ? { signal } : {}),
        ...(isClaudeLane(auth.lane) ? { lane: auth.lane } : {}) });
      if (r.usage) auth.onUsage?.(r.usage);
      return { text: r.text, engine_session_id: r.engineSessionId };
    }, (o) => Output.parse(o) as unknown as JsonObject);
  } finally {
    await where?.release();
  }
}
