// The job queue (docs/m0-runtime.md "Jobs", D-72; migration 0005). Our own table instead of graphile-worker:
//
//   enqueue ─▶ queued ─claim (FOR UPDATE SKIP LOCKED, lease 60 s)─▶ running ─▶ done
//                 ▲                                                   │
//                 └──── retry with backoff (attempts < max) ◀── throw ┴─▶ failed (attempts = max, or permanent)
//
// • Only registered task names can be enqueued or claimed (TASKS is the allowlist; a worker claims only the tasks it
//   has handlers for).
// • job_key collapses pending work only (partial unique index on queued/running). It is not an idempotency key:
//   handlers are idempotent through domain state (event_stages, guarded case transitions, runs).
// • A running job's lease is extended by a heartbeat while its handler runs. A lease that runs out (the worker
//   died or hung) makes the job claimable again; `attempts` fences the old attempt, which can then no longer
//   finish, retry or extend it. A job whose last attempt's lease ran out is failed, not re-run.
// • Leases and run_at use the database clock, never the dev sim clock (see 0005_orch.sql).

import { crashPoint } from '../core/crash.js';
import type { Db, Sql } from '../core/db.js';
import type { JsonObject } from '../core/hash.js';
import type { Logger } from '../core/log.js';

/**
 * Every task orch runs (the allowlist). `lead.turn` is one turn of an owner conversation with any agent session (a
 * project Lead, the main agent, D-277, D-325); `telegram.reply` pushes a Telegram turn's stored reply to where the owner wrote, retried
 * on its own until it is delivered (D-280); `heartbeat` wakes the main agent on a non-empty heartbeat digest; `mission.run`
 * (queued by the `mission_start` tool) runs a mission on the missions' own worker, `mission.xreview` has the other vendor
 * review a mission that committed code (§10.7, D-309), and `mission.report` hands its report to the agent that owns it
 * (plan A8, A9; D-281). `inbound` is one main agent session on an inbound message the Q-reader marked for action
 * (orch/inbound.ts, D-327). `knowledge.commit` commits the knowledge files a turn edited (orch/knowledge.ts, D-342); `note`
 * writes and commits a closed thread's note (orch/notes.ts, D-343). `curator` is one night's knowledge curator run on one
 * root of knowledge/ (orch/curator.ts, D-346). `absorb` reads one conversation's history (messages from before its
 * source's activation, D-348) into knowledge/, one slice per activation, or a source's owner messages into STYLE.md
 * (orch/absorb.ts, D-349). `send.redraft` asks the Writer for a review card's next version: the owner's Redo, or a newer
 * inbound message on its thread (orch/review.ts, D-353). `import` normalizes and routes the rows `sbrain import
 * claude|chatgpt` stored for an export source, a batch per activation (orch/imports.ts, D-362).
 */
export const TASKS = ['normalize', 'route', 'qread', 'inbound', 'thread.close', 'lead.turn', 'telegram.reply', 'heartbeat', 'mission.run', 'mission.xreview', 'mission.report', 'knowledge.commit', 'note', 'curator', 'absorb', 'send.redraft', 'import'] as const;
export type TaskName = (typeof TASKS)[number];

/**
 * Work the owner is waiting on (a cockpit conversation's turn, the recap of a conversation they ended): claimed before
 * event-driven work that is due, so a flood of queued Q-reads never delays the owner (R9's owner pool, D-189).
 */
export const OWNER_TASKS: readonly TaskName[] = ['lead.turn', 'telegram.reply', 'thread.close'];

export function isTask(name: string): name is TaskName {
  return (TASKS as readonly string[]).includes(name);
}

export interface EnqueueOptions {
  jobKey?: string;
  /** Delay before the job may run (database clock). */
  delayMs?: number;
  maxAttempts?: number;
}

/** Enqueues a job; returns its id, or null when a pending job with the same key already exists. */
export async function enqueue(sql: Db, task: TaskName, payload: JsonObject, opts: EnqueueOptions = {}): Promise<string | null> {
  if (!isTask(task)) throw new Error(`unknown task: ${String(task)}`);
  const rows = await sql<{ id: string }[]>`
    INSERT INTO jobs (task, payload, job_key, run_at, max_attempts)
    VALUES (${task}, ${sql.json(payload)}, ${opts.jobKey ?? null},
            now() + ${Math.max(0, opts.delayMs ?? 0)} * interval '1 millisecond', ${opts.maxAttempts ?? 5})
    ON CONFLICT (job_key) WHERE status IN ('queued', 'running') DO NOTHING
    RETURNING id::text`;
  return rows[0]?.id ?? null;
}

/** A handler error that must not be retried (bad payload, a state that can never become valid). */
export class PermanentJobError extends Error {
  override name = 'PermanentJobError';
}

/**
 * The job can't run now for a reason outside it (a halt or pause, a paused agent; D-196): it goes back to the queue
 * after `delayMs` without spending an attempt.
 */
export class DeferJobError extends Error {
  override name = 'DeferJobError';
  readonly delayMs: number;
  constructor(message: string, delayMs = 5_000) {
    super(message);
    this.delayMs = delayMs;
  }
}

export interface JobContext {
  id: string;
  task: TaskName;
  payload: JsonObject;
  attempt: number;
  maxAttempts: number;
  /** Aborted when the lease is lost: another worker may now run this job, so stop starting side effects. */
  signal: AbortSignal;
}

export type JobHandler = (job: JobContext) => Promise<void>;
export type Handlers = Readonly<Partial<Record<TaskName, JobHandler>>>;

export interface WorkerOptions {
  /** Claim only this key for a targeted offline operation. */
  jobKey?: string;
  handlers: Handlers;
  leaseMs?: number;
  heartbeatMs?: number;
  /** Delay before retry `attempt` (1-based count of failed attempts so far). */
  backoffMs?: (attempt: number) => number;
  log?: Logger;
  /**
   * Narrows the tasks a claim may take right now (a halt or a pause claims no model task, D-196). Called before every
   * claim; default: every task with a handler.
   */
  taskFilter?: (tasks: readonly TaskName[]) => Promise<readonly TaskName[]>;
}

export const DEFAULT_LEASE_MS = 60_000;

export function defaultBackoff(attempt: number): number {
  return Math.min(1000 * 2 ** (attempt - 1), 5 * 60_000);
}

interface Claimed {
  id: string;
  task: TaskName;
  payload: JsonObject;
  attempts: number;
  max_attempts: number;
}

/** Claims the next runnable job among `tasks`, or null. Fails jobs whose last attempt's lease ran out. */
export async function claimNext(sql: Db, tasks: readonly string[], leaseMs = DEFAULT_LEASE_MS, jobKey?: string): Promise<Claimed | null> {
  await sql`
    UPDATE jobs SET status = 'failed', lease_until = NULL, updated_at = now(),
                    last_error = 'lease_expired_on_last_attempt'
    WHERE status = 'running' AND lease_until < now() AND attempts >= max_attempts
      AND (${jobKey ?? null}::text IS NULL OR job_key = ${jobKey ?? null})`;
  const [row] = await sql<Claimed[]>`
    WITH next AS (
      SELECT id FROM jobs
      WHERE task = ANY(${[...tasks]}::text[])
        AND (${jobKey ?? null}::text IS NULL OR job_key = ${jobKey ?? null})
        AND ((status = 'queued' AND run_at <= now()) OR (status = 'running' AND lease_until < now()))
      ORDER BY (task = ANY(${[...OWNER_TASKS]}::text[])) DESC, run_at, id
      LIMIT 1
      FOR UPDATE SKIP LOCKED)
    UPDATE jobs j SET status = 'running', attempts = j.attempts + 1, updated_at = now(),
                      lease_until = now() + ${leaseMs} * interval '1 millisecond'
    FROM next WHERE j.id = next.id
    RETURNING j.id::text AS id, j.task, j.payload, j.attempts, j.max_attempts`;
  return row ?? null;
}

/** Marks the claimed attempt done; false when the lease was lost (another attempt owns the job now). */
export async function completeJob(sql: Db, id: string, attempt: number): Promise<boolean> {
  const r = await sql`
    UPDATE jobs SET status = 'done', lease_until = NULL, updated_at = now()
    WHERE id = ${id} AND status = 'running' AND attempts = ${attempt}`;
  return r.count === 1;
}

/** Records a failed attempt: back to queued after a backoff, or failed for good. */
export async function failJob(sql: Db, job: { id: string; attempt: number; maxAttempts: number }, error: string,
  opts: { permanent?: boolean; backoffMs?: number } = {}): Promise<'retry' | 'failed' | 'lost'> {
  const final = opts.permanent === true || job.attempt >= job.maxAttempts;
  const r = await sql`
    UPDATE jobs SET status = ${final ? 'failed' : 'queued'}, lease_until = NULL, updated_at = now(),
                    last_error = ${error.slice(0, 500)},
                    run_at = CASE WHEN ${final} THEN run_at ELSE now() + ${opts.backoffMs ?? 0} * interval '1 millisecond' END
    WHERE id = ${job.id} AND status = 'running' AND attempts = ${job.attempt}`;
  if (r.count === 0) return 'lost';
  return final ? 'failed' : 'retry';
}

/** Extends the lease of the claimed attempt; false when it was lost. */
export async function extendLease(sql: Db, id: string, attempt: number, leaseMs = DEFAULT_LEASE_MS): Promise<boolean> {
  const r = await sql`
    UPDATE jobs SET lease_until = now() + ${leaseMs} * interval '1 millisecond', updated_at = now()
    WHERE id = ${id} AND status = 'running' AND attempts = ${attempt}`;
  return r.count === 1;
}

/**
 * Boot recovery (`sbrain serve` only, while it holds the single-instance lock, D-113): a `running` job at boot
 * belongs to a process that died, so it is queued again at once instead of waiting out its lease (60 s); one whose
 * last attempt died is failed, as an expired lease would be. Returns how many jobs were requeued.
 */
export async function requeueOrphanedJobs(sql: Db): Promise<number> {
  await sql`
    UPDATE jobs SET status = 'failed', lease_until = NULL, updated_at = now(), last_error = 'worker_died_on_last_attempt'
    WHERE status = 'running' AND attempts >= max_attempts`;
  const r = await sql`
    UPDATE jobs SET status = 'queued', lease_until = NULL, run_at = now(), updated_at = now(), last_error = 'worker_died'
    WHERE status = 'running'`;
  return r.count;
}

export type RunOutcome = 'none' | 'done' | 'retry' | 'failed' | 'lost';

type ClaimedJob = NonNullable<Awaited<ReturnType<typeof claimNext>>>;

/** Claims the next runnable job of the worker's tasks, or null. */
async function claimOne(sql: Sql, opts: WorkerOptions): Promise<ClaimedJob | null> {
  const all = Object.keys(opts.handlers).filter(isTask);
  const tasks = opts.taskFilter ? await opts.taskFilter(all) : all;
  if (tasks.length === 0) return null;
  return (await claimNext(sql, tasks, opts.leaseMs ?? DEFAULT_LEASE_MS, opts.jobKey)) ?? null;
}

/** Claims and runs one job. Never throws for a handler error (it is recorded on the job). */
export async function runOneJob(sql: Sql, opts: WorkerOptions): Promise<RunOutcome> {
  const job = await claimOne(sql, opts);
  return job === null ? 'none' : runClaimed(sql, opts, job);
}

/** Runs a claimed job: its handler under a renewed lease, then done, retry, failed or lost. */
async function runClaimed(sql: Sql, opts: WorkerOptions, job: ClaimedJob): Promise<RunOutcome> {
  const leaseMs = opts.leaseMs ?? DEFAULT_LEASE_MS;
  const handler = opts.handlers[job.task];
  const ref = { id: job.id, attempt: job.attempts, maxAttempts: job.max_attempts };
  if (!handler) return failJob(sql, ref, 'no_handler', { permanent: true });

  crashPoint('orch.job.after_claim'); // restart: the job is still `running`; boot recovery requeues it
  const abort = new AbortController();
  const beat = setInterval(() => {
    extendLease(sql, job.id, job.attempts, leaseMs)
      .then((ok) => { if (!ok) abort.abort(new Error('lease lost')); })
      .catch(() => {}); // a DB blip: the next beat retries; the lease outlives two missed beats
  }, opts.heartbeatMs ?? Math.max(10, Math.floor(leaseMs / 3)));
  try {
    await handler({ id: job.id, task: job.task, payload: job.payload, attempt: job.attempts, maxAttempts: job.max_attempts,
      signal: abort.signal });
  } catch (err) {
    clearInterval(beat);
    const e = err instanceof Error ? err : new Error(String(err));
    if (e instanceof DeferJobError) {
      const reason = `deferred: ${e.message}`.slice(0, 500);
      // `old` is the row before this update: its last_error says whether the job was already deferred for this reason.
      const r = await sql<{ prev: string | null }[]>`
        UPDATE jobs j SET status = 'queued', attempts = j.attempts - 1, lease_until = NULL, updated_at = now(),
                          last_error = ${reason}, run_at = now() + ${e.delayMs} * interval '1 millisecond'
        FROM jobs old
        WHERE j.id = ${job.id} AND old.id = j.id AND j.status = 'running' AND j.attempts = ${job.attempts}
        RETURNING old.last_error AS prev`;
      // Logged only when the reason changes: a job waiting on a full lane is deferred every few seconds, and one line
      // each time was 80k lines in two days. The row keeps the current reason either way.
      if (r[0] !== undefined && r[0].prev !== reason) opts.log?.info('job deferred', { job: job.id, task: job.task, reason: e.message });
      return r.length === 1 ? 'retry' : 'lost';
    }
    const permanent = e instanceof PermanentJobError;
    const outcome = await failJob(sql, ref, `${e.name}: ${e.message}`,
      { permanent, backoffMs: (opts.backoffMs ?? defaultBackoff)(job.attempts) });
    opts.log?.warn('job failed', { job: job.id, task: job.task, attempt: job.attempts, outcome, error: e.name });
    return outcome;
  }
  clearInterval(beat);
  crashPoint('orch.job.before_complete'); // restart: the handler runs again and must find its work done
  const done = await completeJob(sql, job.id, job.attempts);
  if (!done) opts.log?.warn('job lease lost before completion', { job: job.id, task: job.task, attempt: job.attempts });
  return done ? 'done' : 'lost';
}

/** Runs jobs until none is runnable (tests, `sbrain sim`). Returns how many ran. */
export async function drainJobs(sql: Sql, opts: WorkerOptions, max = 10_000): Promise<number> {
  let n = 0;
  while (n < max) {
    const outcome = await runOneJob(sql, opts);
    if (outcome === 'none') break;
    n++;
  }
  return n;
}

export interface Stoppable {
  stop(): Promise<void>;
}

/**
 * Claims jobs as they become runnable and runs each one at once, without waiting for the others: no concurrency cap
 * (D-317), every claimed job runs in parallel. Sleeps `pollMs` when nothing is claimable. Claiming is the same
 * leased, fenced claim (FOR UPDATE SKIP LOCKED), so running more at once never runs a job twice.
 */
export function startWorker(sql: Sql, opts: WorkerOptions & { pollMs?: number }): Stoppable {
  let stopping = false;
  let wake: (() => void) | null = null;
  const running = new Set<Promise<void>>();
  const loop = async (): Promise<void> => {
    while (!stopping) {
      let job: ClaimedJob | null = null;
      try {
        job = await claimOne(sql, opts);
      } catch (err) {
        opts.log?.error('job loop error', { error: err instanceof Error ? err.name : 'unknown' });
      }
      if (job !== null) {
        const p: Promise<void> = runClaimed(sql, opts, job)
          .then(() => undefined, (err: unknown) => opts.log?.error('job loop error', { error: err instanceof Error ? err.name : 'unknown' }))
          .finally(() => { running.delete(p); });
        running.add(p);
        continue;
      }
      if (stopping) break;
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => { wake = null; resolve(); }, opts.pollMs ?? 250);
        wake = () => { clearTimeout(t); wake = null; resolve(); };
      });
    }
  };
  const main = loop();
  return {
    async stop() {
      stopping = true;
      wake?.();
      await main;
      await Promise.all([...running]);
    },
  };
}
