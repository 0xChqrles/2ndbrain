// The job queue (docs/m0-runtime.md "Jobs", D-72; issue #8): allowlist, job_key collapse, retries with backoff,
// failure after max_attempts, lease expiry and re-claim with fencing, and the concurrency properties: no job ever
// runs twice at the same time, and every job runs to completion exactly once. Runs only with SBRAIN_TEST_DATABASE_URL.

import fc from 'fast-check';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { claimNext, completeJob, DeferJobError, drainJobs, enqueue, extendLease, failJob, PermanentJobError, runOneJob, startWorker,
  type Handlers } from '../src/orch/jobs.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!TEST_DB_URL)('jobs (live database)', () => {
  let db: FreshDb;
  beforeAll(async () => { db = await freshDb(); });
  afterAll(async () => { await db.drop(); });
  beforeEach(async () => { await db.sql`DELETE FROM jobs`; });

  const status = async (id: string) => {
    const [r] = await db.sql<{ status: string; attempts: number; last_error: string | null; run_at: Date; lease_until: Date | null }[]>`
      SELECT status, attempts, last_error, run_at, lease_until FROM jobs WHERE id = ${id}`;
    return r;
  };

  it('refuses a task that is not in the allowlist', async () => {
    await expect(enqueue(db.sql, 'rm.rf' as never, {})).rejects.toThrow(/unknown task/);
  });

  it('job_key collapses pending work only; a finished key can be enqueued again', async () => {
    const a = await enqueue(db.sql, 'route', { event_id: 'x' }, { jobKey: 'k1' });
    expect(a).not.toBeNull();
    expect(await enqueue(db.sql, 'route', { event_id: 'x' }, { jobKey: 'k1' })).toBeNull();
    const n = await drainJobs(db.sql, { handlers: { route: async () => {} } });
    expect(n).toBe(1);
    expect((await status(a!))?.status).toBe('done');
    expect(await enqueue(db.sql, 'route', { event_id: 'x' }, { jobKey: 'k1' })).not.toBeNull();
  });

  it('claims only tasks the worker has handlers for', async () => {
    const id = await enqueue(db.sql, 'heartbeat', {});
    expect(await runOneJob(db.sql, { handlers: { route: async () => {} } })).toBe('none');
    expect((await status(id!))?.status).toBe('queued');
  });

  it('the owner first: a due lead.turn or thread.close is claimed before older event-driven work (R9 owner pool)', async () => {
    for (let i = 0; i < 3; i++) await enqueue(db.sql, 'qread', { event_id: `00000000-0000-0000-0000-00000000000${i}` });
    await enqueue(db.sql, 'lead.turn', { n: 1 });
    const first = await claimNext(db.sql, ['qread', 'lead.turn']);
    expect(first?.task).toBe('lead.turn');
    expect((await claimNext(db.sql, ['qread', 'lead.turn']))?.task).toBe('qread');
    await db.sql`DELETE FROM jobs`;
  });

  it('retries a failing handler with backoff, then fails it after max_attempts', async () => {
    const id = await enqueue(db.sql, 'route', {}, { maxAttempts: 3 });
    let calls = 0;
    const handlers: Handlers = { route: async () => { calls++; throw new Error('boom'); } };
    expect(await runOneJob(db.sql, { handlers, backoffMs: () => 60_000 })).toBe('retry');
    let s = await status(id!);
    expect(s).toMatchObject({ status: 'queued', attempts: 1, last_error: 'Error: boom' });
    expect(s!.run_at.getTime()).toBeGreaterThan(Date.now() + 30_000);
    expect(await runOneJob(db.sql, { handlers })).toBe('none'); // backing off
    await db.sql`UPDATE jobs SET run_at = now() WHERE id = ${id!}`;
    expect(await runOneJob(db.sql, { handlers, backoffMs: () => 0 })).toBe('retry');
    expect(await runOneJob(db.sql, { handlers, backoffMs: () => 0 })).toBe('failed');
    s = await status(id!);
    expect(s).toMatchObject({ status: 'failed', attempts: 3, lease_until: null });
    expect(calls).toBe(3);
  });

  it('a deferral spends no attempt and keeps its reason; the log line comes only when the reason changes', async () => {
    const id = await enqueue(db.sql, 'route', {});
    const lines: string[] = [];
    const log = { debug() {}, info(m: string, f?: Record<string, unknown>) { lines.push(`${m}: ${String(f?.['reason'])}`); }, warn() {}, error() {} };
    let reason = 'no lane has room';
    const handlers: Handlers = { route: async () => { throw new DeferJobError(reason, 0); } };
    for (let i = 0; i < 3; i++) expect(await runOneJob(db.sql, { handlers, log })).toBe('retry');
    reason = 'halted';
    expect(await runOneJob(db.sql, { handlers, log })).toBe('retry');
    expect(lines).toEqual(['job deferred: no lane has room', 'job deferred: halted']);
    expect(await status(id!)).toMatchObject({ status: 'queued', attempts: 0, last_error: 'deferred: halted' });
  });

  it('a permanent error fails at once', async () => {
    const id = await enqueue(db.sql, 'route', {});
    expect(await runOneJob(db.sql, { handlers: { route: async () => { throw new PermanentJobError('bad payload'); } } })).toBe('failed');
    expect(await status(id!)).toMatchObject({ status: 'failed', attempts: 1 });
  });

  it('an expired lease is claimable again; the old attempt is fenced off', async () => {
    const id = await enqueue(db.sql, 'route', {});
    const first = await claimNext(db.sql, ['route'], 50);
    expect(first?.id).toBe(id);
    expect(await claimNext(db.sql, ['route'], 50)).toBeNull(); // leased
    await sleep(120);
    const second = await claimNext(db.sql, ['route'], 60_000);
    expect(second).toMatchObject({ id, attempts: 2 });
    // The first worker comes back: it can neither finish, retry nor extend the job.
    expect(await completeJob(db.sql, id!, 1)).toBe(false);
    expect(await failJob(db.sql, { id: id!, attempt: 1, maxAttempts: 5 }, 'late')).toBe('lost');
    expect(await extendLease(db.sql, id!, 1)).toBe(false);
    expect(await completeJob(db.sql, id!, 2)).toBe(true);
    expect((await status(id!))?.status).toBe('done');
  });

  it('a job whose last attempt lost its lease is failed, not re-run', async () => {
    const id = await enqueue(db.sql, 'route', {}, { maxAttempts: 1 });
    await claimNext(db.sql, ['route'], 30);
    await sleep(80);
    expect(await claimNext(db.sql, ['route'])).toBeNull();
    expect(await status(id!)).toMatchObject({ status: 'failed', last_error: 'lease_expired_on_last_attempt' });
  });

  it('the heartbeat keeps a slow handler leased; a lost lease aborts its signal', async () => {
    const id = await enqueue(db.sql, 'route', {});
    let sawAbort = false;
    const done = runOneJob(db.sql, { leaseMs: 150, heartbeatMs: 40, handlers: { route: async (j) => {
      await sleep(400); // longer than the lease: only the heartbeat keeps it
      sawAbort = j.signal.aborted;
    } } });
    await sleep(250);
    expect(await claimNext(db.sql, ['route'], 1000)).toBeNull(); // still leased by the slow handler
    expect(await done).toBe('done');
    expect(sawAbort).toBe(false);

    const id2 = await enqueue(db.sql, 'route', {});
    let aborted = false;
    const run = runOneJob(db.sql, { leaseMs: 60_000, heartbeatMs: 30, handlers: { route: async (j) => {
      await db.sql`UPDATE jobs SET attempts = attempts + 10 WHERE id = ${id2!}`; // someone else took it over
      await sleep(150);
      aborted = j.signal.aborted;
    } } });
    expect(await run).toBe('lost');
    expect(aborted).toBe(true);
    expect(id).not.toBe(id2);
  });

  it('property: concurrent workers never run a job twice at once, and each job completes exactly once', async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 1, max: 25 }), fc.integer({ min: 2, max: 6 }), fc.array(fc.integer({ min: 0, max: 15 }), { minLength: 25, maxLength: 25 }),
      async (jobs, workers, delays) => {
        await db.sql`DELETE FROM jobs`;
        const ids: string[] = [];
        for (let i = 0; i < jobs; i++) ids.push((await enqueue(db.sql, 'route', { i }))!);
        const running = new Set<string>();
        const completed = new Map<string, number>();
        let overlap = 0;
        const handlers: Handlers = { route: async (j) => {
          if (running.has(j.id)) overlap++;
          running.add(j.id);
          await sleep(delays[Number(j.payload['i']) % delays.length] ?? 0);
          running.delete(j.id);
          completed.set(j.id, (completed.get(j.id) ?? 0) + 1);
        } };
        await Promise.all(Array.from({ length: workers }, () => drainJobs(db.sql, { handlers })));
        expect(overlap).toBe(0);
        expect([...completed.keys()].sort()).toEqual([...ids].sort());
        expect([...completed.values()].every((n) => n === 1)).toBe(true);
        const [left] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM jobs WHERE status <> 'done'`;
        expect(left?.n).toBe(0);
      }), { numRuns: 8 });
  });

  it('property: with expiring leases and crashed workers, every job still completes and never runs concurrently', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 3, max: 12 }), fc.array(fc.boolean(), { minLength: 12, maxLength: 12 }),
      async (jobs, crashes) => {
        await db.sql`DELETE FROM jobs`;
        for (let i = 0; i < jobs; i++) await enqueue(db.sql, 'route', { i });
        // "Crashed" workers claim a job and vanish (no heartbeat, no completion): their lease must run out.
        for (let i = 0; i < jobs; i++) if (crashes[i]) await claimNext(db.sql, ['route'], 40);
        await sleep(80);
        const running = new Set<string>();
        let overlap = 0;
        const done = new Map<string, number>();
        const handlers: Handlers = { route: async (j) => {
          if (running.has(j.id)) overlap++;
          running.add(j.id);
          await sleep(5);
          running.delete(j.id);
          done.set(j.id, (done.get(j.id) ?? 0) + 1);
        } };
        await Promise.all([1, 2, 3].map(() => drainJobs(db.sql, { handlers })));
        expect(overlap).toBe(0);
        expect(done.size).toBe(jobs);
        expect([...done.values()].every((n) => n === 1)).toBe(true);
      }), { numRuns: 6 });
  });

  it('startWorker runs jobs in the background and stops cleanly', async () => {
    const seen: number[] = [];
    const w = startWorker(db.sql, { pollMs: 20, handlers: { route: async (j) => { seen.push(Number(j.payload['i'])); } } });
    for (let i = 0; i < 10; i++) await enqueue(db.sql, 'route', { i });
    for (let t = 0; t < 100 && seen.length < 10; t++) await sleep(20);
    await w.stop();
    expect(seen.sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
});
