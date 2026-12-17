// `sbrain absorb …` (plan step 4b commit 21, answer A6; D-350): the live-instance migration of the queued Q-reads of
// history to the absorb pass, and the pass's progress. The runbook is in deploy/README.md.
//
//   sbrain absorb migrate [--dry-run] [--activated-at <iso>] [--source <id>]
//   sbrain absorb covered --sources <id,…> --by <commit> [--dry-run]   (D-429)
//   sbrain absorb sleep   (D-433)
//   sbrain absorb status

import { parseArgs } from 'node:util';
import type { Sql } from '../core/db.js';
import { localDate } from '../orch/day.js';
import { reviewStatus, scheduleRetrospective } from '../orch/retrospective.js';
import { absorbStatus, markCovered, migrateQueuedQreads } from '../orch/absorb.js';
import { sleepNow } from '../orch/curator.js';

export const ABSORB_USAGE = `usage: sbrain absorb migrate [--dry-run] [--activated-at <iso>] [--source <id>]
       sbrain absorb rebuild   (offline candidate and recall comparison)
       sbrain absorb review   (queued initial retrospective only, on Gemini Neon)
       sbrain absorb run   (Google plan only, while serve is stopped)
       sbrain absorb covered --sources <id,…> --by <commit> [--dry-run]
       sbrain absorb sleep
       sbrain absorb status
       sbrain absorb retrospective [--dry-run]
  retrospective: schedule initial cross-source review after historical extraction and monthly reviews thereafter.
  migrate: every queued Q-read of a message from before its source's activation goes to the absorb pass instead (one
  transaction; a second run changes nothing). The soft pause is set (or yours is kept) and ends by itself when the last
  absorb job ends; under the pause the pass runs, nothing is triaged or answered. Stop serve first.
  --dry-run: count, change nothing. --activated-at: set the activation of the real sources (or of --source) first.
  status: per source, the activation, the messages routed to the pass and read, the absorb jobs; the pause.
  covered: the history of these sources that the rebuild at <commit> already read into knowledge/ is recorded as read,
  per message (D-429): their absorb jobs then end with no session; no memory text changes. Stop serve first.
  sleep: the root's sleep now (D-433): queues the root curator job, or moves a postponed one to now; serve runs it.`;

const COMMIT_RE = /^[0-9a-f]{7,64}$/;
const time = async (sql: Sql): Promise<string> =>
  (await sql<{ zone: string }[]>`SELECT value #>> '{}' AS zone FROM owner_settings WHERE key='time_zone'`)[0]?.zone ?? 'UTC';
const serveRunning = async (sql: Sql): Promise<boolean> => (await import('../ops/status.js')).serveRunning(sql);

interface Io {
  out: (l: string) => void;
  err: (l: string) => void;
}

export async function runAbsorb(argv: readonly string[], sql: Sql, io: Io): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === 'retrospective' && (!rest.length || (rest.length === 1 && rest[0] === '--dry-run'))) {
    const r = await scheduleRetrospective(sql, localDate(new Date(), await time(sql)), rest.length === 1);
    io.out(`retrospective: ${r.status} · additional records ${r.revisit} across ${r.sources} sources`);
    return 0;
  }
  if (sub === 'status' && rest.length === 0) {
    const s = await absorbStatus(sql);
    for (const r of s.sources) {
      io.out(`${r.source}  ${r.connector}  activated ${r.activatedAt?.toISOString() ?? '-'}  absorbed ${r.absorbed}/${r.routed}`
        + `  jobs ${r.queued} queued, ${r.running} running, ${r.failed} failed`
        + (r.importPending === null ? '' : `  import: ${r.importPending} row${r.importPending === 1 ? '' : 's'} to route`));
    }
    const review = await reviewStatus(sql);
    if (review) io.out(`retrospective: ${review.kind} ${review.date} · ${review.status} · additional records ${review.read}/${review.total}`);
    if (s.sources.length === 0) io.out('no sources');
    io.out(`pause: ${s.pause}${s.endsWith === null ? '' : ` (ends with the absorb pass ${s.endsWith})`}`
      + (s.ends > 0 ? `; ${s.ends} end job${s.ends === 1 ? '' : 's'} pending` : ''));
    return 0;
  }
  if (sub === 'sleep' && rest.length === 0) {
    const r = await sleepNow(sql, new Date(), await time(sql));
    io.out(r.status === 'running' ? `sleep: ${r.key} is running`
      : `sleep: ${r.key} ${r.status === 'queued' ? 'queued' : 'is due now'}`
        + (await serveRunning(sql) ? '; serve runs it' : '; serve is not running: it runs when serve starts'));
    return 0;
  }
  if (sub === 'covered') return covered(rest, sql, io);
  if (sub !== 'migrate') {
    io.err(ABSORB_USAGE);
    return 64;
  }
  let v;
  try {
    v = parseArgs({ args: [...rest], strict: true, allowPositionals: false, options: {
      'dry-run': { type: 'boolean' }, 'activated-at': { type: 'string' }, source: { type: 'string' } } }).values;
  } catch (e) {
    io.err(`${(e as Error).message}\n${ABSORB_USAGE}`);
    return 64;
  }
  let activatedAt: Date | undefined;
  if (v['activated-at'] !== undefined) {
    activatedAt = new Date(v['activated-at']);
    if (Number.isNaN(activatedAt.getTime())) {
      io.err(`--activated-at: not a date: ${v['activated-at']}`);
      return 64;
    }
  }
  const r = await migrateQueuedQreads(sql, { dryRun: v['dry-run'] === true, ...(activatedAt ? { activatedAt } : {}),
    ...(v.source ? { source: v.source } : {}) });
  const w = (now: string, then: string): string => (r.dryRun ? then : now);
  if (r.activated.length > 0) io.out(`${w('set', 'would set')} the activation of ${r.activated.join(', ')} to ${activatedAt?.toISOString()}`);
  io.out(`${r.dryRun ? 'dry run: ' : ''}${r.jobs} queued Q-read${r.jobs === 1 ? '' : 's'} of history ${w('moved', 'would move')} to the absorb `
    + `pass, over ${r.conversations} conversation${r.conversations === 1 ? '' : 's'} (${r.enqueued} new absorb job${r.enqueued === 1 ? '' : 's'}); `
    + `${r.kept} Q-read${r.kept === 1 ? '' : 's'} of newer messages kept`);
  if (r.pause === 'set') io.out(`${w('paused', 'would pause')} until the pass ends (it then unpauses by itself)`);
  else if (r.pause === 'marked') io.out(`your pause ${w('ends', 'would end')} by itself when the pass ends`);
  else if (r.pause === 'halted') io.out('sbrain is halted: the pass runs after sbrain resume --confirm, without a pause');
  return 0;
}

/** `sbrain absorb covered` (D-429): see the usage. */
async function covered(rest: readonly string[], sql: Sql, io: Io): Promise<number> {
  let v;
  try {
    v = parseArgs({ args: [...rest], strict: true, allowPositionals: false, options: {
      sources: { type: 'string' }, by: { type: 'string' }, 'dry-run': { type: 'boolean' } } }).values;
  } catch (e) {
    io.err(`${(e as Error).message}\n${ABSORB_USAGE}`);
    return 64;
  }
  const sources = (v.sources ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '');
  if (sources.length === 0 || v.by === undefined || !COMMIT_RE.test(v.by)) {
    io.err(`covered: --sources <id,…> and --by <commit> (the rebuild's commit, hex) are required\n${ABSORB_USAGE}`);
    return 64;
  }
  // A running pass would read what this marks, or mark it under this run's feet: serve is stopped first.
  if (await serveRunning(sql)) {
    io.err('covered: sbrain serve is running; stop it first (systemctl stop sbrain)');
    return 75;
  }
  let r;
  try {
    r = await markCovered(sql, { sources, by: v.by, dryRun: v['dry-run'] === true });
  } catch (e) {
    io.err((e as Error).message);
    return 65;
  }
  for (const [source, n] of Object.entries(r.marked)) {
    io.out(`${r.dryRun ? 'dry run: ' : ''}${source}: ${n} message${n === 1 ? '' : 's'} of history `
      + `${r.dryRun ? 'would be recorded' : 'recorded'} as read by the rebuild at ${r.by}`);
  }
  return 0;
}
