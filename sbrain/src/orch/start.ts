// Orch as a module of `sbrain serve` (docs/m0-runtime.md): the job worker running the pipeline handlers, plus the
// timers: the gate's outbox every second, and the expiry and reconciliation sweeps every minute. Each pass ends with
// syncCases, so a case follows its card (approved, executed, invalidated, expired) within a tick.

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
      await leadTurnStage({ sql: deps.sql, gate: deps.gate, ownerTurn: deps.steps.ownerTurn, log: deps.log }, p.thread_id, p.message_id,
        p.telegram ?? null);
    },
    // A Telegram turn's stored reply, pushed where the owner wrote until Telegram takes it (D-280).
    'telegram.reply': async (j) => {
      const p = payload(z.object({ thread_id: Uuid, message_id: Uuid, telegram: TelegramTarget }), j);
      await telegramReplyStage({ sql: deps.sql, gate: deps.gate, ownerTurn: deps.steps.ownerTurn, log: deps.log }, p.thread_id,
        p.message_id, p.telegram);
    },
  };
}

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
 * Telegram conversations.
 */
export async function sweepTick(deps: OrchDeps): Promise<void> {
  await expirePending(deps.sql, deps.gate);
  await expireApprovals(deps.sql, deps.gate);
  await expireConsults(deps.sql, deps.gate);
  await reconcileStuck(deps.sql, deps.gate);
  await syncCases(deps);
  await syncControl(deps);
  await closeIdleTopicThreads(deps.sql, deps.now()); // Telegram conversations idle 45 min: closed, recap (§5.5)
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
}

/** Starts the worker and the timers. `stop()` waits for in-flight passes and jobs to finish. */
export function startOrch(deps: StartOrchOptions): Stoppable {
  const all = pipelineHandlers(deps);
  const handlers: Handlers = deps.tasks === undefined ? all
    : Object.fromEntries(deps.tasks.flatMap((t) => (all[t] ? [[t, all[t]]] : [])));
  const worker = startWorker(deps.sql, { handlers, concurrency: deps.concurrency ?? 2, taskFilter: claimableTasks(deps),
    pollMs: deps.pollMs ?? 250, ...(deps.log ? { log: deps.log } : {}) });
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
  ];
  return {
    async stop() {
      for (const t of timers) clearInterval(t);
      await Promise.all([...inFlight]);
      await worker.stop();
    },
  };
}
