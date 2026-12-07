// Shared plumbing for the pipeline stages: the dependencies orch runs with, owner settings, stage records,
// step runs (runs table) and thread excerpts. Deterministic code only; no model is called here.

import type { Db, Sql } from '../core/db.js';
import type { Now } from '../core/clock.js';
import { crashPoint, type CrashPoint } from '../core/crash.js';
import type { JsonObject, JsonValue } from '../core/hash.js';
import { CLAUDE_LANES, type Lane } from '../core/lanes.js';
import type { Logger } from '../core/log.js';
import { closeSession, isHalted, openSession, setSessionLane, type GateDeps } from '../gate/gateway.js';
import type { LanePicker, LanePickRequest } from '../llmproxy/picker.js';
import { CODEX_RETRY_MS, type Harness, type Pick as LanePick, type PickPriority } from '../llmproxy/pool.js';
import { StepError, type StepTarget } from '../runner/engine.js';
import type { LaneRef } from '../runner/models.js';
import { DEFAULT_DECISION_WINDOWS } from './deadline.js';
import { DeferJobError, enqueue, type TaskName } from './jobs.js';
import type { AgentRunPort, CodexSlotHandle, CosStep, LeadConsulter, Notifier, OwnerTurnPort, QReader, RecapStep, RunUsage, StepAuth,
  ThreadMessage, WriterStep } from './ports.js';

export interface OrchSteps {
  qreader: QReader;
  consulter: LeadConsulter;
  cos: CosStep;
  writer: WriterStep;
  notifier: Notifier;
  /** Captures at the end of an owner conversation (S-chat, M2); without it a closed thread gets no recap. */
  recap?: RecapStep;
  /** Owner turns of cockpit conversations (`lead.turn`, M3 #44); without it those jobs fail. */
  ownerTurn?: OwnerTurnPort;
  /** Background agent sessions: the CoS heartbeat, missions and their reports (plan A8, A9); without it those jobs fail. */
  agentRun?: AgentRunPort;
}

export interface OrchDeps {
  sql: Sql;
  /** The gate's deps; its `now` should be the same clock as `now` here. */
  gate: GateDeps;
  now: Now;
  steps: OrchSteps;
  /** When set, a proposal may carry `github.issue.create` on this repo (the gate's executor config must allow it). */
  github?: { repo: string } | null;
  /**
   * Conversation keys never triaged, on top of the owner setting `muted_conversations` (§7.6, plan T8): serve passes
   * the cockpit bot's private chat and the cockpit chat, which the owner's own Telegram account also reads, so sbrain
   * never triages its own notifications or the owner's agent conversations (D-262).
   */
  mutedConversations?: readonly string[];
  /** Events older than this when Q-read would run are stored and searchable, not triaged (backfills). Default 72 h. */
  triageMaxAgeMs?: number;
  /** How long a forced consult may take before the CoS proposes without it. Default 5 min. */
  consultTimeoutMs?: number;
  /**
   * Plan-window token budget per step session (D-104). `consult` is the case-tree budget of the CoS session a
   * consult is made from (D-140: 400k; the Lead gets at most half of what remains).
   */
  budgets?: Partial<Record<'qreader' | 'cos' | 'writer' | 'consult' | 'recap' | 'heartbeat' | 'mission' | 'review', number>>;
  /**
   * The engine pool's lane picker (llmproxy/picker.ts, D-293): runStep opens each session on the lane it picks, or
   * defers the job when the route's whole ladder is out of room. Absent (tests, the replay and crash harnesses): no
   * pick, every session runs on the default plan, as before the pool.
   */
  picker?: LanePicker | null;
  /**
   * Takes one of a codex account's session slots in this process now, or null when all are taken (serve:
   * harness/codex/driver.ts takeCodexSlot at SBRAIN_CODEX_MAX_SESSIONS). A mission pinned to codex takes it at its
   * pick, so a pick and another mission's open never race for the last slot (D-307). Absent: the driver takes it.
   */
  codexSlot?: ((account: string) => CodexSlotHandle | null) | null;
  log?: Logger;
}

/**
 * `heartbeat`: one CoS heartbeat session; `mission`: a mission's session, and the owning agent's review of its report
 * (plan A8, A9) [ASSUMPTION: 1M and 5M plan tokens, like an owner turn's 3M]; `review`: the cross-vendor review of a
 * mission's commits (D-309) [ASSUMPTION: 2M].
 */
export const DEFAULT_BUDGETS = { qreader: 20_000, cos: 120_000, writer: 40_000, consult: 400_000, recap: 120_000, heartbeat: 1_000_000,
  mission: 5_000_000, review: 2_000_000 } as const;
export const DEFAULT_TRIAGE_MAX_AGE_MS = 72 * 3_600_000;
export const DEFAULT_CONSULT_TIMEOUT_MS = 5 * 60_000;

// ─────────────────────────────── owner settings (read side) ───────────────────────────────

export interface OwnerSettings {
  timeZone: string;
  windows: readonly string[];
  /** Person entity ids. */
  interruptSenders: readonly string[];
}

export async function loadOwnerSettings(sql: Db, deps: Pick<OrchDeps, 'gate'>): Promise<OwnerSettings> {
  const rows = await sql<{ key: string; value: JsonValue }[]>`
    SELECT key, value FROM owner_settings WHERE key IN ('time_zone', 'decision_windows', 'interrupt_senders')`;
  const get = (k: string): JsonValue | undefined => rows.find((r) => r.key === k)?.value;
  const tz = get('time_zone');
  const windows = get('decision_windows');
  const senders = get('interrupt_senders');
  const handles = Array.isArray(senders) ? senders.filter((s): s is string => typeof s === 'string') : [];
  const ids = handles.length === 0 ? [] : (await sql<{ entity_id: string }[]>`
    SELECT entity_id FROM entity_aliases WHERE alias_kind = 'person' AND value = ANY(${handles}::text[])`).map((r) => r.entity_id);
  return {
    timeZone: typeof tz === 'string' && validTimeZone(tz) ? tz : deps.gate.timeZone,
    windows: Array.isArray(windows) && windows.every((w) => typeof w === 'string') ? (windows as string[]) : DEFAULT_DECISION_WINDOWS,
    interruptSenders: ids,
  };
}

function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// ─────────────────────────────── stage records (D-72) ───────────────────────────────

export async function getStage<T = JsonObject>(sql: Db, eventId: string, stage: string): Promise<T | null> {
  const [row] = await sql<{ result: T }[]>`SELECT result FROM event_stages WHERE event_id = ${eventId} AND stage = ${stage}`;
  return row?.result ?? null;
}

/** Writes a stage result once; a re-run keeps the first one. Returns the stored result. */
export async function recordStage<T extends JsonObject>(sql: Db, eventId: string, stage: string, result: T): Promise<T> {
  // clock_timestamp(), not now(): inside a transaction (normalize) now() is its start, before the event row's own time,
  // and `sbrain trace` orders rows by the database clock.
  await sql`
    INSERT INTO event_stages (event_id, stage, result, at) VALUES (${eventId}, ${stage}, ${sql.json(result)}, clock_timestamp())
    ON CONFLICT (event_id, stage) DO NOTHING`;
  return (await getStage<T>(sql, eventId, stage)) ?? result;
}

// ─────────────────────────────── case transitions ───────────────────────────────

export type CaseState = 'new' | 'investigating' | 'awaiting_consult' | 'drafting' | 'proposed' | 'approved' | 'executing'
  | 'done' | 'rejected' | 'expired' | 'superseded' | 'failed' | 'halted' | 'paused' | 'closed_silent';

/** The job a state change hands the case to, enqueued in the same transaction as the change. */
export interface NextJob {
  task: TaskName;
  payload: JsonObject;
  jobKey: string;
}

/**
 * Moves a case from one of `from` to `to` through the transition trigger (it checks the edge and writes
 * case_transitions with `sbrain.actor`). Guarded: returns false, changing nothing, when the case is not in `from` or
 * (if given) not at `revision`. `bumpRevision` starts a new revision (a recheck). `then` is the job the new state
 * needs, enqueued in the same transaction: a crash can't leave a case in a state whose job was never enqueued (#17).
 */
export async function transitionCase(sql: Sql, caseId: string, from: readonly CaseState[], to: CaseState, actor: string,
  opts: { revision?: number; bumpRevision?: boolean; consultStatus?: 'none' | 'pending' | 'answered' | 'timed_out';
    then?: NextJob | null; crashAt?: CrashPoint } = {})
  : Promise<boolean> {
  return sql.begin(async (tx) => {
    await tx`SELECT set_config('sbrain.actor', ${actor}, true)`; // SET LOCAL sbrain.actor
    const rows = await tx`
      UPDATE cases SET state = ${to},
        revision = revision + ${opts.bumpRevision === true ? 1 : 0},
        consult_status = coalesce(${opts.consultStatus ?? null}, consult_status)
      WHERE id = ${caseId} AND state = ANY(${[...from]}::text[])
        AND (${opts.revision ?? null}::int IS NULL OR revision = ${opts.revision ?? null}::int)
      RETURNING id`;
    if (rows.length !== 1) return false;
    if (opts.then) await enqueue(tx, opts.then.task, opts.then.payload, { jobKey: opts.then.jobKey });
    if (opts.crashAt) crashPoint(opts.crashAt); // inside the transaction: a crash here rolls the change back
    return true;
  });
}

// ─────────────────────────────── step runs (§13.1) ───────────────────────────────

export interface StepRunSpec {
  /** runs.agent_id: the agent whose activation this is. */
  agent: string;
  /** The agent the session is minted for (default: `agent`); a consult runs under the CoS session it is made for. */
  sessionAgent?: string;
  /** runs.runtime: a tool-less step, or an agent session (a consult's Lead, an owner turn; D-277). */
  runtime: 'step' | 'agent';
  /** With `triggerRef`, identifies the activation: at most one successful run per (agent, kind, ref). */
  triggerKind: string;
  triggerRef: string;
  treeId: string;
  caseId: string | null;
  domain: string;
  budgetTokens: number;
  manifest: JsonObject;
  /** The session's origin and shedding class (default `event`): an owner turn runs as `web`/`cli` with `owner`. */
  originChannel?: 'telegram' | 'cli' | 'web' | 'event' | 'consult';
  priority?: 'owner' | 'event';
  /** The session's TTL (default 1 h). */
  ttlSeconds?: number;
  /**
   * The crash point between the model's answer and the run's `ok` (default: the step's own, STEP_CRASH; none for an
   * agent run that names none). Every point listed in core/crash.ts must be reached by the crash flow.
   */
  crashAt?: CrashPoint | null;
  /** The lane pick (with `deps.picker`; D-293): the route whose ladder is walked, and how. Absent: no pick. */
  pick?: StepPick;
  /**
   * A lane the caller already picked and pinned (a mission's, in its queued → running update, D-305): no pick here;
   * the session and the run are opened on it (`sessions.lane`, `runs.engine`, `runs.model`). Wins over `pick`.
   */
  pinned?: { lane: Lane; target: StepTarget };
}

/** How runStep picks a run's lane (llmproxy/picker.ts LanePickRequest, plus what to do when nothing has room). */
export interface StepPick {
  /** The models.yaml route: its ladder (plan L6). */
  route: string;
  /** Default: the session's priority (`event` when unset). A mission's pre-flight pick is `mission` (L5). */
  priority?: PickPriority;
  only?: readonly LaneRef[];
  harness?: Harness;
  /** A conversation's pinned lane (threads.engine_lane, L9), kept while it has room. */
  prefer?: Lane | null;
  /**
   * When the whole ladder is out of room: `defer` (default) the job until the first lane reopens, without a run row (a
   * deferral is not an attempt); `throw` StepError `exhausted` for a caller that says so or has a fallback (an owner
   * turn tells the owner, the Writer's card carries the CoS's plain draft).
   */
  onExhausted?: 'defer' | 'throw';
  /**
   * A tool-less step whose lane failed to answer (`laneFailed`: the provider erred, timed out, or answered invalid
   * output twice) also runs again in this activation, on the next rung of another vendor (the lanes of the failed one's
   * vendor are excluded); with none left the failure itself is thrown. Default false: a step only falls over when its
   * lane refused (`shed`). Set by the Writer: Gemini → Opus on a plan → the CoS's plain draft (plan W1, L6).
   */
  fallOverOnFailure?: boolean;
}

/**
 * Whether a step's error is its lane failing to answer, which another vendor's model may not (plan W1): an upstream
 * error, a timeout, output still invalid after the engine's retry, or an engine error. Not a refusal (`shed`, its own
 * fallover), a stop (halt, kill, cassette miss), the draft check (`draft_rejected`: the content, not the lane), nor
 * the session's own budget (HTTP 402 `sbrain_budget_exceeded`: the same session on another lane is refused alike).
 */
export function laneFailed(err: unknown): err is StepError {
  if (!(err instanceof StepError)) return false;
  if (err.code === 'upstream') return err.status !== 402;
  return err.code === 'timeout' || err.code === 'invalid_output' || err.code === 'engine';
}

/** The lanes that run the same vendor's models as `lane` (a failure falls over to another vendor, plan W1). */
function vendorLanes(lane: Lane): readonly Lane[] {
  return (CLAUDE_LANES as readonly Lane[]).includes(lane) ? CLAUDE_LANES : [lane];
}

/** How long a job waits when no lane says when it reopens [ASSUMPTION: 15 min]; at least 30 s otherwise. */
export const EXHAUSTED_RETRY_MS = 15 * 60_000;

/** Why a ladder had no room, for a log line or a job's last error. */
export function noRoomText(agent: string, route: string, pick: Extract<LanePick, { kind: 'queue' }>): string {
  return `${agent}: no lane has room on route ${route} (${pick.reasons.join('; ').slice(0, 300)})`;
}

/** A job's deferral until the ladder's first reopening (at least 30 s; EXHAUSTED_RETRY_MS when no window says). */
export function deferUntilRoom(why: string, until: Date | null): DeferJobError {
  return new DeferJobError(why, until === null ? EXHAUSTED_RETRY_MS : Math.max(30_000, until.getTime() - Date.now()));
}

/** The error for a ladder with no room: a deferral of the job until `until`, or StepError `exhausted`. */
function noRoom(spec: StepRunSpec, pick: Extract<LanePick, { kind: 'queue' }>): Error {
  const why = noRoomText(spec.agent, spec.pick?.route ?? '?', pick);
  if (spec.pick?.onExhausted === 'throw') return new StepError('exhausted', why, null, pick.until);
  return deferUntilRoom(why, pick.until);
}

/**
 * The queue answer after a codex rung shed a step (a full account, or Codex's own usage or rate limit): the re-pick
 * excludes codex, so its `until` is the Claude plans' reopening alone, possibly days away, while codex's refusal is
 * often transient (a slot frees, a 5 h window resets). As a pick that passed over a busy or stale account (D-307), the
 * wait is capped at CODEX_RETRY_MS: the next pick sees the account's new reading (the turn's rate-limit update or the
 * poller's next read) and then queues on its real reopening, if it has one (plan L10: the first reopening of the
 * whole ladder).
 */
function codexShedQueue(q: Extract<LanePick, { kind: 'queue' }>): Extract<LanePick, { kind: 'queue' }> {
  const soon = Date.now() + CODEX_RETRY_MS;
  return { ...q, until: new Date(q.until === null ? soon : Math.min(q.until.getTime(), soon)),
    reasons: ['codex: refused this step (shed), asked again within CODEX_RETRY_MS', ...q.reasons] };
}

/** The model a pick runs on its lane (the ladder step's), as the engines take it. */
export function targetOf(pick: Extract<LanePick, { kind: 'lane' }>): StepTarget {
  return { ...pick.model, ...(pick.effort ? { effort: pick.effort } : {}), ...(pick.thinking ? { thinking: pick.thinking } : {}) };
}

/** runs.tokens: the usage the engine reported over the run's model calls (§13.1, plan L12). */
interface RunTokens {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  thinking: number;
}

/**
 * Runs a step at most once successfully: an earlier `ok` run's output is reused (a crash after the model answered
 * costs no second call). A run left `running` by a dead attempt is marked failed first (the job lease means no other
 * worker runs this activation now). The session lives for this activation only.
 */
export type StepDeps = Pick<OrchDeps, 'sql' | 'gate'> & { picker?: LanePicker | null | undefined; log?: Logger | undefined };

export async function runStep<T extends JsonValue>(deps: StepDeps,
  spec: StepRunSpec, fn: (auth: StepAuth) => Promise<unknown>, parse: (out: unknown) => T): Promise<T> {
  const { sql } = deps;
  const [done] = await sql<{ output: JsonValue }[]>`
    SELECT output FROM runs WHERE agent_id = ${spec.agent} AND trigger_kind = ${spec.triggerKind}
      AND trigger_ref = ${spec.triggerRef} AND status = 'ok'`;
  if (done) return parse(done.output);
  const dead = await sql<{ session_id: string | null }[]>`
    UPDATE runs SET status = 'failed', error = 'abandoned', ended_at = now()
    WHERE agent_id = ${spec.agent} AND trigger_kind = ${spec.triggerKind} AND trigger_ref = ${spec.triggerRef}
      AND status IN ('queued', 'running')
    RETURNING session_id`;
  for (const d of dead) if (d.session_id !== null) await closeSession(sql, d.session_id); // the dead attempt's session
  const [agent] = await sql<{ def_sha: string; status: string }[]>`SELECT def_sha, status FROM agents WHERE id = ${spec.agent}`;
  if (!agent) throw new Error(`unknown agent: ${spec.agent}`);
  // A paused agent (`sbrain agent pause`, D-195) is skipped, not failed: the job waits until it is resumed.
  const [holder] = spec.sessionAgent && spec.sessionAgent !== spec.agent
    ? await sql<{ status: string }[]>`SELECT status FROM agents WHERE id = ${spec.sessionAgent}` : [agent];
  if (agent.status !== 'active' || holder?.status !== 'active') throw new DeferJobError(`agent paused: ${spec.agent}`, 30_000);
  // The lane (D-293): read-only, before the session; a ladder with no room defers the job (or throws) with no session
  // and no run row, so it is not an attempt. The lane rides on the session's and the run's own inserts: no new write.
  // A pinned lane (a mission's, D-305) was picked by the caller before its own preparation: no second pick.
  const picker = spec.pick && !spec.pinned ? deps.picker ?? null : null;
  const request: LanePickRequest | null = picker && spec.pick ? { route: spec.pick.route,
    priority: spec.pick.priority ?? spec.priority ?? 'event', ...(spec.pick.only ? { only: spec.pick.only } : {}),
    ...(spec.pick.harness ? { harness: spec.pick.harness } : {}), prefer: spec.pick.prefer ?? null } : null;
  const first = picker && request ? await picker.pick(request) : null;
  if (first?.kind === 'queue') throw noRoom(spec, first);
  let lane: Lane | undefined = spec.pinned?.lane ?? first?.lane;
  let account: string | undefined = spec.pinned ? undefined : first?.account; // a codex step's account (plan W3)
  let target: StepTarget | undefined = spec.pinned?.target ?? (first ? targetOf(first) : undefined);
  const session = await openSession(sql, deps.gate, { agentId: spec.sessionAgent ?? spec.agent, domain: spec.domain,
    originChannel: spec.originChannel ?? 'event', caseId: spec.caseId, treeId: spec.treeId, ttlSeconds: spec.ttlSeconds ?? 3600,
    budgetTokens: spec.budgetTokens, ...(spec.priority ? { priority: spec.priority } : {}), lane: lane ?? null });
  const [run] = await sql<{ id: string }[]>`
    INSERT INTO runs (session_id, agent_id, runtime, trigger_kind, trigger_ref, tree_id, prompt_bundle_sha,
                      context_manifest, status, engine, model)
    VALUES (${session.id}, ${spec.agent}, ${spec.runtime}, ${spec.triggerKind}, ${spec.triggerRef}, ${spec.treeId},
            ${agent.def_sha}, ${sql.json(spec.manifest)}, 'running', ${lane ?? null}, ${target?.model ?? null})
    RETURNING id`;
  if (!run) throw new Error('run insert failed');
  let tokens: RunTokens | null = null;
  let model: string | null = null;
  const onUsage = (u: RunUsage): void => {
    const t = tokens ?? { input: 0, output: 0, cache_read: 0, cache_write: 0, thinking: 0 };
    tokens = { input: t.input + u.inputTokens, output: t.output + u.outputTokens, cache_read: t.cache_read + u.cacheReadTokens,
      cache_write: t.cache_write + u.cacheWriteTokens, thinking: t.thinking + (u.thinkingTokens ?? 0) };
    model = u.model ?? model;
  };
  const ended = (): { engine: string | null; model: string | null; tokens: JsonObject | null } => ({ engine: lane ?? null,
    model: model ?? target?.model ?? null, tokens: tokens as JsonObject | null });
  try {
    const tried: Lane[] = [];
    let raw: unknown;
    for (;;) {
      try {
        raw = await fn({ sessionId: session.id, sessionToken: session.token, runId: run.id, ...(lane ? { lane } : {}),
          ...(account !== undefined ? { account } : {}), ...(target ? { target } : {}), onUsage });
        break;
      } catch (err) {
        // A tool-less step the lane refused before it answered runs again on the next lane of its ladder, in this
        // activation (plan L10): it has no effect to repeat, and runStep keeps one `ok` output. An agent session
        // never does: it moves lanes at its next activation (D-281, D-282). A step whose pick says so also falls
        // over when its lane failed to answer, to another vendor's rung; with none left, the failure stands (plan W1).
        if (!(picker && request && lane !== undefined && spec.runtime === 'step')) throw err;
        const shed = err instanceof StepError && err.code === 'shed';
        if (!shed && !(spec.pick?.fallOverOnFailure === true && laneFailed(err))) throw err;
        tried.push(...(shed ? [lane] : vendorLanes(lane)));
        const next = await picker.pick({ ...request, exclude: tried, prefer: null });
        if (next.kind === 'queue') throw shed ? noRoom(spec, tried.includes('codex') ? codexShedQueue(next) : next) : err;
        deps.log?.info('step fell over to the next lane', { agent: spec.agent, from: lane, to: next.lane,
          reason: err instanceof StepError ? err.code : null });
        lane = next.lane;
        account = next.account;
        target = targetOf(next);
        await setSessionLane(sql, session.id, next.lane);
      }
    }
    const output = parse(raw);
    const point = spec.crashAt !== undefined ? spec.crashAt : spec.runtime === 'step' ? STEP_CRASH[spec.agent] : undefined;
    if (point) crashPoint(point); // restart: the run is abandoned and the step called again with the same input
    const e = ended();
    await sql`UPDATE runs SET status = 'ok', output = ${sql.json(output)}, ended_at = now(), engine = ${e.engine}, model = ${e.model},
                tokens = ${e.tokens === null ? null : sql.json(e.tokens)} WHERE id = ${run.id}`;
    return output;
  } catch (err) {
    // A run that ends while sbrain is halted is recorded `halted` (the halt killed it): an activation with direct
    // effects (an owner turn with full tools) is not run again after the resume (D-284 (3)).
    const halted = await isHalted(sql, deps.gate);
    const name = halted ? HALTED_RUN : err instanceof Error ? err.name : 'Error';
    const e = ended();
    await sql`UPDATE runs SET status = 'failed', error = ${name}, ended_at = now(), engine = ${e.engine}, model = ${e.model},
                tokens = ${e.tokens === null ? null : sql.json(e.tokens)} WHERE id = ${run.id}`;
    // A step a halt killed is not a failure of the job: it waits for the resume (D-198) without spending an attempt.
    if (halted) throw new DeferJobError('halted');
    throw err;
  } finally {
    await closeSession(sql, session.id);
  }
}

/** `runs.error` of a run that ended under a halt (runStep). */
export const HALTED_RUN = 'halted';

/** Whether an activation's run was stopped by a halt and never succeeded since. */
export async function haltedActivation(sql: Db, agent: string, triggerKind: string, triggerRef: string): Promise<boolean> {
  const rows = await sql<{ status: string; error: string | null }[]>`
    SELECT status, error FROM runs WHERE agent_id = ${agent} AND trigger_kind = ${triggerKind} AND trigger_ref = ${triggerRef}`;
  return !rows.some((r) => r.status === 'ok') && rows.some((r) => r.status === 'failed' && r.error === HALTED_RUN);
}

const STEP_CRASH: Readonly<Record<string, CrashPoint>> = {
  qreader: 'orch.step.qreader.after_model_call',
  cos: 'orch.step.cos.after_model_call', writer: 'orch.step.writer.after_model_call',
};

/**
 * Boot recovery (`sbrain serve` only, under its single-instance lock): a run still `running` at boot belongs to a
 * process that died. It is marked failed (`abandoned`), as runStep does on a re-run; the gate closes the sessions.
 */
export async function abandonOrphanedRuns(sql: Db): Promise<number> {
  const r = await sql`
    UPDATE runs SET status = 'failed', error = 'abandoned', ended_at = now() WHERE status IN ('queued', 'running')`;
  return r.count;
}

/**
 * Where an activation stands: `ok` (a run succeeded: its output is stored), `attempted` (a run started and never
 * succeeded: it failed, was killed by a halt, or its process died), or `none`. A background agent session (the
 * heartbeat, a mission, a mission's review) is never run a second time after `attempted`: its direct effects (shell,
 * git, the web) would repeat (D-281).
 */
export async function activationState(sql: Db, agent: string, triggerKind: string, triggerRef: string)
  : Promise<'ok' | 'attempted' | 'none'> {
  const rows = await sql<{ status: string }[]>`
    SELECT status FROM runs WHERE agent_id = ${agent} AND trigger_kind = ${triggerKind} AND trigger_ref = ${triggerRef}`;
  if (rows.some((r) => r.status === 'ok')) return 'ok';
  return rows.length > 0 ? 'attempted' : 'none';
}

/** The latest successful output of an activation, or null. */
export async function runOutput(sql: Db, agent: string, triggerKind: string, triggerRef: string): Promise<JsonValue | null> {
  const [row] = await sql<{ output: JsonValue }[]>`
    SELECT output FROM runs WHERE agent_id = ${agent} AND trigger_kind = ${triggerKind} AND trigger_ref = ${triggerRef}
      AND status = 'ok' ORDER BY started_at DESC LIMIT 1`;
  return row?.output ?? null;
}

// ─────────────────────────────── threads ───────────────────────────────

/** The thread's messages, oldest first: the last `limit` before `before` (inclusive) or all. */
export async function threadMessages(sql: Db, threadKey: string, opts: { before?: Date; excludeEvent?: string; limit?: number } = {})
  : Promise<ThreadMessage[]> {
  // The author's name comes from the route stage's author_id, else from the sender identity the normalize stage
  // recorded (its alias): a step that runs while a newer message's route job is still queued (a recheck) sees the
  // same thread either way, so its input, and its cassette key, don't depend on that race.
  const rows = await sql<{ id: string; name: string | null; direction: 'in' | 'out' | 'internal'; occurred_at: Date; text: string;
    edited: boolean }[]>`
    SELECT e.id, coalesce(a.name, an.name) AS name, e.direction, e.occurred_at, e.text,
           EXISTS (SELECT 1 FROM events o WHERE o.source_id = e.source_id AND o.object_key = e.object_key
                     AND o.object_version < e.object_version) AS edited
    FROM events e
      LEFT JOIN entities a ON a.id = e.author_id
      LEFT JOIN event_stages ns ON ns.event_id = e.id AND ns.stage = 'normalize' AND e.author_id IS NULL
      LEFT JOIN entity_aliases al ON al.alias_kind = ns.result->'author'->>'kind' AND al.value = ns.result->'author'->>'id'
      LEFT JOIN entities an ON an.id = al.entity_id
    WHERE e.thread_key = ${threadKey} AND e.text IS NOT NULL AND e.erased_at IS NULL
      AND (${opts.before ?? null}::timestamptz IS NULL OR e.occurred_at <= ${opts.before ?? null}::timestamptz)
      AND (${opts.excludeEvent ?? null}::uuid IS NULL OR e.id <> ${opts.excludeEvent ?? null}::uuid)
    ORDER BY e.occurred_at DESC, e.id DESC LIMIT ${opts.limit ?? 20}`;
  return rows.reverse().map((r) => ({ eventId: r.id, author: r.name, direction: r.direction,
    occurredAt: r.occurred_at.toISOString(), text: r.text, ...(r.edited ? { edited: true as const } : {}) }));
}

// ─────────────────────────────── quotes ───────────────────────────────

/** Normalization for the quote check: Unicode compatibility form, typographic quotes, whitespace and case. */
export function normalizeForQuote(s: string): string {
  return s.normalize('NFKC')
    .replace(/[‘’ʼ`]/g, "'")
    .replace(/[“”«»]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** A quote passes when, normalized, it is a non-empty substring of the normalized event text. */
export function quoteInText(quote: string, text: string): boolean {
  const q = normalizeForQuote(quote);
  return q.length > 0 && normalizeForQuote(text).includes(q);
}

/** A card line: one line, at most 200 characters. */
export function cardLine(s: string): string {
  const one = s.replace(/[\r\n]+/g, ' ').trim();
  return one.length <= 200 ? one : `${one.slice(0, 199)}…`;
}
