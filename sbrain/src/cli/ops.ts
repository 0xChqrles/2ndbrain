// The ops commands (M4; ARCHITECTURE.md §13.1, §13.4; deploy/systemd runs them from timers):
//
//   sbrain status                       one screen: serve, halt, cards, jobs, alerts, checks, connectors, lanes, plan windows
//   sbrain selftest [--all]             instance checks + the main-flow scenario (or all) on cassettes; exit 1 on failure
//   sbrain backup                       pg_dump + restic snapshot off-box (SBRAIN_BACKUP_REPO, credential backup-password)
//   sbrain restore-test [--keep]        restore the latest snapshot into a scratch database and check it
//   sbrain nightly                      the main-flow scenario with live models (plan tokens); exit 1 on failure
//   sbrain heartbeat                    ping SBRAIN_HEARTBEAT_URL when the box is healthy (dead-man)
//   sbrain ops arm                      arm the dead-man rows of every scheduled job (provision.sh, once)
//   sbrain ops check <kind> ok|fail     record a check by hand (testing the alert path)

import type { Logger } from '../core/log.js';

export const OPS_USAGE = `usage: sbrain status
       sbrain selftest [--all]
       sbrain backup
       sbrain restore-test [--keep]
       sbrain nightly
       sbrain heartbeat
       sbrain ops arm | check <kind> ok|fail`;

interface Io {
  out: (l: string) => void;
  err: (l: string) => void;
  log: Logger;
  env?: NodeJS.ProcessEnv;
}

export async function runOps(command: string, argv: readonly string[], io: Io): Promise<number> {
  const env = io.env ?? process.env;
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const cfg = loadInstanceConfig(env);
  if (cfg.env === 'dev') {
    const { loadDevSecrets } = await import('./dev.js');
    loadDevSecrets(env);
  }
  const dbUrl = await readCredential('db-url', cfg, env);
  const sql = createPool({ url: dbUrl, role: 'sbrain_deploy', max: 3 });
  try {
    switch (command) {
      case 'status': {
        const { statusLines } = await import('../ops/status.js');
        const { instanceHeadroomConfig } = await import('../llmproxy/headroom.js');
        for (const l of await statusLines(sql, new Date(), await instanceHeadroomConfig(cfg, env))) io.out(l);
        return 0;
      }
      case 'selftest': {
        if (argv.some((a) => a !== '--all')) return usage(io);
        const { selftest } = await import('../ops/selftest.js');
        const { haltSentinelPath } = await import('../halt/sentinel.js');
        const r = await selftest({ sql, serverUrl: env['SBRAIN_REPLAY_DATABASE_URL'] ?? dbUrl, dataDir: cfg.dataDir,
          haltSentinel: haltSentinelPath(env), all: argv.includes('--all'), log: quiet(io.log) });
        for (const c of r.checks) io.out(`${c.ok ? 'ok  ' : 'FAIL'} ${c.check}: ${c.detail}`);
        io.out(r.ok ? 'selftest passed' : 'selftest FAILED');
        return r.ok ? 0 : 1;
      }
      case 'backup':
      case 'restore-test': {
        if (command === 'backup' ? argv.length > 0 : argv.some((a) => a !== '--keep')) return usage(io);
        const c = await backupConfig(env, cfg, dbUrl, io.log);
        if (typeof c === 'string') {
          io.err(c);
          return 78;
        }
        const { backup, restoreTest } = await import('../ops/backup.js');
        if (command === 'backup') {
          const r = await backup(c, sql);
          io.out(r.ok ? `backup ok: snapshot ${r.snapshot}, dump ${r.manifest?.dump_bytes} bytes, audit seq ${r.manifest?.audit_head?.seq ?? '-'}`
            : `backup FAILED: ${r.error}`);
          return r.ok ? 0 : 1;
        }
        const r = await restoreTest(c, sql, { keep: argv.includes('--keep') });
        for (const k of r.checks) io.out(`${k.ok ? 'ok  ' : 'FAIL'} ${k.check}: ${k.detail}`);
        io.out(r.ok ? `restore test passed (snapshot ${r.snapshot})` : `restore test FAILED${r.error ? `: ${r.error}` : ''}`);
        return r.ok ? 0 : 1;
      }
      case 'nightly': {
        if (argv.length > 0) return usage(io);
        const { claudeCredentials, loadLanes, NO_CLAUDE_PLAN } = await import('../core/lanes.js');
        const lanes = await loadLanes(cfg, env);
        // the step routes run on the plans only (plan L6, D-289): a Console key alone is not enough
        const credentials = claudeCredentials(lanes, { plansOnly: true });
        if (Object.keys(credentials).length === 0) {
          io.err(`nightly needs a Claude plan: ${NO_CLAUDE_PLAN}`);
          return 78;
        }
        const { nightly, NIGHTLY_MAX_TOKENS } = await import('../ops/selftest.js');
        const r = await nightly({ sql, serverUrl: env['SBRAIN_REPLAY_DATABASE_URL'] ?? dbUrl, log: quiet(io.log),
          live: { credentials, geminiKey: lanes.gemini?.key ?? null, ...(env['SBRAIN_CLAUDE_BIN'] ? { claudeBin: env['SBRAIN_CLAUDE_BIN'] } : {}) } });
        for (const f of r.failures) io.out(`FAIL ${f}`);
        io.out(`nightly ${r.scenario}: ${r.ok && !r.overBudget ? 'passed' : 'FAILED'}; ${r.ledger.calls} model calls, `
          + `${r.ledger.tokens} weighted tokens (ceiling ${NIGHTLY_MAX_TOKENS}), ${Math.round(r.ms / 1000)} s`
          + `${r.plan.length > 0 ? `; plan windows: ${r.plan.join(', ')}` : ''}`);
        return r.ok && !r.overBudget ? 0 : 1;
      }
      case 'heartbeat': {
        if (argv.length > 0) return usage(io);
        const { heartbeat } = await import('../ops/status.js');
        const r = await heartbeat({ sql, url: env['SBRAIN_HEARTBEAT_URL'] || null });
        io.out(`heartbeat: ${r.healthy ? 'healthy' : 'UNHEALTHY'}; ${r.pinged ? 'pinged' : 'not pinged'} (${r.reason})`);
        return r.healthy ? 0 : 1;
      }
      case 'ops': {
        const { armExpectations, CHECK_KINDS, isCheckKind, recordCheck } = await import('../ops/checks.js');
        if (argv[0] === 'arm' && argv.length === 1) {
          const armed = await armExpectations(sql, CHECK_KINDS);
          io.out(armed.length === 0 ? 'already armed' : `armed: ${armed.join(', ')}`);
          return 0;
        }
        if (argv[0] === 'check' && argv.length === 3 && isCheckKind(argv[1] ?? '') && (argv[2] === 'ok' || argv[2] === 'fail')) {
          await recordCheck(sql, { kind: argv[1] as Parameters<typeof recordCheck>[1]['kind'], ok: argv[2] === 'ok',
            detail: { by: 'owner:cli', ...(argv[2] === 'fail' ? { error: 'recorded by hand' } : {}) } });
          io.out(`recorded ${argv[1]} ${argv[2]}`);
          return 0;
        }
        return usage(io);
      }
      default:
        return usage(io);
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
}

type Cfg = ReturnType<typeof import('../core/config.js').loadInstanceConfig>;

async function backupConfig(env: NodeJS.ProcessEnv, cfg: Cfg, dbUrl: string, log: Logger)
  : Promise<import('../ops/backup.js').BackupConfig | string> {
  const { readCredential } = await import('../core/config.js');
  const repo = env['SBRAIN_BACKUP_REPO'];
  if (!repo) return 'SBRAIN_BACKUP_REPO is not set (a restic repository: rest:https://…, s3:…, sftp:…, or a path)';
  const password = await readCredential('backup-password', cfg, env).catch(() => null);
  if (!password) return 'no backup password (credential backup-password; SBRAIN_CRED_BACKUP_PASSWORD in dev)';
  const { parseDotenv } = await import('./dev.js');
  const targetEnv = parseDotenv(await readCredential('backup-env', cfg, env).catch(() => ''));
  return { instance: cfg.instance, dbUrl, dataDir: cfg.dataDir, knowledgeDir: cfg.knowledgeDir, repo, password, targetEnv, log,
    ...(env['SBRAIN_RESTIC'] ? { restic: env['SBRAIN_RESTIC'] } : {}),
    ...(env['SBRAIN_PG_DUMP'] ? { pgDump: env['SBRAIN_PG_DUMP'] } : {}),
    ...(env['SBRAIN_PG_RESTORE'] ? { pgRestore: env['SBRAIN_PG_RESTORE'] } : {}),
    appendOnly: env['SBRAIN_BACKUP_APPEND_ONLY'] === '1' };
}

function quiet(log: Logger): Logger {
  return { debug() {}, info() {}, warn: (m, f) => log.warn(m, f), error: (m, f) => log.error(m, f) };
}

function usage(io: Io): number {
  io.err(OPS_USAGE);
  return 64;
}
