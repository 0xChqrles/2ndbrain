// The `import` job (D-362): normalizes and routes the raw rows `sbrain import claude|chatgpt` stored for an export
// source, a batch at a time, inline (the same normalizeStage and routeStage every row goes through), instead of one
// `normalize` and one `route` job per message. The export's raw rows keep no job of their own (dropRowJobs, in the
// importer's transaction that stored them; the raw_inbound trigger of 0005 queues one per row): a
// hundred thousand messages queued at once would sit in front of every live source's jobs for an hour (one claim
// sorts the whole queue: 22 ms a claim with 100,000 queued jobs, measured on PostgreSQL 18, 2026-12-09). One job per source (`import:<source>`); after each batch it goes back to the queue
// (DeferJobError, no attempt spent) behind what was queued meanwhile, so live messages keep flowing.
//
// Idempotent and resumable: a row is done when its event has a `route` record; a crash in a batch is a re-run of the
// rows not done (normalize and route are idempotent on their records). A hard halt defers the job; a pause does not
// (it only stores and routes; the absorb pass it feeds runs under a pause too, D-350).

import type { Db } from '../core/db.js';
import { controlLevel } from '../gate/halt.js';
import { DeferJobError, enqueue, PermanentJobError } from './jobs.js';
import { normalizeStage, routeStage } from './stages.js';
import type { OrchDeps } from './support.js';

/** Rows per activation: a few seconds of work, then live jobs queued meanwhile go first. Not a cap: every row is read. */
export const IMPORT_BATCH = 200;
const WAIT_MS = 1_000;

export interface ImportJob { source: string }

const keyOf = (source: string): string => `import:${source}`;

/**
 * Enqueues the source's job (one pending per key). When it is already running (it may be past its last look), a second
 * job under `<key>:again` makes sure the new rows are read; it waits for the first.
 */
export async function enqueueImport(sql: Db, source: string): Promise<void> {
  const key = keyOf(source);
  if (await enqueue(sql, 'import', { source }, { jobKey: key }) !== null) return;
  const [running] = await sql`SELECT 1 FROM jobs WHERE job_key = ${key} AND status = 'running' LIMIT 1`;
  if (running) await enqueue(sql, 'import', { source }, { jobKey: `${key}:again` });
}

/**
 * Deletes the `normalize` jobs the raw_inbound trigger (0005) queued for these rows: the importer calls it in the
 * transaction that stored them, so they are never claimable and the source's `import` job normalizes them (D-362).
 */
export async function dropRowJobs(tx: Db, rawIds: readonly string[]): Promise<void> {
  if (rawIds.length === 0) return;
  await tx`DELETE FROM jobs WHERE task = 'normalize' AND status = 'queued'
           AND job_key = ANY(${rawIds.map((id) => `raw:${id}:normalize`)}::text[])`;
}

/** The source's raw rows not routed yet, oldest first, with their event when normalize already ran. */
async function pendingRows(sql: Db, source: string, limit: number): Promise<{ raw: string; event: string | null }[]> {
  return sql<{ raw: string; event: string | null }[]>`
    SELECT r.id::text AS raw, e.id::text AS event
    FROM raw_inbound r LEFT JOIN events e ON e.raw_id = r.id
    WHERE r.source_id = ${source}
      AND (e.id IS NULL OR NOT EXISTS (SELECT 1 FROM event_stages s WHERE s.event_id = e.id AND s.stage = 'route'))
    ORDER BY r.id
    LIMIT ${limit}`;
}

export type ImportOutcome = 'done' | 'revoked';

/** One activation of the `import` job (see the header). `jobId`: the running job's, so it can wait for another. */
export async function importStage(deps: OrchDeps, job: ImportJob, jobId: string | null, opts: { batch?: number } = {})
  : Promise<ImportOutcome> {
  const { sql } = deps;
  const [other] = await sql`
    SELECT 1 FROM jobs WHERE task = 'import' AND status = 'running' AND id::text <> ${jobId ?? ''}
      AND payload->>'source' = ${job.source} LIMIT 1`;
  if (other) throw new DeferJobError('import: another job of this source runs', WAIT_MS);
  const [src] = await sql<{ status: string }[]>`SELECT status FROM sources WHERE id = ${job.source}`;
  if (!src) throw new PermanentJobError(`import: unknown source ${job.source}`);
  if (src.status === 'revoked') return 'revoked'; // normalize drops a revoked source's rows (§7.2)
  const batch = opts.batch ?? IMPORT_BATCH;
  const rows = await pendingRows(sql, job.source, batch);
  let routed = 0;
  for (const [i, row] of rows.entries()) {
    if (i % 50 === 0 && await controlLevel(sql, deps.gate.haltSentinel) === 'hard') {
      throw new DeferJobError('import: halted', 5_000);
    }
    const event = row.event ?? await normalizeStage(deps, row.raw, { enqueueRoute: false });
    if (event === null) continue;
    await routeStage(deps, event);
    routed++;
  }
  if (rows.length > 0 && routed === 0) throw new PermanentJobError('import: a batch made no progress (rows that normalize to nothing)');
  deps.log?.info('import: batch routed', { source: job.source, rows: routed });
  if (rows.length === batch) throw new DeferJobError('import: the next batch', 0);
  return 'done';
}
