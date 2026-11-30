// `sbrain dev`: the local development loop (issue #14; README "Development"). macOS (OrbStack or Docker Desktop) and
// Linux. `scripts/dev` wraps it with a pinned Node 24 for machines that don't have one.
//
//   dev up [--no-serve] [--connectors]   Postgres 18 + pgvector in Docker (reuses `sbrain-pg` on network `sbrain-dev`,
//                                        creates it if missing), database `sbrain_dev`, migrations, the synthetic
//                                        world and its repo mirrors (`sim seed`), the agent image if missing, then
//                                        `sbrain serve` with the dev env
//   dev run <command> [args]             any CLI command against the dev database (`dev run sim say …`, `dev run trace …`)
//   dev env                              the non-secret variables, as `export` lines, to run `sbrain` by hand
//
// Why `serve` runs on the host and not in a container (D-154): the Lead runs in its own `sbrain-agent`
// container, started through the Docker CLI, and bind-mounts its checkout from the host; the step runner spawns the
// `claude` binary. Both are simplest on the host: a containerized `serve` would need the Docker socket mounted (root on
// the host) and the checkout paths to exist identically on both sides. The Lead container reaches the proxy and the
// MCP endpoint on the host's loopback through `host.docker.internal` (OrbStack and Docker Desktop provide it).
//
// Secrets: `~/.config/2ndbrain/dev.env` (or SBRAIN_DEV_ENV) is read into this process's env only, never printed.
// Variables already set in the environment win.

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Logger } from '../core/log.js';

const run = promisify(execFile);

export const DEV_USAGE = `usage: sbrain dev <command>
  up [--no-serve] [--connectors]   start Postgres, migrate, seed the synthetic world, build the agent image, run serve
  run <command> [args]             run a CLI command against the dev database (e.g. dev run sim tail)
  env                              print the dev environment (no secrets) as export lines`;

export const PG_CONTAINER = 'sbrain-pg';
export const PG_NETWORK = 'sbrain-dev';
/** pgvector/pgvector:pg18 (PostgreSQL 18 + pgvector), multi-arch index digest, pulled 2026-11-29. */
export const PG_IMAGE = 'pgvector/pgvector:pg18@sha256:38681dc6eaf55308e2a4c6de392d131652dcfac70e1263e35cd9b5ea3fe39782';
export const PG_HOST_PORT = 55432;
export const DEV_DB = 'sbrain_dev';
export const AGENT_IMAGE = 'sbrain-agent:dev';
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** Parses a dotenv file: `NAME=value` lines, optional quotes, `#` comments. Values are never logged. */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2] ?? '';
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1] ?? ''] = v;
  }
  return out;
}

/** Loads the dev secrets file into `env` (existing variables win). Returns the names loaded. */
export function loadDevSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  const file = env['SBRAIN_DEV_ENV'] ?? join(homedir(), '.config', '2ndbrain', 'dev.env');
  if (!existsSync(file)) return [];
  const loaded: string[] = [];
  for (const [k, v] of Object.entries(parseDotenv(readFileSync(file, 'utf8')))) {
    if (env[k] === undefined) {
      env[k] = v;
      loaded.push(k);
    }
  }
  return loaded;
}

async function docker(args: readonly string[]): Promise<string> {
  const { stdout } = await run('docker', [...args], { maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

async function dockerOk(args: readonly string[]): Promise<boolean> {
  try {
    await docker(args);
    return true;
  } catch {
    return false;
  }
}

/** Starts (or reuses) the dev Postgres container and returns a URL this host can reach, for `db`. */
export async function ensurePostgres(log: Logger, db = DEV_DB): Promise<string> {
  if (!(await dockerOk(['network', 'inspect', PG_NETWORK]))) await docker(['network', 'create', PG_NETWORK]);
  const state = await docker(['inspect', '-f', '{{.State.Running}}', PG_CONTAINER]).catch(() => null);
  if (state === null) {
    log.info('creating the dev Postgres container', { name: PG_CONTAINER, port: PG_HOST_PORT });
    await docker(['run', '-d', '--name', PG_CONTAINER, '--network', PG_NETWORK, '-e', 'POSTGRES_USER=sbrain',
      '-e', 'POSTGRES_PASSWORD=sbrain', '-e', 'POSTGRES_DB=postgres', '-p', `127.0.0.1:${PG_HOST_PORT}:5432`,
      '-v', 'sbrain-pg-data:/var/lib/postgresql', PG_IMAGE]);
  } else if (state !== 'true') {
    await docker(['start', PG_CONTAINER]);
  }
  for (let i = 0; ; i++) {
    if (await dockerOk(['exec', PG_CONTAINER, 'pg_isready', '-U', 'sbrain', '-d', 'postgres'])) break;
    if (i >= 60) throw new Error('the dev Postgres did not become ready');
    await new Promise((r) => setTimeout(r, 500));
  }
  const exists = await docker(['exec', PG_CONTAINER, 'psql', '-U', 'sbrain', '-d', 'postgres', '-Atc',
    `SELECT 1 FROM pg_database WHERE datname = '${db}'`]);
  if (exists !== '1') await docker(['exec', PG_CONTAINER, 'psql', '-U', 'sbrain', '-d', 'postgres', '-c', `CREATE DATABASE ${db}`]);
  // A published port is reachable everywhere; otherwise the container's address on the dev network (OrbStack and
  // Linux route it from the host; Docker Desktop doesn't, which is why a created container publishes a port).
  const published = await docker(['port', PG_CONTAINER, '5432/tcp']).catch(() => '');
  const hostPort = /:(\d+)\s*$/m.exec(published.split('\n')[0] ?? '')?.[1];
  const host = hostPort ? `127.0.0.1:${hostPort}`
    : `${await docker(['inspect', '-f', `{{(index .NetworkSettings.Networks "${PG_NETWORK}").IPAddress}}`, PG_CONTAINER])}:5432`;
  return `postgres://sbrain:sbrain@${host}/${db}`;
}

/** The dev settings every `dev` command uses (no secrets). Existing variables win. */
export function devEnv(dbUrl: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const dataDir = env['SBRAIN_DATA_DIR'] ?? join(homedir(), '.local', 'share', 'sbrain', 'dev');
  return {
    SBRAIN_ENV: 'dev',
    SBRAIN_INSTANCE: env['SBRAIN_INSTANCE'] ?? 'dev',
    SBRAIN_CRED_DB_URL: env['SBRAIN_CRED_DB_URL'] ?? dbUrl,
    SBRAIN_DATA_DIR: dataDir,
    SBRAIN_MIRRORS_DIR: env['SBRAIN_MIRRORS_DIR'] ?? join(dataDir, 'mirrors'),
    SBRAIN_HALT_SENTINEL: env['SBRAIN_HALT_SENTINEL'] ?? join(dataDir, 'halt', 'HALT'), // /run is not writable on macOS
    SBRAIN_TELEGRAM_SESSION_FILE: env['SBRAIN_TELEGRAM_SESSION_FILE'] ?? join(dataDir, 'secrets', 'telegram.session'),
  };
}

async function ensureAgentImage(log: Logger): Promise<void> {
  if (await dockerOk(['image', 'inspect', AGENT_IMAGE])) return;
  log.info('building the agent image', { image: AGENT_IMAGE });
  await docker(['build', '-t', AGENT_IMAGE, join(REPO_ROOT, 'agent-image')]);
}

export async function runDev(argv: readonly string[], log: Logger): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === 'up') {
    const bad = rest.filter((a) => a !== '--no-serve' && a !== '--connectors');
    if (bad.length > 0) {
      process.stderr.write(`${DEV_USAGE}\n`);
      return 64;
    }
    const loaded = loadDevSecrets();
    log.info('dev secrets loaded', { count: loaded.length }); // names and values are never logged
    const url = await ensurePostgres(log);
    Object.assign(process.env, devEnv(url));
    mkdirSync(process.env['SBRAIN_DATA_DIR'] ?? '.', { recursive: true });
    const { loadInstanceConfig } = await import('../core/config.js');
    const { createPool } = await import('../core/db.js');
    const { migrate } = await import('../core/migrate.js');
    const { runSim } = await import('./sim.js');
    const cfg = loadInstanceConfig();
    const sql = createPool({ url, role: 'sbrain_deploy', max: 2 });
    try {
      const applied = await migrate(sql);
      log.info('migrations applied', { count: applied.length });
      const code = await runSim(['seed'], sql, { out: (l) => log.info(l), err: (l) => log.error(l), env: 'dev',
        dataDir: cfg.dataDir, mirrorsDir: cfg.mirrorsDir });
      if (code !== 0) return code;
    } finally {
      await sql.end();
    }
    await ensureAgentImage(log);
    if (rest.includes('--no-serve')) return 0;
    const { main } = await import('../serve.js');
    return main(rest.filter((a) => a === '--connectors'));
  }
  if (cmd === 'run' && rest.length > 0) {
    // `dev run attach pl:<p>` needs the subscription token (CLAUDE_CODE_OAUTH_TOKEN) like serve does.
    loadDevSecrets();
    Object.assign(process.env, devEnv(await ensurePostgres(log)));
    const { main } = await import('./main.js');
    return main(rest);
  }
  if (cmd === 'env' && rest.length === 0) {
    for (const [k, v] of Object.entries(devEnv(await ensurePostgres(log)))) process.stdout.write(`export ${k}='${v}'\n`);
    return 0;
  }
  process.stderr.write(`${DEV_USAGE}\n`);
  return cmd === undefined || cmd === 'help' ? 0 : 64;
}
