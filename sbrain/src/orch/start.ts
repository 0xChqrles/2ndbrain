// Orch as a module of `sbrain serve` (docs/m0-runtime.md): the job worker running the pipeline handlers, a second
// worker for missions (at most `missionConcurrency` at once, §10.6, so a long mission never holds a pipeline slot), a
// third for the other background sessions (heartbeat wakes, mission reviews: up to 10 min each, D-282), a fourth for
// the owner's turns and the Lead consults (minutes each, D-284), plus
// the timers: the gate's outbox every second, the expiry and reconciliation sweeps every minute, and, when the
// entrypoint turns it on, the CoS heartbeat (plan A8, D-281). Each pass ends with syncCases, so a case follows its card
// (approved, executed, invalidated, expired) within a tick.

import { z } from 'zod';
import { closeAndNotify } from './threads.js';
import { closeIdleTopicThreads, leadTurnStage, TelegramTarget, telegramReplyStage } from './ownerturn.js';
import type { OffsetClock } from '../core/clock.js';
import { expireConsults } from '../gate/consult.js';
import { expireApprovals, expirePending, reconcileStuck, runOutbox } from '../gate/gateway.js';
import { caseOpenStage, consultStage, cosCaseStage, draftStage, lateConsultTick, notifyStage, proposeStage, syncCases } from './cases.js';
import { PermanentJobError, startWorker, type Handlers, type JobContext, type Stoppable, type TaskName } from './jobs.js';
import { briefDeps, briefTick } from './brief.js';
import { claimableTasks, syncControl } from './control.js';
import { deliverDue, notifierDeps } from './notifier.js';
import { outcomeTick } from './outcomes.js';
import { cosHeartbeatStage, heartbeatTick } from './heartbeat.js';
import { missionReportStage, missionRunStage, missionSweep, missionXreviewStage } from './missions.js';
import { normalizeStage, qreadStage, routeStage } from './stages.js';
import type { OrchDeps } from './support.js';

const Uuid = z.uuid();
const Rev = z.number().int().nonnegative();

function payload<T>(schema: z.ZodType<T>, job: JobContext): T {
  const r = schema.safeParse(job.payload);
  if (!r.success) throw new PermanentJobError(`bad payload for ${job.task}`);
  return r.data;
}

/** The handler for every task in the allowlist (jobs.TASKS). */
export function pipelineHandlers(deps: OrchDeps): Handlers {
  const caseRev = z.object({ case_id: Uuid, revision: Rev });
  return {
    normalize: async (j) => { await normalizeStage(deps, payload(z.object({ raw_id: Uuid }), j).raw_id); },
    route: async (j) => { await routeStage(deps, payload(z.object({ event_id: Uuid }), j).event_id); },
    qread: async (j) => { await qreadStage(deps, payload(z.object({ event_id: Uuid }), j).event_id); },
    'case.open': async (j) => {
      const p = payload(z.object({ event_id: Uuid, ask: z.number().int().min(0).max(9) }), j);
      await caseOpenStage(deps, p.event_id, p.ask);
    },
    consult: async (j) => {
      const p = payload(caseRev, j);
      await consultStage(deps, p.case_id, p.revision, j.signal);
    },
    'cos.case': async (j) => {
      const p = payload(caseRev, j);
      await cosCaseStage(deps, p.case_id, p.revision);
    },
    draft: async (j) => {
      const p = payload(caseRev, j);
      await draftStage(deps, p.case_id, p.revision);
    },
    propose: async (j) => {
      const p = payload(caseRev.extend({ writer_fallback: z.boolean() }), j);
      await proposeStage(deps, p.case_id, p.revision, p.writer_fallback);
    },
    notify: async (j) => { await notifyStage(deps, payload(z.object({ proposal_id: Uuid }), j).proposal_id); },
    // An owner conversation with a Lead ended (sbrain chat, attach, a Remote Control session): captures → recap cards.
    'thread.close': async (j) => { await closeAndNotify(deps, payload(z.object({ thread_id: Uuid }), j).thread_id); },
    // The owner's message in a cockpit conversation (web, M3 #44) or a Telegram topic (`telegram`: where to answer, D-279).
    'lead.turn': async (j) => {
      const p = payload(z.object({ thread_id: Uuid, message_id: Uuid, telegram: TelegramTarget.optional() }), j);
      await leadTurnStage({ sql: deps.sql, gate: deps.gate, ownerTurn: deps.steps.ownerTurn, log: deps.log, picker: deps.picker }, p.thread_id, p.message_id,
        p.telegram ?? null);
    },
    // A Telegram turn's stored reply, pushed where the owner wrote until Telegram takes it (D-280).
    'telegram.reply': async (j) => {
      const p = payload(z.object({ thread_id: Uuid, message_id: Uuid, telegram: TelegramTarget }), j);
      await telegramReplyStage({ sql: deps.sql, gate: deps.gate, ownerTurn: deps.steps.ownerTurn, log: deps.log }, p.thread_id,
        p.message_id, p.telegram);
    },
    // A heartbeat whose digest had something new: one CoS session (plan A8, D-281).
    // Background sessions get the job's lease-lost signal: it kills a session another attempt may now own (D-282).
    'cos.heartbeat': async (j) => { await cosHeartbeatStage(deps, payload(z.object({ heartbeat_id: Uuid }), j).heartbeat_id, j.signal); },
    // A mission's session in its workspace, then its report to the agent that owns it (plan A9, D-281).
    'mission.run': async (j) => { await missionRunStage(deps, payload(z.object({ mission_id: Uuid }), j).mission_id, j.signal); },
    // A mission that committed code is first reviewed by the other vendor (§10.7, D-309), then reported.
    'mission.xreview': async (j) => { await missionXreviewStage(deps, payload(z.object({ mission_id: Uuid }), j).mission_id, j.signal); },
    'mission.report': async (j) => { await missionReportStage(deps, payload(z.object({ mission_id: Uuid }), j).mission_id, j.signal); },
  };
}

/** Tasks the missions' worker runs, and only it. */
export const MISSION_TASKS: readonly TaskName[] = ['mission.run'];
/** Missions at once (§10.6) [ASSUMPTION: 2, the spec's default]. */
export const DEFAULT_MISSION_CONCURRENCY = 2;
/**
 * Background agent sessions of up to 10 minutes (a heartbeat wake, a mission's review), or 20 for the cross-vendor
 * review (D-309): a worker of their own, so the pipeline's slots only run short jobs and the owner's replies are never
 * held behind them (D-282).
 */
export const BACKGROUND_TASKS: readonly TaskName[] = ['cos.heartbeat', 'mission.xreview', 'mission.report'];
/** Background sessions at once [ASSUMPTION: 2: a heartbeat and a review side by side]. */
export const DEFAULT_BACKGROUND_CONCURRENCY = 2;
/**
 * Owner turns (up to 5 min per Claude Code call, twice with a mode-card redo) and Lead consults (they wait for the
 * Lead's answer, up to its deadline): a worker of their own, so two of them never hold both pipeline slots while
 * Q-reads, cards and the owner's Telegram replies wait (D-284 (13)).
 */
export const SESSION_TASKS: readonly TaskName[] = ['lead.turn', 'consult'];
/** Owner turns and consults at once [ASSUMPTION: 3: the CoS, a Lead and a consult side by side]. */
export const DEFAULT_SESSION_CONCURRENCY = 3;

/** One outbox pass, then the cases follow their cards, then the notifications whose time came are delivered. */
export async function outboxTick(deps: OrchDeps): Promise<void> {
  await runOutbox(deps.sql, deps.gate);
  await lateConsultTick(deps);
  await syncCases(deps);
  await syncControl(deps); // a halt parks cases before their card; a resume pauses them for the owner (D-198)
  await outcomeTick(deps); // what auto actions did (D-258), and caseless asks' cards
  await deliverDue(notifierDeps(deps));
}

/**
 * The minute sweep: pending, approval and consult expiry, reconciliation of stuck executions, then the cases, then idle
 * Telegram conversations, then missions whose job ended without ending them.
 */
export async function sweepTick(deps: OrchDeps): Promise<void> {
  await expirePending(deps.sql, deps.gate);
  await expireApprovals(deps.sql, deps.gate);
  await expireConsults(deps.sql, deps.gate);
  await reconcileStuck(deps.sql, deps.gate);
  await syncCases(deps);
  await syncControl(deps);
  await closeIdleTopicThreads(deps.sql, deps.now()); // Telegram conversations idle 45 min: closed, recap (§5.5)
  await missionSweep(deps); // missions whose job ended without ending them: failed and reported, or unreviewed (D-282)
}

export interface StartOrchOptions extends OrchDeps {
  /** Run only these tasks (default: all). `sbrain orch` alone runs the model-free ones until `serve` wires the steps. */
  tasks?: readonly TaskName[];
  concurrency?: number;
  pollMs?: number;
  outboxMs?: number;
  sweepMs?: number;
  /** Dev only: a clock whose offset follows the `sim_clock` row (`sbrain sim clock`), refreshed every outbox tick. */
  simClock?: OffsetClock;
  /**
   * The heartbeat timer's period (plan A8): off when absent or null (tests, the replay and crash runs never wake an
   * unscripted CoS); `sbrain serve` turns it on at 60 s. The interval between heartbeats is the owner's setting.
   */
  heartbeatMs?: number | null;
  /** Missions running at once (§10.6). Default 2. */
  missionConcurrency?: number;
  /** Background sessions (heartbeat wakes, mission reviews) running at once. Default 2. */
  backgroundConcurrency?: number;
  /** Owner turns and Lead consults running at once. Default 3. */
  sessionConcurrency?: number;
}

/** Starts the worker and the timers. `stop()` waits for in-flight passes and jobs to finish. */
export function startOrch(deps: StartOrchOptions): Stoppable {
  const all = pipelineHandlers(deps);
  const chosen: Handlers = deps.tasks === undefined ? all
    : Object.fromEntries(deps.tasks.flatMap((t) => (all[t] ? [[t, all[t]]] : [])));
  const own = new Set<TaskName>([...MISSION_TASKS, ...BACKGROUND_TASKS, ...SESSION_TASKS]);
  const pick = (f: (t: TaskName) => boolean): Handlers => Object.fromEntries(Object.entries(chosen).filter(([t]) => f(t as TaskName)));
  const common = { taskFilter: claimableTasks(deps), pollMs: deps.pollMs ?? 250, ...(deps.log ? { log: deps.log } : {}) };
  const worker = startWorker(deps.sql, { handlers: pick((t) => !own.has(t)), concurrency: deps.concurrency ?? 2, ...common });
  const side = (handlers: Handlers, concurrency: number): Stoppable | null => Object.keys(handlers).length === 0 ? null
    : startWorker(deps.sql, { handlers, concurrency, ...common });
  const missionWorker = side(pick((t) => MISSION_TASKS.includes(t)), deps.missionConcurrency ?? DEFAULT_MISSION_CONCURRENCY);
  const backgroundWorker = side(pick((t) => BACKGROUND_TASKS.includes(t)), deps.backgroundConcurrency ?? DEFAULT_BACKGROUND_CONCURRENCY);
  const sessionWorker = side(pick((t) => SESSION_TASKS.includes(t)), deps.sessionConcurrency ?? DEFAULT_SESSION_CONCURRENCY);
  const inFlight = new Set<Promise<void>>();
  const every = (ms: number, name: string, fn: () => Promise<void>): NodeJS.Timeout => {
    let busy = false;
    return setInterval(() => {
      if (busy) return; // never two passes of the same timer at once
      busy = true;
      const p = fn()
        .catch((err: unknown) => deps.log?.error(`${name} failed`, { error: err instanceof Error ? err.name : 'Error' }))
        .finally(() => { busy = false; inFlight.delete(p); });
      inFlight.add(p);
    }, ms);
  };
  const timers = [
    every(deps.outboxMs ?? 1000, 'outbox', async () => {
      if (deps.simClock) {
        const [row] = await deps.sql<{ offset_ms: string }[]>`SELECT offset_ms::text FROM sim_clock WHERE id`;
        deps.simClock.setOffset(Number(row?.offset_ms ?? 0));
      }
      await outboxTick(deps);
    }),
    every(deps.sweepMs ?? 60_000, 'sweep', () => sweepTick(deps)),
    // The daily brief (issue #28): once per owner-local day, at brief_time or when a hold over it ends. Not in
    // `sbrain orch` alone (a task subset, no cockpit).
    ...(deps.tasks === undefined ? [every(deps.sweepMs ?? 60_000, 'brief', async () => { await briefTick(briefDeps(deps)); })] : []),
    // The CoS heartbeat (plan A8): only when the entrypoint turns it on, and not in `sbrain orch` alone.
    ...(deps.tasks === undefined && typeof deps.heartbeatMs === 'number' && deps.heartbeatMs > 0
      ? [every(deps.heartbeatMs, 'heartbeat', async () => { await heartbeatTick(deps); })] : []),
  ];
  return {
    async stop() {
      for (const t of timers) clearInterval(t);
      await Promise.all([...inFlight]);
      await Promise.all([worker.stop(), missionWorker?.stop(), backgroundWorker?.stop(), sessionWorker?.stop()]);
    },
  };
}
