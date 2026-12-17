// The first sleep and the nightly root job (D-433): before any journal exists, sleep starts from the root's last merge
// (its watermark commit's local date), so a first job that dead-lettered loses no day; a monthly retrospective queued and
// deferring for its lane never holds the nightly sleep back, and both merge, each with its own watermark; `sbrain absorb
// sleep` queues the root's job now, or moves a postponed one to now. Synthetic messages, a real repository and database.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { runAbsorb } from '../src/cli/absorb.js';
import { simSay } from '../src/conn/sim.js';
import type { QReadOutput } from '../src/core/protocol.js';
import { gateRegistry } from '../src/gate/actions.js';
import { ensureKnowledgeRepo } from '../src/harness/knowledge.js';
import { createLanePicker } from '../src/llmproxy/picker.js';
import { curatorTick, sleepNow } from '../src/orch/curator.js';
import { drainJobs } from '../src/orch/jobs.js';
import type { AgentRunInput, QReadEvent } from '../src/orch/ports.js';
import { lastReview } from '../src/orch/retrospective.js';
import { pendingSleep } from '../src/orch/sleep.js';
import { pipelineHandlers } from '../src/orch/start.js';
import { normalizeStage, routeStage } from '../src/orch/stages.js';
import type { OrchDeps } from '../src/orch/support.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { defaultModels } from '../src/runner/models.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const zone = 'Europe/Paris';
const WATERMARKS = '.sbrain/watermarks.json';

const git = (dir: string, args: string[], date?: string): string => {
  const r = spawnSync('git', ['-C', dir, '-c', 'user.name=test', '-c', 'user.email=sbrain@localhost', ...args], {
    encoding: 'utf8', env: { ...process.env, ...(date ? { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } : {}) } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

describe.skipIf(!TEST_DB_URL)('the first sleep and the nightly root job (D-433)', () => {
  let db: FreshDb;
  let deps: OrchDeps;
  let now: Date;
  let root: string;
  let dir: string;
  const reading = (e: QReadEvent): QReadOutput => ({ v: 1, kind: 'fyi', topic: 'other', project: null,
    project_confidence: 0, people: [], asks: [], commitments: [], claimed_urgency: 'none', gist: e.text });
  const ingest = async (text: string, at: string, thread = 'lunch'): Promise<string> => {
    const s = await simSay(db.sql, { as: 'alex', channel: 'runtime', text, at: new Date(at), thread });
    const id = await normalizeStage(deps, s.deliveries[0]!);
    await routeStage(deps, id!);
    return id!;
  };
  /** The root's last merge, made at `date`: an empty commit, and the watermarks naming it (plus `extra`). */
  const rootMergedAt = (date: string, extra: Record<string, unknown> = {}, commit?: string): string => {
    git(dir, ['commit', '-q', '--allow-empty', '-m', 'curator root: an earlier merge'], date);
    const base = commit ?? git(dir, ['rev-parse', 'HEAD']);
    mkdirSync(join(dir, '.sbrain'), { recursive: true });
    writeFileSync(join(dir, WATERMARKS), JSON.stringify({ root: { commit: base }, ...extra }, null, 2) + '\n');
    git(dir, ['add', '--', WATERMARKS]);
    git(dir, ['commit', '-q', '-m', 'watermarks'], date);
    return base;
  };
  /** A session that files every day it is given (a summary citing the day's first record), and any review. */
  const filed: string[] = [];
  const prompts: string[] = [];
  /** The summary's text for a day; by default `Day <d>.` */
  let summary = (_cwd: string, d: string): string => `Day ${d}.`;
  const session = {
    missionWorkspace: async () => { throw new Error('unexpected mission'); },
    run: async (i: AgentRunInput) => {
      const cwd = i.cwd!;
      prompts.push(i.prompt);
      if (existsSync(join(cwd, '.sbrain/review.json'))) {
        filed.push('review');
        writeFileSync(join(cwd, '.retrospective.json'), JSON.stringify({ findings: [] }));
        return { text: 'Reviewed.', engineSessionId: null };
      }
      const inputs = existsSync(join(cwd, '.sbrain/sleep')) ? readdirSync(join(cwd, '.sbrain/sleep')).sort() : [];
      for (const f of inputs) {
        const d = f.replace(/\.jsonl$/, '');
        const id = JSON.parse(readFileSync(join(cwd, '.sbrain/sleep', f), 'utf8').split('\n')[0]!).id as string;
        writeFileSync(join(cwd, `.sleep-${d}.json`), JSON.stringify([{ kind: 'summary', text: summary(cwd, d), through: null, evidence: [id] }]));
        filed.push(d);
      }
      return { text: 'Filed.', engineSessionId: null };
    },
  };

  beforeEach(async () => {
    summary = (_cwd, d) => `Day ${d}.`;
    filed.length = 0;
    prompts.length = 0;
    root = mkdtempSync(join(tmpdir(), 'sbrain-sleep-first-'));
    dir = join(root, 'knowledge');
    db = await freshDb();
    await seedWorld(db.sql, await loadWorld(DEFAULT_WORLD_DIR));
    await db.sql`UPDATE sources SET activated_at='2026-12-07 10:00Z' WHERE id='sim'`;
    expect(ensureKnowledgeRepo(dir, { projects: [] }).error).toBeNull();
    now = new Date('2026-12-07T17:00:00Z');
    deps = { sql: db.sql, gate: { registry: gateRegistry(), timeZone: zone, now: () => now },
      now: () => now, knowledgeDir: dir, dataDir: root, steps: {
        qreader: { classify: async (e) => reading(e) },
        writer: { draft: async () => { throw new Error('unexpected writer'); } },
        notifier: { deliver: async () => { throw new Error('unexpected delivery'); } },
        agentRun: session,
      } };
  });
  afterEach(async () => {
    await db.drop();
    rmSync(root, { recursive: true, force: true });
  });

  it('files the days from the last root merge when the first root job dead-lettered', async () => {
    // The owner's corrections, filed under sbrain's identity: named in the prompt as the owner's word.
    mkdirSync(join(dir, 'archive'), { recursive: true });
    writeFileSync(join(dir, 'archive/owner-corrections.md'), '# Corrections\n- Sam lives in Lyon.\n');
    writeFileSync(join(dir, 'archive/notes.md'), '# Notes\n');
    git(dir, ['add', 'archive']);
    git(dir, ['commit', '-q', '-m', 'owner corrections'], '2026-12-06T08:00:00Z');
    rootMergedAt('2026-12-07T08:00:00Z');
    for (const d of ['07', '08', '09', '10']) await ingest(`Lunch on the ${d}th`, `2026-12-${d}T11:00:00Z`);
    // The first night's job: queued, then dead-lettered (attempts spent, a failed session each time).
    now = new Date('2026-12-08T02:40:00Z');
    expect(await curatorTick(deps)).toEqual(['root']);
    await db.sql`UPDATE jobs SET status='failed', attempts=max_attempts WHERE job_key='curator:root:2026-12-08'`;
    // Three nights later, the next job starts from the merge's day, not from its own yesterday.
    now = new Date('2026-12-11T02:40:00Z');
    expect(await curatorTick(deps)).toEqual(['root']);
    const { curator } = pipelineHandlers(deps);
    expect(await drainJobs(db.sql, { handlers: { curator: curator! } })).toBe(1);
    expect(filed).toEqual(['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10']);
    expect(prompts[0]).toContain("The owner's clarifications (1): corrections the owner gave, filed by sbrain.");
    expect(prompts[0]).toContain('- archive/owner-corrections.md');
    expect(prompts[0]).not.toContain('archive/notes.md');
    for (const d of filed) expect(readFileSync(join(dir, `journal/2026/${d}.md`), 'utf8')).toContain(`Day ${d}.`);
    expect(await db.sql`SELECT job_key, status FROM jobs WHERE task='curator' ORDER BY id`).toEqual([
      { job_key: 'curator:root:2026-12-08', status: 'failed' }, { job_key: 'curator:root:2026-12-11', status: 'done' }]);
    // Once a journal exists, the merge's date no longer matters: the next night reads from the last journal day.
    expect(await pendingSleep(db.sql, dir, 'HEAD', '2026-12-12', zone)).toEqual([]);
  });

  it('a citation reference copied into a sleep entry\'s text is committed whole, never as a reference (D-436)', async () => {
    const long = Array.from({ length: 9 }, (_, k) => `00000000-0000-4000-8000-${(100 + k).toString(16).padStart(12, '0')}`);
    mkdirSync(join(dir, 'topics'), { recursive: true });
    writeFileSync(join(dir, 'topics/tea.md'), `# Bob\n\n- Likes tea · evidence ${long.join(' ')}\n`);
    git(dir, ['add', 'topics']);
    git(dir, ['commit', '-q', '-m', 'bob'], '2026-12-06T08:00:00Z');
    rootMergedAt('2026-12-07T08:00:00Z');
    await ingest('Lunch with Bob', '2026-12-07T11:00:00Z');
    summary = (cwd) => {
      const line = readFileSync(join(cwd, 'topics/tea.md'), 'utf8').split('\n').find((l) => l.startsWith('- Likes tea'))!;
      expect(line).toMatch(/ \(\+8 #k[0-9a-f]{8}\)$/);
      return `Bob confirmed he likes tea ${line.slice(line.indexOf(' · evidence '))}`;
    };
    now = new Date('2026-12-08T02:40:00Z');
    expect(await curatorTick(deps)).toEqual(['root']);
    const { curator } = pipelineHandlers(deps);
    expect(await drainJobs(db.sql, { handlers: { curator: curator! } })).toBe(1);
    const journal = git(dir, ['show', 'HEAD:journal/2026/2026-12-07.md']);
    expect(journal).toMatch(new RegExp(`- Bob confirmed he likes tea · evidence ${long.join(' ')} · evidence [0-9a-f-]{36}$`, 'm'));
    expect(journal).not.toMatch(/#k/);
    expect(git(dir, ['show', 'HEAD:topics/tea.md'])).toBe(`# Bob\n\n- Likes tea · evidence ${long.join(' ')}`);
  });

  it('keeps the scheduled night without a root merge, or with one git no longer knows', async () => {
    await ingest('Monday lunch', '2026-12-07T11:00:00Z');
    await ingest('Tuesday lunch', '2026-12-08T11:00:00Z');
    expect((await pendingSleep(db.sql, dir, 'HEAD', '2026-12-09', zone)).map((d) => d.day)).toEqual(['2026-12-08']);
    rootMergedAt('2026-12-01T08:00:00Z', {}, 'f'.repeat(40));
    expect((await pendingSleep(db.sql, dir, 'HEAD', '2026-12-09', zone)).map((d) => d.day)).toEqual(['2026-12-08']);
    // A merge later than yesterday never narrows it.
    rootMergedAt('2026-12-08T23:30:00Z');
    expect((await pendingSleep(db.sql, dir, 'HEAD', '2026-12-09', zone)).map((d) => d.day)).toEqual(['2026-12-08']);
    rootMergedAt('2026-12-06T22:30:00Z'); // 23:30 in Paris: the merge's local day is the 6th, before the first message
    expect((await pendingSleep(db.sql, dir, 'HEAD', '2026-12-09', zone)).map((d) => d.day)).toEqual(['2026-12-07', '2026-12-08']);
  });

  it('enqueues the nightly sleep while a monthly retrospective defers, and both merge with both watermarks', async () => {
    rootMergedAt('2026-12-31T20:00:00Z', { retrospective: { commit: 'a'.repeat(40), period: 'initial', date: '2026-12-12' } });
    // The first night of January: nothing to sleep on, the retrospective of December is queued; it has no lane.
    now = new Date('2027-01-01T02:40:00Z');
    expect(await curatorTick(deps)).toEqual(['root']);
    expect(await db.sql`SELECT job_key FROM jobs WHERE task='curator' AND status='queued'`).toEqual([{ job_key: 'retrospective:2026-12' }]);
    deps.picker = createLanePicker({ sql: db.sql, lanes: { claude: [], codex: [], gemini: null }, models: defaultModels() });
    expect(await drainJobs(db.sql, { handlers: { curator: pipelineHandlers(deps).curator! } })).toBe(1);
    const [deferred] = await db.sql<{ status: string; attempts: number; error: string }[]>`
      SELECT status, attempts, last_error AS error FROM jobs WHERE job_key='retrospective:2026-12'`;
    expect(deferred).toMatchObject({ status: 'queued', attempts: 0 });
    expect(deferred?.error).toContain('no lane has room on route retrospective');
    // The next night: a day to file, and the deferring retrospective does not hold the sleep back.
    await ingest('New year lunch', '2027-01-01T11:00:00Z');
    now = new Date('2027-01-02T02:40:00Z');
    expect(await curatorTick(deps)).toEqual(['root']);
    expect(await db.sql`SELECT job_key FROM jobs WHERE task='curator' AND status='queued' ORDER BY id`)
      .toEqual([{ job_key: 'retrospective:2026-12' }, { job_key: 'curator:root:2027-01-02' }]);
    expect(await curatorTick(deps)).toEqual([]); // once per night, and no second retrospective
    // The lanes reopen: both run, the sleep first (the retrospective's run_at is still ahead), then the review.
    delete deps.picker;
    expect(await drainJobs(db.sql, { handlers: { curator: pipelineHandlers(deps).curator! } })).toBe(1);
    await db.sql`UPDATE jobs SET run_at=now() WHERE job_key='retrospective:2026-12'`;
    expect(await drainJobs(db.sql, { handlers: { curator: pipelineHandlers(deps).curator! } })).toBe(1);
    expect(filed).toEqual(['2027-01-01', 'review']);
    expect(await db.sql`SELECT job_key, status FROM jobs WHERE task='curator' ORDER BY id`).toEqual([
      { job_key: 'retrospective:2026-12', status: 'done' }, { job_key: 'curator:root:2027-01-02', status: 'done' }]);
    const marks = JSON.parse(git(dir, ['show', `HEAD:${WATERMARKS}`])) as Record<string, { commit?: string; period?: string }>;
    expect(marks['root']?.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(marks['retrospective']).toMatchObject({ period: '2026-12', date: '2027-01-02' });
    expect(await lastReview(dir, 'HEAD')).toEqual({ period: '2026-12', date: '2027-01-02' });
    expect(readFileSync(join(dir, 'journal/2027/2027-01-01.md'), 'utf8')).toContain('Day 2027-01-01.');
    expect(existsSync(join(dir, 'archive/retrospectives/2026-12.md'))).toBe(true);
  });

  it('runs the pending sleep now: one root job queued, a postponed one moved to now, a running one left', async () => {
    const io = { lines: [] as string[], out: (l: string) => { io.lines.push(l); }, err: (l: string) => { io.lines.push(l); } };
    const today = new Date().toISOString().slice(0, 10);
    // A retrospective pending is no root sleep: the sleep is still queued, beside it.
    await db.sql`INSERT INTO jobs (task, payload, job_key) VALUES ('curator', '{"root":"root","date":"2026-12-01","retrospective":"monthly"}', 'retrospective:2026-11')`;
    expect(await runAbsorb(['sleep'], db.sql, io)).toBe(0);
    const [queued] = await db.sql<{ key: string; payload: unknown }[]>`
      SELECT job_key AS key, payload FROM jobs WHERE task='curator' AND NOT (payload ? 'retrospective')`;
    expect(queued?.key).toMatch(/^curator:root:\d{4}-\d\d-\d\d$/);
    expect(Math.abs(Date.parse(queued!.key.slice('curator:root:'.length)) - Date.parse(today))).toBeLessThanOrEqual(86_400_000);
    expect(queued?.payload).toEqual({ root: 'root', date: queued!.key.slice('curator:root:'.length) });
    expect(io.lines.at(-1)).toBe(`sleep: ${queued!.key} queued; serve is not running: it runs when serve starts`);
    // A postponed root job (a night deferred for its lane): moved to now, never a second job on its worktree.
    await db.sql`UPDATE jobs SET run_at = now() + interval '1 hour' WHERE job_key = ${queued!.key}`;
    expect(await sleepNow(db.sql, new Date(), 'UTC')).toEqual({ status: 'advanced', key: queued!.key });
    const [due] = await db.sql<{ due: boolean }[]>`SELECT run_at <= now() AS due FROM jobs WHERE job_key = ${queued!.key}`;
    expect(due?.due).toBe(true);
    await db.sql`UPDATE jobs SET status='running', lease_until=now() + interval '1 minute' WHERE job_key = ${queued!.key}`;
    expect(await sleepNow(db.sql, new Date(), 'UTC')).toEqual({ status: 'running', key: queued!.key });
    expect((await db.sql`SELECT 1 FROM jobs WHERE task='curator' AND NOT (payload ? 'retrospective')`).length).toBe(1);
    // Done (tonight's job ran, say): the same day queues a fresh one under its key, unique among pending jobs only.
    await db.sql`UPDATE jobs SET status='done', lease_until=NULL WHERE job_key = ${queued!.key}`;
    const date = queued!.key.slice('curator:root:'.length);
    expect(await sleepNow(db.sql, new Date(`${date}T12:00:00Z`), zone)).toEqual({ status: 'queued', key: queued!.key });
    expect((await db.sql`SELECT 1 FROM jobs WHERE job_key = ${queued!.key}`).length).toBe(2);
  });
});
