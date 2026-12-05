// The live check of `sbrain attach` without a model: the real path (src/cli/attach.ts → the harness → the host's
// Claude Code CLI, SBRAIN_CLAUDE_BIN or `claude`, in the Lead's worktree) on a throwaway database with the synthetic
// world, the real metering proxy and gate MCP endpoint (a stand-in for `sbrain serve`), and the mock Anthropic API
// (./mock-anthropic.ts) as the proxy's upstream. The CLI runs on a fresh config dir pre-answered with firstRunConfig
// (below), never the owner's. A placeholder subscription token; nothing reaches Anthropic. It needs a terminal:
// test/support/attach-tty.exp drives it (types prompts, `/cost`, `/exit`); test/attach.test.ts runs both modes when
// SBRAIN_TEST_ATTACH_TTY=1.
//
//   SBRAIN_TEST_DATABASE_URL=… npx tsx test/support/attach-mock-run.ts <result.json> [--cli]
//
// Default: runAttach in this process (with an exit hook that checks the session is still open). `--cli`: the command
// itself, `tsx src/main.ts attach pl:runtime …`, as a child with the terminal, configured only through the env the
// way `sbrain dev run` configures it (SBRAIN_CRED_DB_URL, SBRAIN_*_PORT, CLAUDE_CODE_OAUTH_TOKEN, CLAUDE_CONFIG_DIR).
// [UNVERIFIED] since the step-2 host launch (D-273): not re-run against the pinned CLI yet.
// Writes a JSON result (exit code, transcript, what the mock saw, the ledger and session rows) for the test to check.

import { planACredentials } from '../../src/core/lanes.js';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAttachArgs, runAttach } from '../../src/cli/attach.js';
import { DEFAULT_WORLD_DIR } from '../../src/cli/sim.js';
import { loadInstanceConfig, REPO_ROOT } from '../../src/core/config.js';
import { createLogger } from '../../src/core/log.js';
import { gateRegistry } from '../../src/gate/actions.js';
import type { GateDeps } from '../../src/gate/gateway.js';
import { createMcpServer } from '../../src/gate/mcp.js';
import { parseTranscript, type AttachExitContext, type AttachTranscript } from '../../src/harness/attach.js';
import { buildSyntheticRepo, mirrorDir } from '../../src/harness/repo.js';
import { createMeteringProxy } from '../../src/llmproxy/proxy.js';
import { pgMeterStore } from '../../src/llmproxy/store.js';
import { loadWorld, seedWorld } from '../../src/orch/world.js';
import { freshDb } from './db.js';
import { startMockAnthropic } from './mock-anthropic.js';

const out = process.argv[2];
const cliMode = process.argv[3] === '--cli';
if (!out) {
  process.stderr.write('usage: attach-mock-run.ts <result.json> [--cli]\n');
  process.exit(64);
}

const listen = (s: Server): Promise<number> => new Promise((resolve) => s.listen(0, '127.0.0.1', () => resolve((s.address() as AddressInfo).port)));
const ATTACH_ARGS = ['pl:runtime', '--mode', 'socratic', '--quick'];

/**
 * The global config (`$CLAUDE_CONFIG_DIR/.claude.json`) a fresh config dir starts from, so the TUI opens straight on
 * the prompt: onboarding done (else the theme picker shows first), the folder-trust dialog answered for the worktree,
 * the bypass-permissions warning acknowledged [UNVERIFIED key on 2.1.332], and no first-start clone of the official
 * plugin marketplace. Checked on 2.1.332 for the v1.1 container launch (keys other than the bypass one).
 */
function firstRunConfig(trusted: string, cliVersion = '2.1.332'): Record<string, unknown> {
  return {
    hasCompletedOnboarding: true, lastOnboardingVersion: cliVersion, lastReleaseNotesSeen: cliVersion, theme: 'dark', autoUpdates: false,
    officialMarketplaceAutoInstallAttempted: true, officialMarketplaceAutoInstalled: true, bypassPermissionsModeAccepted: true,
    projects: { [trusted]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true, projectOnboardingSeenCount: 1, allowedTools: [] } },
  };
}

const db = await freshDb();
const work = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-attach-check-')));
const configDir = join(work, 'claude-config');
mkdirSync(configDir, { recursive: true });
writeFileSync(join(configDir, '.claude.json'), `${JSON.stringify(firstRunConfig(join(work, 'data', 'worktrees', 'lead', 'runtime')), null, 2)}\n`);
const claudeBin = process.env['SBRAIN_CLAUDE_BIN'] ?? 'claude';
const mock = await startMockAnthropic({ systemMarkers: ['You are pl:runtime', 'Interaction mode: socratic'] });
const gate: GateDeps = { registry: gateRegistry(), timeZone: 'UTC' };
const proxy = createMeteringProxy({ store: pgMeterStore(db.sql), upstream: new URL(mock.url) });
const mcp = createMcpServer({ sql: db.sql, gate });
const oauthToken = `sk-ant-oat01-${randomBytes(48).toString('base64url')}`; // a placeholder: the mock accepts anything
let hook: { transcript: AttachTranscript; ctx: AttachExitContext; sessionOpen: boolean } | null = null;
try {
  const world = await loadWorld(DEFAULT_WORLD_DIR);
  await seedWorld(db.sql, world);
  const env = { SBRAIN_ENV: 'dev', SBRAIN_DATA_DIR: join(work, 'data'), SBRAIN_MIRRORS_DIR: join(work, 'mirrors'),
    SBRAIN_HALT_SENTINEL: join(work, 'HALT') };
  const cfg = loadInstanceConfig(env);
  for (const p of world.world.projects) {
    if (p.repo) await buildSyntheticRepo(join(REPO_ROOT, 'fixtures', 'synthetic', 'repos', p.repo.split('/')[1] ?? ''), mirrorDir(cfg.mirrorsDir, p.repo));
  }
  const proxyPort = await listen(proxy);
  const mcpPort = await listen(mcp);
  let code: number | null;
  let transcript: AttachTranscript | null = null;
  if (cliMode) {
    code = await new Promise<number | null>((resolve) => {
      const child = spawn(join(REPO_ROOT, 'sbrain', 'node_modules', '.bin', 'tsx'), [join(REPO_ROOT, 'sbrain', 'src', 'main.ts'), 'attach', ...ATTACH_ARGS], {
        stdio: 'inherit',
        env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: process.env['HOME'] ?? '/', TERM: process.env['TERM'] ?? 'xterm-256color', ...env,
          SBRAIN_CRED_DB_URL: db.url, SBRAIN_LLMPROXY_PORT: String(proxyPort), SBRAIN_GATE_MCP_PORT: String(mcpPort),
          CLAUDE_CODE_OAUTH_TOKEN: oauthToken, CLAUDE_CONFIG_DIR: configDir, SBRAIN_CLAUDE_BIN: claudeBin },
      });
      child.once('error', () => resolve(null));
      child.once('close', (c) => resolve(c));
    });
  } else {
    const args = parseAttachArgs(ATTACH_ARGS);
    if (typeof args === 'string') throw new Error(args);
    const r = await runAttach(args, {
      sql: db.sql, cfg, systemDir: join(REPO_ROOT, 'system'), mcpUrl: `http://127.0.0.1:${mcpPort}/mcp`, log: createLogger('attach-check'),
      engine: { kind: 'claude-cli', proxyUrl: `http://127.0.0.1:${proxyPort}`, credentials: planACredentials(oauthToken), claudeBin },
      parentEnv: { ...process.env, CLAUDE_CONFIG_DIR: configDir }, haltSentinel: env.SBRAIN_HALT_SENTINEL,
      out: (l) => process.stdout.write(`${l}\r\n`), err: (l) => process.stderr.write(`${l}\r\n`),
      async onExit(t, ctx) {
        const [s] = await db.sql<{ closed_at: Date | null }[]>`SELECT closed_at FROM sessions WHERE id = ${ctx.gateSessionId}`;
        hook = { transcript: t, ctx, sessionOpen: s?.closed_at === null };
      },
    });
    code = r.code;
    transcript = r.result?.transcript ?? null;
  }
  const sessions = await db.sql<{ id: string; agent_id: string; origin_channel: string; priority: string; budget_tokens: string;
    closed: boolean }[]>`
    SELECT id, agent_id, origin_channel, priority, budget_tokens::text, closed_at IS NOT NULL AS closed FROM sessions`;
  const session = sessions[0] ?? null;
  if (transcript === null) {
    // --cli: the transcript is where Claude Code wrote it, in the config dir.
    for (const slug of (() => { try { return readdirSync(join(configDir, 'projects')); } catch { return [] as string[]; } })()) {
      for (const f of readdirSync(join(configDir, 'projects', slug))) {
        if (f.endsWith('.jsonl')) transcript = parseTranscript(readFileSync(join(configDir, 'projects', slug, f), 'utf8'));
      }
    }
  }
  const ledger = await db.sql<{ n: number; tokens: string }[]>`
    SELECT count(*)::int AS n, coalesce(sum(tokens), 0)::text AS tokens FROM ledger WHERE session_id = ${session?.id ?? null}`;
  writeFileSync(out, `${JSON.stringify({ mode: cliMode ? 'cli' : 'in-process', code, work, transcript, hook, sessions,
    ledger: ledger[0] ?? null, requests: mock.requests }, null, 2)}\n`);
} finally {
  await Promise.all([proxy, mcp].map((s) => new Promise<void>((resolve) => {
    s.close(() => resolve());
    s.closeAllConnections();
  })));
  await mock.close();
  await db.drop();
}
