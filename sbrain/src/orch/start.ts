// Orch as a module of `sbrain serve` (docs/m0-runtime.md): the job worker running the pipeline handlers, a second
// worker for missions, a third for the other background sessions (heartbeat wakes, inbound sessions, mission reviews,
// the knowledge curator; D-282, D-346), a fourth for the owner's turns (D-284), a fifth for the knowledge commits and notes (D-342, D-343). Each worker runs every job
// it claims at once: no concurrency cap (D-317); the separation only keeps each kind's claim loop apart. Plus the
// timers: the gate's outbox every second, the expiry and reconciliation sweeps every minute, and, when the entrypoint
// turns it on, the heartbeat (plan A8, D-281) and the knowledge curator's nightly tick (D-346).

import { z } from 'zod';
import { closeAndNotify } from './threads.js';
import { closeIdleTopicThreads, leadTurnStage, TelegramTarget, telegramReplyStage, threadCloseReady } from './ownerturn.js';
import type { OffsetClock } from '../core/clock.js';
import { reconcileStuck, runOutbox } from '../gate/gateway.js';
import { PermanentJobError, startWorker, type Handlers, type JobContext, type Stoppable, type TaskName } from './jobs.js';
import { briefDeps, briefTick } from './brief.js';
import { claimableTasks } from './control.js';
import { deliverDue, notifierDeps } from './notifier.js';
import { heartbeatStage, heartbeatTick } from './heartbeat.js';
import { inboundStage, sendOutcomes, stoppedByHalt } from './inbound.js';
import { missionReportStage, missionRunStage, missionSweep, missionXreviewStage } from './missions.js';
import { normalizeStage, qreadStage, routeStage } from './stages.js';
import { knowledgeCommitStage, reindex } from './knowledge.js';
import { noteStage } from './notes.js';
import { curatorStage, curatorTick, isCuratorRoot } from './curator.js';
import { absorbEndStage, absorbStage } from './absorb.js';
import { importStage } from './imports.js';
import { postCards, redraftStage } from './review.js';
import type { OrchDeps } from './support.js';

const Uuid = z.uuid();
/** Where a note may go: `[projects/<slug>/]notes/<date>/<name>.md`, never outside knowledge/. */
const NOTE_PATH_RE = /^(projects\/[a-z0-9][a-z0-9_-]{0,31}\/)?notes\/\d{4}-\d{2}-\d{2}\/[a-z0-9-]+\.md$/;

function payload<T>(schema: z.ZodType<T>, job: JobContext): T {
  const r = schema.safeParse(job.payload);
  if (!r.success) throw new PermanentJobError(`bad payload for ${job.task}`);
  return r.data;
}

/** The handler for every task in the allowlist (jobs.TASKS). */
export function pipelineHandlers(deps: OrchDeps): Handlers {
  return {
    normalize: async (j) => { await normalizeStage(deps, payload(z.object({ raw_id: Uuid }), j).raw_id); },
    route: async (j) => { await routeStage(deps, payload(z.object({ event_id: Uuid }), j).event_id); },
    qread: async (j) => { await qreadStage(deps, payload(z.object({ event_id: Uuid }), j).event_id); },
    // A message marked for action: one main agent session with full tools (D-327); the lease-lost signal kills it.
    inbound: async (j) => { await inboundStage(deps, payload(z.object({ event_id: Uuid }), j).event_id, j.signal); },
    // An owner conversation with a Lead ended (sbrain chat, attach, a Remote Control session): captures → recap cards.
    'thread.close': async (j) => {
      const threadId = payload(z.object({ thread_id: Uuid }), j).thread_id;
      await threadCloseReady(deps.sql, threadId); // a `/done` during a turn closes after it (D-317)
      await closeAndNotify(deps, threadId);
    },
    // The owner's message in a cockpit conversation (web, M3 #44) or a Telegram topic (`telegram`: where to answer, D-279).
    'lead.turn': async (j) => {
      const p = payload(z.object({ thread_id: Uuid, message_id: Uuid, telegram: TelegramTarget.optional() }), j);
      await leadTurnStage({ sql: deps.sql, gate: deps.gate, ownerTurn: deps.steps.ownerTurn, log: deps.log, picker: deps.picker,
        knowledgeDir: deps.knowledgeDir, recap: deps.steps.recap }, p.thread_id, p.message_id,
        p.telegram ?? null);
    },
    // A Telegram turn's stored reply, pushed where the owner wrote until Telegram takes it (D-280).
    'telegram.reply': async (j) => {
      const p = payload(z.object({ thread_id: Uuid, message_id: Uuid, telegram: TelegramTarget }), j);
      await telegramReplyStage({ sql: deps.sql, gate: deps.gate, ownerTurn: deps.steps.ownerTurn, log: deps.log }, p.thread_id,
        p.message_id, p.telegram);
    },
    // A heartbeat whose digest had something new: one main agent session (plan A8, D-281).
    // Background sessions get the job's lease-lost signal: it kills a session another attempt may now own (D-282).
    heartbeat: async (j) => { await heartbeatStage(deps, payload(z.object({ heartbeat_id: Uuid }), j).heartbeat_id, j.signal); },
    // A mission's session in its workspace, then its report to the agent that owns it (plan A9, D-281).
    'mission.run': async (j) => { await missionRunStage(deps, payload(z.object({ mission_id: Uuid }), j).mission_id, j.signal); },
    // A mission that committed code is first reviewed by the other vendor (§10.7, D-309), then reported.
    'mission.xreview': async (j) => { await missionXreviewStage(deps, payload(z.object({ mission_id: Uuid }), j).mission_id, j.signal); },
    'mission.report': async (j) => { await missionReportStage(deps, payload(z.object({ mission_id: Uuid }), j).mission_id, j.signal); },
    // The knowledge files a turn edited, committed (only them, one commit at a time), then indexed (D-342).
    'knowledge.commit': async (j) => {
      await knowledgeCommitStage(deps, payload(z.object({ paths: z.array(z.string().min(1)), message: z.string().min(1) }), j));
    },
    // A closed thread's, an inbound session's or a mission's note, rendered from what it stored, written and committed
    // once (D-343, D-344).
    note: async (j) => {
      await noteStage(deps, payload(z.object({ kind: z.enum(['thread', 'inbound', 'mission', 'send']), id: Uuid, path: z.string().regex(NOTE_PATH_RE),
        time_zone: z.string().min(1) }), j));
    },
    // One night's knowledge curator run on one root of knowledge/: notes merged in a worktree, then into HEAD (D-346).
    curator: async (j) => {
      const p = payload(z.object({ root: z.string().refine(isCuratorRoot), date: z.iso.date(),
        retrospective: z.enum(['initial', 'monthly']).optional() }), j);
      await curatorStage(deps, { root: p.root, date: p.date, ...(p.retrospective ? { retrospective: p.retrospective } : {}) },
        j.signal);
    },
    // A conversation's history (or a source's STYLE.md pass) read into knowledge/, one slice per activation (D-349); or
    // the end of a live-instance migration's pass, which clears the pause it marked (D-350).
    // A review card's next version (D-353): the Writer with the owner's feedback, or against a newer inbound message.
    'send.redraft': async (j) => { await redraftStage(deps, payload(z.object({ draft_id: Uuid }), j).draft_id); },
    // An AI data export's rows, normalized and routed a batch at a time (D-362).
    import: async (j) => { await importStage(deps, payload(z.object({ source: z.string().min(1) }), j), j.id); },
    absorb: async (j) => {
      const p = payload(z.union([z.object({ source: z.string().min(1), conversation: z.string().min(1) }).strict(),
        z.object({ source: z.string().min(1), all: z.literal(true) }).strict(),
        z.object({ source: z.string().min(1), all: z.literal(true), revisit: z.literal(true) }).strict(),
        z.object({ source: z.string().min(1), style: z.literal(true) }).strict(), z.object({ end: z.string().min(1) }).strict()]), j);
      if ('end' in p) await absorbEndStage(deps, p, j.id);
      else await absorbStage(deps, p, j.id, j.signal);
    },
  };
}

/** Tasks the missions' worker runs, and only it (every mission at once, D-317). */
export const MISSION_TASKS: readonly TaskName[] = ['mission.run'];
/**
 * Background agent sessions (a heartbeat wake, an inbound item, a mission's review and report, the knowledge curator,
 * the absorb pass): a worker of their own (D-282, D-346, D-349).
 */
export const BACKGROUND_TASKS: readonly TaskName[] = ['heartbeat', 'inbound', 'mission.xreview', 'mission.report', 'curator', 'absorb'];
/** Owner turns (each as long as the agent works, D-317): a worker of their own (D-284 (13)). */
export const SESSION_TASKS: readonly TaskName[] = ['lead.turn'];
/** The knowledge commits (D-342) and notes (D-343): a worker of their own, so a commit never waits behind a pipeline stage's claim. */
export const COMMIT_TASKS: readonly TaskName[] = ['knowledge.commit', 'note'];

/**
 * One outbox pass, then the halt list and the failed sends, then the review cards to post, then the notifications whose
 * time came are delivered.
 */
export async function outboxTick(deps: OrchDeps): Promise<void> {
  await runOutbox(deps.sql, deps.gate);
  await stoppedByHalt(deps); // after a resume: the inbound items a halt stopped, listed once for the owner (D-328)
  await sendOutcomes(deps); // messages to people that failed or may not have gone out, once each (D-335)
  await postCards(deps); // review cards not posted yet (send mode review, D-353)
  await deliverDue(notifierDeps(deps));
}

/**
 * The minute sweep: reconciliation of stuck executions, then idle
 * Telegram conversations, then missions whose job ended without ending them, then the knowledge search index.
 */
export async function sweepTick(deps: OrchDeps): Promise<void> {
  await reconcileStuck(deps.sql, deps.gate);
  await closeIdleTopicThreads(deps.sql, deps.now()); // Telegram conversations idle 45 min: closed, recap (§5.5)
  await missionSweep(deps); // missions whose job ended without ending them: failed and reported, or unreviewed (D-282)
  if (deps.knowledgeDir) {
    const ix = await reindex(deps.sql, deps.knowledgeDir); // the agents' commits, searchable (D-336)
    if (ix.skipped) deps.log?.warn('knowledge index left sections out (D-436)', { count: ix.skipped.length, sections: ix.skipped.slice(0, 20).join('; ') });
  }
}

export interface StartOrchOptions extends OrchDeps {
  /** Run only these tasks (default: all). `sbrain orch` alone runs the model-free ones until `serve` wires the steps. */
  tasks?: readonly TaskName[];
  pollMs?: number;
  outboxMs?: number;
  sweepMs?: number;
  /** Dev only: a clock whose offset follows the `sim_clock` row (`sbrain sim clock`), refreshed every outbox tick. */
  simClock?: OffsetClock;
  /**
   * The heartbeat timer's period (plan A8): off when absent or null (tests, the replay and crash runs never wake an
   * unscripted main agent); `sbrain serve` turns it on at 60 s. The interval between heartbeats is the owner's setting.
   */
  heartbeatMs?: number | null;
  /**
   * The knowledge curator's timer period (D-346): off when absent or null (tests, the replay and crash runs enqueue the
   * job themselves); `sbrain serve` turns it on at 60 s. When it runs is the owner's `curator_time`.
   */
  curatorMs?: number | null;
}

/** Starts the worker and the timers. `stop()` waits for in-flight passes and jobs to finish. */
export function startOrch(deps: StartOrchOptions): Stoppable {
  const all = pipelineHandlers(deps);
  const chosen: Handlers = deps.tasks === undefined ? all
    : Object.fromEntries(deps.tasks.flatMap((t) => (all[t] ? [[t, all[t]]] : [])));
  const own = new Set<TaskName>([...MISSION_TASKS, ...BACKGROUND_TASKS, ...SESSION_TASKS, ...COMMIT_TASKS]);
  const pick = (f: (t: TaskName) => boolean): Handlers => Object.fromEntries(Object.entries(chosen).filter(([t]) => f(t as TaskName)));
  const common = { taskFilter: claimableTasks(deps), pollMs: deps.pollMs ?? 250, ...(deps.log ? { log: deps.log } : {}) };
  const worker = startWorker(deps.sql, { handlers: pick((t) => !own.has(t)), ...common });
  const side = (handlers: Handlers): Stoppable | null => Object.keys(handlers).length === 0 ? null
    : startWorker(deps.sql, { handlers, ...common });
  const missionWorker = side(pick((t) => MISSION_TASKS.includes(t)));
  const backgroundWorker = side(pick((t) => BACKGROUND_TASKS.includes(t)));
  const sessionWorker = side(pick((t) => SESSION_TASKS.includes(t)));
  const commitWorker = side(pick((t) => COMMIT_TASKS.includes(t)));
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
    // The heartbeat (plan A8): only when the entrypoint turns it on, and not in `sbrain orch` alone.
    ...(deps.tasks === undefined && typeof deps.heartbeatMs === 'number' && deps.heartbeatMs > 0
      ? [every(deps.heartbeatMs, 'heartbeat', async () => { await heartbeatTick(deps); })] : []),
    // The knowledge curator (D-346): only when the entrypoint turns it on, and not in `sbrain orch` alone.
    ...(deps.tasks === undefined && typeof deps.curatorMs === 'number' && deps.curatorMs > 0
      ? [every(deps.curatorMs, 'curator', async () => { await curatorTick(deps); })] : []),
  ];
  return {
    async stop() {
      for (const t of timers) clearInterval(t);
      await Promise.all([...inFlight]);
      await Promise.all([worker.stop(), missionWorker?.stop(), backgroundWorker?.stop(), sessionWorker?.stop(),
        commitWorker?.stop()]);
    },
  };
}
