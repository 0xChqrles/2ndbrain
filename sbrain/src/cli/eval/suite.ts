// One eval suite end to end (ARCHITECTURE.md §13.3; D-221 to D-225): the dataset, the step engine for the LLM mode
// (cassettes in CI, which fail closed on a miss like the replay harness, D-74), the pipeline run (run.ts), the
// deterministic score (score.ts) and the `eval_runs` row.
//
//   cassette   replay evals/cassettes/<suite>/; a miss stops the run and fails it; an unused cassette fails it too
//   live       live models through the metering proxy, nothing recorded (spends plan tokens)
//   record     live, and rewrite the suite's cassettes (spends plan tokens)
//   update     replay what exists, record only the misses, prune the unused (after a dataset or charter edit)

import { existsSync, readdirSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Sql } from '../../core/db.js';
import { canonicalJson, sha256, type JsonObject, type JsonValue } from '../../core/hash.js';
import type { Logger } from '../../core/log.js';
import { QReadOutput } from '../../core/protocol.js';
import { createMeteringProxy } from '../../llmproxy/proxy.js';
import { pgMeterStore } from '../../llmproxy/store.js';
import { cassettePath, createCassetteEngine, IdMap } from '../../runner/cassette.js';
import { loadCharter } from '../../runner/charters.js';
import { createClaudeCliEngine } from '../../runner/claude-cli.js';
import { addUsage, outputJsonSchema, StepError, type StepEngine, type StepSpec, type StepUsage } from '../../runner/engine.js';
import { createRoutedEngine, defaultRoutes, routeTarget, type RouteTarget } from '../../runner/routes.js';
import type { AgyLaneConfig, ClaudeCredentials, CodexLaneConfig } from '../../core/lanes.js';
import { createCodexStepEngine } from '../../runner/codex.js';
import { createGeminiEngine } from '../../runner/gemini.js';
import { createAgyStepEngine } from '../../runner/agy.js';
import { EVALS_DIR, loadDataset, type EvalItem, type Suite } from './dataset.js';
import { judgeCharter, loadVoiceDataset, runVoice, scoreVoice } from './voice.js';
import { EVAL_INTERRUPT_SENDERS, NOTIFY_DELAY_MS, runItems } from './run.js';
import { score, type SuiteReport } from './score.js';

export type EvalLlmMode = 'cassette' | 'live' | 'record' | 'update';

export interface EvalOptions {
  suite: Suite;
  mode: EvalLlmMode;
  /** A migrated, empty scratch database: the pipeline runs here (and, live, the metering proxy meters here). */
  sql: Sql;
  /**
   * Live modes: the subscription token for the `claude` children (never logged) and the binary; `codex`: the account a
   * route measured on `openai/<model>` runs on (the codex step engine, plan W3, D-312).
   */
  live?: { credentials: ClaudeCredentials; claudeBin?: string; codex?: { account: CodexLaneConfig; bin: string };
    /** The Gemini key the Writer's steps run on (the `voice` suite, D-351), unless the gemini-plan lane is given. */
    geminiKey?: string | null;
    /** The gemini-plan lane: the Writer's steps run on the owner's Google AI plan through agy (D-354). */
    agy?: AgyLaneConfig | null };
  /**
   * The route table the live Q-reader runs with (default defaultRoutes(): the repo's system/models.yaml); `sbrain eval --model`
   * passes an override to measure a candidate model. Cassette mode replays what was recorded, whatever it says.
   */
  routes?: Readonly<Record<string, RouteTarget>>;
  /** Tests: items instead of evals/<suite>.jsonl, and an engine instead of cassettes (reported as cassette mode). */
  items?: readonly EvalItem[];
  engine?: StepEngine;
  /** Tests: the engine behind `record`/`update` instead of the live Q-reader. */
  inner?: StepEngine;
  evalsDir?: string;
  systemDir?: string;
  log?: Logger;
  progress?: (line: string) => void;
}

export interface EvalResult {
  report: SuiteReport;
  mode: EvalLlmMode;
  cassetteDir: string;
  cassetteMisses: string[];
  /** Cassettes no item asked for (cassette mode: a failure; record/update: pruned). */
  stale: string[];
  /** Summed step usage: live calls in live modes, the recorded usage in cassette mode. */
  usage: StepUsage | null;
  /** Every model that answered (`usage.model` of each step, as recorded in cassette mode), sorted. */
  models: string[];
  /** The Q-reader route target the run was set up with (live: what ran; cassette: what the route says now). */
  route: RouteTarget;
  promptBundleSha: string;
  ok: boolean;
}

/** The prompt bundle the Q-reader runs with: charter, route target and output schema (eval_runs.prompt_bundle_sha). */
export function qreaderBundleSha(systemDir?: string, routes: Readonly<Record<string, RouteTarget>> = defaultRoutes()): string {
  const bundle = { agent: 'qreader', charter: systemDir ? loadCharter('qreader', systemDir) : loadCharter('qreader'),
    route: { ...routeTarget('qreader', routes) }, schema: outputJsonSchema(QReadOutput) };
  const json = JSON.parse(JSON.stringify(bundle)) as JsonValue; // plain JSON, as stepKey keys it
  return sha256(canonicalJson(json)).toString('hex');
}

/** The voice suite's bundle: the Writer's charter and route, the judge's charter and route (D-351). */
export function voiceBundleSha(evalsDir?: string, systemDir?: string, routes: Readonly<Record<string, RouteTarget>> = defaultRoutes()): string {
  const bundle = { writer: systemDir ? loadCharter('writer', systemDir) : loadCharter('writer'), judge: judgeCharter(evalsDir),
    routes: { writer: { ...routeTarget('writer', routes) }, judge: { ...routeTarget('judge', routes) } } };
  return sha256(canonicalJson(JSON.parse(JSON.stringify(bundle)) as JsonValue)).toString('hex');
}

export function cassetteDirOf(suite: Suite, evalsDir: string = EVALS_DIR): string {
  return join(evalsDir, 'cassettes', suite);
}

export async function runEvalSuite(o: EvalOptions): Promise<EvalResult> {
  const suite = o.suite;
  const items = suite === 'voice' ? [] : o.items ?? loadDataset(suite, o.evalsDir);
  const dir = cassetteDirOf(o.suite, o.evalsDir);
  if (o.mode !== 'cassette' && !o.live && !o.inner && !o.engine) throw new Error(`--llm ${o.mode} needs the live credentials`);

  // Live: the metering proxy on the scratch database, so each Q-read is metered against its own step session. It
  // reads sessions on the eval's clock (the items' times), like the gate that opened them.
  const clock = { now: new Date(0) };
  let stopProxy: (() => Promise<void>) | null = null;
  let live: StepEngine | null = null;
  if (o.live) {
    const proxy = createMeteringProxy({ store: pgMeterStore(o.sql, { now: () => clock.now }), ...(o.log ? { log: o.log } : {}),
      ...(o.live.geminiKey ? { google: { apiKey: o.live.geminiKey } } : {}) });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    stopProxy = () => new Promise((r) => proxy.close(() => r()));
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    const routes = o.routes ?? defaultRoutes();
    const codex = o.live.codex;
    live = createRoutedEngine({ anthropic: createClaudeCliEngine({ proxyUrl, credentials: o.live.credentials,
      command: o.live.claudeBin ?? 'claude', routes }),
    google: o.live.agy ? createAgyStepEngine({ lane: o.live.agy, routes, ...(o.log ? { log: o.log } : {}) }) : createGeminiEngine({ proxyUrl, routes }),
    ...(codex ? { openai: createCodexStepEngine({ accounts: [codex.account], codexBin: codex.bin, routes, ...(o.log ? { log: o.log } : {}) }) } : {}) },
    routes);
  }
  const base: StepEngine = o.engine ?? (o.mode === 'cassette' ? createCassetteEngine({ dir, mode: 'replay', stableIds: true })
    : o.mode === 'live' ? (live as StepEngine)
      : createCassetteEngine({ dir, mode: o.mode, inner: o.inner ?? (live as StepEngine), stableIds: true }));
  const used = new Set<string>();
  const misses: string[] = [];
  const models = new Set<string>();
  let usage: StepUsage | null = null;
  const engine: StepEngine = {
    name: `eval-${o.mode}`,
    async run(spec, auth) {
      used.add(cassettePath(dir, spec as StepSpec<unknown>, new IdMap()));
      try {
        const r = await base.run(spec, auth);
        if (r.usage) usage = usage === null ? r.usage : addUsage(usage, r.usage);
        if (r.usage?.model) models.add(r.usage.model);
        return r;
      } catch (err) {
        if (err instanceof StepError && err.code === 'cassette_miss') misses.push(err.message);
        throw err;
      }
    },
  };

  let report: SuiteReport;
  try {
    if (suite === 'voice') {
      const voice = loadVoiceDataset(o.evalsDir);
      report = scoreVoice(voice, await runVoice({ items: voice, sql: o.sql, engine, clock, judge: judgeCharter(o.evalsDir),
        ...(o.progress ? { progress: o.progress } : {}) }));
    } else {
      const outcomes = await runItems({ items, sql: o.sql, engine, clock, ...(o.systemDir ? { systemDir: o.systemDir } : {}),
        ...(o.log ? { log: o.log } : {}), ...(o.progress ? { progress: o.progress } : {}) });
      report = score(suite, items, outcomes);
    }
  } finally {
    await stopProxy?.();
  }
  let stale: string[] = [];
  if (!o.engine && o.items === undefined) {
    const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => join(dir, f)) : [];
    stale = files.filter((f) => !used.has(f)).map((f) => f.slice(dir.length + 1));
    // A partial run (stopped by a miss) uses only some cassettes: it fails on the miss, and prunes nothing.
    if ((o.mode === 'record' || o.mode === 'update') && misses.length === 0 && report.errors === 0) {
      for (const f of stale) rmSync(join(dir, f));
    }
  }
  const staleFails = o.mode === 'cassette' && stale.length > 0 && report.errors === 0;
  const routes = o.routes ?? defaultRoutes();
  return { report, mode: o.mode, cassetteDir: dir, cassetteMisses: misses, stale, usage, models: [...models].sort(),
    route: routeTarget(suite === 'voice' ? 'writer' : 'qreader', routes),
    promptBundleSha: suite === 'voice' ? voiceBundleSha(o.evalsDir, o.systemDir, routes) : qreaderBundleSha(o.systemDir, routes),
    ok: report.ok && misses.length === 0 && !staleFails };
}

/**
 * The `eval_runs` row (ARCHITECTURE.md §13.1): results are the whole report, with the run's settings. `model` is the
 * model that answered (from each step's usage, so a cassette run names the recorded model, not the route's), else the
 * route's; `models` lists them all when several answered.
 */
export async function storeEvalRun(sql: Sql, r: EvalResult): Promise<string> {
  const results = {
    ok: r.ok, mode: r.mode, model: r.models.length === 1 ? r.models[0] : r.models.length === 0 ? r.route.model : r.models.join(','),
    // The live target (model and effort) a live or recording run used; a cassette run replays what was recorded.
    models: r.models, route_target: r.mode === 'cassette' ? null : { ...r.route },
    gates: r.report.gates, metrics: r.report.metrics,
    confusion: r.report.confusion ?? null, items: r.report.items, errors: r.report.errors,
    cassette_misses: r.cassetteMisses, stale_cassettes: r.stale, usage: r.usage,
    settings: { interrupt_senders: [...EVAL_INTERRUPT_SENDERS], notify_delay_ms: NOTIFY_DELAY_MS },
    per_item: r.report.results,
  } as unknown as JsonObject;
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO eval_runs (suite, engine, route, prompt_bundle_sha, results, cost_usd)
    VALUES (${r.report.suite}, ${r.mode === 'cassette' ? 'cassette' : r.route.provider === 'openai' ? 'codex' : 'claude-cli'},
            ${r.report.suite === 'voice' ? 'writer' : 'qreader'}, ${r.promptBundleSha},
            ${sql.json(results)}, ${null})
    RETURNING id`;
  if (!row) throw new Error('eval_runs insert failed');
  return row.id;
}

/** The latest stored run of a suite before this one, for the "vs previous" line. */
export async function previousEvalRun(sql: Sql, suite: Suite): Promise<{ at: Date; metrics: Record<string, number | null>; mode: string } | null> {
  const [row] = await sql<{ at: Date; results: { metrics?: Record<string, number | null>; mode?: string } }[]>`
    SELECT at, results FROM eval_runs WHERE suite = ${suite} ORDER BY at DESC, id DESC LIMIT 1`;
  return row ? { at: row.at, metrics: row.results.metrics ?? {}, mode: row.results.mode ?? '?' } : null;
}
