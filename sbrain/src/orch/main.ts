// `sbrain orch`: trusted, deterministic orchestrator. No LLM, no secrets. Routing, case state machine, the job
// queue and the gate's timers (ARCHITECTURE.md §3.2, §7; docs/m0-runtime.md).
//
// The full pipeline runs inside `sbrain serve`, which injects the step runner, the Lead harness and the cockpit
// (startOrch in ./start.ts). Run alone, this unit does what needs no model: it normalizes and routes inbound rows,
// runs the outbox and the expiry/reconciliation sweeps, and keeps cases in line with their cards. Jobs for the
// model steps stay queued until a process that has them runs. Credentials: db-url, and slack-user-token when Slack
// sends are used (the outbox runs here too, D-267). In dev the clock follows `sbrain sim clock`.

import { createLogger } from '../core/log.js';
import type { EntryMain } from '../core/entry.js';

const log = createLogger('orch');

export const main: EntryMain = async (argv) => {
  if (argv.length > 0) {
    log.error('usage: sbrain orch');
    return 64;
  }
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const { OffsetClock } = await import('../core/clock.js');
  const { gateRegistry } = await import('../gate/actions.js');
  const { loadGateExecutors } = await import('../gate/executors.js');
  const { startOrch } = await import('./start.js');
  const { haltSentinelPath } = await import('../halt/sentinel.js');
  const cfg = loadInstanceConfig();
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_orch', max: 4 });
  const [tz] = await sql<{ tz: string | null }[]>`SELECT value #>> '{}' AS tz FROM owner_settings WHERE key = 'time_zone'`;
  const clock = new OffsetClock();
  const unwired = async (): Promise<never> => { throw new Error('model steps run in sbrain serve'); };
  const orch = startOrch({
    sql,
    // The outbox runs here too, with real Slack executors: the sentinel halts it without the DB (§9.8).
    gate: { registry: gateRegistry(await loadGateExecutors(cfg)), timeZone: tz?.tz ?? 'UTC', now: clock.now,
      haltSentinel: haltSentinelPath() },
    now: clock.now,
    steps: { qreader: { classify: unwired }, consulter: { consult: unwired }, cos: { caseStep: unwired },
      writer: { draft: unwired }, notifier: { deliver: unwired } },
    tasks: ['normalize', 'route'],
    log,
    ...(cfg.env === 'dev' ? { simClock: clock } : {}),
  });
  log.info('orch started', { tasks: 'normalize,route', env: cfg.env });
  await new Promise<void>((resolve) => {
    for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => resolve());
  });
  await orch.stop();
  await sql.end();
  return 0;
};
