// Minimal missions (plan A9, commit 17; ARCHITECTURE §10.1; D-281): a queued mission runs one agent session in its
// workspace, posts in its topic, and reports to the agent that owns it; a session is never run twice (a crash, a halt
// or a failure ends the mission `failed` and reports that); missions run on their own worker, at most N at once; a
// mission's notify_owner and mission_start; serve's workspace (a worktree of the repository's local base, else a
// scratch directory). The database parts run only with SBRAIN_TEST_DATABASE_URL.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Sql } from '../src/core/db.js';
import type { JsonObject } from '../src/core/hash.js';
import { MissionReport } from '../src/core/protocol.js';
import { m0Registry } from '../src/gate/actions.js';
import { openSession, type GateDeps } from '../src/gate/gateway.js';
import { ensureKnowledgeRepo } from '../src/harness/knowledge.js';
import { buildSyntheticRepo, mirrorDir } from '../src/harness/repo.js';
import { agentTools, missionStart } from '../src/orch/agenttools.js';
import { claimableTasks } from '../src/orch/control.js';
import { claimNext, drainJobs } from '../src/orch/jobs.js';
import { missionReportStage, missionRunStage, missionSweep, ownerProjectId } from '../src/orch/missions.js';
import { buildLeadPack } from '../src/orch/pack.js';
import type { AgentRunInput, AgentRunPort, MissionWorkspace, NotificationToDeliver } from '../src/orch/ports.js';
import { pipelineHandlers, startOrch, sweepTick } from '../src/orch/start.js';
import type { OrchDeps } from '../src/orch/support.js';
import { createAgentRunPort } from '../src/serve/agentrun.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const T0 = new Date('2026-12-01T09:00:00Z');
const FIXTURE = new URL('../../fixtures/synthetic/repos/runtime-synth/', import.meta.url).pathname;

describe('serve: a mission\'s workspace and the fixture engine', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'sbrain-missions-'));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
  const port = (engine: Parameters<typeof createAgentRunPort>[0]['engine']) => createAgentRunPort({ sql: {} as Sql, engine,
    mcpUrl: 'http://127.0.0.1:1/mcp', mirrorsDir: join(scratch, 'mirrors'), worktreesDir: join(scratch, 'worktrees'),
    knowledgeDir: join(scratch, 'knowledge'), dataDir: scratch, systemDir: '/nonexistent' });
  const id = '01a24448-0000-7000-8000-000000000001';

  it('a worktree of the repository\'s local base on mission/<id>, kept; a scratch directory otherwise', async () => {
    const built = await buildSyntheticRepo(FIXTURE, mirrorDir(join(scratch, 'mirrors'), 'synthetic/runtime'));
    const p = port({ kind: 'fixture' });
    const w = await p.missionWorkspace(id, 'synthetic/runtime');
    expect(w).toEqual({ kind: 'worktree', dir: join(scratch, 'worktrees', 'mission', id), branch: `mission/${id}`, commit: built.commit });
    // Idempotent: the same worktree, with what the mission did in it.
    writeFileSync(join(w.dir, 'NOTES.md'), 'found it\n');
    execFileSync('git', ['-C', w.dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'add', '-A']);
    execFileSync('git', ['-C', w.dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '-q', '-m', 'mission work']);
    const again = await p.missionWorkspace(id, 'synthetic/runtime');
    expect(again.dir).toBe(w.dir);
    expect(await p.head?.(w.dir)).not.toBe(built.commit);
    expect(existsSync(join(w.dir, 'NOTES.md'))).toBe(true);
    // No local base (or no repository): a scratch directory under the data dir.
    expect(await p.missionWorkspace(id, 'someone/else')).toEqual({ kind: 'scratch', dir: join(scratch, 'missions', id), branch: null, commit: null });
    expect(await p.missionWorkspace(id, null)).toMatchObject({ kind: 'scratch' });
    expect(await p.missionWorkspace(id, '../../etc')).toMatchObject({ kind: 'scratch' });
  });

  it('the fixture engine answers a background run with its scripted reply, or refuses', async () => {
    const input: AgentRunInput = { agentId: 'mission', purpose: 'mission', sessionToken: 't', cwd: '/w', prompt: 'p', directives: [], idleMs: 1000 };
    expect(await port({ kind: 'fixture', agentRunReply: (c) => `${c.agentId}:${c.purpose}:${c.cwd}` }).run(input))
      .toEqual({ text: 'mission:mission:/w', engineSessionId: null, usage: null, engine: 'fixture' }); // through fixtureDriver (plan M1)
    // a codex pin with no codex account configured: refused before any process (D-305)
    await expect(port({ kind: 'fixture' }).run({ ...input, codex: { account: 'main' }, model: { model: 'gpt-6.2-sol', effort: 'medium' } }))
      .rejects.toThrow(/codex account main is not configured/);
    await expect(port({ kind: 'fixture' }).run(input)).rejects.toThrow(/claude-cli/);
  });
});

describe.skipIf(!TEST_DB_URL)('missions (live database)', () => {
  let db: FreshDb;
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'UTC', now: () => T0 };
  const runs: AgentRunInput[] = [];
  const delivered: string[] = [];
  let behave: (i: AgentRunInput) => Promise<string> = async (i) => `${i.purpose} done`;
  let workspaceError: string | null = null;
  const ws = (id: string): MissionWorkspace => ({ kind: 'scratch', dir: `/data/missions/${id}`, branch: null, commit: null });
  const port: AgentRunPort = {
    run: async (i) => {
      runs.push(i);
      return { text: await behave(i), engineSessionId: '01a24448-0000-7000-8000-00000000abcd' };
    },
    missionWorkspace: async (id) => {
      if (workspaceError !== null) throw new Error(workspaceError);
      return ws(id);
    },
  };
  let deps: OrchDeps;

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES
      ('cos', 'cos', 'agent', '{"workdir": "knowledge"}', ${'0'.repeat(64)}),
      ('lead:perso', 'lead', 'agent', '{"workdir": "knowledge/perso"}', ${'0'.repeat(64)}),
      ('mission', 'mission', 'agent', '{}', ${'0'.repeat(64)}),
      ('pl:acme-api', 'project_lead', 'agent', '{}', ${'0'.repeat(64)})`;
    deps = { sql: db.sql, gate, now: () => T0, steps: {
      notifier: { deliver: async (n: NotificationToDeliver) => { delivered.push(n.id); return { status: 'sent' as const }; } },
      agentRun: port,
    } as never };
  });
  afterAll(async () => { await db.drop(); });
  beforeEach(async () => {
    runs.length = 0;
    behave = async (i) => `${i.purpose} done`;
    workspaceError = null;
    delete port.prepare;
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
    await db.sql`UPDATE jobs SET status = 'done' WHERE status IN ('queued', 'running')`;
  });

  let n = 0;
  const start = async (brief: JsonObject = { v: 1, title: 'Compare passport photo shops', brief: 'Compare three shops near home.', repo: null },
    owner = 'lead:perso') => {
    const r = await missionStart(db.sql, { sessionId: (await session()).id, agentId: 'cos', ownerAgent: owner, brief, idemKey: `k-${++n}` });
    if (!r.ok) throw new Error(r.error);
    return r.mission_id;
  };
  const session = () => openSession(db.sql, gate, { agentId: 'cos', domain: 'synthetic', originChannel: 'event' });
  const drain = () => drainJobs(db.sql, { handlers: pipelineHandlers(deps), taskFilter: claimableTasks(deps), backoffMs: () => 0 });
  /** Missions other tests left open are closed, so a sweep here only sees this test's. */
  const closeOthers = () => db.sql`UPDATE missions SET status = 'done' WHERE status IN ('queued', 'running', 'reviewing')`;
  const mission = async (id: string) => (await db.sql<{ status: string; workdir: string | null; workspace: JsonObject | null;
    report: JsonObject | null; engine_session_id: string | null; started_at: Date | null; ended_at: Date | null }[]>`
    SELECT status, workdir, workspace, report, engine_session_id::text, started_at, ended_at FROM missions WHERE id = ${id}`)[0];
  const lines = async (id: string) => (await db.sql<{ dedup_key: string; topic: string; what: string }[]>`
    SELECT dedup_key, topic, body->>'what' AS what FROM notifications WHERE topic = ${`mission:${id}`} ORDER BY created_at, id`);
  const runRows = async (id: string) => db.sql<{ agent_id: string; trigger_kind: string; status: string }[]>`
    SELECT agent_id, trigger_kind, status FROM runs WHERE trigger_ref = ${id} ORDER BY started_at, id`;

  it('runs once in its workspace, posts in its topic on start and end, and reports to its owner, who reviews it once', async () => {
    const id = await start();
    await drain();
    expect(runs.map((r) => [r.agentId, r.purpose, r.cwd])).toEqual([['mission', 'mission', `/data/missions/${id}`], ['lead:perso', 'mission_report', null]]);
    expect(runs[0]?.prompt).toContain('Compare three shops near home.');
    expect(runs[0]?.prompt).toContain('you report to lead:perso');
    expect(runs[1]?.prompt).toContain('mission done'); // the mission's last message is the report
    expect(runs[0]?.signal).toBeInstanceOf(AbortSignal); // the job's lease-lost signal kills the session (D-282)
    expect(runs[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(await db.sql`SELECT max_attempts FROM jobs WHERE job_key = ${`mission:${id}`}`).toEqual([{ max_attempts: 3 }]);
    const m = await mission(id);
    expect(m).toMatchObject({ status: 'done', workdir: `/data/missions/${id}`, workspace: ws(id), engine_session_id: '01a24448-0000-7000-8000-00000000abcd' });
    expect(MissionReport.parse(m?.report)).toEqual({ v: 1, status: 'done', summary: 'mission done', reason: null,
      workspace: { kind: 'scratch', dir: `/data/missions/${id}`, branch: null, base: null, head: null } });
    expect(await lines(id)).toEqual([
      { dedup_key: `mission:${id}:started`, topic: `mission:${id}`, what: 'Mission started: Compare passport photo shops' },
      { dedup_key: `mission:${id}:ended`, topic: `mission:${id}`, what: 'Mission finished: Compare passport photo shops' }]);
    expect(await runRows(id)).toEqual([{ agent_id: 'mission', trigger_kind: 'mission', status: 'ok' },
      { agent_id: 'lead:perso', trigger_kind: 'mission_report', status: 'ok' }]);
    // Every completed job again (a crash before completion, a re-enqueue): nothing runs twice, no line twice.
    const done = await db.sql<{ task: string; payload: JsonObject }[]>`SELECT task, payload FROM jobs WHERE task LIKE 'mission.%' AND status = 'done'`;
    await db.sql`UPDATE jobs SET status = 'done' WHERE status = 'queued'`;
    for (const j of done) await db.sql`INSERT INTO jobs (task, payload) VALUES (${j.task}, ${db.sql.json(j.payload)})`;
    await drain();
    await missionRunStage(deps, id);
    await missionReportStage(deps, id);
    expect(runs).toHaveLength(2);
    expect(await lines(id)).toHaveLength(2);
  });

  it('leaves a note (D-344): a Lead\'s mission under its project, in the Lead\'s next pack; a last message that is not one still reports', async () => {
    const kdir = join(realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-mission-notes-'))), 'knowledge');
    expect(ensureKnowledgeRepo(kdir, { projects: ['acme-api'] }).error).toBeNull();
    const git = (...args: string[]): string => execFileSync('git', ['-C', kdir, ...args], { encoding: 'utf8' }).trim();
    const note = { report: 'Fixed the flaky test on mission/x.', summary: 'The retry test raced the clock; it now waits on the event.',
      follow_ups: [{ text: 'Watch the next CI runs', due_text: null }], learned_about_owner: [], learned_about_people: [] };
    behave = async (i) => (i.purpose === 'mission' ? JSON.stringify(note) : 'noted');
    deps.knowledgeDir = kdir;
    try {
      const id = await start({ v: 1, title: 'Fix the flaky test', brief: 'Fix the flaky retry test.', repo: null }, 'pl:acme-api');
      await drain();
      // The report is the note's `report`; the rest is the note, committed under the project.
      expect(MissionReport.parse((await mission(id))?.report).summary).toBe(note.report);
      expect(runs.find((r) => r.purpose === 'mission')?.outputSchema).toMatchObject({ type: 'object' });
      const paths = git('ls-files', 'projects/acme-api/notes/').split('\n').filter((p) => p.endsWith(`mission-${id}.md`));
      expect(paths).toEqual([expect.stringMatching(new RegExp(`^projects/acme-api/notes/\\d{4}-\\d{2}-\\d{2}/mission-${id}\\.md$`))]);
      const path = paths[0] ?? '';
      expect(git('log', '--format=%s', '--', path)).toBe(`mission ${id} note`);
      const text = git('show', `HEAD:${path}`);
      expect(text).toContain('# Mission: Fix the flaky test, ended ');
      expect(text).toContain(`## Summary\n\n${note.summary}`);
      expect(text).toContain('- Follow-up: Watch the next CI runs');
      const pack = await buildLeadPack({ sql: db.sql, knowledgeDir: kdir, now: new Date(), timeZone: 'UTC' },
        { agentId: 'pl:acme-api', slug: 'acme-api', projectId: null });
      expect(pack.items).toContain(path);

      // A last message that is not the object: the report is the message whole, the note job fails, nothing is written.
      behave = async (i) => (i.purpose === 'mission' ? 'Done, no object.' : 'noted');
      const plain = await start({ v: 1, title: 'Plain', brief: 'Answer in prose.', repo: null }, 'pl:acme-api');
      await drain();
      expect(MissionReport.parse((await mission(plain))?.report)).toMatchObject({ status: 'done', summary: 'Done, no object.' });
      expect(runs.filter((r) => r.agentId === 'pl:acme-api' && r.purpose === 'mission_report')).toHaveLength(2);
      expect(await db.sql`SELECT status, last_error FROM jobs WHERE job_key = ${`mission:${plain}:note`}`)
        .toEqual([{ status: 'failed', last_error: expect.stringContaining('is not a note') }]);
      expect(git('ls-files', 'projects/acme-api/notes/').split('\n').filter((p) => p.includes(plain))).toEqual([]);
    } finally {
      delete deps.knowledgeDir;
      await db.sql`UPDATE jobs SET status = 'done' WHERE task = 'note'`;
      rmSync(dirname(kdir), { recursive: true, force: true });
    }
  });

  it('a session that started and never succeeded is not run again: the mission ends interrupted and says so', async () => {
    const id = await start();
    // A process died mid-session: the mission is running and its run was left `running` (boot recovery fails it).
    await db.sql`UPDATE missions SET status = 'running', started_at = now(), workspace = ${db.sql.json(ws(id) as unknown as JsonObject)} WHERE id = ${id}`;
    await db.sql`INSERT INTO runs (agent_id, runtime, trigger_kind, trigger_ref, tree_id, prompt_bundle_sha, context_manifest, status)
                 VALUES ('mission', 'agent', 'mission', ${id}, ${id}, ${'0'.repeat(64)}, '{}', 'failed')`;
    await drain();
    expect(runs.map((r) => r.purpose)).toEqual(['mission_report']); // the owner hears of it; the brief is not run again
    const m = await mission(id);
    expect(m?.status).toBe('failed');
    expect(m?.report).toMatchObject({ status: 'failed', reason: 'interrupted' });
    expect(runs[0]?.prompt).toMatch(/has failed \(interrupted\)/);
    expect((await lines(id)).map((l) => l.what)).toEqual(['Mission failed: Compare passport photo shops (interrupted)']);
  });

  it('a failed session ends the mission failed (no retry); a halt mid-run too, and gets no review (the owner restarts it)', async () => {
    behave = async (i) => { if (i.purpose === 'mission') throw new Error('timeout: timeout'); return 'noted'; };
    const id = await start();
    await drain();
    expect(runs.map((r) => r.purpose)).toEqual(['mission', 'mission_report']);
    expect((await mission(id))?.report).toMatchObject({ status: 'failed', reason: 'timeout: timeout' });

    runs.length = 0;
    behave = async (i) => {
      if (i.purpose !== 'mission') return 'noted';
      await db.sql`UPDATE system_flags SET value = '{"level": "hard"}' WHERE key = 'halt'`; // the owner halts; the session is killed
      throw new Error('failed: killed');
    };
    const halted = await start();
    await missionRunStage(deps, halted);
    expect((await mission(halted))?.report).toMatchObject({ status: 'failed', reason: 'halted' });
    await drain(); // halted: the review (an activation) is not claimed
    expect(runs.map((r) => r.purpose)).toEqual(['mission']);
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
    await drain();
    // No review after the resume: the owning agent would be invited to start the halted work again (D-284 (4)).
    expect(runs.map((r) => r.purpose)).toEqual(['mission']);
    expect((await mission(halted))?.status).toBe('failed');
    await missionRunStage(deps, halted); // and never again
    expect(runs).toHaveLength(1);
  });

  it('a paused mission agent waits (nothing ran); a bad brief fails without a session', async () => {
    await db.sql`UPDATE agents SET status = 'paused' WHERE id = 'mission'`;
    const id = await start();
    await expect(missionRunStage(deps, id)).rejects.toThrow(/paused/);
    expect((await mission(id))?.status).toBe('running');
    expect(runs).toHaveLength(0);
    await db.sql`UPDATE agents SET status = 'active' WHERE id = 'mission'`;
    await missionRunStage(deps, id);
    expect(runs.map((r) => r.purpose)).toEqual(['mission']);
    expect((await mission(id))?.status).toBe('reviewing');

    runs.length = 0;
    const bad = await start({ v: 2, nonsense: true });
    await missionRunStage(deps, bad);
    expect((await mission(bad))?.report).toMatchObject({ status: 'failed', reason: 'bad_brief' });
    expect(runs).toHaveLength(0);
  });

  it('a mission whose job runs out of attempts before its session ends failed and reports (the minute sweep)', async () => {
    await closeOthers();
    workspaceError = 'git worktree add failed';
    const id = await start();
    expect(await missionSweep(deps)).toBe(0); // its job is pending: nothing to sweep
    await drain();
    expect(await db.sql`SELECT status, attempts FROM jobs WHERE job_key = ${`mission:${id}`}`).toEqual([{ status: 'failed', attempts: 3 }]);
    expect((await mission(id))?.status).toBe('queued');
    expect(runs).toHaveLength(0);
    workspaceError = null;
    await sweepTick(deps);
    const m = await mission(id);
    expect(m?.status).toBe('failed');
    expect(m?.report).toMatchObject({ status: 'failed', reason: 'Error: git worktree add failed' });
    expect((await lines(id)).map((l) => l.what)).toEqual(['Mission failed: Compare passport photo shops (Error: git worktree add failed)']);
    await drain(); // its owner hears of it
    expect(runs.map((r) => [r.agentId, r.purpose])).toEqual([['lead:perso', 'mission_report']]);
    expect(runs[0]?.prompt).toMatch(/could not start/);
    expect(await missionSweep(deps)).toBe(0);
  });

  it('a running mission whose last attempt\'s lease ran out (or whose worker died) is failed by the sweep, interrupted', async () => {
    await closeOthers();
    const id = await start();
    await db.sql`UPDATE missions SET status = 'running', started_at = now(), workspace = ${db.sql.json(ws(id) as unknown as JsonObject)} WHERE id = ${id}`;
    await db.sql`UPDATE jobs SET status = 'running', attempts = max_attempts, lease_until = now() - interval '1 second'
                 WHERE job_key = ${`mission:${id}`}`;
    await claimNext(db.sql, ['mission.run']); // the queue fails it without running the handler again
    expect(await db.sql`SELECT status, last_error FROM jobs WHERE job_key = ${`mission:${id}`}`)
      .toEqual([{ status: 'failed', last_error: 'lease_expired_on_last_attempt' }]);
    expect(await missionSweep(deps)).toBe(1);
    const m = await mission(id);
    expect(m?.status).toBe('failed');
    expect(m?.report).toMatchObject({ status: 'failed', reason: 'interrupted', workspace: { kind: 'scratch', dir: `/data/missions/${id}` } });
    expect(await db.sql`SELECT status FROM jobs WHERE job_key = ${`mission:${id}:report`}`).toEqual([{ status: 'queued' }]);
    // A halted or deferred job stays queued: such a mission is never swept.
    const waiting = await start();
    await db.sql`UPDATE jobs SET run_at = now() + interval '1 hour', last_error = 'deferred: halted' WHERE job_key = ${`mission:${waiting}`}`;
    await missionSweep(deps);
    expect((await mission(waiting))?.status).toBe('queued');
  });

  it('a review that cannot be prepared retries without an attempt, then the mission is unreviewed; a failed review is unreviewed too', async () => {
    await closeOthers();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('pl:shop', 'lead', 'agent', '{}', ${'0'.repeat(64)})
                 ON CONFLICT DO NOTHING`;
    const [p] = await db.sql<{ id: string }[]>`INSERT INTO entities (kind, name, status, attrs) VALUES ('project', 'shop', 'active', '{}') RETURNING id::text`;
    await db.sql`INSERT INTO entity_aliases (entity_id, alias_kind, value) VALUES (${p?.id ?? ''}, 'project', 'shop')`;
    expect(await ownerProjectId(db.sql, 'pl:shop')).toBe(p?.id);
    expect(await ownerProjectId(db.sql, 'lead:perso')).toBeNull();
    expect(await ownerProjectId(db.sql, 'cos')).toBeNull();
    const prepared: string[] = [];
    port.prepare = async (agent) => { prepared.push(agent); throw new Error('the project has no repo'); };
    const id = await start(undefined, 'pl:shop');
    await drain();
    expect(runs.map((r) => r.purpose)).toEqual(['mission']); // the mission ran; its review never started
    expect(prepared).toEqual(['pl:shop', 'pl:shop', 'pl:shop']);
    expect(await runRows(id)).toEqual([{ agent_id: 'mission', trigger_kind: 'mission', status: 'ok' }]);
    expect((await mission(id))?.status).toBe('reviewing');
    expect(await missionSweep(deps)).toBe(1);
    expect((await mission(id))?.status).toBe('unreviewed');
    expect((await lines(id)).map((l) => l.what)).toEqual(['Mission started: Compare passport photo shops',
      'Mission finished: Compare passport photo shops', 'Mission not reviewed: Compare passport photo shops']);
    await missionReportStage(deps, id); // a late re-run: nothing more
    expect(prepared).toHaveLength(3);

    // The review's session fails: not run again, and the mission is unreviewed, not done.
    delete port.prepare;
    runs.length = 0;
    behave = async (i) => { if (i.purpose === 'mission_report') throw new Error('timeout: timeout'); return 'found two shops'; };
    const failed = await start();
    await drain();
    expect(runs.map((r) => r.purpose)).toEqual(['mission', 'mission_report']);
    expect((await mission(failed))?.status).toBe('unreviewed');
    expect((await lines(failed)).at(-1)?.what).toBe('Mission not reviewed: Compare passport photo shops');
    await missionReportStage(deps, failed);
    expect(runs).toHaveLength(2);
  });

  it('a mission\'s notify_owner goes to its topic; its own mission_start reports to the same owner', async () => {
    const id = await start();
    const tools = agentTools(deps);
    let seen: { sessionId: string } | null = null;
    behave = async (i) => {
      if (i.purpose !== 'mission') return 'ok';
      const [s] = await db.sql<{ session_id: string }[]>`SELECT session_id::text FROM runs WHERE trigger_ref = ${id} AND agent_id = 'mission'`;
      seen = { sessionId: s?.session_id ?? '' };
      const note = await tools.notifyOwner({ sessionId: seen.sessionId, agentId: 'mission', text: 'Need your passport number', when: 'now', urgent: false, dedupKey: `n-${id}` });
      expect(note.ok).toBe(true);
      const child = await tools.missionStart({ sessionId: seen.sessionId, agentId: 'mission', ownerAgent: 'mission',
        brief: { v: 1, title: null, brief: 'Book the cheapest one', repo: null }, idemKey: `child-${id}` });
      expect(child).toMatchObject({ ok: true, status: 'queued' });
      return 'asked the owner; started a booking mission';
    };
    await missionRunStage(deps, id);
    expect(seen).not.toBeNull();
    const [note] = await db.sql<{ topic: string; what: string }[]>`SELECT topic, body->>'what' AS what FROM notifications WHERE dedup_key = ${`n-${id}`}`;
    expect(note).toEqual({ topic: `mission:${id}`, what: `mission ${id.slice(0, 8)}: Need your passport number` });
    expect(await db.sql`SELECT owner_agent, created_by_agent FROM missions WHERE idem_key = ${`child-${id}`}`)
      .toEqual([{ owner_agent: 'lead:perso', created_by_agent: 'mission' }]);
  });

  it('missions run on their own worker, every queued one at once (no cap, D-317), never on the pipeline\'s worker', async () => {
    await db.sql`UPDATE jobs SET status = 'done' WHERE status IN ('queued', 'running')`;
    const release: (() => void)[] = [];
    let running = 0;
    let peak = 0;
    behave = async (i) => {
      if (i.purpose !== 'mission') return 'ok';
      running++;
      peak = Math.max(peak, running);
      await new Promise<void>((r) => release.push(r));
      running--;
      return 'done';
    };
    const ids = [await start(), await start(), await start()];
    const orch = startOrch({ ...deps, pollMs: 20, outboxMs: 60_000, sweepMs: 60_000 });
    try {
      const until = async (f: () => boolean) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 25)); };
      await until(() => running === 3);
      expect(running).toBe(3);
      // The pipeline's worker is free: a job of its own runs while the three missions run.
      await db.sql`INSERT INTO jobs (task, payload) VALUES ('route', ${db.sql.json({ proposal_id: '00000000-0000-7000-8000-000000000000' })})`;
      await new Promise((r) => setTimeout(r, 200));
      expect(await db.sql`SELECT status FROM jobs WHERE payload->>'proposal_id' = '00000000-0000-7000-8000-000000000000'`).toEqual([{ status: 'failed' }]);
      while (release.length > 0 || running > 0 || (await db.sql`SELECT 1 FROM missions WHERE id = ANY(${ids}::uuid[]) AND status IN ('queued', 'running')`).length > 0) {
        release.shift()?.();
        await new Promise((r) => setTimeout(r, 25));
      }
    } finally {
      await orch.stop();
    }
    expect(peak).toBe(3);
    expect(runs.filter((r) => r.purpose === 'mission')).toHaveLength(3);
  });

  it('heartbeat wakes and reviews run on a worker of their own: a long review never holds the pipeline\'s slot', async () => {
    await db.sql`UPDATE jobs SET status = 'done' WHERE status IN ('queued', 'running')`;
    await closeOthers();
    let release: (() => void) | null = null;
    behave = async (i) => {
      if (i.purpose !== 'mission_report') return 'done';
      await new Promise<void>((r) => { release = r; });
      return 'reviewed';
    };
    const id = await start();
    const orch = startOrch({ ...deps, pollMs: 20, outboxMs: 60_000, sweepMs: 60_000 });
    try {
      const until = async (f: () => boolean) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 25)); };
      await until(() => release !== null);
      expect(release).not.toBeNull();
      // The pipeline's single slot is free while the review runs: a job of its own runs (and fails on its bad payload).
      await db.sql`INSERT INTO jobs (task, payload) VALUES ('route', ${db.sql.json({ bogus: true })})`;
      for (let i = 0; i < 40; i++) {
        if ((await db.sql`SELECT 1 FROM jobs WHERE task = 'route' AND payload->>'bogus' = 'true' AND status = 'failed'`).length > 0) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(await db.sql`SELECT status FROM jobs WHERE task = 'route' AND payload->>'bogus' = 'true'`).toEqual([{ status: 'failed' }]);
      (release as (() => void) | null)?.();
      for (let i = 0; i < 200 && (await mission(id))?.status !== 'done'; i++) await new Promise((r) => setTimeout(r, 25));
    } finally {
      (release as (() => void) | null)?.();
      await orch.stop();
    }
    expect((await mission(id))?.status).toBe('done');
  });
});
