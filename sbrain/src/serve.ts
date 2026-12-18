// `sbrain serve`: every M0 module in one process with one Postgres pool (D-113; docs/m0-runtime.md "Process model").
//
//   metering proxy  HTTP on SBRAIN_LLMPROXY_HOST:PORT (127.0.0.1:8790); the step runner's `claude` children and the
//                   agent sessions (Claude Code on the host, D-273) meter through it; the Google route holds the Gemini key
//   gate MCP        HTTP on SBRAIN_GATE_MCP_HOST:PORT (127.0.0.1:8791) /mcp; every agent session's tools (memory,
//                   actions, missions, notify_owner; D-277), with orch's hooks
//   orch            the job worker with the real ports: steps = createStepPorts(routed claude-cli + gemini engine),
//                   notifier = the cockpit's deliver(),
//                   background agent sessions (src/serve/agentrun.ts: the heartbeat, missions and their reviews,
//                   D-281); the missions' own worker; the heartbeat timer when the entrypoint turns it on
//   cockpit         Telegram long polling and card delivery (optional: without a bot token, cards stay undelivered); with
//                   a forum, one topic per agent: the owner's message in a topic is a turn of that agent (D-279)
//   quick answers   with the web cockpit: the warm tool-less Claude processes behind /quick (orch/quick.ts, D-428), one
//                   spare started at boot unless halted; a halt kills them with every other child, stop closes them.
//                   The Knowledge conversation's readings (/knowledge/ask) run on the agy step engine: a halt kills
//                   their child like any other, and stop kills a reading still running once the cockpit is closed
//   halt watcher    one per process: kills every registered child (claude steps, agent sessions with their whole
//                   process trees) on the sentinel;
//                   its reconciler writes a halt whose DB step failed to the DB once it answers (D-216)
//   connectors      `--connectors`: one per active slack / telegram_user / gmail / google_calendar / whatsapp source, in
//                   this process (a whatsapp connector runs the Go sidecar sbrain-whatsapp as its child, registered
//                   for halt; D-369)
//   owntracks       with SBRAIN_OWNTRACKS_LISTEN=<host>:<port> and the credential `owntracks`: HTTP POST /owntracks, the
//                   owner's phone posting its location over the tailnet (conn/owntracks/server.ts, D-385); 503 while
//                   halted; bound in the background (the tailnet address may come up after serve)
//   codex poller    with a codex account configured: each account's rate limits into plan_windows every 5 min, through
//                   a short-lived stdio `codex app-server` registered for halt (llmproxy/codex-poller.ts, D-303); its
//                   hooks meter the codex sessions missions are pinned to (D-305) and the codex step engine's turns
//                   (runner/codex.ts: a step on a codex rung, plan W3, D-312, D-316)
//   agy poller      with the gemini-plan lane (the agy binary and its home): the owner's Google AI plan's Gemini windows
//                   into plan_windows every 5 min and after each call, through `agy usage` (llmproxy/agy-poller.ts); its
//                   hook meters the agy step engine's calls (runner/agy.ts: the Writer's first rung, D-354)
//
// One serve per database (D-113): it holds an advisory lock for its life, and at boot recovers what a dead
// predecessor left in flight (jobs, runs, sessions, executions; #17, ARCHITECTURE.md §13.2 "Crash points"),
// then loads the agent definitions (system/agents/*.md) into `agents` (orch/agents.ts, plan A5) and makes sure the
// knowledge repository has its layout (SOUL, USER, MEMORY, STYLE, notes/, people/, …, harness/knowledge.ts, D-337).
//
// One GateDeps object (registry, owner time zone, halt sentinel, clock) is shared by orch, the cockpit and the MCP
// endpoint: the card the cockpit re-renders must hash like the one the proposer stored. SIGTERM/SIGINT stop it:
// new work stops at once, running jobs get a grace period, then model children are killed.
//
// Config (dev: SBRAIN_ENV=dev and plain env vars; prod: systemd credentials): credential db-url; the lanes
// (core/lanes.ts: claude-oauth-token, claude-oauth-token-b, anthropic-api-key, gemini-api-key, <data>/codex/<account>;
// in dev SBRAIN_CRED_<NAME>, or CLAUDE_CODE_OAUTH_TOKEN and GEMINI_API_KEY); telegram-bot-token (TELEGRAM_BOT_TOKEN) with
// SBRAIN_TELEGRAM_OWNER_ID / TELEGRAM_OWNER_ID; SBRAIN_HALT_SENTINEL; SBRAIN_DATA_DIR; SBRAIN_MIRRORS_DIR;
// SBRAIN_KNOWLEDGE_REMOTE (the owner's private remote of knowledge/, synced both ways, D-357);
// SBRAIN_CLAUDE_BIN (default `claude`, the step runner's, the agent sessions' and the quick answers'); SBRAIN_CODEX_BIN (default `codex`,
// core/lanes.ts codexRuntime); SBRAIN_AGY_BIN, SBRAIN_AGY_HOME (core/lanes.ts agyRuntime); SBRAIN_STEP_CASSETTES=<dir>
// with SBRAIN_STEP_CASSETTE_MODE=record|update|replay to record or replay the step traffic (stable ids).

import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { renderBriefNotification } from './cockpit/brief.js';
import { notifierResult, startCockpit, type CockpitHandle } from './cockpit/cockpit.js';
import type { TelegramApi } from './cockpit/telegram.js';
import { killAll } from './core/children.js';
import { OffsetClock } from './core/clock.js';
import { crashArmed } from './core/crash.js';
import type { ReservedSql, Sql } from './core/db.js';
import type { EntryMain } from './core/entry.js';
import { createLogger, type Logger } from './core/log.js';
import { gateRegistry, type GateExecutors } from './gate/actions.js';
import { recoverAtBoot, type GateDeps } from './gate/gateway.js';
import { createMcpServer, MCP_PATH, type AgentTools, type McpDeps } from './gate/mcp.js';
import { agentTools } from './orch/agenttools.js';
import { startHaltReconciler } from './halt/reconcile.js';
import { startHaltWatcher } from './halt/watch.js';
import type { LeadEngine } from './harness/driver.js';
import { pruneWorktrees } from './harness/repo.js';
import { createMeteringProxy, type ProxyLanes } from './llmproxy/proxy.js';
import { startCodexPoller, type CodexPoller } from './llmproxy/codex-poller.js';
import { startAgyPoller, type AgyPoller } from './llmproxy/agy-poller.js';
import { createAgyStepEngine } from './runner/agy.js';
import { defaultRoutes, stepRoutes } from './runner/routes.js';
import { verifiedCall, type ArchiveCall } from './orch/archive-input.js';
import { CODEX_MODELS } from './harness/codex/driver.js';
import { createCodexStepEngine } from './runner/codex.js';
import type { AgyLaneConfig, CodexLaneConfig } from './core/lanes.js';
import type { HeadroomConfig } from './llmproxy/headroom.js';
import { createLanePicker } from './llmproxy/picker.js';
import type { PoolLanes } from './llmproxy/pool.js';
import type { Models } from './runner/models.js';
import { pgMeterStore } from './llmproxy/store.js';
import type { Notifier, OwnerTurnPort } from './orch/ports.js';
import { ensureKnowledgeRepo, INBOX_README } from './harness/knowledge.js';
import { listProjects } from './orch/projects.js';
import { abortStaleMerge, commitPaths, reindex, removeStaleIndexLock } from './orch/knowledge.js';
import { startKnowledgeSync, SYNC_EVERY_MS } from './ops/knowledge-sync.js';
import { requeueOrphanedJobs } from './orch/jobs.js';
import { startOrch, type StartOrchOptions } from './orch/start.js';
import { abandonOrphanedRuns } from './orch/support.js';
import { loadAgents } from './orch/agents.js';
import type { StepEngine } from './runner/engine.js';
import { createStepPorts } from './runner/ports.js';
import { createOwnerTurnPort } from './serve/ownerturn.js';
import { createTurnLive } from './orch/turnlive.js';
import { createAgentRunPort } from './serve/agentrun.js';
import { startWeb, webOptionsFromEnv, type WebHandle, type WebOptions } from './cockpit/web/index.js';
import { quickLaneState } from './cockpit/web/quick.js';
import { createQuickPool, type QuickPool } from './orch/quick.js';
import type { WarmSpawn } from './harness/warm.js';
import { startOwnTracks, type OwnTracksListener } from './conn/owntracks/server.js';
import { startMonitor } from './ops/alerts.js';
import { defaultKnowledgeDir, loadInstanceConfig, systemDirPath } from './core/config.js';

export interface ServeOptions {
  sql: Sql;
  env: 'dev' | 'prod';
  log: Logger;
  haltSentinel: string;
  dataDir: string;
  mirrorsDir: string;
  /**
   * The knowledge repository (plan A6); default `<dataDir>/../knowledge`. Given explicitly (`sbrain serve` does), boot
   * creates what is missing of its layout and of each real project's `projects/<slug>/` (harness/knowledge.ts, D-337).
   */
  knowledgeDir?: string;
  /**
   * The owner's private remote of the knowledge repository (SBRAIN_KNOWLEDGE_REMOTE, D-357): synced both ways at start,
   * every `knowledgeSyncMs` and after each knowledge commit (ops/knowledge-sync.ts). Absent or null: no sync.
   */
  knowledgeRemote?: string | null;
  /** The knowledge sync's timer period; default 5 min (SYNC_EVERY_MS). */
  knowledgeSyncMs?: number | null;
  /**
   * The step engine for the Q-reader, the recap and the Writer (live: routed claude-cli + gemini; CI: cassettes). A function is called
   * once at start with the codex step engine serve builds when a codex account is configured (on the poller's metering
   * hooks; runner/codex.ts, plan W3, D-312), so it can route OpenAI steps there inside its cassette layer, and the agy
   * step engine when the gemini-plan lane is (runner/agy.ts, D-354), for the steps picked onto that lane.
   */
  stepEngine: StepEngine | ((extra: { openai?: StepEngine; agy?: StepEngine }) => StepEngine);
  /** The Lead engine (live: claude-cli on the host; CI: fixture). */
  leadEngine: LeadEngine;
  /**
   * `lanes`: the configured Claude lanes' fingerprints and the default plan lane, for the proxy's attribution (D-290).
   * `upstream`: tests' mock Anthropic (only an Anthropic host or a loopback address is accepted).
   */
  proxy: { host: string; port: number; googleApiKey?: string | null; upstream?: URL; lanes?: ProxyLanes };
  /**
   * The engine pool (D-293): the configured lanes and the route table the lane picker walks (llmproxy/picker.ts).
   * Absent (tests, the replay and crash harnesses): no pick, every session on the default plan.
   */
  pool?: { lanes: PoolLanes; models: Models } | null;
  /**
   * The codex accounts and binary (core/lanes.ts): the poller writes each account's windows (D-303). Absent or with no
   * account (tests, the replay and crash harnesses): no codex process is ever started. `pollMs`: tests.
   */
  codex?: { accounts: readonly CodexLaneConfig[]; bin: string; pollMs?: number | null } | null;
  /**
   * The gemini-plan lane (core/lanes.ts agyLane, D-354): the agy poller and the agy step engine. Absent (tests, the
   * replay and crash harnesses): no agy process is ever started. `pollMs`: tests.
   */
  agy?: { lane: AgyLaneConfig; pollMs?: number | null } | null;
  mcp: { host: string; port: number };
  /** Every MCP tool call with its arguments and answer (the replay harness's agent recording, D-351). */
  mcpObserve?: McpDeps['observe'];
  /**
   * Without it no card is delivered (they stay pending; `sbrain trace` shows them). `botId` (the bot token's numeric
   * prefix): the bot's private chat is muted for triage, with the cockpit chat when it is a group (D-262).
   */
  telegram?: { api: TelegramApi; ownerId: number; ownerChatId: number; botId?: number; pollTimeoutSec?: number;
    /** The cockpit's forum supergroup (D-279): its topics are the agents' conversations; muted for triage too. */
    forumChatId?: number | null;
    /** The forum setting could not be read: the cockpit runs on the private chat and says why there (D-280). */
    forumError?: string | null } | null;
  /** Owner time zone; default the `time_zone` owner setting, else UTC. */
  timeZone?: string;
  /** Orch tuning (tests). */
  orch?: Pick<StartOrchOptions, 'pollMs' | 'outboxMs' | 'sweepMs'>;
  /**
   * The heartbeat timer's period (plan A8, D-281). Off when absent (tests, the replay and crash runs: no unscripted
   * main agent run); `sbrain serve` turns it on at 60 s. The interval between heartbeats is the owner's `heartbeat_minutes`.
   */
  heartbeatMs?: number | null;
  /**
   * The knowledge curator's timer period (D-346). Off when absent (tests, the replay and crash runs enqueue the
   * `curator` job themselves); `sbrain serve` turns it on at 60 s. When it runs is the owner's `curator_time`.
   */
  curatorMs?: number | null;
  /** The clock shared by orch, the gate and the cockpit (tests). Default: the wall clock plus the dev sim offset. */
  clock?: OffsetClock;
  /** How long running jobs may finish after stop() before model children are killed. Default 20 s. */
  stopGraceMs?: number;
  /** How long to wait for the single-instance lock (a predecessor's connection may still be closing). Default 15 s. */
  lockWaitMs?: number;
  /** The web cockpit (M3 #44, D-200): off when absent (tests); `sbrain serve` turns it on at 127.0.0.1:8792. */
  web?: WebOptions | null;
  /**
   * The quick answers' warm Claude processes (D-428, harness/warm.ts), served at the web cockpit's /quick. Absent (tests,
   * the replay and crash harnesses) or without the web cockpit: no pool, no process; the page says nothing can answer.
   */
  quick?: { spawn: WarmSpawn; warmUp?: boolean } | null;
  /** Agent definitions (loaded at boot), charters and mode cards (`system/` in the repo by default). */
  systemDir?: string;
  /** The ops monitor's period (alerts, daily audit verification). Off when absent (tests, replay); `sbrain serve`: 60 s. */
  monitorMs?: number | null;
  /** Called once when the single-instance lock is found lost (a Postgres restart). `sbrain serve` stops and exits 75. */
  onLockLost?: () => void;
  /** How often the lock is checked. Default 5 s. */
  lockCheckMs?: number;
  /** The executors' clients (the Slack user token, D-267; the Telegram account, D-271); `sbrain serve` reads them. */
  executors?: GateExecutors;
  /**
   * The OwnTracks listener (D-385): `SBRAIN_OWNTRACKS_LISTEN` and the credential `owntracks`. Absent or null: off (tests,
   * the replay and crash harnesses, an instance without a phone).
   */
  owntracks?: { host: string; port: number; password: string } | null;
}

/** The advisory lock one `sbrain serve` holds on its database for its whole life (D-113): boot recovery needs it. */
export const SERVE_LOCK_KEY = 0x73627376; // 'sbsv'

/**
 * Takes the single-instance lock on a connection of its own (a session-level advisory lock: PostgreSQL releases it
 * when that connection ends, so a `kill -9` frees it). Waits up to `waitMs` for a predecessor's backend to go away.
 */
async function acquireServeLock(sql: Sql, waitMs: number): Promise<ReservedSql> {
  const conn = await sql.reserve();
  const end = Date.now() + waitMs;
  for (;;) {
    const [r] = await conn<{ ok: boolean }[]>`SELECT pg_try_advisory_lock(${SERVE_LOCK_KEY}) AS ok`;
    if (r?.ok) return conn;
    if (Date.now() >= end) {
      conn.release();
      throw new Error('another sbrain serve is running on this database');
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

// Serve and standalone extraction share the same repository and job leases.
export async function holdServeLock(sql: Sql, o: Pick<ServeOptions, 'lockWaitMs' | 'lockCheckMs' | 'onLockLost'>, log: Logger) {
  const lock = await acquireServeLock(sql, o.lockWaitMs ?? 15_000);
  const [{ pid: lockPid } = { pid: 0 }] = await lock<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  // The lock watchdog (M4, D-235): a Postgres restart ends the lock's backend, and with it the lock, while this process
  // keeps running. Checked from the pool: once the backend that took the lock no longer holds it, `onLockLost` runs
  // (`sbrain serve` stops and exits 75, so systemd restarts it through boot recovery). A failed check (the database is
  // down) decides nothing; the next one will.
  let lockLost = false;
  const lockWatch = setInterval(() => {
    sql<{ held: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND classid = 0
                     AND objid = ${SERVE_LOCK_KEY} AND objsubid = 1 AND pid = ${lockPid}) AS held`.then(([r]) => {
      if (r?.held !== false || lockLost) return;
      lockLost = true;
      log.error('the single-instance lock was lost (its database connection ended)', { pid: lockPid });
      o.onLockLost?.();
    }, () => undefined);
  }, o.lockCheckMs ?? 5_000);
  lockWatch.unref();
  const unlock = async (): Promise<void> => {
    clearInterval(lockWatch);
    await lock`SELECT pg_advisory_unlock(${SERVE_LOCK_KEY})`.catch(() => undefined);
    lock.release();
  };
  return unlock;
}

/**
 * Boot recovery (#17; ARCHITECTURE.md §13.2): with the lock held, whatever is still in flight was left by a process
 * that died. Its jobs are queued again now (not after their 60 s lease), its runs marked abandoned, its sessions
 * closed, its `executing` executions reconciled (a lookup, never a re-run), a stale knowledge `index.lock` removed and a curator
 * merge left half-done aborted (D-346). The agents'
 * worktrees are kept (they hold uncommitted work, D-273): only the bases forget worktrees whose directory is gone.
 */
async function recoverOrphans(sql: Sql, gate: GateDeps, log: Logger, mirrorsDir: string, knowledgeDir: string): Promise<void> {
  const jobs = await requeueOrphanedJobs(sql);
  const runs = await abandonOrphanedRuns(sql);
  const g = await recoverAtBoot(sql, gate);
  await pruneWorktrees(mirrorsDir);
  // A knowledge commit killed mid-git leaves `.git/index.lock`, which would defer every later commit (D-342).
  const lock = removeStaleIndexLock(knowledgeDir);
  const merge = await abortStaleMerge(knowledgeDir);
  if (jobs + runs + g.sessions + g.reconciled.length > 0 || lock || merge) {
    log.warn('boot recovery: work left by a dead process', { jobs, runs, sessions: g.sessions,
      reconciled: g.reconciled.map((r) => r.status).join(','), index_lock: lock, merge });
  }
}

export interface Served {
  proxyUrl: string;
  mcpUrl: string;
  gate: GateDeps;
  /** The notifier port orch delivers through (the replay harness ticks it itself). */
  notifier: Notifier;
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

/**
 * The cockpit's own Telegram conversations as the owner's account sees them: the chat with the bot, the cockpit chat
 * when it is a group, the forum (D-262, D-279). Triage mutes them and /quick never lists them.
 */
export function cockpitConversations(t: ServeOptions['telegram']): string[] {
  if (!t) return [];
  const forum = t.forumChatId ?? null;
  return [
    ...(t.botId === undefined ? [] : [`telegram:${t.botId}`]),
    ...(t.ownerChatId !== t.ownerId ? [`telegram:${t.ownerChatId}`] : []),
    ...(forum === null ? [] : [`telegram:${forum}`]),
  ];
}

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
  const gate: GateDeps = { registry: gateRegistry(o.executors ?? {}), timeZone: o.timeZone ?? tzRow?.tz ?? 'UTC', haltSentinel: o.haltSentinel,
    now: clock.now };
  const unlock = await holdServeLock(sql, o, log);
  const systemDir = o.systemDir ?? systemDirPath(loadInstanceConfig({}));
  try {
    await recoverOrphans(sql, gate, log, o.mirrorsDir, o.knowledgeDir ?? defaultKnowledgeDir(o.dataDir));
    // The agent definitions (system/agents/*.md) become their rows, so an edit applies after a restart (plan A5).
    const agents = await loadAgents(sql, systemDir);
    for (const e of agents.errors) log.error('agent definition skipped', { error: e.slice(0, 300) });
    log.info('agents loaded', { agents: agents.loaded.join(','), ...(agents.leads.length > 0 ? { leads_on_new_template: agents.leads.join(',') } : {}) });
    if (o.knowledgeDir !== undefined) {
      // The layout, and each real project's memory folder (D-337); synthetic projects get none.
      const projects = (await listProjects(sql)).filter((p) => p.domain !== 'synthetic').map((p) => p.name);
      const k = ensureKnowledgeRepo(o.knowledgeDir, { projects });
      if (k.created.length > 0 || k.error !== null) log.info('knowledge repository', { created: k.created.join(','), error: k.error });
      // inbox/ came after the first layout (D-357): its README, made in a repository with history, is committed once.
      if (k.created.includes(INBOX_README) && !k.created.includes('HEAD')) {
        await commitPaths(o.knowledgeDir, [INBOX_README], 'Knowledge repository: inbox/').catch((err: unknown) =>
          log.warn('knowledge inbox commit failed', { error: err instanceof Error ? err.message.slice(0, 200) : 'Error' }));
      }
      // Its search index (D-336), brought to HEAD before the first session; the sweep keeps it there.
      await reindex(sql, o.knowledgeDir).catch((err: unknown) =>
        log.error('knowledge index failed', { error: err instanceof Error ? err.message.slice(0, 200) : 'Error' }));
    }
  } catch (err) {
    await unlock();
    throw err;
  }
  if (crashArmed()) log.warn('a crash point is armed (SBRAIN_CRASH_AT): this process will kill itself');
  const watcher = startHaltWatcher({ sentinel: o.haltSentinel, log });
  // A halt whose DB step failed (the DB was stopped or unreachable) is written to the DB once it answers (D-216).
  const reconciler = startHaltReconciler({ sql, sentinel: o.haltSentinel, log });
  const servers: Server[] = [];
  let cockpit: CockpitHandle | null = null;
  let web: WebHandle | null = null;
  let quick: QuickPool | null = null;
  // The Knowledge conversation's readings in flight (their agy calls), and whether stop has begun: see teardown.
  let readings = 0;
  let stopping = false;
  let codexPoller: CodexPoller | null = null;
  let agyPoller: AgyPoller | null = null;
  let owntracks: OwnTracksListener | null = null;
  const teardown = async (): Promise<void> => {
    await owntracks?.stop();
    await codexPoller?.stop();
    await agyPoller?.stop();
    stopping = true; // no new reading starts a model call
    await web?.stop();
    // The warm processes and their gate sessions (a halt or the stop grace already killed the processes, if it came).
    await quick?.close().catch((err: unknown) => log.warn('quick pool close failed', { error: err instanceof Error ? err.name : 'Error' }));
    // A Knowledge reading the cockpit started and nobody can read any more: its agy child (its own process group) would
    // outlive serve. orch has stopped and the quick pool is closed, so what is left registered is the cockpit's.
    if (readings > 0) log.warn('stop: knowledge readings killed', { readings, killed: killAll() });
    await cockpit?.stop();
    await Promise.all(servers.map(close));
    watcher.stop();
    reconciler.stop();
    await o.executors?.telegram?.close?.().catch(() => undefined); // the gate's lease on the shared Telegram client
    await unlock();
  };
  try {
    const proxy = createMeteringProxy({ store: pgMeterStore(sql, { haltSentinel: o.haltSentinel, now: clock.now }), log, haltSentinel: o.haltSentinel,
      ...(o.proxy.upstream ? { upstream: o.proxy.upstream } : {}),
      ...(o.proxy.lanes ? { lanes: o.proxy.lanes } : {}),
      ...(o.proxy.googleApiKey ? { google: { apiKey: o.proxy.googleApiKey } } : {}) });
    servers.push(proxy);
    const proxyPort = await listen(proxy, o.proxy.host, o.proxy.port);
    // The agent session tools' hooks (orch's missions and notifications), filled below.
    const tools: AgentTools = {};
    const mcp = createMcpServer({ sql, gate, log, tools, dataDir: o.dataDir, ...(o.mcpObserve ? { observe: o.mcpObserve } : {}) });
    servers.push(mcp);
    const mcpPort = await listen(mcp, o.mcp.host, o.mcp.port);
    const loopback = (h: string): string => (h === '0.0.0.0' || h === '::' ? '127.0.0.1' : h);
    const proxyUrl = `http://${loopback(o.proxy.host)}:${proxyPort}`;
    const mcpUrl = `http://${loopback(o.mcp.host)}:${mcpPort}${MCP_PATH}`;

    // What /status's Lanes line and alert 3 read (D-295, D-296): the lanes and route table the picker uses.
    const headroom: HeadroomConfig | null = o.pool ? { lanes: o.pool.lanes, models: o.pool.models } : null;
    if (o.telegram) {
      cockpit = startCockpit({ sql, gate, api: o.telegram.api, ownerId: o.telegram.ownerId, ownerChatId: o.telegram.ownerChatId,
        forumChatId: o.telegram.forumChatId ?? null, forumError: o.telegram.forumError ?? null,
        renderers: { brief: renderBriefNotification },
        cursorFile: join(o.dataDir, 'cockpit', 'telegram.offset'), haltSentinel: o.haltSentinel, log, now: clock.now,
        lanes: headroom,
        ...(o.telegram.pollTimeoutSec === undefined ? {} : { pollTimeoutSec: o.telegram.pollTimeoutSec }) });
      await cockpit.ready;
    } else {
      log.warn('no Telegram bot configured: cards are not delivered');
    }
    const live = cockpit;
    const telegramNotifier: Notifier = {
      async deliver(n) {
        if (!live) return { status: 'unavailable' }; // stays due; a later serve with a cockpit delivers it
        return notifierResult(await live.deliver(n.id));
      },
    };
    // The phone's location posts (D-385): stored as raw rows like any connector's; the pipeline does the rest.
    if (o.owntracks) {
      owntracks = startOwnTracks({ ...o.owntracks, sql, haltSentinel: o.haltSentinel, log, now: clock.now });
    }
    // The owner turns' live views and Stop (D-434): process memory, shared by the turns and the cockpit that shows them.
    const turnLive = createTurnLive();
    // Plan windows are read on the wall clock, like the proxy's own reads (they reset on real time). No session cap on
    // a codex account (D-316).
    const picker = o.pool ? createLanePicker({ sql, lanes: o.pool.lanes, models: o.pool.models }) : null;
    // The owner's Telegram account reads the chat with the cockpit bot and the cockpit's forum: never triage those, or
    // sbrain would read its own notifications and the owner's turns to its agents (plan T8, D-262, D-279); /quick never
    // lists them either.
    const mutedConversations = cockpitConversations(o.telegram ?? null);
    // The quick answers (D-428, D-438): one warm spare started now, never while halted (the pool reads the sentinel);
    // every process has every tool, the gate's MCP endpoint and a worktree of its project (`<worktrees>/quick/<slug>`).
    if (o.web && o.quick) {
      quick = createQuickPool({ sql, gate, picker, spawn: o.quick.spawn, knowledgeDir: o.knowledgeDir ?? defaultKnowledgeDir(o.dataDir),
        mcpUrl, mirrorsDir: o.mirrorsDir, worktreesDir: join(o.dataDir, 'worktrees'),
        log, ...(o.quick.warmUp === undefined ? {} : { warmUp: o.quick.warmUp }) });
    }
    // The Knowledge conversation's model calls (/knowledge/ask, D-435): on the agy step engine, made below; counted, so stop
    // can end a reading still running (teardown).
    let knowledgeCall: (() => ArchiveCall) | null = null;
    const knowledgeAsk = {
      call: (): ArchiveCall | null => {
        const c = knowledgeCall?.() ?? null;
        if (c === null) return null;
        return async (page) => {
          if (stopping) throw new Error('serve is stopping');
          readings++;
          try {
            return await c(page);
          } finally {
            readings--;
          }
        };
      },
    };
    if (o.web) {
      web = await startWeb({ ...o.web, sql, gate, now: clock.now, dataDir: o.dataDir, haltSentinel: o.haltSentinel, killAll, log,
        knowledgeDir: o.knowledgeDir ?? defaultKnowledgeDir(o.dataDir), turnLive,
        quick: quick ? { pool: quick, exclude: mutedConversations, lane: quickLaneState(picker) } : null,
        knowledgeAsk });
      log.info('web cockpit listening', { url: web.url, push: web.push !== null, quick: quick !== null });
    }
    void quick?.start().catch((err: unknown) => log.warn('quick spare not started', { error: err instanceof Error ? err.name : 'Error' }));
    // Every delivery is also pushed to the paired devices; without Telegram the push is the delivery (D-204).
    const notifier: Notifier = web ? web.wrap(live ? telegramNotifier : null) : telegramNotifier;
    const worktreesDir = join(o.dataDir, 'worktrees');
    const knowledgeDir = o.knowledgeDir ?? defaultKnowledgeDir(o.dataDir);
    // A Telegram turn is answered in Telegram, where the owner wrote; a web turn is pushed to the paired devices.
    const webReplied = web?.replied;
    const replied: OwnerTurnPort['replied'] = async (r) => {
      if (r.telegram !== null) {
        if (!live) throw new Error('no Telegram cockpit to answer in');
        await live.reply(r.telegram, r.text);
        return;
      }
      await webReplied?.(r);
    };
    const ownerTurn = createOwnerTurnPort({ sql, engine: o.leadEngine, mcpUrl, mirrorsDir: o.mirrorsDir, worktreesDir,
      knowledgeDir, dataDir: o.dataDir, systemDir, log, halted: () => watcher.halted(), replied, live: turnLive });
    // The codex accounts' windows (plan C7): polled every 5 min, never while halted; nothing at all without an account.
    // Its hooks meter the codex sessions missions are pinned to (D-305): each `account/rateLimits/updated` merged into
    // plan_windows, one ledger row per turn (D-303).
    const codex = o.codex && o.codex.accounts.length > 0 ? o.codex : null;
    if (codex) {
      codexPoller = startCodexPoller({ sql, accounts: codex.accounts, codexBin: codex.bin, haltSentinel: o.haltSentinel, log,
        ...(codex.pollMs !== undefined ? { everyMs: codex.pollMs } : {}) });
    }
    const poller = codexPoller;
    const agentRun = createAgentRunPort({ sql, engine: o.leadEngine, mcpUrl, mirrorsDir: o.mirrorsDir, worktreesDir, knowledgeDir,
      dataDir: o.dataDir, systemDir, log,
      codex: codex && poller ? { accounts: codex.accounts, bin: codex.bin,
        onRateLimits: (account, r) => poller.onRateLimits(account, r), onTurnUsage: (u) => poller.onTurnUsage(u) } : null });
    // The codex step engine (plan W3, D-312): a step picked onto a codex rung runs there, metered by the poller's hooks;
    // with no account there is none and none is picked.
    const codexSteps = codex && poller ? createCodexStepEngine({ accounts: codex.accounts, codexBin: codex.bin, haltSentinel: o.haltSentinel, log,
      onRateLimits: (account, r) => poller.onRateLimits(account, r), onTurnUsage: (u) => poller.onTurnUsage(u) }) : null;
    // The owner's Google AI plan (D-354): read every 5 min and after each call; the Writer's first rung runs on it.
    const agy = o.agy ?? null;
    if (agy) agyPoller = startAgyPoller({ sql, lane: agy.lane, haltSentinel: o.haltSentinel, log, ...(agy.pollMs !== undefined ? { everyMs: agy.pollMs } : {}) });
    const agyMeter = agyPoller;
    const agySteps = agy && agyMeter ? createAgyStepEngine({ lane: agy.lane, haltSentinel: o.haltSentinel, log, ...(o.pool ? { routes: stepRoutes(o.pool.models) } : {}),
      onCall: (c) => agyMeter.onCall(c) }) : null;
    // The Knowledge conversation reads as the preview does (D-418): absorb's model on the Gemini plan, low thinking, one
    // meter token per reading.
    if (agySteps) {
      const absorb = (o.pool ? stepRoutes(o.pool.models) : defaultRoutes())['absorb'];
      if (absorb) {
        knowledgeCall = () => {
          const token = randomUUID(); // no gate session: the reading writes nothing; the ledger groups its calls by it
          return verifiedCall(agySteps, { sessionId: token, sessionToken: token, lane: 'gemini-plan',
            target: { provider: absorb.provider, model: absorb.model, thinking: 'low' } });
        };
      }
    }
    const stepEngine = typeof o.stepEngine === 'function'
      ? o.stepEngine({ ...(codexSteps ? { openai: codexSteps } : {}), ...(agySteps ? { agy: agySteps } : {}) }) : o.stepEngine;
    const steps = createStepPorts(stepEngine, { systemDir }); // the step charters from the same system dir as the agents
    // knowledge/ with the owner's private remote (D-357): at start, every 5 min, after each commit; never while halted.
    const knowledgeSync = startKnowledgeSync({ sql, dir: knowledgeDir, remote: o.knowledgeRemote ?? null, halted: () => watcher.halted(),
      log, everyMs: o.knowledgeSyncMs ?? SYNC_EVERY_MS });
    const orchDeps: StartOrchOptions = { sql, gate, now: clock.now, log, mutedConversations, picker, knowledgeDir,
      ...(o.knowledgeRemote ? { knowledgeCommitted: () => knowledgeSync.request() } : {}),
      steps: { qreader: steps.qreader, writer: steps.writer, recap: steps.recap, notifier, ownerTurn, agentRun,
        ...(agySteps && picker ? { extract: agySteps } : {}) },
      ...(o.env === 'dev' ? { simClock: clock } : {}), heartbeatMs: o.heartbeatMs ?? null,
      curatorMs: o.curatorMs ?? null, dataDir: o.dataDir, ...o.orch };
    Object.assign(tools, agentTools(orchDeps, { knowledgeDir }));
    const orch = startOrch(orchDeps);
    // The four alerts and the daily audit verification (M4, src/ops/alerts.ts); the entrypoint turns it on.
    const monitor = o.monitorMs === undefined || o.monitorMs === null ? null
      : startMonitor({ sql, log, deps: { sql, now: clock.now, notifier, timeZone: gate.timeZone, log }, everyMs: o.monitorMs,
        pool: headroom });
    log.info('serve started', { proxy: proxyUrl, mcp: mcpUrl, cockpit: live !== null, time_zone: gate.timeZone, env: o.env,
      codex_accounts: o.codex?.accounts.length ?? 0, gemini_plan: agySteps !== null });

    return {
      proxyUrl, mcpUrl, gate, notifier,
      async stop() {
        stopping = true; // a Knowledge question asked while orch stops starts no reading
        const grace = setTimeout(() => {
          const killed = killAll();
          if (killed > 0) log.warn('stop: model children killed after the grace period', { killed });
        }, o.stopGraceMs ?? 20_000);
        try {
          await monitor?.stop();
          await orch.stop();
          await knowledgeSync.stop();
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
  const { loadInstanceConfig, readCredential, serviceAddresses } = await import('./core/config.js');
  const { loadGateExecutors } = await import('./gate/executors.js');
  const { createPool } = await import('./core/db.js');
  const { haltSentinelPath } = await import('./halt/sentinel.js');
  const { claudeCredentials, defaultPlanLane, laneFingerprints, laneSummary, loadLanes, NO_CLAUDE_LANE, poolLanes } = await import('./core/lanes.js');
  const { botTokenFromEnv, ownerIdsFromEnv } = await import('./cockpit/main.js');
  const { telegramBotApi } = await import('./cockpit/telegram.js');
  const { loadCheckedModels } = await import('./runner/models.js');
  const { createWarmSpawn } = await import('./harness/warm.js');
  const env = process.env;
  const cfg = loadInstanceConfig(env);
  // The route table of this instance's system dir (D-285, D-286), before anything else reads a route: a file that
  // does not load, or lacks a route the code runs (the Lead's two, the four step routes on a provider with an engine,
  // the missions' route with its codex rung on a model the driver runs: D-307), stops serve here.
  let models: ReturnType<typeof loadCheckedModels>;
  try {
    models = loadCheckedModels(systemDirPath(cfg), { sessions: true, stepEngines: ['anthropic', 'google'], stepCodexModels: CODEX_MODELS,
      missions: { codexModels: CODEX_MODELS }, retrospective: { codexModels: CODEX_MODELS }, curator: true });
  } catch (err) {
    log.error(err instanceof Error ? err.message : String(err));
    return 78;
  }
  {
    // An agent definition's model_route is not read for sessions yet (they run lead / lead_thorough, D-286): one that
    // names no route is a warning, like any other bad definition edit (§4.1), never a reason to stop.
    const { readAgentDefinitions } = await import('./core/agents.js');
    const defs = (() => {
      try {
        return readAgentDefinitions(systemDirPath(cfg));
      } catch {
        return null; // no agents dir: loading the agents reports it
      }
    })();
    for (const { def } of defs ? [...defs.agents, ...(defs.template ? [defs.template] : [])] : []) {
      if (!models.routes[def.model_route]) log.warn('agent definition names a route models.yaml does not have', { agent: def.id, route: def.model_route });
    }
  }
  const { createRoutedEngine } = await import('./runner/routes.js');
  const { createClaudeCliEngine } = await import('./runner/claude-cli.js');
  const { createGeminiEngine } = await import('./runner/gemini.js');
  const { createCassetteEngine } = await import('./runner/cassette.js');
  // The lanes this instance runs on (D-288). The lane picker (D-293) names each session's lane; without a pick (no
  // pool) a Claude call runs on the first configured plan, else the Console key: serve needs one Claude credential,
  // and a Console key alone is enough (D-316, superseding D-289). The step engine and the Lead engine both get every
  // Claude lane, so a pick may name claude-api for any work (no "waiting beats paying").
  let lanes: Awaited<ReturnType<typeof loadLanes>>;
  try {
    lanes = await loadLanes(cfg, env);
  } catch (err) {
    log.error(err instanceof Error ? err.message : String(err));
    return 78;
  }
  const credentials = claudeCredentials(lanes);
  const claudeLane = defaultPlanLane(lanes);
  if (claudeLane === null) {
    log.error(NO_CLAUDE_LANE);
    return 78;
  }
  log.info('lanes', laneSummary(lanes));
  const addr = serviceAddresses(env); // the same addresses `sbrain attach` connects to
  const proxyUrl = addr.proxyUrl;

  const routes = stepRoutes(models);
  // The codex step engine (OpenAI steps, plan W3) is serve's to build, on the poller's hooks: it joins the routed
  // engine here, inside the cassette layer, so a replay never reaches codex (D-74, D-312).
  // The agy step engine (the gemini-plan lane, D-354) is serve's too, on its poller's hook: a step picked onto that lane
  // runs there (dispatch by lane), every other Google step on the gemini engine.
  const live = (extra: { openai?: StepEngine; agy?: StepEngine }): StepEngine => createRoutedEngine({
    anthropic: createClaudeCliEngine({ proxyUrl, credentials, command: env['SBRAIN_CLAUDE_BIN'] ?? 'claude', routes }),
    google: createGeminiEngine({ proxyUrl, routes }),
    ...(extra.openai ? { openai: extra.openai } : {}),
  }, routes, extra.agy ? { 'gemini-plan': extra.agy } : {});
  const cassettes = env['SBRAIN_STEP_CASSETTES'];
  const mode = env['SBRAIN_STEP_CASSETTE_MODE'] ?? 'record';
  if (cassettes && mode !== 'record' && mode !== 'update' && mode !== 'replay') {
    log.error('SBRAIN_STEP_CASSETTE_MODE must be record, update or replay');
    return 78;
  }
  const stepEngine = (extra: { openai?: StepEngine; agy?: StepEngine }): StepEngine => cassettes
    ? createCassetteEngine({ dir: cassettes, mode: mode as 'record' | 'update' | 'replay', inner: live(extra), stableIds: true })
    : live(extra);

  // The OwnTracks listener (D-385): off unless SBRAIN_OWNTRACKS_LISTEN is set; then the credential `owntracks` is its
  // password. A malformed address stops serve here (a typo is not a silent off); a missing credential too.
  let owntracks: ServeOptions['owntracks'] = null;
  try {
    const { owntracksListenFromEnv, OWNTRACKS_CREDENTIAL } = await import('./conn/owntracks/server.js');
    const listen = owntracksListenFromEnv(env);
    if (listen) {
      const password = await readCredential(OWNTRACKS_CREDENTIAL, cfg, env);
      if (password === '') throw new Error(`the credential ${OWNTRACKS_CREDENTIAL} is empty`);
      owntracks = { ...listen, password };
    }
  } catch (err) {
    log.error(`owntracks: ${err instanceof Error ? err.message : String(err)}`);
    return 78;
  }

  let telegram: ServeOptions['telegram'] = null;
  const botToken = await botTokenFromEnv(env).catch(() => null);
  if (botToken) {
    const { ownerId, ownerChatId, forumChatId, forumError } = ownerIdsFromEnv(env);
    const botId = Number(botToken.split(':')[0]);
    telegram = { api: telegramBotApi({ token: botToken }), ownerId, ownerChatId, forumChatId, forumError,
      ...(Number.isSafeInteger(botId) && botId > 0 ? { botId } : {}) };
  }

  const haltSentinel = haltSentinelPath(env);
  mkdirSync(cfg.dataDir, { recursive: true });
  const sql = createPool({ url: await readCredential('db-url', cfg, env), role: 'sbrain_serve', max: 10 });
  let served: Served;
  const lockLost = new AbortController();
  try {
    served = await startServe({
      sql, env: cfg.env, log, haltSentinel, dataDir: cfg.dataDir, mirrorsDir: cfg.mirrorsDir, knowledgeDir: cfg.knowledgeDir, stepEngine,
      knowledgeRemote: cfg.knowledgeRemote,
      leadEngine: { kind: 'claude-cli', proxyUrl, credentials, claudeBin: env['SBRAIN_CLAUDE_BIN'] ?? 'claude', models },
      proxy: { ...addr.proxy, googleApiKey: lanes.gemini?.key ?? null, lanes: { fingerprints: laneFingerprints(lanes), default: claudeLane } },
      pool: { lanes: poolLanes(lanes), models },
      codex: { accounts: lanes.codex, bin: lanes.codexRuntime.bin },
      agy: lanes.agy ? { lane: lanes.agy } : null,
      mcp: addr.mcp,
      telegram,
      web: webOptionsFromEnv(env),
      // The quick answers' warm processes (D-428): the same binary, proxy and lanes as the Lead sessions.
      quick: { spawn: createWarmSpawn({ proxyUrl, credentials, command: env['SBRAIN_CLAUDE_BIN'] ?? 'claude' }) },
      systemDir: systemDirPath(cfg),
      monitorMs: 60_000,
      heartbeatMs: 60_000,
      curatorMs: 60_000,
      onLockLost: () => lockLost.abort(),
      executors: await loadGateExecutors(cfg, env, { telegram: true }),
      owntracks,
    });
  } catch (err) {
    log.error('serve failed to start', { error: err instanceof Error ? err.message.slice(0, 200) : 'unknown' });
    await sql.end();
    return 1;
  }

  const stopConnectors = new AbortController();
  const running: Promise<number>[] = [];
  let sourcePoll: NodeJS.Timeout | null = null;
  if (connectors) {
    const { runConnector } = await import('./conn/main.js');
    const { RUN_CONNECTORS } = await import('./gate/sources.js');
    // Every active source gets a connector, including one added or re-activated while serve runs (`sbrain source add`
    // needs no restart): the sources are re-read every 30 s. A connector that stops (an error, a revoke) is started
    // again while its source is active, after a backoff that doubles up to 15 min (D-284 (14)). The error's message
    // is logged (an id or a reason, never content), so a wrong `--account` says why.
    const live = new Map<string, { running: boolean; failures: number; retryAt: number }>();
    const startDue = async (): Promise<void> => {
      const sources = await sql<{ id: string }[]>`
        SELECT id FROM sources WHERE status = 'active' AND connector = ANY(${[...RUN_CONNECTORS]}::text[]) ORDER BY id`;
      let started = 0;
      for (const s of sources) {
        const st = live.get(s.id) ?? { running: false, failures: 0, retryAt: 0 };
        if (st.running || Date.now() < st.retryAt || stopConnectors.signal.aborted) continue;
        st.running = true;
        live.set(s.id, st);
        started++;
        const clog = createLogger(`conn:${s.id}`);
        running.push(runConnector({ sql, cfg, source: s.id, signal: stopConnectors.signal, log: clog }).catch((err: unknown) => {
          clog.error('connector stopped', { error: err instanceof Error ? err.message.slice(0, 200) : 'Error' });
          return 1;
        }).then((code) => {
          st.running = false;
          st.failures = code === 0 ? 0 : st.failures + 1;
          st.retryAt = Date.now() + (code === 0 ? 30_000 : Math.min(15 * 60_000, 30_000 * 2 ** Math.min(st.failures - 1, 5)));
          return code;
        }));
      }
      if (started > 0) log.info('connectors started', { count: started });
    };
    await startDue();
    sourcePoll = setInterval(() => {
      startDue().catch((err: unknown) => log.warn('source poll failed', { error: err instanceof Error ? err.name : 'Error' }));
    }, 30_000);
    sourcePoll.unref();
  }

  await new Promise<void>((resolve) => {
    for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => resolve());
    lockLost.signal.addEventListener('abort', () => resolve(), { once: true });
  });
  log.info('stopping', { reason: lockLost.signal.aborted ? 'lock_lost' : 'signal' });
  if (sourcePoll) clearInterval(sourcePoll);
  stopConnectors.abort();
  await served.stop();
  await Promise.all(running);
  await sql.end({ timeout: 5 });
  return lockLost.signal.aborted ? 75 : 0; // EX_TEMPFAIL: systemd restarts serve, boot recovery runs with a fresh lock
};
