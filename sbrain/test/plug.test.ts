// The Claude Code plug (D-439; harness/plug.ts, cli/plug.ts): the stdio bridge forwards to the gate under its own gate
// session, closes it when its input ends, and names the owner's turn so the same call in one turn is one effect and
// the next turn's a new one; the turn hook counts turns and a resume keeps the count; the SessionStart hook writes the
// context file, prints what is new after a resume, leaves an owner's own CLAUDE.local.md alone and does nothing under a
// halt; connect writes the plug without changing what the repository tracks and refuses when it would; a forget removes
// the context files. Synthetic data only. Runs only with SBRAIN_TEST_DATABASE_URL.

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { m0Registry } from '../src/gate/actions.js';
import { closeSession, type GateDeps } from '../src/gate/gateway.js';
import { createMcpServer, type AgentTools } from '../src/gate/mcp.js';
import { buildForSession, openPlugSession } from '../src/cli/plug.js';
import { CONTEXT_FILE, CONTEXT_MARKER, PLUG_RULES, connectProject, contextDelta, contextDirFor, EXCLUDE_LINES, plugMcpServer, plugSettings,
  FIND_INSTRUCTIONS, FIND_TOOLS, plugStateDir, projectOfDir, readTurn, recordTurn, removePlugContexts, runBridge, sessionStart, sweepBridges,
  turnActivation, noteBridge } from '../src/harness/plug.js';
import { commit, NOW, put, seedContextEval, ZONE, type Seeded } from './support/context-eval.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const SYSTEM_SKILLS = join(import.meta.dirname, '..', '..', 'system', 'skills');

/** A Claude Code stand-in for the bridge: writes JSON-RPC lines, reads the answers by id. */
function client(): { input: PassThrough; output: PassThrough; call: (method: string, params?: unknown) => Promise<Record<string, unknown>>;
  notify: (method: string) => void; end: () => void } {
  const input = new PassThrough();
  const output = new PassThrough();
  const waiting = new Map<number, (m: Record<string, unknown>) => void>();
  let buf = '';
  output.setEncoding('utf8');
  output.on('data', (c: string) => {
    buf += c;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
      buf = buf.slice(nl + 1);
      waiting.get(m['id'] as number)?.(m);
    }
  });
  let id = 0;
  return {
    input, output,
    call: (method, params) => new Promise((r) => {
      const n = ++id;
      waiting.set(n, r);
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, ...(params === undefined ? {} : { params }) })}\n`);
    }),
    notify: (method) => { input.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`); },
    end: () => { input.end(); },
  };
}

const toolResult = (m: Record<string, unknown>): Record<string, unknown> =>
  JSON.parse(((m['result'] as { content: { text: string }[] }).content[0]?.text) ?? 'null') as Record<string, unknown>;

describe.skipIf(!TEST_DB_URL)('the Claude Code plug (live database)', () => {
  let db: FreshDb;
  let s: Seeded;
  let server: Server;
  let mcpUrl: string;
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-plug-test-')));
  const stateDir = plugStateDir(join(root, 'data'));
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'UTC', haltSentinel: join(root, 'HALT') };
  const writes: string[] = [];
  const tools: AgentTools = {
    draftMessage: async (c) => { writes.push(c.draftId); return { ok: true, text: `Synthetic draft ${writes.length}: ${c.brief}`, runId: null }; },
  };

  beforeAll(async () => {
    db = await freshDb();
    s = await seedContextEval(db.sql, root);
    server = createMcpServer({ sql: db.sql, gate, tools });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    mcpUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(root, { recursive: true, force: true });
    await db.drop();
  });

  it('the bridge: one gate session, the turn in every request, the same call once per turn, closed at the end', async () => {
    let turn: string | null = 'sess-1:prompt-a';
    const c = client();
    let opened = 0;
    const done = runBridge({ input: c.input, output: c.output, gateUrl: mcpUrl,
      open: async () => { opened++; return openPlugSession(db.sql, gate, 'kestrel'); },
      close: (id) => closeSession(db.sql, id), activation: async () => turn });
    const init = await c.call('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    expect((init['result'] as { protocolVersion: string }).protocolVersion).toBe('2025-11-25');
    c.notify('notifications/initialized');
    expect((await c.call('server/discover'))['error']).toMatchObject({ code: -32601 }); // an unknown method: answered, not hung
    const list = await c.call('tools/list');
    expect((list['result'] as { tools: { name: string }[] }).tools.map((t) => t.name)).toContain('message_find');

    // Read: what Priya said, in the project's scope.
    const found = toolResult(await c.call('tools/call', { name: 'message_find', arguments: { from: 'priya', source: 'slack', limit: 5 } }));
    expect(found['ok']).toBe(true);
    expect(JSON.stringify(found['messages'])).toContain('intermediate certificate');

    // The same draft twice in one turn is one draft; asked again in the next turn, a new one.
    const draft = { reply_to: s.ids['stagingFixed'], brief: 'Thank Priya for fixing staging.' };
    const a = toolResult(await c.call('tools/call', { name: 'message_draft', arguments: draft }));
    const b = toolResult(await c.call('tools/call', { name: 'message_draft', arguments: draft }));
    expect(a['ok']).toBe(true);
    expect(b['draft_id']).toBe(a['draft_id']);
    expect(writes).toHaveLength(1);
    turn = 'sess-1:prompt-b';
    const next = toolResult(await c.call('tools/call', { name: 'message_draft', arguments: draft }));
    expect(next['draft_id']).not.toBe(a['draft_id']);
    expect(writes).toHaveLength(2);

    // A bridge that restarts in the same turn (a new gate session) finds the turn's draft.
    const [row] = await db.sql<{ session_id: string; activation: string }[]>`
      SELECT session_id::text, activation FROM message_drafts WHERE id = ${next['draft_id'] as string}`;
    expect(row?.activation).toBe('turn:sess-1:prompt-b');
    c.end();
    const r = await done;
    expect(opened).toBe(1);
    expect(r.sessionId).toBe(row?.session_id);
    const [closed] = await db.sql<{ closed: boolean; agent_id: string }[]>`
      SELECT closed_at IS NOT NULL AS closed, agent_id FROM sessions WHERE id = ${r.sessionId}`;
    expect(closed).toEqual({ closed: true, agent_id: 'pl:kestrel' });

    const c2 = client();
    const done2 = runBridge({ input: c2.input, output: c2.output, gateUrl: mcpUrl, open: () => openPlugSession(db.sql, gate, 'kestrel'),
      close: (id) => closeSession(db.sql, id), activation: async () => turn });
    const again = toolResult(await c2.call('tools/call', { name: 'message_draft', arguments: draft }));
    expect(again['draft_id']).toBe(next['draft_id']);
    expect(writes).toHaveLength(2);
    c2.end();
    expect((await done2).sessionId).not.toBe(r.sessionId);
  });

  it('the bridge with no project: the main agent, only the tools that find messages, introduced to the client (D-448)', async () => {
    const c = client();
    const done = runBridge({ input: c.input, output: c.output, gateUrl: mcpUrl, offer: { tools: FIND_TOOLS, instructions: FIND_INSTRUCTIONS },
      open: () => openPlugSession(db.sql, gate, null), close: (id) => closeSession(db.sql, id), activation: async () => null });
    const init = await c.call('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    expect((init['result'] as { instructions: string }).instructions).toContain('message_find');
    const list = await c.call('tools/list');
    expect((list['result'] as { tools: { name: string }[] }).tools.map((t) => t.name).sort()).toEqual(['about_owner', 'memory_get', 'message_find']);
    const found = toolResult(await c.call('tools/call', { name: 'message_find', arguments: { from: 'priya', source: 'slack', limit: 5 } }));
    expect(JSON.stringify(found['messages'])).toContain('intermediate certificate');
    c.end();
    const { sessionId } = await done;
    const [x] = await db.sql<{ agent_id: string }[]>`SELECT agent_id FROM sessions WHERE id = ${sessionId}`;
    expect(x?.agent_id).toBe('main');
  });

  it('the bridge says so when serve is down, and a killed bridge\'s gate session is closed by the next one', async () => {
    const c = client();
    const done = runBridge({ input: c.input, output: c.output, gateUrl: 'http://127.0.0.1:9/mcp',
      open: () => openPlugSession(db.sql, gate, 'kestrel'), close: async () => {}, activation: async () => null });
    const r = await c.call('tools/list');
    expect((r['error'] as { message: string }).message).toContain('not reachable');
    c.end();
    const { sessionId } = await done;
    // Its process died without closing it: the note names a pid that is gone.
    const dead = spawnSync(process.execPath, ['-e', '0']).pid ?? 999_999;
    await noteBridge(stateDir, sessionId ?? '', dead);
    expect(await sweepBridges(stateDir, (id) => closeSession(db.sql, id))).toBe(1);
    const [x] = await db.sql<{ closed: boolean }[]>`SELECT closed_at IS NOT NULL AS closed FROM sessions WHERE id = ${sessionId}`;
    expect(x?.closed).toBe(true);
  });

  it('turns: each prompt a new one, a resume keeps the count, found by pid or session id', async () => {
    const dir = join(root, 'turns-test');
    expect(await recordTurn(dir, { session_id: 'S1' }, { pid: 4242, start: true })).toMatchObject({ prompt: 'start', n: 0 });
    expect(await recordTurn(dir, { session_id: 'S1', prompt_id: 'p-1' }, { pid: 4242 })).toMatchObject({ prompt: 'p-1', n: 1 });
    expect(await recordTurn(dir, { session_id: 'S1' }, { pid: 4242 })).toMatchObject({ prompt: 'n2', n: 2 });
    // Resumed in a new process: the count goes on.
    expect(await recordTurn(dir, { session_id: 'S1' }, { pid: 5151, start: true })).toMatchObject({ prompt: 'n2', n: 2 });
    expect(await readTurn(dir, { pid: 5151 })).toMatchObject({ session: 'S1', n: 2 });
    expect(await readTurn(dir, { pid: 1, session: 'S1' })).toMatchObject({ session: 'S1', n: 2 });
    expect(turnActivation({ session: 'S1', prompt: 'p/1', n: 1, at: '' })).toBe('S1:p_1');
  });

  it('the context hook: the file at start, what is new after a resume, nothing under a halt, an owner\'s file left alone', async () => {
    const cwd = join(root, 'session-dir');
    mkdirSync(cwd, { recursive: true });
    let now = NOW;
    const build = () => buildForSession({ sql: db.sql, knowledgeDir: s.knowledgeDir, mirrorsDir: s.mirrorsDir, timeZone: ZONE, now: () => now }, 'kestrel');
    let halted = false;
    const deps = { stateDir, build, halted: () => halted };
    const start = await sessionStart({ session_id: 'CS-1', source: 'startup', cwd }, deps);
    const file = readFileSync(join(cwd, CONTEXT_FILE), 'utf8');
    expect(file.startsWith(CONTEXT_MARKER)).toBe(true);
    expect(file).toContain('kestrel-deploy');
    // The skills' rules open the file: a session in a worktree of a linked-worktree checkout gets no skills, but this file.
    expect(file.indexOf(PLUG_RULES)).toBeGreaterThan(0);
    expect(file.indexOf(PLUG_RULES)).toBeLessThan(file.indexOf('<project_context'));
    expect(PLUG_RULES).toMatch(/then stop: no message_send in the turn that drafted it/);
    expect(PLUG_RULES).toMatch(/Only when the owner says to send it, in a later message, call mcp__sbrain__message_send/);
    expect(start.stdout).toContain(`is in ${CONTEXT_FILE}`);
    expect(start.stdout.length).toBeLessThan(10_000);
    // The record keeps hashes, no text.
    expect(readFileSync(join(stateDir, 'sessions', 'CS-1.json'), 'utf8')).not.toContain('kestrel-deploy');

    expect((await sessionStart({ session_id: 'CS-1', source: 'resume', cwd }, deps)).stdout).toContain('nothing new');

    // A message about the project arrives; the session is resumed (or compacted): only the new line is printed.
    const [ev] = await db.sql<{ id: string }[]>`
      INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, author_id, text, content_hash,
        origin, project_id)
      VALUES ('slack-work', 'work', 'in', 'slack:T0:C0KES:new', 1, '2026-12-18T09:00:00Z', 'slack:T0:C0KES:new', ${s.ids['priya'] ?? null},
        'The Kestrel ingest backlog is cleared, 0 pending batches.', '\\x02', 'external', ${s.projectId}) RETURNING id::text`;
    await db.sql`INSERT INTO event_stages (event_id, stage, result) VALUES (${ev!.id}, 'normalize', ${db.sql.json({ kind: 'message',
      conversation: { key: 'slack:T0:C0KES', type: 'channel', title: '#kestrel' }, author: null, mentions_owner: false, badges: [],
      forwarded: null, attachments: [], invalidated: [] })})`;
    now = new Date(NOW.getTime() + 60_000);
    const resumed = await sessionStart({ session_id: 'CS-1', source: 'compact', cwd }, deps);
    expect(resumed.stdout).toContain('<sbrain_update project="kestrel">');
    expect(resumed.stdout).toContain('backlog is cleared');
    expect(resumed.stdout).not.toContain('kestrel-deploy'); // what the session already had is not repeated
    expect(resumed.stdout.length).toBeLessThan(10_000);
    expect(readFileSync(join(cwd, CONTEXT_FILE), 'utf8')).toContain('backlog is cleared');

    // Under a halt: nothing written, nothing printed.
    halted = true;
    rmSync(join(cwd, CONTEXT_FILE));
    expect(await sessionStart({ session_id: 'CS-2', source: 'startup', cwd }, deps)).toEqual({ stdout: '', file: null, delta: 0 });
    expect(existsSync(join(cwd, CONTEXT_FILE))).toBe(false);
    halted = false;

    // The owner's own CLAUDE.local.md stays; the context goes in the hook's output.
    writeFileSync(join(cwd, CONTEXT_FILE), '# My own notes\n');
    const own = await sessionStart({ session_id: 'CS-3', source: 'startup', cwd }, deps);
    expect(readFileSync(join(cwd, CONTEXT_FILE), 'utf8')).toBe('# My own notes\n');
    expect(own.stdout).toContain('kestrel-deploy');
    expect(own.stdout.startsWith(PLUG_RULES)).toBe(true);
  });

  it('contextDelta: new blocks whole, new lines of the others, nothing for what was there', () => {
    const prevParts = ['<a>\nline 1\nline 2\n</a>', '<b x="1">\nkept\n</b>'];
    const blocks: Record<string, string[]> = {};
    const h = (l: string): string => createHash('sha256').update(l).digest('hex').slice(0, 16);
    for (const p of prevParts) { const ls = p.split('\n'); blocks[ls[0] ?? ''] = ls.slice(1).map(h); }
    expect(contextDelta({ blocks }, { parts: prevParts })).toEqual([]);
    expect(contextDelta({ blocks }, { parts: ['<a>\nline 1\nline 3\nline 2\n</a>', '<b x="1">\nkept\n</b>', '<c>\nnew\n</c>'] }))
      .toEqual(['<a>\nline 3\n</a>', '<c>\nnew\n</c>']);
  });

  it('connect: settings, skills, the exclude, the MCP server; no tracked file changes; refused when one would', async () => {
    const checkout = join(root, 'checkout');
    mkdirSync(checkout);
    execFileSync('git', ['init', '-q', checkout]);
    put(checkout, 'README.md', '# Kestrel checkout\n');
    commit(checkout, 'init');
    const data = join(root, 'data');
    const fakeClaude = join(root, 'fake-claude');
    writeFileSync(fakeClaude, `#!/bin/sh\necho "$CLAUDE_CONFIG_DIR $*" >> ${join(root, 'claude-calls')}\n`);
    chmodSync(fakeClaude, 0o755);
    const command = ['/opt/node/bin/node', '/srv/app/dist/main.js'];
    const r = await connectProject({ project: 'kestrel', checkout, dataDir: data, configDir: join(root, 'login'), command,
      skillsDir: SYSTEM_SKILLS, claudeBin: fakeClaude });
    expect(execFileSync('git', ['-C', checkout, 'status', '--porcelain'], { encoding: 'utf8' })).toBe('');
    expect(readFileSync(r.exclude, 'utf8').split('\n')).toEqual(expect.arrayContaining(EXCLUDE_LINES));
    expect(readFileSync(join(checkout, '.claude', 'skills', 'sbrain-write', 'SKILL.md'), 'utf8')).toContain('message_draft');
    const settings = JSON.parse(readFileSync(r.settings, 'utf8')) as Record<string, unknown>;
    expect(settings).toEqual(plugSettings('kestrel', command));
    expect(JSON.stringify(settings)).toContain('/opt/node/bin/node /srv/app/dist/main.js hook session-start --project kestrel');
    const calls = readFileSync(join(root, 'claude-calls'), 'utf8').trim().split('\n');
    expect(calls[0]).toBe(`${join(root, 'login')} mcp remove -s user sbrain`);
    expect(calls[1]).toBe(`${join(root, 'login')} mcp add-json -s user sbrain ${JSON.stringify(plugMcpServer(command))}`);
    expect(await projectOfDir(data, join(checkout, '.claude', 'worktrees', 'x'))).toBe('kestrel');
    expect(await projectOfDir(data, root)).toBeNull();
    // A session in one of the checkout's worktrees gets the checkout's one context file (it loads its ancestors' too).
    mkdirSync(join(checkout, '.claude', 'worktrees', 'x'), { recursive: true });
    expect(await contextDirFor(data, 'kestrel', join(checkout, '.claude', 'worktrees', 'x'))).toBe(r.checkout);
    expect(await contextDirFor(data, 'kestrel', root)).toBe(root);

    // Again: idempotent (the exclude block once).
    await connectProject({ project: 'kestrel', checkout, dataDir: data, configDir: join(root, 'login'), command, skillsDir: SYSTEM_SKILLS, claudeBin: fakeClaude });
    expect(readFileSync(r.exclude, 'utf8').split('\n').filter((l) => l === `/${CONTEXT_FILE}`)).toHaveLength(1);

    // A forget removes the context files sbrain wrote (the checkout's and its worktrees'), never another file.
    mkdirSync(join(checkout, '.claude', 'worktrees', 'w1'), { recursive: true });
    writeFileSync(join(checkout, CONTEXT_FILE), `${CONTEXT_MARKER}: kestrel -->\nold text\n`);
    writeFileSync(join(checkout, '.claude', 'worktrees', 'w1', CONTEXT_FILE), `${CONTEXT_MARKER}: kestrel -->\nold text\n`);
    mkdirSync(join(checkout, '.claude', 'worktrees', 'w2'), { recursive: true });
    writeFileSync(join(checkout, '.claude', 'worktrees', 'w2', CONTEXT_FILE), '# the owner\'s\n');
    expect(await removePlugContexts(data)).toBe(2);
    expect(existsSync(join(checkout, '.claude', 'worktrees', 'w2', CONTEXT_FILE))).toBe(true);

    // A repository that tracks CLAUDE.local.md: connect would change it, so it refuses.
    const tracked = join(root, 'tracked');
    mkdirSync(tracked);
    execFileSync('git', ['init', '-q', tracked]);
    put(tracked, CONTEXT_FILE, '# team notes\n');
    commit(tracked, 'init');
    await expect(connectProject({ project: 'kestrel', checkout: tracked, dataDir: join(root, 'data2'), configDir: join(root, 'login'),
      command, skillsDir: SYSTEM_SKILLS, claudeBin: fakeClaude })).rejects.toThrow(/tracks CLAUDE.local.md/);
  });

  it('the hook commands run as processes: the prompt hook records the turn under its parent\'s pid', () => {
    const data = join(root, 'data-cli');
    const main = join(import.meta.dirname, '..', 'src', 'main.ts');
    const tsx = join(import.meta.dirname, '..', 'node_modules', '.bin', 'tsx');
    const r = spawnSync(tsx, [main, 'hook', 'prompt'], { input: JSON.stringify({ session_id: 'CLI-1', prompt_id: 'pp-1', hook_event_name: 'UserPromptSubmit' }),
      env: { ...process.env, SBRAIN_DATA_DIR: data, SBRAIN_ENV: 'dev' }, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe('');
    const t = JSON.parse(readFileSync(join(plugStateDir(data), 'turns', 'sid-CLI-1.json'), 'utf8')) as { prompt: string };
    expect(t.prompt).toBe('pp-1');
  });
});
