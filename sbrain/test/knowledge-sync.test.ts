// knowledge/ synced with the owner's private remote (D-357): a local bare repository stands in for the remote and a
// clone of it for the owner's laptop (no network). The owner wins every conflict, the agents' version stays in history,
// nothing is force-pushed, a session's dirty files are never touched, a push race loops, a halt kills the git child.

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { killAll, liveCount } from '../src/core/children.js';
import { ensureKnowledgeRepo, INBOX_README } from '../src/harness/knowledge.js';
import { recordSync, syncKnowledge, syncStatusText, type SyncResult } from '../src/ops/knowledge-sync.js';
import { evaluateAlerts } from '../src/ops/alerts.js';
import { statusLines } from '../src/ops/status.js';
import { freshDb, TEST_DB_URL } from './support/db.js';

const git = (dir: string, ...args: string[]): string => {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const AGENT = ['-c', 'user.name=sbrain', '-c', 'user.email=sbrain@localhost', '-c', 'commit.gpgsign=false'];
const OWNER = ['-c', 'user.name=Owner', '-c', 'user.email=owner@example.com', '-c', 'commit.gpgsign=false'];

const USER = '# The owner\n\n- Lives in Lyon.\n\n## Habits\n\n- Reads a lot.\n- Coffee: black.\n\n## Sport\n\n- Swims.\n- Runs on Sundays.\n';
const tmp = mkdtempSync(join(tmpdir(), 'sbrain-ksync-'));
let n = 0;
let dir = '';
let bare = '';
let laptop = '';

const write = (root: string, path: string, text: string): void => {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), text);
};
const read = (root: string, path: string): string => readFileSync(join(root, path), 'utf8');
/** An agent's commit in knowledge/ (what the commit queue does). */
const agentCommit = (msg: string): void => {
  git(dir, 'add', '-A');
  git(dir, ...AGENT, 'commit', '-q', '-m', msg);
};
/** The owner's commit and push from their clone. */
const ownerPush = (msg: string): void => {
  git(laptop, 'add', '-A');
  git(laptop, ...OWNER, 'commit', '-q', '-m', msg);
  git(laptop, 'push', '-q', 'origin', 'master');
};
const sync = (extra: Partial<Parameters<typeof syncKnowledge>[0]> = {}): Promise<SyncResult> =>
  syncKnowledge({ dir, remote: bare, ...extra });

describe('knowledge sync with the owner\'s remote', () => {
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  beforeEach(async () => {
    n += 1;
    dir = join(tmp, `k${n}`, 'knowledge');
    bare = join(tmp, `k${n}`, 'remote.git');
    laptop = join(tmp, `k${n}`, 'laptop');
    spawnSync('git', ['init', '-q', '-b', 'master', dir]);
    expect(ensureKnowledgeRepo(dir).error).toBeNull();
    write(dir, 'USER.md', USER);
    write(dir, 'people/alice.md', '# Alice\n\n- Colleague.\n');
    agentCommit('main: the owner card');
    spawnSync('git', ['init', '-q', '--bare', '-b', 'master', bare]);
  });

  /** The first sync, then the owner's clone. */
  const firstSync = async (): Promise<void> => {
    expect((await sync()).outcome).toBe('synced');
    spawnSync('git', ['clone', '-q', bare, laptop]);
  };

  it('no remote configured: nothing happens', async () => {
    const r = await syncKnowledge({ dir, remote: null });
    expect(r).toMatchObject({ ok: true, outcome: 'off', pushed: 0 });
    expect(spawnSync('git', ['-C', dir, 'remote'], { encoding: 'utf8' }).stdout).toBe('');
  });

  it('an empty remote gets the whole history on the first run, on the same branch', async () => {
    const count = Number(git(dir, 'rev-list', '--count', 'HEAD'));
    const r = await sync();
    expect(r).toMatchObject({ ok: true, outcome: 'synced', branch: 'master', pushed: count, pulled: 0, ahead: 0, behind: 0, rounds: 1 });
    expect(git(bare, 'rev-parse', 'master')).toBe(git(dir, 'rev-parse', 'HEAD'));
    expect(git(dir, 'config', '--get', 'remote.origin.url')).toBe(bare);
    // A second run has nothing to do.
    expect(await sync()).toMatchObject({ outcome: 'synced', pushed: 0, pulled: 0 });
  });

  it('the owner\'s edit is pulled in (a fast-forward) and the agents\' next commit goes out', async () => {
    await firstSync();
    write(laptop, 'USER.md', read(laptop, 'USER.md').replace('Coffee: black.', 'Coffee: oat flat white.'));
    write(laptop, 'inbox/trip.md', 'Trip to Porto, 12-14 March: book the hotel near Ribeira.\n');
    ownerPush('USER: coffee; inbox: trip');
    const r = await sync();
    expect(r).toMatchObject({ ok: true, outcome: 'synced', pulled: 1, pushed: 0, fastForward: true, merge: null, behind: 0 });
    expect(read(dir, 'USER.md')).toContain('Coffee: oat flat white.');
    expect(read(dir, 'inbox/trip.md')).toContain('Porto');
    expect(git(dir, 'status', '--porcelain')).toBe('');
    write(dir, 'people/alice.md', '# Alice\n\n- Colleague; leads the data team.\n');
    agentCommit('main: alice');
    expect(await sync()).toMatchObject({ outcome: 'synced', pushed: 1 });
    git(laptop, 'pull', '-q', '--ff-only');
    expect(read(laptop, 'people/alice.md')).toContain('data team');
  });

  it('both edit the same line: the owner\'s text wins, the agent\'s other hunks stay, its version is in history', async () => {
    await firstSync();
    write(dir, 'USER.md', USER.replace('Lyon.', 'Lyon (since 2019).').replace('Coffee: black.', 'Coffee: espresso.'));
    agentCommit('main: coffee and Lyon');
    write(laptop, 'USER.md', USER.replace('Coffee: black.', 'Coffee: none, tea only.'));
    ownerPush('USER: tea');
    const r = await sync();
    expect(r).toMatchObject({ ok: true, outcome: 'synced', pulled: 1, pushed: 2, fastForward: false, conflicts: ['USER.md'] });
    expect(read(dir, 'USER.md')).toBe(USER.replace('Lyon.', 'Lyon (since 2019).').replace('Coffee: black.', 'Coffee: none, tea only.'));
    // A merge commit by sbrain with both parents; the agent's version is its first parent's.
    expect(git(dir, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toHaveLength(3);
    expect(git(dir, 'log', '-1', '--format=%an <%ae>%n%s')).toBe('sbrain <sbrain@localhost>\nknowledge sync: merge the owner\'s edits from origin/master');
    expect(git(dir, 'show', 'HEAD^1:USER.md')).toContain('Coffee: espresso.');
    expect(git(bare, 'rev-parse', 'master')).toBe(git(dir, 'rev-parse', 'HEAD'));
    expect(git(dir, 'status', '--porcelain')).toBe('');
    // The owner's clone fast-forwards onto it: nothing was rewritten.
    git(laptop, 'pull', '-q', '--ff-only');
    expect(read(laptop, 'USER.md')).toContain('tea only');
  });

  it('the owner deletes a file an agent modified: deleted', async () => {
    await firstSync();
    write(dir, 'people/alice.md', '# Alice\n\n- Colleague; moved to Berlin.\n');
    agentCommit('main: alice moved');
    git(laptop, 'rm', '-q', 'people/alice.md');
    ownerPush('alice: not needed');
    const r = await sync();
    expect(r).toMatchObject({ ok: true, outcome: 'synced', conflicts: ['people/alice.md'] });
    expect(existsSync(join(dir, 'people/alice.md'))).toBe(false);
    expect(git(dir, 'show', 'HEAD^1:people/alice.md')).toContain('Berlin');
    expect(git(dir, 'status', '--porcelain')).toBe('');
  });

  it('an agent deletes a file the owner modified: the owner\'s version', async () => {
    await firstSync();
    git(dir, 'rm', '-q', 'people/alice.md');
    agentCommit('main: alice merged into topics');
    write(laptop, 'people/alice.md', '# Alice\n\n- My manager from January.\n');
    ownerPush('alice: manager');
    const r = await sync();
    expect(r).toMatchObject({ ok: true, outcome: 'synced', conflicts: ['people/alice.md'] });
    expect(read(dir, 'people/alice.md')).toContain('My manager from January.');
    expect(git(bare, 'show', 'master:people/alice.md')).toContain('My manager');
  });

  it('a push race (the owner pushes between the fetch and the push) loops and succeeds', async () => {
    await firstSync();
    write(dir, 'people/alice.md', '# Alice\n\n- Colleague; likes short emails.\n');
    agentCommit('main: alice');
    let raced = false;
    const r = await sync({ beforePush: async () => {
      if (raced) return;
      raced = true;
      write(laptop, 'topics/garden.md', '# Garden\n\n- Plant the tomatoes in May.\n');
      ownerPush('garden');
    } });
    expect(r).toMatchObject({ ok: true, outcome: 'synced', rounds: 2, pulled: 1, ahead: 0, behind: 0 });
    expect(read(dir, 'topics/garden.md')).toContain('tomatoes');
    expect(git(bare, 'show', 'master:people/alice.md')).toContain('short emails');
    expect(git(bare, 'rev-parse', 'master')).toBe(git(dir, 'rev-parse', 'HEAD'));
  });

  it('a session\'s dirty files are never touched: other paths merge, a changed dirty path defers the run', async () => {
    await firstSync();
    // A session is writing MEMORY.md (not committed) and made a scratch file; the owner edits USER.md.
    const memory = `${read(dir, 'MEMORY.md')}\n- half-written line`;
    write(dir, 'MEMORY.md', memory);
    write(dir, 'scratch.txt', 'tmp\n');
    write(laptop, 'USER.md', read(laptop, 'USER.md').replace('Runs on Sundays.', 'Runs on Saturdays.'));
    ownerPush('USER: saturdays');
    const r1 = await sync();
    expect(r1).toMatchObject({ ok: true, outcome: 'synced', pulled: 1 });
    expect(read(dir, 'USER.md')).toContain('Saturdays');
    expect(read(dir, 'MEMORY.md')).toBe(memory); // untouched, uncommitted
    expect(read(dir, 'scratch.txt')).toBe('tmp\n');
    expect(spawnSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' }).stdout).toBe(' M MEMORY.md\n?? scratch.txt\n');
    expect(git(dir, 'show', 'HEAD:MEMORY.md')).not.toContain('half-written');
    // Now the owner edits the very file the session is writing: the run defers, nothing moves.
    git(laptop, 'pull', '-q', '--ff-only');
    write(laptop, 'MEMORY.md', `${read(laptop, 'MEMORY.md')}\n- From the owner.\n`);
    ownerPush('MEMORY: a line');
    const head = git(dir, 'rev-parse', 'HEAD');
    const r2 = await sync();
    expect(r2).toMatchObject({ ok: true, outcome: 'deferred', deferred: ['MEMORY.md'], behind: 1 });
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(read(dir, 'MEMORY.md')).toBe(memory);
    // The session's turn ends and the commit queue commits it: the next run merges; both appended at the end of the
    // file, so the owner's text wins and the session's line stays in history.
    git(dir, 'add', 'MEMORY.md');
    git(dir, ...AGENT, 'commit', '-q', '-m', 'turn', '--', 'MEMORY.md');
    const r3 = await sync();
    expect(r3).toMatchObject({ ok: true, outcome: 'synced', pulled: 1, conflicts: ['MEMORY.md'] });
    expect(read(dir, 'MEMORY.md')).toContain('From the owner.');
    expect(read(dir, 'MEMORY.md')).not.toContain('half-written');
    expect(git(dir, 'show', 'HEAD^1:MEMORY.md')).toContain('half-written');
    expect(read(dir, 'scratch.txt')).toBe('tmp\n');
  });

  it('a run that died between the files and the ref is finished by the next one', async () => {
    await firstSync();
    write(laptop, 'USER.md', read(laptop, 'USER.md').replace('Lyon', 'Lisbon'));
    ownerPush('USER: Lisbon');
    git(dir, 'fetch', '-q', 'origin');
    git(dir, 'checkout', 'origin/master', '--', 'USER.md'); // the files applied, HEAD not moved
    const r = await sync();
    expect(r).toMatchObject({ ok: true, outcome: 'synced', pulled: 1 });
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(git(bare, 'rev-parse', 'master'));
    expect(git(dir, 'status', '--porcelain')).toBe('');
  });

  it('the remote holding unrelated history: merged, the owner winning add/add', async () => {
    spawnSync('git', ['clone', '-q', bare, laptop]);
    write(laptop, 'USER.md', '# Me\n\nWritten on the laptop first.\n');
    git(laptop, 'add', '-A');
    git(laptop, ...OWNER, 'commit', '-q', '-m', 'first');
    git(laptop, 'push', '-q', 'origin', 'HEAD:master');
    const r = await sync();
    expect(r).toMatchObject({ ok: true, outcome: 'synced', conflicts: ['USER.md'] });
    expect(read(dir, 'USER.md')).toBe('# Me\n\nWritten on the laptop first.\n');
    expect(read(dir, 'people/alice.md')).toContain('Alice');
    expect(git(bare, 'rev-parse', 'master')).toBe(git(dir, 'rev-parse', 'HEAD'));
  });

  it('a halt kills a running sync\'s git child within the second', async () => {
    await firstSync();
    const hang = join(tmp, `k${n}`, 'hang.sh');
    writeFileSync(hang, '#!/bin/sh\nexec sleep 30 </dev/null >/dev/null 2>&1\n');
    chmodSync(hang, 0o755);
    git(dir, 'config', 'remote.origin.uploadpack', hang);
    let halted = false;
    const running = sync({ halted: () => halted });
    const deadline = Date.now() + 5_000;
    while (liveCount() === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    expect(liveCount()).toBeGreaterThan(0);
    const t0 = Date.now();
    halted = true;
    killAll();
    const r = await running;
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(r).toMatchObject({ ok: false, outcome: 'halted' });
    expect(liveCount()).toBe(0);
  });

  it('inbox/ is part of the layout, with its README', () => {
    expect(read(dir, INBOX_README)).toMatch(/^# Inbox\n/);
    expect(read(dir, INBOX_README)).toContain('your version wins');
  });
});

describe.skipIf(!TEST_DB_URL)('knowledge sync status and alert (live database)', () => {
  it('records the runs, shows them in sbrain status, and alerts after an hour without an ok run', async () => {
    const db = await freshDb();
    try {
      const base: SyncResult = { ok: true, outcome: 'synced', branch: 'master', pulled: 0, pushed: 3, merge: null, fastForward: false,
        conflicts: [], deferred: [], ahead: 0, behind: 0, rounds: 1, error: null };
      const t0 = new Date('2026-12-09T10:00:00Z');
      await recordSync(db.sql, { ...base, outcome: 'off' }, t0);
      expect(await syncStatusText(db.sql, t0)).toBeNull(); // off records nothing
      await recordSync(db.sql, base, t0);
      // An idle run with the same state only stamps the dead-man row.
      const idle = { ...base, pushed: 0 };
      await recordSync(db.sql, idle, new Date(t0.getTime() + 300_000));
      await recordSync(db.sql, idle, new Date(t0.getTime() + 600_000));
      const rows = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM system_checks WHERE kind = 'knowledge_sync'`;
      expect(rows[0]?.n).toBe(2);
      const t1 = new Date(t0.getTime() + 600_000);
      expect(await syncStatusText(db.sql, t1)).toBe('last ok just now; ahead 0, behind 0');
      // Failing since 10:15; at 11:20 the last ok run is 70 min old: alert 1.
      const fail = { ...base, ok: false, outcome: 'failed' as const, pushed: 0, ahead: 2, error: 'fetch: could not read Username for <remote>' };
      await recordSync(db.sql, fail, new Date(t0.getTime() + 15 * 60_000));
      await recordSync(db.sql, fail, new Date(t0.getTime() + 20 * 60_000));
      const t2 = new Date(t0.getTime() + 80 * 60_000);
      expect(await syncStatusText(db.sql, t2)).toBe('last ok 70 min ago; ahead 2, behind 0; FAILING since 65 min ago: '
        + 'fetch: could not read Username for <remote> (OVERDUE)');
      expect((await statusLines(db.sql, t2)).find((l) => l.startsWith('knowledge'))).toContain('FAILING since');
      const alerts = await evaluateAlerts(db.sql, t2);
      expect(alerts.find((a) => a.key === 'cron:knowledge_sync')).toMatchObject({ alert: 1, what: 'No successful knowledge sync for 1 h' });
      expect(alerts.some((a) => a.key === 'check:knowledge_sync')).toBe(false); // one failure is not alert 4
      await recordSync(db.sql, base, new Date(t2.getTime() + 60_000));
      expect((await evaluateAlerts(db.sql, new Date(t2.getTime() + 60_000))).some((a) => a.key === 'cron:knowledge_sync')).toBe(false);
    } finally {
      await db.drop();
    }
  });
});
