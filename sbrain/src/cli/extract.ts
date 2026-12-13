// D-393, D-394. Process extraction or the initial review with serve offline. No connectors, timers
// for other tasks, outbox, remote sync, paid API fallback or interactive agents.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { killAll } from '../core/children.js';
import { loadInstanceConfig, readCredential, systemDirPath } from '../core/config.js';
import { createPool } from '../core/db.js';
import { agyLane } from '../core/lanes.js';
import { createLogger } from '../core/log.js';
import { gateRegistry } from '../gate/actions.js';
import { controlLevel } from '../gate/halt.js';
import { haltSentinelPath } from '../halt/sentinel.js';
import { startHaltWatcher } from '../halt/watch.js';
import { startAgyPoller } from '../llmproxy/agy-poller.js';
import { createLanePicker } from '../llmproxy/picker.js';
import { claimableTasks } from '../orch/control.js';
import { rebuild } from '../orch/rebuild.js';
import { INITIAL_KEY } from '../orch/retrospective.js';
import { runOneJob, startWorker } from '../orch/jobs.js';
import { abortStaleMerge, removeStaleIndexLock } from '../orch/knowledge.js';
import { pipelineHandlers } from '../orch/start.js';
import type { OrchDeps } from '../orch/support.js';
import { createAgyStepEngine } from '../runner/agy.js';
import { loadModels, modelRoute } from '../runner/models.js';
import { holdServeLock } from '../serve.js';

export async function drainExtraction(deps: OrchDeps, signal: AbortSignal): Promise<number> {
  const { sql, log } = deps;
  const { absorb } = pipelineHandlers(deps);
  if (!absorb || !deps.steps.extract || !deps.picker) throw new Error('archive extractor unavailable');
  const allowed = claimableTasks(deps);
  const worker = startWorker(sql, { handlers: { absorb }, taskFilter: async (tasks) => signal.aborted ? [] : allowed(tasks), ...(log ? { log } : {}) });
  try {
    while (!signal.aborted) {
      const [pending] = await sql`SELECT 1 FROM jobs WHERE task='absorb' AND status IN ('queued','running') LIMIT 1`;
      if (!pending) break;
      await sleep(1000);
    }
  } finally {
    await worker.stop();
  }
  const [failed] = await sql`SELECT 1 FROM jobs j WHERE task='absorb' AND status='failed'
    AND NOT EXISTS (SELECT 1 FROM jobs k WHERE k.job_key=j.job_key AND k.id>j.id AND k.status='done') LIMIT 1`;
  return failed ? 1 : 0;
}

export async function reviewOnce(deps: OrchDeps): Promise<number> {
  const { curator } = pipelineHandlers(deps);
  if (!curator || !deps.steps.initialReview || !deps.picker) throw new Error('missing initial review engine');
  const result = await runOneJob(deps.sql, { handlers: { curator }, jobKey: INITIAL_KEY, taskFilter: claimableTasks(deps),
    ...(deps.log ? { log: deps.log } : {}) });
  const [job] = await deps.sql`SELECT status FROM jobs WHERE job_key=${INITIAL_KEY} ORDER BY id DESC LIMIT 1`;
  deps.log?.info('initial review', { result, status: job?.['status'] ?? 'absent' });
  return job?.['status'] === 'done' ? 0 : 1;
}

export async function runExtraction(mode: 'run' | 'review' | 'rebuild' = 'run'): Promise<number> {
  const cfg = loadInstanceConfig();
  const lane = agyLane(cfg.dataDir);
  if (!lane) throw new Error('no Antigravity installation or sign-in home');
  if (!existsSync(join(cfg.knowledgeDir, '.git'))) throw new Error('missing knowledge repository');
  const models = loadModels(systemDirPath(cfg));
  if (!modelRoute(models, mode === 'review' ? 'initial_review' : 'absorb').ladder.some((s) => s.enabled && s.lane === 'gemini-plan')) {
    throw new Error('absorb needs a Google plan route');
  }
  const log = createLogger(mode === 'review' ? 'review' : 'extract');
  const haltSentinel = haltSentinelPath();
  const stop = new AbortController();
  const requestStop = () => { stop.abort(); killAll(); };
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_serve' });
  try {
    const unlock = await holdServeLock(sql, { lockWaitMs: 0, onLockLost: requestStop }, log);
    const watcher = startHaltWatcher({ sentinel: haltSentinel, log, killAll: () => { stop.abort(); return killAll(); } });
    const poller = startAgyPoller({ sql, lane, haltSentinel, log });
    process.once('SIGINT', requestStop);
    process.once('SIGTERM', requestStop);
    try {
      if (await controlLevel(sql, haltSentinel) === 'hard') throw new Error('halted');
      removeStaleIndexLock(cfg.knowledgeDir);
      await abortStaleMerge(cfg.knowledgeDir);
      const [tz] = await sql<{ zone: string }[]>`SELECT value #>> '{}' AS zone FROM owner_settings WHERE key='time_zone'`;
      const picker = createLanePicker({ sql, models, lanes: { claude: [], codex: [], gemini: null, geminiPlan: lane } });
      const now = () => new Date();
      const unwired = async (): Promise<never> => { throw new Error('extraction only'); };
      const extract = createAgyStepEngine({ lane, haltSentinel, log, onCall: (call) => poller.onCall(call) });
      await poller.pollNow();
      if (stop.signal.aborted) return 75;
      const deps: OrchDeps = { sql, log, picker, now, knowledgeDir: cfg.knowledgeDir, dataDir: cfg.dataDir,
        gate: { registry: gateRegistry({}), timeZone: tz?.zone ?? 'UTC', now, haltSentinel },
        steps: { ...(mode === 'review' ? { initialReview: extract } : { extract }), qreader: { classify: unwired }, writer: { draft: unwired }, notifier: { deliver: unwired } } };
      const result = mode === 'rebuild' ? await rebuild(deps, stop.signal)
        : mode === 'review' ? await reviewOnce(deps) : await drainExtraction(deps, stop.signal);
      return stop.signal.aborted ? 75 : result;
    } finally {
      process.off('SIGINT', requestStop);
      process.off('SIGTERM', requestStop);
      await poller.stop();
      watcher.stop();
      await unlock();
    }
  } finally {
    await sql.end();
  }
}
