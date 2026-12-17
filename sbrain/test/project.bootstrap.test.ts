// `sbrain project bootstrap <name>` (P5): a cockpit conversation with the project's Lead, mode explore, whose first
// owner message is system/prompts/project-bootstrap.md. One thread and one `lead.turn` job; a re-run while it is open
// posts nothing. Replayed on the fixture engine: the scripted turn writes PROJECT.md and a topic, the turn's
// knowledge.commit commits exactly those, and the Lead's next conversation has them in its pack. Then how the Leads' rows
// follow an edited template: the charter is read at every session, and serve's boot (loadAgents) brings each row's
// template_sha and def_sha to it, leaving its status alone. Synthetic data only.

import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrapPrompt, LEAD_TEMPLATE_FILE, runProject } from '../src/cli/project.js';
import { sessionCharter } from '../src/core/agents.js';
import { canonicalJson, sha256, type JsonObject } from '../src/core/hash.js';
import { m0Registry } from '../src/gate/actions.js';
import type { GateDeps } from '../src/gate/gateway.js';
import { createMcpServer } from '../src/gate/mcp.js';
import { ensureKnowledgeRepo } from '../src/harness/knowledge.js';
import { loadAgents } from '../src/orch/agents.js';
import { runOneJob } from '../src/orch/jobs.js';
import { reindex } from '../src/orch/knowledge.js';
import { endAppThread, leadTurnStage, openAppThread } from '../src/orch/ownerturn.js';
import { threadPack } from '../src/orch/pack.js';
import { addProject } from '../src/orch/projects.js';
import { pipelineHandlers } from '../src/orch/start.js';
import type { OrchDeps } from '../src/orch/support.js';
import { createOwnerTurnPort } from '../src/serve/ownerturn.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const SYSTEM_DIR = fileURLToPath(new URL('../../system/', import.meta.url));
const git = (dir: string, ...args: string[]): string => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).stdout.trim();
const templateSha = (systemDir: string): string => sha256(readFileSync(join(systemDir, 'agents', 'pl-template.md'), 'utf8')).toString('hex');

describe('the bootstrap prompt (no database)', () => {
  it('is generic: the project named, no comment, no placeholder left; it points at the tools and the sections', async () => {
    const text = await bootstrapPrompt(SYSTEM_DIR, 'acme');
    expect(text).not.toMatch(/<!--|<project>/);
    expect(text).toMatch(/^Build your memory of acme /);
    for (const s of ['message_find', 'memory_get', 'memory_state', 'Write and Edit', '`PROJECT.md`, 4 to 8 KB', '## Now', '## Repository',
      '## Where it is discussed', '## People', '## Decisions', '## Open', '## Dormant', 'topics/<topic>.md',
      'sbrain route set <conversation key> project:acme']) expect(text).toContain(s);
  });

  it('the Lead charter says what to do with a message the owner points at, with the tools that exist for it', () => {
    const c = sessionCharter('pl:acme', SYSTEM_DIR);
    expect(c).toMatch(/points you at a message[\s\S]*message_find[\s\S]*memory_get[\s\S]*message_draft[\s\S]*message_send/);
    expect(c).toContain('`PROJECT.md` first');
  });
});

describe.skipIf(!TEST_DB_URL)('sbrain project bootstrap (live database)', () => {
  let db: FreshDb;
  let server: Server;
  let mcpUrl: string;
  const scratch = mkdtempSync(join(tmpdir(), 'sbrain-bootstrap-'));
  const knowledge = join(scratch, 'knowledge');
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'UTC' };
  const lines: string[] = [];
  const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l), mirrorsDir: join(scratch, 'mirrors'),
    systemDir: SYSTEM_DIR, knowledgeDir: knowledge, gate };
  let threadId = '';
  let messageId = '';

  beforeAll(async () => {
    db = await freshDb();
    await addProject(db.sql, { name: 'acme', repo: 'example-org/acme', domain: 'work', url: 'https://example.invalid/acme.git',
      defaultBranch: 'main', template: { file: LEAD_TEMPLATE_FILE, sha: templateSha(SYSTEM_DIR) } });
    expect(ensureKnowledgeRepo(knowledge, { projects: ['acme'] }).error).toBeNull();
    await reindex(db.sql, knowledge);
    server = createMcpServer({ sql: db.sql, gate, tools: {} });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    mcpUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(scratch, { recursive: true, force: true });
    await db.drop();
  });

  it('opens one conversation with pl:acme in explore and posts the prompt as one lead.turn; a re-run posts nothing', async () => {
    expect(await runProject(['bootstrap', 'acme'], db.sql, io)).toBe(0);
    const threads = await db.sql<{ id: string; agent_id: string; surface: string; mode: string; live: boolean }[]>`
      SELECT t.id, t.agent_id, t.surface, t.mode, s.closed_at IS NULL AS live FROM threads t JOIN sessions s ON s.id = t.session_id`;
    expect(threads).toMatchObject([{ agent_id: 'pl:acme', surface: 'app', mode: 'explore', live: true }]);
    threadId = threads[0]?.id ?? '';
    const msgs = await db.sql<{ id: string; author: string; text: string; mode: string }[]>`
      SELECT id, author, text, mode FROM messages WHERE thread_id = ${threadId}`;
    expect(msgs).toEqual([{ id: expect.any(String), author: 'owner', text: await bootstrapPrompt(SYSTEM_DIR, 'acme'), mode: 'explore' }]);
    messageId = msgs[0]?.id ?? '';
    const jobKeys = async (): Promise<string[]> =>
      (await db.sql<{ job_key: string }[]>`SELECT job_key FROM jobs WHERE task = 'lead.turn'`).map((j) => j.job_key);
    expect(await jobKeys()).toEqual([`thread:${threadId}:turn:${messageId}`]);
    expect(lines.at(-1)).toBe(`bootstrap of acme: thread ${threadId}, message ${messageId}; serve runs the turn (cockpit: /thread/${threadId})`);

    expect(await runProject(['bootstrap', 'acme'], db.sql, io)).toBe(0);
    expect(lines.at(-1)).toBe(`bootstrap of acme already open: thread ${threadId} (end it in the cockpit to run it again)`);
    expect(await db.sql`SELECT id FROM threads`).toHaveLength(1);
    expect(await db.sql`SELECT id FROM messages`).toHaveLength(1);
    expect(await jobKeys()).toHaveLength(1);

    expect(await runProject(['bootstrap', 'nope'], db.sql, io)).toBe(1);
    expect(lines.at(-1)).toBe('no project nope (sbrain project add)');
    expect(await runProject(['bootstrap', 'Bad Name'], db.sql, io)).toBe(64);
    expect(await runProject(['bootstrap'], db.sql, io)).toBe(64);
    expect(await db.sql`SELECT id FROM threads`).toHaveLength(1);
  });

  it('replay: the scripted turn writes PROJECT.md and a topic, knowledge.commit commits them, the next conversation\'s pack has them', async () => {
    const project = '# acme\n\nA synthetic service.\n\n## Now\n- 2026-12-01: the queue rewrite is in review.\n\n## Repository\n- pnpm test\n';
    const topic = '# Build and deploy: the pipeline and its commands\n\n- CI runs on every push.\n';
    const seen: string[] = [];
    const port = createOwnerTurnPort({ sql: db.sql, engine: { kind: 'fixture', turnReply: ({ agentId, message }) => {
      seen.push(`${agentId}: ${message.slice(0, 40)}`);
      return { text: 'Wrote PROJECT.md and topics/build.md.', calls: [],
        edits: [{ path: 'projects/acme/PROJECT.md', text: project }, { path: 'projects/acme/topics/build.md', text: topic }] };
    } }, mcpUrl, mirrorsDir: io.mirrorsDir, worktreesDir: join(scratch, 'worktrees'), knowledgeDir: knowledge,
    dataDir: join(scratch, 'data'), systemDir: SYSTEM_DIR });
    await leadTurnStage({ sql: db.sql, gate, ownerTurn: port, knowledgeDir: knowledge }, threadId, messageId);
    expect(seen).toEqual(['pl:acme: Build your memory of acme from what exis']);
    expect(await db.sql`SELECT author, text FROM messages WHERE thread_id = ${threadId} ORDER BY seq`).toEqual([
      { author: 'owner', text: expect.stringMatching(/^Build your memory/) }, { author: 'agent', text: 'Wrote PROJECT.md and topics/build.md.' }]);
    const commits = await db.sql<{ payload: { paths: string[]; message: string } }[]>`SELECT payload FROM jobs WHERE task = 'knowledge.commit'`;
    expect(commits.map((c) => ({ ...c.payload, paths: [...c.payload.paths].sort() }))).toEqual([
      { paths: ['projects/acme/PROJECT.md', 'projects/acme/topics/build.md'], message: `thread ${threadId} turn 1` }]);

    await db.sql`UPDATE jobs SET status = 'done' WHERE task = 'lead.turn'`;
    const deps = { sql: db.sql, gate, now: () => new Date(), steps: {}, knowledgeDir: knowledge } as unknown as OrchDeps;
    const commit = pipelineHandlers(deps)['knowledge.commit'];
    if (!commit) throw new Error('no knowledge.commit handler');
    expect(await runOneJob(db.sql, { handlers: { 'knowledge.commit': commit } })).toBe('done');
    expect(git(knowledge, 'log', '-1', '--format=%s')).toBe(`thread ${threadId} turn 1`);
    expect(git(knowledge, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort())
      .toEqual(['projects/acme/PROJECT.md', 'projects/acme/topics/build.md']);
    expect(git(knowledge, 'status', '--porcelain')).toBe('');

    // The owner ends it; the Lead's next conversation starts from what the bootstrap wrote.
    await endAppThread(db.sql, threadId);
    const next = await openAppThread(db.sql, gate, { agentId: 'pl:acme', mode: 'discuss' });
    if (!next.ok) throw new Error(next.reason);
    const pack = await threadPack({ sql: db.sql, knowledgeDir: knowledge, now: new Date(), timeZone: 'UTC' }, next.threadId);
    expect(pack.commit).toBe(git(knowledge, 'rev-parse', 'HEAD'));
    expect(pack.text).toContain('- 2026-12-01: the queue rewrite is in review.');
    expect(pack.text).toContain('projects/acme/topics/build.md: # Build and deploy: the pipeline and its commands');
    // Ended, so a new bootstrap may run.
    expect(await runProject(['bootstrap', 'acme'], db.sql, io)).toBe(0);
    expect(lines.at(-1)).toMatch(/^bootstrap of acme: thread /);
    expect(await db.sql`SELECT id FROM threads WHERE agent_id = 'pl:acme'`).toHaveLength(3);
  });

  it('an edited template: the next session\'s charter has it; serve\'s boot brings the rows to it and keeps their status', async () => {
    const system = mkdtempSync(join(tmpdir(), 'sbrain-bootstrap-system-'));
    try {
      cpSync(join(SYSTEM_DIR, 'agents'), join(system, 'agents'), { recursive: true });
      await addProject(db.sql, { name: 'beta', repo: 'example-org/beta', domain: 'personal', url: 'https://example.invalid/beta.git',
        defaultBranch: 'main', template: { file: 'system/agents/pl-template.md', sha: templateSha(system) } });
      await db.sql`UPDATE agents SET status = 'paused' WHERE id = 'pl:beta'`;
      const rows = async () => db.sql<{ id: string; def: JsonObject; def_sha: string; status: string }[]>`
        SELECT id, def, def_sha, status FROM agents WHERE role = 'lead' ORDER BY id`;
      const before = await rows();
      // Nothing is stale: the boot changes nothing.
      expect((await loadAgents(db.sql, system)).leads).toEqual([]);
      expect(await rows()).toEqual(before);

      const path = join(system, 'agents', 'pl-template.md');
      writeFileSync(path, readFileSync(path, 'utf8').replace('## How you work\n', '## How you work\n\n- A new line of the charter.\n'));
      expect(sessionCharter('pl:beta', system)).toContain('- A new line of the charter.'); // no restart needed for the text
      const sha = templateSha(system);
      expect((await loadAgents(db.sql, system)).leads).toEqual(['pl:acme', 'pl:beta']);
      const after = await rows();
      for (const r of after) {
        expect(r.def['template_sha']).toBe(sha);
        expect(r.def_sha).toBe(sha256(canonicalJson(r.def)).toString('hex'));
        const was = before.find((b) => b.id === r.id);
        expect({ ...r.def, template_sha: null }).toEqual({ ...was?.def, template_sha: null });
      }
      expect(after.map((r) => [r.id, r.status])).toEqual([['pl:acme', 'active'], ['pl:beta', 'paused']]);
      expect((await loadAgents(db.sql, system)).leads).toEqual([]); // idempotent

      // A template that does not parse: the rows stay as they were.
      writeFileSync(path, '---\nid: pl:<project>\n---\n\n# broken\n');
      const r = await loadAgents(db.sql, system);
      expect(r.leads).toEqual([]);
      expect(r.errors).toEqual([expect.stringMatching(/^pl-template\.md: /)]);
      expect(await rows()).toEqual(after);
    } finally {
      rmSync(system, { recursive: true, force: true });
    }
  });
});
