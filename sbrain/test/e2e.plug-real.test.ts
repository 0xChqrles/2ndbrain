// E2E: the Claude Code plug (D-439) with the real `claude` binary on the owner's local signed-in Claude Code
// (E2E_REAL_CLAUDE=1; E2E_CLAUDE_WRAPPER names a wrapper that drops a parent session's variables). The synthetic
// Kestrel world (test/support/context-eval.ts), `project connect` on a worktree of its mirror (the MCP server added
// with Claude Code's own `claude mcp add-json` in a scratch config dir), then ordinary `claude -p` sessions with the
// settings file it wrote and the same MCP server: the context is there before the first question, message_find reads
// what someone said, message_draft drafts and nothing is sent until the owner says so, the send is the draft of the
// earlier turn, a resume prints what is new, every gate session the bridge opened is closed, and a halt refuses the
// tools. Synthetic data only. Spends a few plan turns.

import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { m0Registry } from '../src/gate/actions.js';
import type { GateDeps } from '../src/gate/gateway.js';
import { createMcpServer, type AgentTools } from '../src/gate/mcp.js';
import { CONTEXT_FILE, connectProject, plugCheckoutDir, plugMcpServer } from '../src/harness/plug.js';
import { ensureWorktree } from '../src/harness/repo.js';
import { seedContextEval, type Seeded } from './support/context-eval.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const REAL = process.env['E2E_REAL_CLAUDE'] === '1';
const CLAUDE = process.env['E2E_CLAUDE_WRAPPER'] || 'claude';
const SBRAIN = join(import.meta.dirname, '..');
const SYSTEM_SKILLS = join(SBRAIN, '..', 'system', 'skills');

interface Turn { text: string; tools: string[]; ms: number; firstTextMs: number | null; code: number | null; stderr: string }

describe.skipIf(!REAL || !TEST_DB_URL)('the Claude Code plug with the real claude (E2E_REAL_CLAUDE=1)', () => {
  let db: FreshDb;
  let s: Seeded;
  let server: Server;
  let port = 0;
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-plug-e2e-')));
  const data = join(root, 'data');
  const sentinel = join(root, 'halt', 'HALT');
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'UTC', haltSentinel: sentinel };
  const calls: { session: string; agent: string; tool: string; args: Record<string, unknown>; ok: boolean; result: unknown }[] = [];
  const tools: AgentTools = {
    draftMessage: async (c) => ({ ok: true, text: `Synthetic draft for ${c.conversation}: thanks, Priya, staging is green again.`, runId: null }),
  };
  const command = [process.execPath, '--import', pathToFileURL(join(SBRAIN, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href,
    join(SBRAIN, 'src', 'main.ts')];
  let checkout = '';
  let settings = '';
  const sid = randomUUID();
  const timings: Record<string, Turn> = {};

  const env = (): NodeJS.ProcessEnv => ({ ...process.env, SBRAIN_ENV: 'dev', SBRAIN_CRED_DB_URL: db.url, SBRAIN_DATA_DIR: data,
    SBRAIN_KNOWLEDGE_DIR: s.knowledgeDir, SBRAIN_MIRRORS_DIR: s.mirrorsDir, SBRAIN_GATE_MCP_PORT: String(port),
    SBRAIN_GATE_MCP_HOST: '127.0.0.1', SBRAIN_HALT_SENTINEL: sentinel, SBRAIN_TIME_ZONE: 'UTC' });

  /** One `claude -p` turn in the checkout, the session `sid` started or resumed, with the plug's settings and MCP server. */
  const turn = (prompt: string, o: { resume: boolean; cwd?: string; session?: string }): Promise<Turn> => new Promise((resolve) => {
    const mcp = join(root, 'mcp.json');
    writeFileSync(mcp, JSON.stringify({ mcpServers: { sbrain: plugMcpServer(command) } }));
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', 'opus', '--permission-mode', 'bypassPermissions',
      '--settings', settings, '--mcp-config', mcp, o.resume ? '--resume' : '--session-id', o.session ?? sid, '--', prompt];
    const t0 = Date.now();
    const p = spawn(CLAUDE, args, { cwd: o.cwd ?? checkout, env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let firstTextMs: number | null = null;
    const used: string[] = [];
    let text = '';
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (c: string) => {
      out += c;
      let nl: number;
      while ((nl = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, nl);
        out = out.slice(nl + 1);
        let m: { type?: string; message?: { content?: { type: string; name?: string; text?: string }[] }; result?: string };
        try { m = JSON.parse(line) as typeof m; } catch { continue; }
        if (m.type === 'assistant') {
          for (const b of m.message?.content ?? []) {
            if (b.type === 'tool_use' && b.name) used.push(b.name);
            if (b.type === 'text' && b.text && firstTextMs === null) firstTextMs = Date.now() - t0;
          }
        }
        if (m.type === 'result' && typeof m.result === 'string') text = m.result;
      }
    });
    p.stderr.setEncoding('utf8');
    p.stderr.on('data', (c: string) => { err += c; });
    p.once('close', (code) => resolve({ text, tools: used, ms: Date.now() - t0, firstTextMs, code, stderr: err.slice(-2000) }));
  });

  beforeAll(async () => {
    db = await freshDb();
    s = await seedContextEval(db.sql, root);
    // The staging thread as Slack keys it (<conversation>:<thread ts>), so a reply has a target.
    await db.sql`UPDATE events SET thread_key = 'slack:T0:C0KES:1765872600.000100' WHERE thread_key = 'slack:T0:C0KES:cert'`;
    server = createMcpServer({ sql: db.sql, gate, tools, observe: (c) => calls.push({ session: c.sessionId, agent: c.agentId, tool: c.tool,
      args: c.args, ok: c.ok, result: c.result }) });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
    const w = await ensureWorktree({ base: join(s.mirrorsDir, 'example-org', 'kestrel'), dir: plugCheckoutDir(data, 'kestrel'), branch: 'plug/kestrel' });
    const r = await connectProject({ project: 'kestrel', checkout: w.dir, dataDir: data, configDir: join(root, 'claude-config'), command,
      skillsDir: SYSTEM_SKILLS, claudeBin: CLAUDE });
    checkout = r.checkout;
    settings = r.settings;
  }, 120_000);
  afterAll(async () => {
    if (process.env['E2E_OUT']) writeFileSync(process.env['E2E_OUT'], `${JSON.stringify({ timings, calls: calls.map((c) => ({ ...c, result: undefined })) }, null, 2)}\n`);
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(root, { recursive: true, force: true });
    await db.drop();
  });

  it('connect registered the bridge with Claude Code\'s own command, and nothing tracked changed', () => {
    const cfg = JSON.parse(readFileSync(join(root, 'claude-config', '.claude.json'), 'utf8')) as { mcpServers?: Record<string, unknown> };
    expect(cfg.mcpServers?.['sbrain']).toMatchObject(plugMcpServer(command));
    expect(execFileSync('git', ['-C', checkout, 'status', '--porcelain'], { encoding: 'utf8' })).toBe('');
  });

  it('the context is there before the first question', async () => {
    const t = await turn('How do we deploy Kestrel, and what broke staging this week? Answer only from what you already know, without any tool.', { resume: false });
    timings['context'] = t;
    expect(t.code, t.stderr).toBe(0);
    expect(t.text).toMatch(/kestrel-deploy|release branch/i);
    expect(t.text).toMatch(/intermediate/i);
    expect(readFileSync(join(checkout, CONTEXT_FILE), 'utf8')).toContain('kestrel-deploy');
  }, 300_000);

  it('"look at what Priya said on Slack" reads it with message_find', async () => {
    const t = await turn('Look at what Priya said on Slack in #kestrel.', { resume: true });
    timings['message_find'] = t;
    expect(t.code, t.stderr).toBe(0);
    expect(t.tools).toContain('mcp__sbrain__message_find');
    expect(calls.some((c) => c.tool === 'message_find' && c.agent === 'pl:kestrel' && c.ok)).toBe(true);
    expect(t.text).toMatch(/intermediate|staging/i);
  }, 300_000);

  it('a message to a person: the Writer drafts, nothing is sent; "send it" in the next turn sends that draft', async () => {
    const t = await turn('Reply to Priya on Slack, in the thread of her message saying staging is fixed, to thank her.', { resume: true });
    timings['draft'] = t;
    expect(t.code, t.stderr).toBe(0);
    const drafts = calls.filter((c) => c.tool === 'message_draft' && c.ok);
    expect(drafts.length).toBeGreaterThanOrEqual(1);
    expect(calls.some((c) => c.tool === 'message_send')).toBe(false);
    const draftId = (drafts.at(-1)?.result as { draft_id: string }).draft_id;
    const [d] = await db.sql<{ activation: string }[]>`SELECT activation FROM message_drafts WHERE id = ${draftId}`;
    expect(d?.activation).toMatch(new RegExp(`^turn:${sid}:`));

    const send = await turn('Send it.', { resume: true });
    timings['send'] = send;
    expect(send.code, send.stderr).toBe(0);
    const sent = calls.filter((c) => c.tool === 'message_send');
    expect(sent.length).toBeGreaterThanOrEqual(1);
    expect(sent[0]?.args['draft_id']).toBe(draftId);
    expect(sent[0]?.result).toMatchObject({ ok: true, status: 'awaiting_owner' }); // review mode: the owner's card
  }, 600_000);

  it('a resume prints what is new since the session\'s context', async () => {
    const [ev] = await db.sql<{ id: string }[]>`
      INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, author_id, text, content_hash,
        origin, project_id)
      VALUES ('slack-work', 'work', 'in', 'slack:T0:C0KES:e2e', 1, now() - interval '1 minute', 'slack:T0:C0KES:e2e', ${s.ids['priya'] ?? null},
        'The Kestrel ingest backlog is cleared: 0 pending batches.', '\\x03', 'external', ${s.projectId}) RETURNING id::text`;
    await db.sql`INSERT INTO event_stages (event_id, stage, result) VALUES (${ev!.id}, 'normalize', ${db.sql.json({ kind: 'message',
      conversation: { key: 'slack:T0:C0KES', type: 'channel', title: '#kestrel' }, author: null, mentions_owner: false, badges: [],
      forwarded: null, attachments: [], invalidated: [] })})`;
    const t = await turn('Without any tool: what is new about Kestrel since this conversation started?', { resume: true });
    timings['resume_delta'] = t;
    expect(t.code, t.stderr).toBe(0);
    expect(t.text).toMatch(/backlog/i);
  }, 300_000);

  it('a session in a worktree of the checkout (as Remote Control spawns them) gets the one context file of the checkout', async () => {
    const wt = join(checkout, '.claude', 'worktrees', 'e2e');
    execFileSync('git', ['-C', checkout, 'worktree', 'add', '-q', '-b', 'worktree-e2e', wt]);
    const t = await turn('Without any tool: who is the pilot customer of Kestrel, and when does their contract renew?', { resume: false, cwd: wt,
      session: randomUUID() });
    timings['worktree'] = t;
    expect(t.code, t.stderr).toBe(0);
    expect(t.text).toMatch(/Bluefin/);
    expect(t.text).toMatch(/March/);
    expect(existsSync(join(wt, CONTEXT_FILE))).toBe(false);
    expect(execFileSync('git', ['-C', wt, 'status', '--porcelain'], { encoding: 'utf8' })).toBe('');
  }, 300_000);

  it('every gate session the bridges opened is closed; under a halt the tools are refused', async () => {
    const bridged = [...new Set(calls.map((c) => c.session))];
    expect(bridged.length).toBeGreaterThanOrEqual(3); // one per claude process that called a tool
    await new Promise((r) => setTimeout(r, 1_000));
    const open = await db.sql<{ id: string }[]>`SELECT id::text FROM sessions WHERE id = ANY(${bridged}::uuid[]) AND closed_at IS NULL`;
    expect(open).toEqual([]);

    execFileSync('mkdir', ['-p', join(root, 'halt')]);
    writeFileSync(sentinel, '{"by":"e2e"}\n');
    const before = calls.length;
    const t = await turn('Use the sbrain message_find tool to read the last message in #eng-general, then say what it returned.', { resume: true });
    timings['halted'] = t;
    const after = calls.slice(before);
    expect(after.every((c) => !c.ok)).toBe(true);
    expect(after.some((c) => (c.result as { error?: string }).error === 'halted')).toBe(true);
    rmSync(sentinel);
  }, 300_000);
});
