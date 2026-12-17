// `sbrain eval <triage|extraction|all> [--llm cassette|live|record|update] [--model <route>=<model>[@<effort>]] [--no-store]
// [--json <file>] [--verbose]`
// (ARCHITECTURE.md §13.3; evals/README.md; D-221 to D-225): runs a suite's items through the real Q-reader step and
// triage on a scratch database seeded with the synthetic world, scores them, prints the report and stores it in
// `eval_runs` of the instance database (credential db-url). Exit 1 when a blocking gate fails.
//
// The scratch database `sbrain_eval_<hex>` is created on the server of SBRAIN_EVAL_DATABASE_URL (default: the db-url
// credential), migrated and dropped afterwards; nothing of a run but its `eval_runs` row is kept. Live modes read
// the Claude lanes (core/lanes.ts; dev: ~/.config/2ndbrain/dev.env, loaded into this process only and never printed). The
// Q-reader runs the instance's system/models.yaml route; `--model` overrides it to measure a candidate (D-285), and
// the stored row names the model that answered (as recorded, in cassette mode). `--model qreader=openai/<model>` runs
// the route's codex rung on the codex step engine and the first codex account: the lane-quality eval that may enable
// that rung (plan W3, D-312).

import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import postgres from 'postgres';
import type { Logger } from '../core/log.js';
import type { RouteTarget } from '../runner/routes.js';
import { SUITES, type Suite } from './eval/dataset.js';
import type { EvalLlmMode, EvalResult } from './eval/suite.js';

export const EVAL_USAGE = `usage: sbrain eval <triage|extraction|voice|state|all> [--llm cassette|live|record|update] [--model <route>=<model>[@<effort>]]
                   [--no-store] [--json <file>] [--verbose]
  triage       32 items: tier accuracy on decide/brief/silent (gate ≥ 0.85) and false-P0 (gate = 0)
  extraction   60 items: request/commitment P/R, implicit-ask recall; hallucinated quotes (gate = 0)
  voice        the Writer's replies to known people, judged on the other vendor against the owner's past messages:
               added commitments (gate = 0), mean voice 1-5 (gate ≥ 3.5)
  state        the Knowledge reader with and without dated state on the same synthetic worlds (evals/state.json, issue
               #105): decisive records missed, conditions lost, unsupported assertions, citation errors, inconsistent
               scenarios. Always live, on the Google plan; never part of \`all\`. Its options:
               sbrain eval state [--arm current|candidate] [--held-out] [--case <id>]… [--json <file>] [--verbose]
  --llm        cassette (default, CI): evals/cassettes/<suite>/, a miss fails; live: live Q-reader, nothing recorded;
               record: live, and the suite's cassettes are rewritten (spends plan tokens);
               update: replay what exists and record only the misses
  --model      with --llm live only: run a route on another model to measure it, e.g.
               qreader=claude-sonnet-5-5@medium (the route's provider; its effort unless given), or
               qreader=openai/gpt-6.2-sol@medium (its codex rung, on the first codex account: the lane-quality eval).
               Not with record or update: they replay the recorded model's answers and would write the candidate's
               into evals/cassettes
  --no-store   don't write the eval_runs row (the instance database is then not needed)
  --json       also write the full results (every item) to <file>
  --verbose    list every item, not only the misses`;

export interface EvalIo {
  out: (line: string) => void;
  err: (line: string) => void;
  log: Logger;
  env?: NodeJS.ProcessEnv;
}

export async function runEval(argv: readonly string[], io: EvalIo): Promise<number> {
  const env = io.env ?? process.env;
  if (argv[0] === 'state') return runState(argv.slice(1), io, env);
  let mode: EvalLlmMode = 'cassette';
  let store = true;
  let verbose = false;
  let jsonFile: string | null = null;
  const overrides: string[] = [];
  const targets: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (a === '--llm') {
      const m = argv[++i];
      if (m !== 'cassette' && m !== 'live' && m !== 'record' && m !== 'update') return usage(io, '--llm takes cassette, live, record or update');
      mode = m;
    } else if (a === '--model') {
      const o = argv[++i];
      if (!o) return usage(io, '--model needs <route>=<model>');
      overrides.push(o);
    } else if (a === '--no-store') store = false;
    else if (a === '--verbose') verbose = true;
    else if (a === '--json') {
      const f = argv[++i];
      if (!f) return usage(io, '--json needs a file');
      jsonFile = f;
    } else if (a.startsWith('-')) return usage(io, `unknown option ${a}`);
    else targets.push(a);
  }
  if (targets.length !== 1) return usage(io, 'name one suite, or all');
  const t = targets[0] ?? '';
  if (t !== 'all' && !(SUITES as readonly string[]).includes(t)) return usage(io, `unknown suite ${t}`);
  const suites: Suite[] = t === 'all' ? [...SUITES] : [t as Suite];
  // Only live measures the candidate: cassette and update replay the recorded model's answers, and record and update
  // write the candidate's answers into the repo's evals/cassettes, which the cassette-model guard then rejects.
  if (overrides.length > 0 && mode !== 'live') return usage(io, '--model needs --llm live (cassettes hold the recorded model\'s answers)');

  const { loadInstanceConfig, readCredential, systemDirPath } = await import('../core/config.js');
  const cfg = loadInstanceConfig(env);
  const systemDir = systemDirPath(cfg);
  // The instance's route table (system/models.yaml, D-285), with the measurement overrides on top.
  const { overrideRoute, stepRoutes } = await import('../runner/routes.js');
  const { loadModels } = await import('../runner/models.js');
  let routes: Record<string, RouteTarget>;
  try {
    routes = stepRoutes(loadModels(systemDir));
    for (const o of overrides) routes = overrideRoute(routes, o);
  } catch (err) {
    return usage(io, err instanceof Error ? err.message : String(err));
  }
  let live: import('./eval/suite.js').EvalOptions['live'];
  if (mode !== 'cassette') {
    if (cfg.env === 'dev') {
      const { loadDevSecrets } = await import('./dev.js');
      loadDevSecrets(env);
    }
    const { claudeCredentials, loadLanes, NO_CLAUDE_PLAN } = await import('../core/lanes.js');
    const lanes = await loadLanes(cfg, env);
    // the step routes run on the plans only (plan L6, D-289): a Console key alone is not enough
    const credentials = claudeCredentials(lanes, { plansOnly: true });
    if (Object.keys(credentials).length === 0) {
      io.err(`--llm live/record/update needs a Claude plan: ${NO_CLAUDE_PLAN}`);
      return 78;
    }
    // A route measured on `openai/<model>` (its codex rung, plan W3) runs on the first codex account's ChatGPT login.
    const onCodex = Object.values(routes).some((r) => r.provider === 'openai');
    const account = lanes.codex[0];
    if (onCodex && account === undefined) {
      io.err('--model <route>=openai/<model> needs a codex account (sbrain codex login <account>)');
      return 78;
    }
    live = { credentials, geminiKey: lanes.gemini?.key ?? null, agy: lanes.agy, ...(env['SBRAIN_CLAUDE_BIN'] ? { claudeBin: env['SBRAIN_CLAUDE_BIN'] } : {}),
      ...(onCodex && account !== undefined ? { codex: { account, bin: lanes.codexRuntime.bin } } : {}) };
  }

  const instanceUrl = store ? await readCredential('db-url', cfg, env) : null;
  const serverUrl = env['SBRAIN_EVAL_DATABASE_URL'] ?? instanceUrl ?? await readCredential('db-url', cfg, env);
  const { createPool } = await import('../core/db.js');
  const { migrate } = await import('../core/migrate.js');
  const { formatReport } = await import('./eval/score.js');
  const { previousEvalRun, runEvalSuite, storeEvalRun } = await import('./eval/suite.js');
  const results: EvalResult[] = [];
  let failed = 0;
  for (const suite of suites) {
    const dbName = `sbrain_eval_${randomBytes(6).toString('hex')}`;
    const admin = postgres(serverUrl, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const url = new URL(serverUrl);
    url.pathname = `/${dbName}`;
    const sql = createPool({ url: url.toString(), role: 'sbrain_serve', max: 4 });
    let r: EvalResult;
    try {
      await migrate(sql);
      const named = (route: string): string => {
        const t = routes[route];
        return `${route} ${t?.model ?? '?'}${t?.effort ? ` at ${t.effort}` : t?.thinking ? ` at ${t.thinking}` : ''}`;
      };
      const which = suite === 'voice' ? `${named('writer')}${live?.agy ? ' (gemini-plan)' : ''}, ${named('judge')}` : named('qreader');
      io.out(`${suite} (--llm ${mode}${mode === 'cassette' ? '' : `, ${which}`})`);
      r = await runEvalSuite({ suite, mode, sql, systemDir, routes, log: quiet(io.log), ...(live ? { live } : {}),
        progress: verbose || mode !== 'cassette' ? (l) => io.out(`  ${l}`) : () => {} });
    } finally {
      await sql.end({ timeout: 5 });
      const a = postgres(serverUrl, { max: 1, onnotice: () => {} });
      await a.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await a.end();
    }
    results.push(r);
    for (const line of formatReport(r.report, verbose)) io.out(line);
    if (r.cassetteMisses.length > 0) io.out(`  FAIL cassette miss (re-record with --llm update): ${r.cassetteMisses[0]}`);
    if (r.stale.length > 0) io.out(`  ${mode === 'cassette' ? 'FAIL' : 'pruned'} ${r.stale.length} unused cassette(s): ${r.stale.slice(0, 3).join(', ')}${r.stale.length > 3 ? ', …' : ''}`);
    if (r.usage) {
      const u = r.usage;
      io.out(`  usage${mode === 'cassette' ? ' (as recorded)' : ''}: ${u.attempts} calls, in ${u.inputTokens} + cache write ${u.cacheWriteTokens} + cache read ${u.cacheReadTokens}, out ${u.outputTokens} (thinking ${u.thinkingTokens}) tokens, ${(u.durationMs / 1000).toFixed(0)} s`);
    }
    if (r.models.length > 0) io.out(`  model${r.models.length > 1 ? 's' : ''}${mode === 'cassette' ? ' (as recorded)' : ''}: ${r.models.join(', ')}`);
    if (mode === 'record' || mode === 'update') io.out(`  cassettes in ${r.cassetteDir}`);
    if (instanceUrl !== null) {
      const db = createPool({ url: instanceUrl, role: 'sbrain_serve', max: 1 });
      try {
        const prev = await previousEvalRun(db, suite);
        if (prev) io.out(`  vs previous run (${prev.mode}, ${prev.at.toISOString()}): ${compare(prev.metrics, r.report.metrics)}`);
        io.out(`  stored eval_runs ${await storeEvalRun(db, r)}`);
      } finally {
        await db.end({ timeout: 5 });
      }
    }
    if (!r.ok) failed++;
  }
  if (jsonFile !== null) {
    writeFileSync(jsonFile, `${JSON.stringify(results.map((r) => ({ ...r.report, ok: r.ok, gates_ok: r.report.ok, mode: r.mode, models: r.models,
      route_target: r.mode === 'cassette' ? null : r.route, prompt_bundle_sha: r.promptBundleSha,
      usage: r.usage, cassette_misses: r.cassetteMisses, stale: r.stale })), null, 2)}\n`);
  }
  if (suites.length > 1) io.out(`${suites.length - failed}/${suites.length} suites passed`);
  return failed === 0 ? 0 : 1;
}

/** A migrated scratch database on the eval server, dropped after `fn`. */
async function scratch<T>(serverUrl: string, fn: (sql: import('../core/db.js').Sql) => Promise<T>): Promise<T> {
  const { createPool } = await import('../core/db.js');
  const { migrate } = await import('../core/migrate.js');
  const name = `sbrain_eval_${randomBytes(6).toString('hex')}`;
  const admin = postgres(serverUrl, { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = new URL(serverUrl);
    url.pathname = `/${name}`;
    const sql = createPool({ url: url.toString(), role: 'sbrain_serve', max: 4 });
    try {
      await migrate(sql);
      return await fn(sql);
    } finally {
      await sql.end({ timeout: 5 });
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    }
  } finally {
    await admin.end();
  }
}

/** `sbrain eval state` (D-425): both readers on the same cases. Exit 1 when the candidate does worse on any count. */
async function runState(argv: readonly string[], io: EvalIo, env: NodeJS.ProcessEnv): Promise<number> {
  const { loadStateEval, runStateCase, seedStateCase, stateReport } = await import('./eval/state.js');
  let arms: ('current' | 'candidate')[] = ['current', 'candidate'];
  const only: string[] = [];
  let json: string | null = null;
  let heldOut = false;
  let verbose = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--verbose') verbose = true;
    else if (a === '--held-out') heldOut = true;
    else if (a === '--json' && argv[i + 1]) json = argv[++i]!;
    else if (a === '--case' && argv[i + 1]) only.push(argv[++i]!);
    else if (a === '--arm' && (argv[i + 1] === 'current' || argv[i + 1] === 'candidate')) arms = [argv[++i] as 'current' | 'candidate'];
    else return usage(io, `state: unexpected ${a}`);
  }
  const { worlds, cases } = loadStateEval();
  const unknown = only.filter((id) => !cases.some((c) => c.id === id));
  if (unknown.length) return usage(io, `state: no case ${unknown.join(', ')}`);
  const { loadInstanceConfig, readCredential, systemDirPath } = await import('../core/config.js');
  const { agyLane } = await import('../core/lanes.js');
  const { createAgyStepEngine } = await import('../runner/agy.js');
  const { loadModels } = await import('../runner/models.js');
  const { routeTarget, stepRoutes } = await import('../runner/routes.js');
  const { verifiedCall } = await import('../orch/archive-input.js');
  const cfg = loadInstanceConfig(env);
  const lane = agyLane(cfg.dataDir, env);
  if (!lane) {
    io.err('state needs the Google plan: the agy binary and its signed-in home (SBRAIN_AGY_BIN, SBRAIN_AGY_HOME)');
    return 78;
  }
  const routes = stepRoutes(loadModels(systemDirPath(cfg)));
  const engine = createAgyStepEngine({ lane, routes, log: quiet(io.log) });
  const call = verifiedCall(engine, { sessionId: 'eval-state', sessionToken: 'eval-state', lane: 'gemini-plan', target: routeTarget('absorb', routes) });
  const serverUrl = env['SBRAIN_EVAL_DATABASE_URL'] ?? await readCredential('db-url', cfg, env);
  const queue = cases.filter((c) => (only.length ? only.includes(c.id) : c.heldOut === heldOut));
  const results: import('./eval/state.js').StateResult[] = [];
  io.out(`state: ${queue.length} cases, ${arms.join(' and ')}, ${routeTarget('absorb', routes).model}`);
  // Each case has its own database, so a few run side by side.
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let c = queue.shift(); c; c = queue.shift()) {
      const item = c;
      const world = worlds[item.world]!;
      await scratch(serverUrl, async (sql) => {
        const seeded = await seedStateCase(sql, world, item);
        for (const r of await Promise.all(arms.map((arm) => runStateCase(sql, arm, world, item, seeded, call)))) results.push(r);
      });
      io.out(`  ${item.id} done`);
    }
  }));
  const place = new Map(cases.map((c, i) => [c.id, i]));
  results.sort((a, b) => place.get(a.case)! - place.get(b.case)! || a.arm.localeCompare(b.arm));
  for (const line of stateReport(results, verbose)) io.out(line);
  if (json !== null) writeFileSync(json, `${JSON.stringify(results, null, 2)}\n`);
  const count = (arm: string, k: keyof import('./eval/state.js').CaseScore): number =>
    results.filter((r) => r.arm === arm).reduce((n, r) => n + r.score[k].length + (r.error ? 1 : 0), 0);
  return arms.length === 2 && (['missed', 'conditions', 'unsupported', 'citations', 'branches'] as const)
    .some((k) => count('candidate', k) > count('current', k)) ? 1 : 0;
}

const WATCHED = ['tier_accuracy', 'false_p0', 'interrupt_recall', 'hallucinated_quotes', 'request_recall', 'implicit_ask_recall'];

function compare(prev: Record<string, number | null>, now: Record<string, number | null>): string {
  const parts = WATCHED.filter((k) => k in now).map((k) => `${k} ${prev[k] ?? 'n/a'} → ${now[k] ?? 'n/a'}`);
  return parts.join(', ');
}

/** Warnings and errors only (the per-module info lines would drown the report). */
function quiet(log: Logger): Logger {
  return { debug() {}, info() {}, warn: (m, f) => log.warn(m, f), error: (m, f) => log.error(m, f) };
}

function usage(io: EvalIo, why: string): number {
  io.err(`${why}\n${EVAL_USAGE}`);
  return 64;
}
