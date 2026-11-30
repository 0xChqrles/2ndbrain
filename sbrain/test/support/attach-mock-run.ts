// The live check of `sbrain attach` without a model: the real path (src/cli/attach.ts → the harness →
// `docker run -it sbrain-agent:dev claude …`) on a throwaway database with the synthetic world, the real metering
// proxy and gate MCP endpoint (a stand-in for `sbrain serve`), and the mock Anthropic API (./mock-anthropic.ts) as the
// proxy's upstream. A placeholder subscription token; nothing reaches Anthropic. It needs a terminal:
// test/support/attach-tty.exp drives it (types prompts, `/cost`, `/exit`); test/attach.test.ts runs both modes when
// SBRAIN_TEST_ATTACH_TTY=1.
//
//   SBRAIN_TEST_DATABASE_URL=… npx tsx test/support/attach-mock-run.ts <result.json> [--cli]
//
// Default: runAttach in this process (with an exit hook that checks the session is still open). `--cli`: the command
// itself, `tsx src/main.ts attach pl:runtime …`, as a child with the terminal, configured only through the env the
// way `sbrain dev run` configures it (SBRAIN_CRED_DB_URL, SBRAIN_*_PORT, CLAUDE_CODE_OAUTH_TOKEN).
// Writes a JSON result (exit code, transcript, what the mock saw, the ledger and session rows) for the test to check.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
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
import { findTranscript, parseTranscript, type AttachExitContext, type AttachTranscript } from '../../src/harness/attach.js';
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
const ATTACH_ARGS = ['pl:runtime', '--mode', 'socratic', '--quick', '--keep'];

const db = await freshDb();
const work = mkdtempSync(join(tmpdir(), 'sbrain-attach-check-'));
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
        env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: process.env['HOME'] ?? '/', TERM: process.env['TERM'] ?? 'xterm-256color',
          ...(process.env['DOCKER_HOST'] ? { DOCKER_HOST: process.env['DOCKER_HOST'] } : {}), ...env,
          SBRAIN_CRED_DB_URL: db.url, SBRAIN_LLMPROXY_PORT: String(proxyPort), SBRAIN_GATE_MCP_PORT: String(mcpPort),
          CLAUDE_CODE_OAUTH_TOKEN: oauthToken },
      });
      child.once('error', () => resolve(null));
      child.once('close', (c) => resolve(c));
    });
  } else {
    const args = parseAttachArgs(ATTACH_ARGS);
    if (typeof args === 'string') throw new Error(args);
    const r = await runAttach(args, {
      sql: db.sql, cfg, systemDir: join(REPO_ROOT, 'system'), mcpUrl: `http://127.0.0.1:${mcpPort}/mcp`, log: createLogger('attach-check'),
      engine: { kind: 'claude-cli', proxyUrl: `http://127.0.0.1:${proxyPort}`, oauthToken,
        isolation: { kind: 'docker', image: process.env['SBRAIN_AGENT_IMAGE'] ?? 'sbrain-agent:dev' } },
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
    allowed_actions: string[]; closed: boolean }[]>`
    SELECT id, agent_id, origin_channel, priority, budget_tokens::text, allowed_actions, closed_at IS NOT NULL AS closed FROM sessions`;
  const session = sessions[0] ?? null;
  if (transcript === null) {
    // --cli: the command kept its session directory (--keep); find the transcript there.
    const { readdir, readFile } = await import('node:fs/promises');
    for (const d of await readdir(join(cfg.dataDir, 'attach')).catch(() => [] as string[])) {
      if (!d.startsWith('session-')) continue;
      const dir = join(cfg.dataDir, 'attach', d);
      for (const slug of await readdir(join(dir, '.claude', 'projects')).catch(() => [] as string[])) {
        for (const f of await readdir(join(dir, '.claude', 'projects', slug))) {
          const p = await findTranscript(dir, f.replace(/\.jsonl$/, ''));
          if (p) transcript = parseTranscript(await readFile(p, 'utf8'));
        }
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
