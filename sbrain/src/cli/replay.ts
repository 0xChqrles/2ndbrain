// `sbrain replay <scenario|all> [--llm cassette|live|record] [--keep] [--verbose]` (ARCHITECTURE.md §13.2; issue #16):
// runs scenarios from fixtures/scenarios/ through the real serve composition on a scratch database (src/cli/replay/).
//
//   --llm cassette   (default; what CI runs) step traffic from the scenario's cassettes; a miss fails the scenario
//   --llm live       live models through the metering proxy, nothing recorded (spends plan tokens)
//   --llm record     live, and rewrite the scenario's cassettes (spends plan tokens: run only when asked)
//   --llm update     replay the cassettes there are, record only the missing ones live (after a charter edit)
//   --keep           keep the scratch database and work directory, and print how to `sbrain trace` the messages
//
// The scratch database `sbrain_replay_<hex>` is created on the server of the db-url credential (in dev: `scripts/dev run
// replay …`), migrated, seeded with the synthetic world, and dropped afterwards. The Lead is always the fixture engine
// and Telegram is a local mock: a replay sends nothing to anyone. Live modes read the lanes (core/lanes.ts: the Claude
// credentials and gemini-api-key; dev: ~/.config/2ndbrain/dev.env, loaded into this process only and never printed).
// With the gemini-plan lane (SBRAIN_AGY_BIN and SBRAIN_AGY_HOME, D-354) the Writer runs on the owner's Google AI plan
// through agy, else on the Gemini key.

import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import type { Logger } from '../core/log.js';
import type { AgentsMode } from './replay/agents.js';
import type { LlmMode, ReplayResult } from './replay/run.js';

export const REPLAY_USAGE = `usage: sbrain replay <scenario|all> [--llm cassette|live|record|update] [--agents fixture|live|record] [--keep] [--verbose]
  <scenario>   a name under fixtures/scenarios/ (main-flow, s-stale, s-halt, …) or a path to a .json file
  --llm        cassette (default, CI): recorded step traffic, a miss fails; live: live models, nothing recorded;
               record: live models, and the scenario's cassettes are rewritten (spends plan tokens);
               update: replay the cassettes there are and record only the missing ones
  --agents     fixture (default, CI): agent sessions from their recorded agent cassettes, else the scenario's scripts;
               live: on Claude Code; record: live, and the scenario's agent cassettes are rewritten (spends plan tokens)
  --keep       keep the scratch database and print how to trace its messages
  --verbose    list every check, not only the failures`;

export interface ReplayIo {
  out: (line: string) => void;
  err: (line: string) => void;
  log: Logger;
  env?: NodeJS.ProcessEnv;
}

export async function runReplay(argv: readonly string[], io: ReplayIo): Promise<number> {
  const env = io.env ?? process.env;
  let mode: LlmMode = 'cassette';
  let agents: AgentsMode = 'fixture';
  let keep = false;
  let verbose = false;
  const targets: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (a === '--llm') {
      const m = argv[++i];
      if (m !== 'cassette' && m !== 'live' && m !== 'record' && m !== 'update') return usage(io, '--llm takes cassette, live, record or update');
      mode = m;
    } else if (a === '--agents') {
      const m = argv[++i];
      if (m !== 'fixture' && m !== 'live' && m !== 'record') return usage(io, '--agents takes fixture, live or record');
      agents = m;
    } else if (a === '--keep') keep = true;
    else if (a === '--verbose') verbose = true;
    else if (a.startsWith('-')) return usage(io, `unknown option ${a}`);
    else targets.push(a);
  }
  if (targets.length !== 1) return usage(io, 'name one scenario, or all');

  const { listScenarios, loadScenario } = await import('./replay/scenario.js');
  const names = targets[0] === 'all' ? listScenarios() : [targets[0] ?? ''];
  const scenarios = names.map((n) => loadScenario(n));

  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const cfg = loadInstanceConfig(env);
  let live: { credentials: import('../core/lanes.js').ClaudeCredentials; geminiKey: string | null; claudeBin?: string;
    agy?: import('../core/lanes.js').AgyLaneConfig | null } | undefined;
  if (mode !== 'cassette' || agents !== 'fixture') {
    if (cfg.env === 'dev') {
      const { loadDevSecrets } = await import('./dev.js');
      loadDevSecrets(env);
    }
    const { claudeCredentials, loadLanes, NO_CLAUDE_PLAN } = await import('../core/lanes.js');
    const lanes = await loadLanes(cfg, env);
    // the step routes run on the plans only (plan L6, D-289): a Console key alone is not enough
    const credentials = claudeCredentials(lanes, { plansOnly: true });
    if (Object.keys(credentials).length === 0) {
      io.err(`--llm live/record needs a Claude plan: ${NO_CLAUDE_PLAN}`);
      return 78;
    }
    live = { credentials, geminiKey: lanes.gemini?.key ?? null, agy: lanes.agy, ...(env['SBRAIN_CLAUDE_BIN'] ? { claudeBin: env['SBRAIN_CLAUDE_BIN'] } : {}) };
    if (lanes.agy) io.err(`the Writer runs on gemini-plan (agy ${lanes.agy.bin})`);
    else if (live.geminiKey === null) io.err('warning: no gemini-plan lane (SBRAIN_AGY_BIN, SBRAIN_AGY_HOME) and no Gemini key (credential gemini-api-key; GEMINI_API_KEY in dev): Writer calls will fail');
  }

  const serverUrl = env['SBRAIN_REPLAY_DATABASE_URL'] ?? await readCredential('db-url', cfg, env);
  const { createPool } = await import('../core/db.js');
  const { migrate } = await import('../core/migrate.js');
  const { formatResult, runScenario } = await import('./replay/run.js');
  let failed = 0;
  for (const scenario of scenarios) {
    const dbName = `sbrain_replay_${randomBytes(6).toString('hex')}`;
    const admin = postgres(serverUrl, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const url = new URL(serverUrl);
    url.pathname = `/${dbName}`;
    const sql = createPool({ url: url.toString(), role: 'sbrain_serve', max: 10 });
    const workDir = mkdtempSync(join(tmpdir(), `sbrain-replay-${scenario.name}-`));
    let r: ReplayResult;
    try {
      await migrate(sql);
      io.out(`${scenario.name}: ${scenario.about.split('. ')[0] ?? ''}`);
      r = await runScenario({ scenario, sql, mode, workDir, log: verbose ? io.log : quiet(io.log), progress: (l) => io.out(`  ${l}`),
        agents, ...(live ? { live } : {}) });
    } finally {
      await sql.end({ timeout: 5 });
      if (!keep) {
        const a = postgres(serverUrl, { max: 1, onnotice: () => {} });
        await a.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
        await a.end();
        rmSync(workDir, { recursive: true, force: true });
      }
    }
    for (const line of formatResult(r, verbose)) io.out(line);
    if (mode === 'record' || mode === 'update') io.out(`  cassettes in ${r.cassetteDir}`);
    if (keep) {
      io.out(`  kept database ${dbName} and ${workDir}`);
      for (const [name, id] of Object.entries(r.events)) io.out(`  message ${name}: SBRAIN_CRED_DB_URL=${redact(url)} sbrain trace ${id}`);
    }
    if (!r.ok) failed++;
  }
  if (scenarios.length > 1) io.out(`${scenarios.length - failed}/${scenarios.length} scenarios passed`);
  return failed === 0 ? 0 : 1;
}

/** Warnings and errors only (the per-module info lines are for --verbose). */
function quiet(log: Logger): Logger {
  return { debug() {}, info() {}, warn: (m, f) => log.warn(m, f), error: (m, f) => log.error(m, f) };
}

function redact(url: URL): string {
  const u = new URL(url.toString());
  if (u.password) u.password = '***';
  return u.toString();
}

function usage(io: ReplayIo, why: string): number {
  io.err(`${why}\n${REPLAY_USAGE}`);
  return 64;
}
