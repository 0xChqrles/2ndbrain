// `sbrain absorb …` (plan step 4b commit 21, answer A6; D-350): the live-instance migration of the queued Q-reads of
// history to the absorb pass, and the pass's progress. The runbook is in deploy/README.md.
//
//   sbrain absorb migrate [--dry-run] [--activated-at <iso>] [--source <id>]
//   sbrain absorb status

import { parseArgs } from 'node:util';
import type { Sql } from '../core/db.js';
import { localDate } from '../orch/day.js';
import { reviewStatus, scheduleRetrospective } from '../orch/retrospective.js';
import { absorbStatus, migrateQueuedQreads } from '../orch/absorb.js';

export const ABSORB_USAGE = `usage: sbrain absorb migrate [--dry-run] [--activated-at <iso>] [--source <id>]
       sbrain absorb rebuild   (offline candidate and recall comparison)
       sbrain absorb review   (queued initial retrospective only, on Gemini Neon)
       sbrain absorb run   (Google plan only, while serve is stopped)
       sbrain absorb status
       sbrain absorb retrospective [--dry-run]
  retrospective: schedule initial cross-source review after historical extraction and monthly reviews thereafter.
  migrate: every queued Q-read of a message from before its source's activation goes to the absorb pass instead (one
  transaction; a second run changes nothing). The soft pause is set (or yours is kept) and ends by itself when the last
  absorb job ends; under the pause the pass runs, nothing is triaged or answered. Stop serve first.
  --dry-run: count, change nothing. --activated-at: set the activation of the real sources (or of --source) first.
  status: per source, the activation, the messages routed to the pass and read, the absorb jobs; the pause.`;

interface Io {
  out: (l: string) => void;
  err: (l: string) => void;
}

export async function runAbsorb(argv: readonly string[], sql: Sql, io: Io): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === 'retrospective' && (!rest.length || (rest.length === 1 && rest[0] === '--dry-run'))) {
    const [tz] = await sql<{ zone: string }[]>`SELECT value #>> '{}' AS zone FROM owner_settings WHERE key='time_zone'`;
    const r = await scheduleRetrospective(sql, localDate(new Date(), tz?.zone ?? 'UTC'), rest.length === 1);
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
