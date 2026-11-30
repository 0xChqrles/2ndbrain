// Spike S05 (issue #3): one live Lead consult through the metering proxy on the owner's subscription.
//
//   docker build -t sbrain-agent:dev agent-image
//   S05_PG_URL=postgres://sbrain:sbrain@<sbrain-pg>:5432/postgres sbrain/node_modules/.bin/tsx spikes/s05-live-lead-consult/run.ts
//
// Throwaway database, the real metering proxy and gate MCP endpoint on loopback, a synthetic repo, one CoS session,
// one consultRequest, one `claude-cli` Lead in the agent-image container (quick → Sonnet). It records the token
// profile from the ledger, the container's env names and mounts, and the reply, in out/result-<mode>-<time>.json. The OAuth token
// is read from ~/.config/2ndbrain/dev.env into the child env only; it is never printed or written.

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, type Sql } from '../../sbrain/src/core/db.js';
import { sha256 } from '../../sbrain/src/core/hash.js';
import { createLogger } from '../../sbrain/src/core/log.js';
import { migrate } from '../../sbrain/src/core/migrate.js';
import { m0Registry } from '../../sbrain/src/gate/actions.js';
import { awaitConsultReply, consultRequest } from '../../sbrain/src/gate/consult.js';
import { closeSession, openSession, type GateDeps } from '../../sbrain/src/gate/gateway.js';
import { createMcpServer } from '../../sbrain/src/gate/mcp.js';
import { prepareRepo } from '../../sbrain/src/harness/repo.js';
import { runLead } from '../../sbrain/src/harness/lead.js';
import { createMeteringProxy } from '../../sbrain/src/llmproxy/proxy.js';
import { pgMeterStore } from '../../sbrain/src/llmproxy/store.js';
import { ENV_CANARY, EVENTS, FILES } from './synthetic-repo.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'out');
const ADMIN_URL = process.env['S05_PG_URL'] ?? 'postgres://sbrain:sbrain@127.0.0.1:5432/postgres'; // the dev sbrain-pg
const IMAGE = process.env['S05_IMAGE'] ?? 'sbrain-agent:dev';
const MODE = (process.env['S05_MODE'] ?? 'quick') as 'quick' | 'thorough';
const QUESTION = 'Could we support a new scheduling strategy by Friday? Alex wants a deadline-aware strategy so SLA jobs jump the queue.';

function oauthToken(): string {
  const text = readFileSync(join(homedir(), '.config/2ndbrain/dev.env'), 'utf8');
  const line = text.split('\n').find((l) => l.startsWith('CLAUDE_CODE_OAUTH_TOKEN='));
  const v = line?.slice('CLAUDE_CODE_OAUTH_TOKEN='.length).trim().replace(/^["']|["']$/g, '');
  if (!v) throw new Error('CLAUDE_CODE_OAUTH_TOKEN missing from dev.env');
  return v;
}

const listen = (s: Server): Promise<number> =>
  new Promise((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  const token = oauthToken();
  const src = join(OUT, `synthetic-repo-${randomBytes(3).toString('hex')}`);
  const log = createLogger('s05');

  // 1. throwaway database
  const dbName = `sbrain_s05_${randomBytes(4).toString('hex')}`;
  const admin = createPool({ url: ADMIN_URL, role: 'sbrain_deploy', max: 1 });
  await admin.unsafe(`CREATE DATABASE ${dbName}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  const sql: Sql = createPool({ url: url.toString(), role: 'sbrain_gate', max: 8 });
  const servers: Server[] = [];
  let cleanupRepo: (() => Promise<void>) | null = null;
  try {
    await migrate(sql);
    const def = sql.json({ charter: 's05' });
    await sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES
      ('cos', 'cos', 'step', ${def}, ${'0'.repeat(64)}),
      ('pl:runtime', 'project_lead', 'harness', ${def}, ${'0'.repeat(64)})`;
    const people = new Map<string, string>();
    for (const name of ['Alex', 'Sam', 'Bob']) {
      const [e] = await sql<{ id: string }[]>`INSERT INTO entities (kind, name) VALUES ('person', ${name}) RETURNING id`;
      if (e) people.set(name, e.id);
    }
    for (const [i, ev] of EVENTS.entries()) {
      const author = people.get(ev.text.split(':')[0] ?? '') ?? null;
      await sql`
        INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, author_id, text,
                            content_hash, origin, integrity)
        VALUES ('sim', 'synthetic', 'in', ${`s05-${i}`}, 1, ${new Date(Date.now() - ev.hoursAgo * 3_600_000)}, 'sim:runtime:1',
                ${author}, ${ev.text}, ${sha256(ev.text)}, 'external', 'untrusted')`;
    }

    // 2. metering proxy + gate MCP endpoint on loopback, with request-line observers (no bodies)
    const proxyReqs: string[] = [];
    const mcpReqs: string[] = [];
    const proxy = createMeteringProxy({ store: pgMeterStore(sql), log });
    proxy.on('request', (req: IncomingMessage) => proxyReqs.push(`${req.method} ${(req.url ?? '').split('?')[0]}`));
    const deps: GateDeps = { registry: m0Registry(), timeZone: 'UTC' };
    const mcp = createMcpServer({ sql, gate: deps, log });
    mcp.on('request', (req: IncomingMessage) => mcpReqs.push(`${req.method} ${req.url}`));
    servers.push(proxy, mcp);
    const proxyPort = await listen(proxy);
    const mcpPort = await listen(mcp);

    // 3. synthetic repo → read-only checkout
    for (const [p, text] of Object.entries(FILES)) {
      mkdirSync(dirname(join(src, p)), { recursive: true });
      writeFileSync(join(src, p), text);
    }
    const git = (...a: string[]) => execFileSync('git', ['-C', src, '-c', 'user.name=s05', '-c', 'user.email=s05@example.invalid', ...a]);
    git('init', '-q');
    git('add', '-A', '-f');
    git('commit', '-q', '-m', 'toysched: fifo and round-robin strategies');
    const repo = await prepareRepo({ source: src, parentDir: OUT });
    cleanupRepo = repo.cleanup;

    // 4. CoS session → consult → callee session
    const cos = await openSession(sql, deps, { agentId: 'cos', domain: 'synthetic', originChannel: 'event', ttlSeconds: 3600,
      budgetTokens: 4_000_000 });
    const c = await consultRequest(sql, deps, { fromSessionId: cos.id, toAgent: 'pl:runtime',
      request: { v: 1, question: QUESTION, why: 'Alex asked in #runtime; the reply commits us to a date', want: 'feasibility', mode: MODE, context_refs: [] } });
    if (!c.ok) throw new Error(`consult refused: ${c.reason}`);

    // 5. watch for the container to record what it was given (env names, mounts), never values
    let inspected: Record<string, unknown> | null = null;
    const watcher = setInterval(() => {
      if (inspected) return;
      try {
        const name = execFileSync('docker', ['ps', '--filter', 'name=sbrain-lead-', '--format', '{{.Names}}']).toString().trim().split('\n')[0];
        if (!name) return;
        const [info] = JSON.parse(execFileSync('docker', ['inspect', name]).toString()) as {
          Config: { Env: string[]; User: string }; HostConfig: { ReadonlyRootfs: boolean; CapDrop: string[]; NetworkMode: string; Tmpfs: Record<string, string> };
          Mounts: { Type: string; Destination: string; RW: boolean }[] }[];
        if (!info) return;
        const env = info.Config.Env;
        inspected = {
          envNames: env.map((e) => e.split('=')[0]).sort(),
          envHoldsDbUrl: env.some((e) => e.includes(dbName) || e.includes('postgres://')),
          envHoldsOtherDevSecrets: env.some((e) => /GEMINI|TELEGRAM|SLACK|GOOGLE_CLOUD/.test(e)),
          user: info.Config.User, readonlyRootfs: info.HostConfig.ReadonlyRootfs, capDrop: info.HostConfig.CapDrop,
          network: info.HostConfig.NetworkMode, tmpfs: Object.keys(info.HostConfig.Tmpfs ?? {}),
          mounts: info.Mounts.map((m) => ({ type: m.Type, dest: m.Destination, rw: m.RW })),
        };
      } catch {
        // not up yet
      }
    }, 300);

    // 6. the live Lead
    const t0 = Date.now();
    const lead = await runLead({ agentId: 'pl:runtime', sessionToken: c.callee.token, mcpUrl: `http://127.0.0.1:${mcpPort}/mcp`,
      repoDir: repo.dir, repoCommit: repo.commit, question: QUESTION, mode: MODE, want: 'feasibility',
      why: 'Alex asked in #runtime; the reply commits us to a date', timeoutMs: 15 * 60_000,
      engine: { kind: 'claude-cli', proxyUrl: `http://127.0.0.1:${proxyPort}`, oauthToken: token,
        isolation: { kind: 'docker', image: IMAGE } } });
    const wallMs = Date.now() - t0;
    clearInterval(watcher);
    await closeSession(sql, c.callee.sessionId);

    // 7. what landed
    const answer = await awaitConsultReply(sql, deps, { messageId: c.messageId });
    const ledger = await sql<{ at: Date; model: string | null; tokens: string; status: number | null; incomplete: boolean; usage: Record<string, number> }[]>`
      SELECT at, model, tokens::text, status, incomplete, usage FROM ledger WHERE session_id = ${c.callee.sessionId} ORDER BY at`;
    const plan = await sql`SELECT window_name, status, utilization, representative FROM plan_windows ORDER BY window_name`;
    const totals = ledger.reduce((t, r) => ({
      requests: t.requests + 1, weighted: t.weighted + Number(r.tokens),
      input: t.input + (r.usage['input_tokens'] ?? 0), output: t.output + (r.usage['output_tokens'] ?? 0),
      cacheRead: t.cacheRead + (r.usage['cache_read_input_tokens'] ?? 0),
      cacheWrite: t.cacheWrite + (r.usage['cache_creation_input_tokens'] ?? 0),
      cacheWrite1h: t.cacheWrite1h + (r.usage['cache_creation_1h'] ?? 0),
      thinking: t.thinking + (r.usage['thinking_tokens'] ?? 0),
    }), { requests: 0, weighted: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, thinking: 0 });
    const result = {
      at: new Date().toISOString(), mode: MODE, image: IMAGE, repoCommit: repo.commit, repoRemoved: repo.removed,
      envCanaryInRepo: JSON.stringify(readdirDeep(repo.dir)).includes('.env'),
      lead: { status: lead.status, wallMs, durationMs: lead.durationMs, toolCalls: lead.toolCalls, replyErrors: lead.replyErrors,
        exitCode: lead.exitCode, error: lead.error ?? null, inits: lead.inits, turns: lead.turns, result: lead.result },
      reply: answer, calleeBudgetTokens: c.callee.budgetTokens,
      ledger: ledger.map((r) => ({ at: r.at, model: r.model, tokens: Number(r.tokens), status: r.status, incomplete: r.incomplete, usage: r.usage })),
      totals, plan, proxyRequests: proxyReqs, mcpRequests: mcpReqs, container: inspected,
    };
    const text = JSON.stringify(result, null, 2);
    if (text.includes(token) || text.includes(c.callee.token)) throw new Error('a secret reached the result file; not writing it');
    if (text.includes(ENV_CANARY)) throw new Error('the .env canary reached the result');
    writeFileSync(join(OUT, `result-${MODE}-${Date.now()}.json`), text);
    process.stdout.write(`${JSON.stringify({ status: lead.status, wallMs, totals, reply: answer.status, container: inspected }, null, 2)}\n`);
  } finally {
    for (const s of servers) s.close();
    await cleanupRepo?.();
    rmSync(src, { recursive: true, force: true });
    await sql.end();
    await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  }
}

function readdirDeep(dir: string): string[] {
  return execFileSync('find', [dir]).toString().split('\n').filter(Boolean);
}

await main();
