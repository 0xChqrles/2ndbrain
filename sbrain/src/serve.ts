// `sbrain serve`: every M0 module in one process with one Postgres pool (D-113; docs/m0-runtime.md "Process model").
//
//   metering proxy  HTTP on SBRAIN_LLMPROXY_HOST:PORT (127.0.0.1:8790); the step runner's `claude` children and the
//                   Lead containers (via host.docker.internal) meter through it; the Google route holds the Gemini key
//   gate MCP        HTTP on SBRAIN_GATE_MCP_HOST:PORT (127.0.0.1:8791) /mcp; the Leads' consult_reply and memory tools
//   orch            the job worker with the real ports: steps = createStepPorts(routed claude-cli + gemini engine),
//                   consulter = gate + Lead harness (src/serve/consulter.ts), notifier = the cockpit's deliver()
//   cockpit         Telegram long polling and card delivery (optional: without a bot token, cards stay undelivered)
//   halt watcher    one per process: kills every registered child (claude steps, Lead containers) on the sentinel
//   connectors      `--connectors`: one per active slack / telegram_user source, in this process
//
// One GateDeps object (registry, owner time zone, halt sentinel, clock) is shared by orch, the cockpit and the MCP
// endpoint: the card the cockpit re-renders must hash like the one the proposer stored. SIGTERM/SIGINT stop it:
// new work stops at once, running jobs get a grace period, then model children are killed.
//
// Config (dev: SBRAIN_ENV=dev and plain env vars; prod: systemd credentials): credential db-url; CLAUDE_CODE_OAUTH_TOKEN
// (credential claude-oauth-token); gemini-api-key (GEMINI_API_KEY); telegram-bot-token (TELEGRAM_BOT_TOKEN) with
// SBRAIN_TELEGRAM_OWNER_ID / TELEGRAM_OWNER_ID; SBRAIN_HALT_SENTINEL; SBRAIN_DATA_DIR; SBRAIN_MIRRORS_DIR;
// SBRAIN_CLAUDE_BIN (default `claude`); SBRAIN_AGENT_IMAGE (default sbrain-agent:dev); SBRAIN_STEP_CASSETTES=<dir>
// with SBRAIN_STEP_CASSETTE_MODE=record|update|replay to record or replay the step traffic (stable ids).

import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { startCockpit, type CockpitHandle } from './cockpit/cockpit.js';
import type { TelegramApi } from './cockpit/telegram.js';
import { killAll } from './core/children.js';
import { OffsetClock } from './core/clock.js';
import type { Sql } from './core/db.js';
import type { EntryMain } from './core/entry.js';
import { createLogger, type Logger } from './core/log.js';
import { gateRegistry } from './gate/actions.js';
import type { GateDeps } from './gate/gateway.js';
import { createMcpServer, MCP_PATH } from './gate/mcp.js';
import { startHaltWatcher } from './halt/watch.js';
import type { LeadEngine, LeadResult } from './harness/lead.js';
import { createMeteringProxy } from './llmproxy/proxy.js';
import { pgMeterStore } from './llmproxy/store.js';
import type { Notifier } from './orch/ports.js';
import { startOrch, type StartOrchOptions } from './orch/start.js';
import type { StepEngine } from './runner/engine.js';
import { createStepPorts } from './runner/ports.js';
import { createLeadConsulter } from './serve/consulter.js';

export interface ServeOptions {
  sql: Sql;
  env: 'dev' | 'prod';
  log: Logger;
  haltSentinel: string;
  dataDir: string;
  mirrorsDir: string;
  /** The step engine for Q-reader, CoS and Writer (live: routed claude-cli + gemini; CI: cassettes). */
  stepEngine: StepEngine;
  /** The Lead engine (live: claude-cli in docker; CI: fixture). */
  leadEngine: LeadEngine;
  proxy: { host: string; port: number; googleApiKey?: string | null; upstream?: URL };
  mcp: { host: string; port: number };
  /** Without it no card is delivered (they stay pending; `sbrain trace` shows them). */
  telegram?: { api: TelegramApi; ownerId: number; ownerChatId: number; pollTimeoutSec?: number } | null;
  /** Owner time zone; default the `time_zone` owner setting, else UTC. */
  timeZone?: string;
  /** Orch tuning (tests). */
  orch?: Pick<StartOrchOptions, 'pollMs' | 'outboxMs' | 'sweepMs' | 'concurrency' | 'consultTimeoutMs'>;
  onLeadResult?: (caseId: string, r: LeadResult) => void;
  /** The clock shared by orch, the gate and the cockpit (tests). Default: the wall clock plus the dev sim offset. */
  clock?: OffsetClock;
  /** How long running jobs may finish after stop() before model children are killed. Default 20 s. */
  stopGraceMs?: number;
}

export interface Served {
  proxyUrl: string;
  mcpUrl: string;
  gate: GateDeps;
  stop(): Promise<void>;
}

async function listen(server: Server, host: string, port: number): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return (server.address() as AddressInfo).port;
}

const close = (server: Server): Promise<void> => new Promise((resolve) => {
  server.close(() => resolve());
  server.closeAllConnections();
});

/** Starts every module; rejects (having stopped what started) if the proxy, the MCP endpoint or the cockpit can't. */
export async function startServe(o: ServeOptions): Promise<Served> {
  const { sql, log } = o;
  const [tzRow] = await sql<{ tz: string | null }[]>`SELECT value #>> '{}' AS tz FROM owner_settings WHERE key = 'time_zone'`;
  // In dev the clock follows `sbrain sim clock` (orch refreshes it every outbox tick); start from the stored offset so
  // the first jobs don't run on the wall clock.
  const clock = o.clock ?? new OffsetClock();
  if (o.env === 'dev') {
    const [row] = await sql<{ offset_ms: string }[]>`SELECT offset_ms::text FROM sim_clock WHERE id`;
    clock.setOffset(Number(row?.offset_ms ?? 0));
  }
  const gate: GateDeps = { registry: gateRegistry(), timeZone: o.timeZone ?? tzRow?.tz ?? 'UTC', haltSentinel: o.haltSentinel,
    now: clock.now };
  const watcher = startHaltWatcher({ sentinel: o.haltSentinel, log });
  const servers: Server[] = [];
  let cockpit: CockpitHandle | null = null;
  const teardown = async (): Promise<void> => {
    await cockpit?.stop();
    await Promise.all(servers.map(close));
    watcher.stop();
  };
  try {
    const proxy = createMeteringProxy({ store: pgMeterStore(sql, { haltSentinel: o.haltSentinel }), log, haltSentinel: o.haltSentinel,
      ...(o.proxy.upstream ? { upstream: o.proxy.upstream } : {}),
      ...(o.proxy.googleApiKey ? { google: { apiKey: o.proxy.googleApiKey } } : {}) });
    servers.push(proxy);
    const proxyPort = await listen(proxy, o.proxy.host, o.proxy.port);
    const mcp = createMcpServer({ sql, gate, log });
    servers.push(mcp);
    const mcpPort = await listen(mcp, o.mcp.host, o.mcp.port);
    const loopback = (h: string): string => (h === '0.0.0.0' || h === '::' ? '127.0.0.1' : h);
    const proxyUrl = `http://${loopback(o.proxy.host)}:${proxyPort}`;
    const mcpUrl = `http://${loopback(o.mcp.host)}:${mcpPort}${MCP_PATH}`;

    if (o.telegram) {
      cockpit = startCockpit({ sql, gate, api: o.telegram.api, ownerId: o.telegram.ownerId, ownerChatId: o.telegram.ownerChatId,
        cursorFile: join(o.dataDir, 'cockpit', 'telegram.offset'), haltSentinel: o.haltSentinel, log, now: clock.now,
        ...(o.telegram.pollTimeoutSec === undefined ? {} : { pollTimeoutSec: o.telegram.pollTimeoutSec }) });
      await cockpit.ready;
    } else {
      log.warn('no Telegram bot configured: cards are not delivered');
    }
    const live = cockpit;
    const notifier: Notifier = {
      async deliver(n) {
        if (!live) return; // stays undelivered; a later serve with a cockpit does not re-notify (M0)
        const r = await live.deliver(n.id);
        if (r.status === 'skipped') log.warn('card not delivered', { notification: n.id, reason: r.reason });
      },
    };
    const steps = createStepPorts(o.stepEngine);
    const consulter = createLeadConsulter({ sql, gate, now: clock.now, engine: o.leadEngine, mcpUrl, mirrorsDir: o.mirrorsDir,
      checkoutDir: join(o.dataDir, 'checkouts'), log, ...(o.onLeadResult ? { onLeadResult: o.onLeadResult } : {}) });
    const orch = startOrch({ sql, gate, now: clock.now, log, github: null,
      steps: { qreader: steps.qreader, cos: steps.cos, writer: steps.writer, consulter, notifier },
      ...(o.env === 'dev' ? { simClock: clock } : {}), ...o.orch });
    log.info('serve started', { proxy: proxyUrl, mcp: mcpUrl, cockpit: live !== null, time_zone: gate.timeZone, env: o.env });

    return {
      proxyUrl, mcpUrl, gate,
      async stop() {
        const grace = setTimeout(() => {
          const killed = killAll();
          if (killed > 0) log.warn('stop: model children killed after the grace period', { killed });
        }, o.stopGraceMs ?? 20_000);
        try {
          await orch.stop();
        } finally {
          clearTimeout(grace);
        }
        await teardown();
        log.info('serve stopped');
      },
    };
  } catch (err) {
    await teardown();
    throw err;
  }
}

// ─────────────────────────────── entrypoint ───────────────────────────────

const USAGE = 'usage: sbrain serve [--connectors]';

export const main: EntryMain = async (argv) => {
  const log = createLogger('serve');
  const connectors = argv.includes('--connectors');
  if (argv.some((a) => a !== '--connectors')) {
    log.error(USAGE);
    return 64;
  }
  const { mkdirSync } = await import('node:fs');
  const { loadInstanceConfig, readCredential } = await import('./core/config.js');
  const { createPool } = await import('./core/db.js');
  const { haltSentinelPath } = await import('./halt/sentinel.js');
  const { geminiKey } = await import('./llmproxy/main.js');
  const { botTokenFromEnv, ownerIdsFromEnv } = await import('./cockpit/main.js');
  const { telegramBotApi } = await import('./cockpit/telegram.js');
  const { createRoutedEngine } = await import('./runner/routes.js');
  const { createClaudeCliEngine } = await import('./runner/claude-cli.js');
  const { createGeminiEngine } = await import('./runner/gemini.js');
  const { createCassetteEngine } = await import('./runner/cassette.js');
  const env = process.env;
  const cfg = loadInstanceConfig(env);
  const secret = async (name: string, devVar: string): Promise<string | null> => {
    try {
      return await readCredential(name, cfg, env);
    } catch {
      const v = env[devVar];
      return cfg.env === 'dev' && v ? v : null;
    }
  };
  const oauthToken = await secret('claude-oauth-token', 'CLAUDE_CODE_OAUTH_TOKEN');
  if (!oauthToken) {
    log.error('no Claude subscription token (credential claude-oauth-token; CLAUDE_CODE_OAUTH_TOKEN in dev)');
    return 78;
  }
  const port = (name: string, dflt: number): number => {
    const p = Number(env[name] ?? dflt);
    if (!Number.isInteger(p) || p < 0 || p > 65535) throw new Error(`${name} is not a port`);
    return p;
  };
  const proxyHost = env['SBRAIN_LLMPROXY_HOST'] ?? '127.0.0.1';
  const proxyPort = port('SBRAIN_LLMPROXY_PORT', 8790);
  const proxyUrl = `http://${proxyHost === '0.0.0.0' ? '127.0.0.1' : proxyHost}:${proxyPort}`;

  const live = createRoutedEngine({
    anthropic: createClaudeCliEngine({ proxyUrl, oauthToken, command: env['SBRAIN_CLAUDE_BIN'] ?? 'claude' }),
    google: createGeminiEngine({ proxyUrl }),
  });
  const cassettes = env['SBRAIN_STEP_CASSETTES'];
  const mode = env['SBRAIN_STEP_CASSETTE_MODE'] ?? 'record';
  if (cassettes && mode !== 'record' && mode !== 'update' && mode !== 'replay') {
    log.error('SBRAIN_STEP_CASSETTE_MODE must be record, update or replay');
    return 78;
  }
  const stepEngine = cassettes
    ? createCassetteEngine({ dir: cassettes, mode: mode as 'record' | 'update' | 'replay', inner: live, stableIds: true })
    : live;

  let telegram: ServeOptions['telegram'] = null;
  const botToken = await botTokenFromEnv(env).catch(() => null);
  if (botToken) {
    const { ownerId, ownerChatId } = ownerIdsFromEnv(env);
    telegram = { api: telegramBotApi({ token: botToken }), ownerId, ownerChatId };
  }

  const haltSentinel = haltSentinelPath(env);
  mkdirSync(cfg.dataDir, { recursive: true });
  const sql = createPool({ url: await readCredential('db-url', cfg, env), role: 'sbrain_serve', max: 10 });
  let served: Served;
  try {
    served = await startServe({
      sql, env: cfg.env, log, haltSentinel, dataDir: cfg.dataDir, mirrorsDir: cfg.mirrorsDir, stepEngine,
      leadEngine: { kind: 'claude-cli', proxyUrl, oauthToken,
        isolation: { kind: 'docker', image: env['SBRAIN_AGENT_IMAGE'] ?? 'sbrain-agent:dev',
          ...(env['SBRAIN_DOCKER_HOST_GATEWAY'] === '1' ? { addHostGateway: true } : {}) } },
      proxy: { host: proxyHost, port: proxyPort, googleApiKey: await geminiKey(env) },
      mcp: { host: env['SBRAIN_GATE_MCP_HOST'] ?? '127.0.0.1', port: port('SBRAIN_GATE_MCP_PORT', 8791) },
      telegram,
    });
  } catch (err) {
    log.error('serve failed to start', { error: err instanceof Error ? err.message.slice(0, 200) : 'unknown' });
    await sql.end();
    return 1;
  }

  const stopConnectors = new AbortController();
  const running: Promise<number>[] = [];
  if (connectors) {
    const { runConnector } = await import('./conn/main.js');
    const sources = await sql<{ id: string }[]>`
      SELECT id FROM sources WHERE status = 'active' AND connector IN ('slack', 'telegram_user') ORDER BY id`;
    for (const s of sources) {
      const clog = createLogger(`conn:${s.id}`);
      running.push(runConnector({ sql, cfg, source: s.id, signal: stopConnectors.signal, log: clog }).catch((err: unknown) => {
        clog.error('connector stopped', { error: err instanceof Error ? err.name : 'Error' });
        return 1;
      }));
    }
    log.info('connectors started', { count: sources.length });
  }

  await new Promise<void>((resolve) => {
    for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => resolve());
  });
  log.info('stopping');
  stopConnectors.abort();
  await served.stop();
  await Promise.all(running);
  await sql.end({ timeout: 5 });
  return 0;
};
