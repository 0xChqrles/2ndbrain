// Crash points (issue #17; ARCHITECTURE.md §13.2 "Crash points"): named places in the pipeline where a `kill -9` is
// most dangerous: between a model call and its record, between a state change and the next job, around the
// Telegram send, the outbox claim and the executor. They are no-ops unless the process was started
// with `SBRAIN_CRASH_AT=<name>[:<nth>]`; then the nth time the named point is reached (default the first) the
// process SIGKILLs itself there, with no cleanup, exactly as `kill -9` would. test/crash.test.ts runs `sbrain serve`
// as a child process for every point, lets it die, restarts it and asserts the exactly-once end state.
//
// Cost when disarmed: the environment is read once, when this module loads; each point is one null check.
// `SBRAIN_ENV=prod` never arms (a stray variable must not take production down). An unknown name fails at load, so a
// renamed point can't silently stop being tested. `SBRAIN_CRASH_TRACE=1` (never in prod either) makes every point
// write `sbrain: crash hit <name>` to stderr when reached: the harness counts hits with it (D-218).
//
// Adding a point: add its name to CRASH_POINTS (the harness runs every name in this list and fails when a point is
// never reached in the main flow), add its hit counts to HITS in test/crash.test.ts, call crashPoint('<name>') at the
// place, and say in the comment what the restart must find there.

import { writeSync } from 'node:fs';

export const CRASH_POINTS = [
  // orch: job queue
  'orch.job.after_claim',
  'orch.job.before_complete',
  // orch: pipeline stages (event_stages written, next job not yet enqueued)
  'orch.normalize.after_stage_write',
  'orch.route.after_stage_write',
  'orch.qread.after_stage_write',
  // orch: a model step answered, its `runs` row not yet `ok`
  'orch.step.qreader.after_model_call',
  'orch.step.writer.after_model_call',
  // orch: an inbound session answered, its `runs` row not yet `ok` (D-327)
  'orch.inbound.after_run',
  // orch: a turn's knowledge edits committed (D-342), the job not yet complete and the index not yet at HEAD
  'orch.commit.after_git_commit',
  // orch: a closed thread's note (D-343) written in place, not yet committed; committed, the thread not yet marked
  'orch.note.after_write',
  'orch.note.after_commit',
  // orch: an owner thread's part note stored and its engine session cleared (D-345), the turn not yet run
  'orch.rollover.after_part',
  // orch: the knowledge curator (D-346): its run ok and its branch committed, the merge not yet made; merged with the
  // watermark, the worktree not yet dropped
  'orch.curator.before_merge',
  'orch.curator.after_merge',
  // orch: the absorb pass (D-349): a slice's worktree merged with its watermark, its commitments and asks not yet stored
  'orch.absorb.after_merge',
  // orch: the notifier (M3): a notification row written, not yet delivered; a held or windowed row released, not yet sent
  'orch.notifier.after_write',
  'orch.notifier.release.after_decide',
  // gate
  'gate.propose.after_bind_claims',
  // gate: a Writer draft stored (message_draft, D-333), the tool's answer not yet returned
  'gate.draft.after_store',
  // gate: a draft's send queued (message_send, D-334), or in review mode its card made (D-353), the tool's answer not yet
  // returned
  'gate.send.after_propose',
  // gate: the owner tapped Send on a review card (D-353): nothing queued yet; the send queued, the tap not yet answered
  'gate.review.before_send',
  'gate.review.after_send',
  'gate.outbox.after_auto_checks',
  'gate.outbox.after_claim',
  'gate.outbox.after_execute',
  'gate.commitment.after_insert',
] as const;
export type CrashPoint = (typeof CRASH_POINTS)[number];

export interface CrashSpec {
  name: CrashPoint;
  /** The point fires on its nth hit (1-based). */
  nth: number;
}

/** Parses `<name>[:<nth>]`; null for an empty value. Throws for an unknown name or a bad count. */
export function parseCrashAt(value: string | undefined): CrashSpec | null {
  if (value === undefined || value.trim() === '') return null;
  const m = /^([a-z_.]+)(?::(\d{1,4}))?$/.exec(value.trim());
  const name = m?.[1] ?? '';
  if (!m || !(CRASH_POINTS as readonly string[]).includes(name)) throw new Error(`SBRAIN_CRASH_AT: unknown crash point ${JSON.stringify(value)}`);
  const nth = m[2] === undefined ? 1 : Number(m[2]);
  if (nth < 1) throw new Error('SBRAIN_CRASH_AT: nth must be ≥ 1');
  return { name: name as CrashPoint, nth };
}

const armed: (CrashSpec & { hits: number }) | null = (() => {
  if (process.env['SBRAIN_ENV'] === 'prod') return null;
  const spec = parseCrashAt(process.env['SBRAIN_CRASH_AT']);
  return spec === null ? null : { ...spec, hits: 0 };
})();

/** `SBRAIN_CRASH_TRACE=1`: every point writes `sbrain: crash hit <name>` to stderr when reached (the harness's counts). */
const tracing = process.env['SBRAIN_ENV'] !== 'prod' && process.env['SBRAIN_CRASH_TRACE'] === '1';

/** True when this process was started with a crash point armed. */
export function crashArmed(): boolean {
  return armed !== null;
}

/** A no-op unless armed for `name`; on its nth hit the process dies by SIGKILL, here. */
export function crashPoint(name: CrashPoint): void {
  if (tracing) writeSync(2, `sbrain: crash hit ${name}\n`);
  if (armed === null || armed.name !== name) return;
  armed.hits += 1;
  if (armed.hits < armed.nth) return;
  writeSync(2, `sbrain: crash point ${name}:${armed.nth}\n`); // synchronous: the harness reads which point fired
  process.kill(process.pid, 'SIGKILL');
}
