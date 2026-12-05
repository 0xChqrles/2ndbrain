// `sbrain selftest` and `sbrain nightly` (M4, issues #36, #37; ARCHITECTURE.md §13.2 "sbrain selftest on every deploy",
// "one nightly live main-flow run"; §13.4 deploy step 5; as built: D-231, D-232).
//
//   selftest   checks the instance (database reachable, no pending migration, audit chain verifies, data dir and halt
//              directory writable, halt not set), then runs the main-flow scenario (or every scenario with --all) on
//              its cassettes and the fixture Lead against a scratch database: the real pipeline, no model call, nothing
//              sent. deploy.sh runs it after every restart; the weekly restore-test unit runs it too. Check `selftest`.
//   nightly    the main-flow scenario with LIVE models through the metering proxy (plan tokens, ≤ $0.50 by
//              §13.2; NIGHTLY_MAX_TOKENS), the fixture Lead and the mock Telegram, against a scratch database. It
//              proves the subscription token, the routes, the charters and the Writer still work end to end. Check
//              `nightly_live`, with the run's weighted plan tokens from the scratch ledger.

import { randomBytes } from 'node:crypto';
import { accessSync, constants, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import postgres from 'postgres';
import { createPool, type Sql } from '../core/db.js';
import type { JsonObject } from '../core/hash.js';
import type { Logger } from '../core/log.js';
import { migrate, MIGRATIONS_DIR } from '../core/migrate.js';
import { verifyAuditChain } from '../gate/audit.js';
import type { ClaudeCredentials } from '../core/lanes.js';
import { sentinelPresent } from '../halt/sentinel.js';
import { planLaneLabel } from '../llmproxy/store.js';
import { recordCheck } from './checks.js';

export interface ScenarioRun {
  ok: boolean;
  scenario: string;
  /** Failed checks and the abort reason, short. */
  failures: string[];
  /** Settled model calls in the scratch ledger and their weighted plan tokens (llmproxy/usage.ts, D-104). */
  ledger: { calls: number; tokens: number };
  /** Plan windows the provider reported during the run (`7d allowed 57%`); empty on cassettes. */
  plan: string[];
  ms: number;
}

/** Runs one replay scenario against a fresh scratch database on `serverUrl`'s server, then drops it. */
export async function runScratchScenario(o: { serverUrl: string; name: string; mode: 'cassette' | 'live';
  live?: { credentials: ClaudeCredentials; geminiKey: string | null; claudeBin?: string }; log: Logger }): Promise<ScenarioRun> {
  const started = Date.now();
  const { loadScenario } = await import('../cli/replay/scenario.js');
  const { runScenario } = await import('../cli/replay/run.js');
  const scenario = loadScenario(o.name);
  const dbName = `sbrain_selftest_${randomBytes(6).toString('hex')}`;
  const admin = postgres(o.serverUrl, { max: 1, onnotice: () => {} });
  await admin.unsafe(`CREATE DATABASE ${dbName}`);
  await admin.end();
  const url = new URL(o.serverUrl);
  url.pathname = `/${dbName}`;
  const sql = createPool({ url: url.toString(), role: 'sbrain_serve', max: 10 });
  const workDir = mkdtempSync(join(tmpdir(), `sbrain-selftest-${scenario.name}-`));
  try {
    await migrate(sql);
    const r = await runScenario({ scenario, sql, mode: o.mode, workDir, log: o.log, progress: () => {},
      ...(o.live ? { live: o.live } : {}) });
    const [l] = await sql<{ calls: number; tokens: string | null }[]>`
      SELECT count(*)::int AS calls, sum(tokens)::text AS tokens FROM ledger WHERE kind = 'settle'`;
    // The plan windows the provider reported during the run: a live run refused by plan shedding (D-207) says so.
    const plan = (await sql<{ lane: string; account: string; w: string; status: string | null; u: number | null }[]>`
      SELECT lane, account, window_name AS w, status, utilization AS u FROM plan_windows ORDER BY lane, account, window_name`)
      .map((p) => `${planLaneLabel(p.lane, p.account)}${p.w} ${p.status ?? '?'}${p.u === null ? '' : ` ${Math.round(p.u * 100)}%`}`);
    const failures = [...(r.aborted ? [`aborted: ${r.aborted.slice(0, 160)}`] : []),
      ...r.checks.filter((c) => !c.ok).map((c) => `${c.at}: ${c.check}`.slice(0, 160))];
    return { ok: r.ok, scenario: scenario.name, failures,
      ledger: { calls: l?.calls ?? 0, tokens: Number(l?.tokens ?? 0) }, plan,
      ms: Date.now() - started };
  } finally {
    await sql.end({ timeout: 5 });
    const a = postgres(o.serverUrl, { max: 1, onnotice: () => {} });
    await a.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => undefined);
    await a.end();
    rmSync(workDir, { recursive: true, force: true });
  }
}

export interface SelftestCheck {
  check: string;
  ok: boolean;
  detail: string;
}

export interface SelftestResult {
  ok: boolean;
  checks: SelftestCheck[];
}

function writable(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** sbrain selftest. `sql` is the instance database; scenarios run on scratch databases of the same server. */
export async function selftest(o: { sql: Sql; serverUrl: string; dataDir: string; haltSentinel: string; all?: boolean;
  log: Logger; record?: boolean }): Promise<SelftestResult> {
  const started = Date.now();
  const checks: SelftestCheck[] = [];
  const add = (check: string, ok: boolean, detail: string): void => { checks.push({ check, ok, detail }); };
  try {
    const [v] = await o.sql<{ v: number | null }[]>`SELECT max(version) AS v FROM schema_migrations`;
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).length;
    add('database reachable, no pending migration', (v?.v ?? 0) === files, `schema ${v?.v ?? 0}, code ${files}`);
    const chain = await verifyAuditChain(o.sql);
    add('audit chain verifies', chain.ok, chain.ok ? `${chain.rows} rows` : `broken at ${chain.broken?.seq} (${chain.broken?.reason})`);
    const [h] = await o.sql<{ level: string }[]>`SELECT coalesce(value->>'level', 'none') AS level FROM system_flags WHERE key = 'halt'`;
    const sentinel = sentinelPresent(o.haltSentinel);
    add('not halted', (h?.level ?? 'none') === 'none' && !sentinel, `flag ${h?.level ?? 'none'}, sentinel ${sentinel ? 'present' : 'absent'}`);
    add('data dir writable', writable(o.dataDir), o.dataDir);
    add('halt directory writable', writable(dirname(o.haltSentinel)), dirname(o.haltSentinel));
  } catch (err) {
    add('instance checks', false, err instanceof Error ? (err as NodeJS.ErrnoException).code ?? err.name : 'unknown');
  }
  const { listScenarios } = await import('../cli/replay/scenario.js');
  for (const name of o.all ? listScenarios() : ['main-flow']) {
    try {
      const r = await runScratchScenario({ serverUrl: o.serverUrl, name, mode: 'cassette', log: o.log });
      add(`scenario ${name} on cassettes`, r.ok, r.ok ? `${Math.round(r.ms / 100) / 10} s` : r.failures.join('; '));
    } catch (err) {
      add(`scenario ${name} on cassettes`, false, err instanceof Error ? err.message.slice(0, 160) : 'unknown');
    }
  }
  const ok = checks.every((c) => c.ok);
  if (o.record !== false) {
    const detail: JsonObject = { checks: checks.length, failed: checks.filter((c) => !c.ok).map((c) => c.check).join('; ').slice(0, 300),
      ms: Date.now() - started, ...(ok ? {} : { error: `${checks.filter((c) => !c.ok).length} check(s) failed` }) };
    await recordCheck(o.sql, { kind: 'selftest', ok, detail }).catch(() => undefined);
  }
  return { ok, checks };
}

/**
 * The nightly live run's ceiling in weighted plan tokens. §13.2 says ≤ $0.50; on the subscription budgets are plan
 * tokens (D-104), and the case tree's $1.50 became 400k (D-140), so a third of it [ASSUMPTION]. The fixture Lead
 * spends nothing; Q-read, the CoS and the Writer do. Above it the run fails even when every check passed.
 */
export const NIGHTLY_MAX_TOKENS = 150_000;

/** sbrain nightly: main-flow with live models. Records `nightly_live`. */
export async function nightly(o: { sql: Sql; serverUrl: string; live: { credentials: ClaudeCredentials; geminiKey: string | null; claudeBin?: string };
  log: Logger; scenario?: string }): Promise<ScenarioRun & { overBudget: boolean }> {
  let r: ScenarioRun;
  try {
    r = await runScratchScenario({ serverUrl: o.serverUrl, name: o.scenario ?? 'main-flow', mode: 'live', live: o.live, log: o.log });
  } catch (err) {
    r = { ok: false, scenario: o.scenario ?? 'main-flow', failures: [err instanceof Error ? err.message.slice(0, 160) : 'unknown'],
      ledger: { calls: 0, tokens: 0 }, plan: [], ms: 0 };
  }
  const overBudget = r.ledger.tokens > NIGHTLY_MAX_TOKENS;
  const ok = r.ok && !overBudget;
  await recordCheck(o.sql, { kind: 'nightly_live', ok, detail: { scenario: r.scenario, calls: r.ledger.calls,
    tokens: r.ledger.tokens, ms: r.ms, plan: r.plan.join(', '), failed: r.failures.join('; ').slice(0, 300),
    ...(ok ? {} : { error: overBudget ? `over budget (${r.ledger.tokens} tokens)` : `${r.failures.length} failure(s)` }) } })
    .catch(() => undefined);
  return { ...r, overBudget };
}
