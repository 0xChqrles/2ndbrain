// Agent session lifetimes and the Lead's lease (D-274; ACTIONS.md §9.8; ARCHITECTURE.md §5.2), no database: a
// headless session's leftovers die with its root and cannot hold the run open past its exit; one process scan per halt
// for every session; a process that runs sessions kills them on SIGHUP/SIGTERM; one session at a time in a Lead's
// worktree (a busy one gives a side worktree); a worktree is moved aside only on a positive mismatch; `sim seed` keeps
// the synthetic base, and with it the Leads' branches.

import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { planACredentials } from '../src/core/lanes.js';
import { killAll } from '../src/core/children.js';
import { killTrees } from '../src/core/proctree.js';
import { leadProcess, runHeadless, STDIO_DRAIN_MS } from '../src/harness/claude.js';
import { leadOwnerSystemAppend, leadSystemAppend } from '../src/harness/prompt.js';
import { buildSyntheticRepo, ensureWorktree, leadWorkspace, leaseLeadWorktree, mirrorDir, seedSyntheticRepo } from '../src/harness/repo.js';

const SBRAIN_DIR = new URL('..', import.meta.url).pathname;
const FIXTURE = new URL('../../fixtures/synthetic/repos/runtime-synth/', import.meta.url).pathname;
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-sessions-test-')));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const ENGINE = { kind: 'claude-cli' as const, proxyUrl: 'http://127.0.0.1:1', credentials: planACredentials('sk-ant-oat01-fake-test-token') };

function standIn(name: string, script: string): string {
  const js = join(scratch, `${name}.cjs`);
  writeFileSync(js, script);
  const bin = join(scratch, name);
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(js)} "$@"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

/** Every process of a session holds a TCP connection to this server; a closed connection is a dead process. */
async function holders(): Promise<{ hold: string; sockets: { closedAt: number | null }[]; close(): Promise<void> }> {
  const sockets: { socket: Socket; closedAt: number | null }[] = [];
  const server = createServer((socket) => {
    const entry = { socket, closedAt: null as number | null };
    sockets.push(entry);
    socket.on('error', () => {});
    socket.on('close', () => { entry.closedAt = Date.now(); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    hold: `const s = require('node:net').connect(${port}, '127.0.0.1'); s.on('error', () => {}); setInterval(() => {}, 1 << 30);`,
    sockets,
    async close() {
      for (const x of sockets) x.socket.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

const until = async (cond: () => boolean, ms: number): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
};

const session = (bin: string) => leadProcess({ ...ENGINE, claudeBin: bin }, { mcpUrl: 'http://127.0.0.1:1/mcp', mode: 'quick',
  systemAppend: '', sessionToken: 'S'.repeat(43), cwd: scratch });

describe('idle detection, not a wall clock (D-317)', () => {
  it('a session that keeps writing outlives its idle limit many times over; a silent one is reaped as hung', async () => {
    // One output line every 100 ms for 1.5 s, against a 400 ms idle limit: never reaped.
    const busy = standIn('claude-busy', `
      const t = setInterval(() => process.stdout.write(JSON.stringify({ type: 'system', subtype: 'progress' }) + '\\n'), 100);
      setTimeout(() => { clearInterval(t); process.exit(0); }, 1_500);`);
    const a = await runHeadless(session(busy), { prompt: '', idleMs: 400, secrets: [] });
    expect(a).toMatchObject({ exitCode: 0, timedOut: false });
    // Silent for longer than the limit: reaped.
    const silent = standIn('claude-silent', 'setInterval(() => {}, 1 << 30);');
    const at = Date.now();
    const b = await runHeadless(session(silent), { prompt: '', idleMs: 400, secrets: [] });
    expect(b.timedOut).toBe(true);
    expect(Date.now() - at).toBeLessThan(5_000);
    // No idle limit: no timer at all (the caller's signal, a halt or interrupt still stop it).
    const ctl = new AbortController();
    const c = runHeadless(session(silent), { prompt: '', secrets: [], signal: ctl.signal });
    await new Promise((r) => setTimeout(r, 600));
    ctl.abort();
    expect((await c).timedOut).toBe(false);
  });
});

describe('a headless session ends with its root (D-274)', () => {
  it('a backgrounded tool command left in the session\'s group dies when the root exits', async () => {
    const h = await holders();
    try {
      const bin = standIn('claude-leftover', `
        require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(h.hold)}], { stdio: 'ignore' }).unref();
        setTimeout(() => process.exit(0), 300);`);
      const run = runHeadless(session(bin), { prompt: '', idleMs: 30_000, secrets: [] });
      await until(() => h.sockets.length === 1, 10_000);
      expect(h.sockets).toHaveLength(1);
      const r = await run;
      expect(r.exitCode).toBe(0);
      expect(r.timedOut).toBe(false);
      await until(() => h.sockets[0]?.closedAt !== null, 1_000);
      expect(h.sockets[0]?.closedAt).not.toBeNull();
    } finally {
      await h.close();
    }
  });

  it('a leftover holding stdout cannot keep the run open: in the group it is killed, outside it the pipes are cut', async () => {
    const h = await holders();
    const pidFile = join(scratch, 'outside.pid');
    try {
      // In the group, holding stdout (`sleep 8 &` from the Bash tool): killed at the root's exit, so 'close' comes at once.
      const inGroup = standIn('claude-holds-stdout', `
        require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(h.hold)}], { stdio: ['ignore', 'inherit', 'inherit'] }).unref();
        setTimeout(() => process.exit(0), 300);`);
      let at = Date.now();
      const a = await runHeadless(session(inGroup), { prompt: '', idleMs: 1_000, secrets: [] });
      expect(Date.now() - at).toBeLessThan(STDIO_DRAIN_MS);
      expect(a).toMatchObject({ exitCode: 0, timedOut: false });

      // In a session of its own (setsid) and holding stdout: out of reach, so the pipes are cut after the drain.
      const outside = standIn('claude-setsid-stdout', `
        const c = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(h.hold)}], { stdio: ['ignore', 'inherit', 'inherit'], detached: true });
        c.unref(); require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
        setTimeout(() => process.exit(0), 300);`);
      at = Date.now();
      const b = await runHeadless(session(outside), { prompt: '', idleMs: 1_000, secrets: [] });
      expect(Date.now() - at).toBeLessThan(STDIO_DRAIN_MS + 1_500);
      expect(b).toMatchObject({ exitCode: 0, timedOut: false });
    } finally {
      if (existsSync(pidFile)) try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL'); } catch { /* gone */ }
      await h.close();
    }
  });

  it('one halt kills several sessions with one scan, within a second', async () => {
    const h = await holders();
    try {
      const bin = standIn('claude-pair', `
        require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(h.hold)}], { stdio: 'ignore', detached: true }).unref();
        ${h.hold}`);
      const runs = [0, 1, 2].map(() => runHeadless(session(bin), { prompt: '', idleMs: 60_000, secrets: [] }));
      await until(() => h.sockets.length === 6, 15_000);
      expect(h.sockets).toHaveLength(6);
      const at = Date.now();
      expect(killAll()).toBeGreaterThanOrEqual(3);
      await Promise.all(runs);
      await until(() => h.sockets.every((x) => x.closedAt !== null), 3_000);
      const times = h.sockets.map((x) => (x.closedAt ?? Infinity) - at);
      expect(Math.max(...times), `close times ${times.join(',')}`).toBeLessThan(1_000);
      expect(killTrees([])).toBe(0);
    } finally {
      await h.close();
    }
  });

  it('a process running sessions kills them on SIGHUP before it exits (sbrain chat)', async () => {
    const h = await holders();
    try {
      const bin = standIn('claude-orphan', `
        require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(h.hold)}], { stdio: 'ignore', detached: true }).unref();
        setInterval(() => {}, 1 << 30);`);
      const child = spawn(process.execPath, ['--import', 'tsx', join(SBRAIN_DIR, 'test', 'support', 'signal-child.ts'), bin, scratch],
        { cwd: SBRAIN_DIR, stdio: 'ignore' });
      const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
      await until(() => h.sockets.length === 1, 20_000);
      expect(h.sockets).toHaveLength(1);
      const at = Date.now();
      child.kill('SIGHUP');
      expect(await exited).toBe(129);
      await until(() => h.sockets[0]?.closedAt !== null, 1_000);
      expect((h.sockets[0]?.closedAt ?? Infinity) - at).toBeLessThan(1_000);
    } finally {
      await h.close();
    }
  });

  it('an exited root is never signalled by pid (it may be reused); an empty group has nothing to scan', () => {
    expect(killTrees([{ pid: process.pid, group: false, exited: true }])).toBe(0);
    expect(killTrees([{ pid: 2 ** 22 - 3, group: true, exited: true }])).toBe(0);
  });
});

const gitIn = (dir: string, ...a: string[]): string => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
  '-c', 'commit.gpgsign=false', ...a]).toString().trim();

describe('the Lead\'s lease (D-274)', () => {
  it('one session at a time in the Lead\'s worktree: a busy one gives a side worktree off the Lead\'s branch, cleaned up after', async () => {
    const base = mirrorDir(join(scratch, 'lease-mirrors'), 'test-org/runtime-synth');
    await buildSyntheticRepo(FIXTURE, base);
    const ws = leadWorkspace(join(scratch, 'lease-worktrees'), 'pl:runtime');
    const main = await leaseLeadWorktree({ base, ...ws, waitMs: 0 });
    expect(main).toMatchObject({ dir: ws.dir, branch: 'lead/runtime', leadBranch: 'lead/runtime', side: false });
    expect(existsSync(`${ws.dir}.lease`)).toBe(true);
    // The Lead committed in its worktree: a side run starts from that commit.
    writeFileSync(join(ws.dir, 'LEAD.md'), 'mine\n');
    gitIn(ws.dir, 'add', '-A');
    gitIn(ws.dir, 'commit', '-q', '-m', 'lead work');
    const leadTip = gitIn(ws.dir, 'rev-parse', 'HEAD');

    const clean = await leaseLeadWorktree({ base, ...ws, waitMs: 0 });
    expect(clean.side).toBe(true);
    expect(clean.dir).toMatch(/runtime\.run-/);
    expect(clean.branch).toMatch(/^lead\/runtime\.run-/);
    expect(clean.commit).toBe(leadTip);
    expect(leadSystemAppend({ agentId: 'pl:runtime', charter: 'c', branch: clean.branch, leadBranch: clean.leadBranch }))
      .toContain('side git worktree of the repository');
    expect(leadOwnerSystemAppend({ agentId: 'pl:runtime', charter: 'c', branch: main.branch, leadBranch: main.leadBranch }))
      .toContain('your own git worktree of the repository (branch lead/runtime)');
    await clean.release();
    expect(existsSync(clean.dir)).toBe(false);
    expect(() => execFileSync('git', ['-C', base, 'show-ref', '--verify', '--quiet', `refs/heads/${clean.branch}`])).toThrow(); // nothing in it: gone

    const committed = await leaseLeadWorktree({ base, ...ws, waitMs: 0 });
    writeFileSync(join(committed.dir, 'SIDE.md'), 'side\n');
    gitIn(committed.dir, 'add', '-A');
    gitIn(committed.dir, 'commit', '-q', '-m', 'side work');
    await committed.release();
    expect(existsSync(committed.dir)).toBe(false);
    expect(gitIn(base, 'log', '-1', '--format=%s', committed.branch)).toBe('side work'); // its commits are kept

    const dirty = await leaseLeadWorktree({ base, ...ws, waitMs: 0 });
    writeFileSync(join(dirty.dir, 'WIP.md'), 'wip\n');
    await dirty.release();
    expect(readFileSync(join(dirty.dir, 'WIP.md'), 'utf8')).toBe('wip\n'); // uncommitted work: kept

    // Waiting: freed within the wait, the next run gets the Lead's worktree.
    const waiting = leaseLeadWorktree({ base, ...ws, waitMs: 5_000 });
    setTimeout(() => void main.release(), 200);
    const next = await waiting;
    expect(next.side).toBe(false);
    await next.release();
    await next.release(); // idempotent
    expect(existsSync(`${ws.dir}.lease`)).toBe(false);
  });

  it('across processes: a live holder\'s lease is respected, a dead one\'s is taken over', async () => {
    const base = mirrorDir(join(scratch, 'xlease-mirrors'), 'test-org/runtime-synth');
    await buildSyntheticRepo(FIXTURE, base);
    const ws = leadWorkspace(join(scratch, 'xlease-worktrees'), 'pl:runtime');
    mkdirSync(join(scratch, 'xlease-worktrees', 'lead'), { recursive: true });
    const other = spawn('sleep', ['30']);
    try {
      writeFileSync(`${ws.dir}.lease`, JSON.stringify({ pid: other.pid }));
      const busy = await leaseLeadWorktree({ base, ...ws, waitMs: 300 });
      expect(busy.side).toBe(true);
      await busy.release();
    } finally {
      other.kill('SIGKILL');
      await new Promise((r) => other.once('exit', r));
    }
    const free = await leaseLeadWorktree({ base, ...ws, waitMs: 0 }); // its holder is dead
    expect(free.side).toBe(false);
    expect((JSON.parse(readFileSync(`${ws.dir}.lease`, 'utf8')) as { pid: number }).pid).toBe(process.pid);
    await free.release();
  });
});

describe('worktrees moved aside only on a positive mismatch (D-274)', () => {
  it('no .git: moved aside; git failing for another reason: the run fails and nothing moves', async () => {
    const base = mirrorDir(join(scratch, 'aside-mirrors'), 'test-org/runtime-synth');
    await buildSyntheticRepo(FIXTURE, base);
    const ws = leadWorkspace(join(scratch, 'aside-worktrees'), 'pl:runtime');
    mkdirSync(ws.dir, { recursive: true });
    writeFileSync(join(ws.dir, 'FILES-ONLY.md'), 'restored files\n'); // a restore that brought back only the files
    expect((await ensureWorktree({ base, ...ws })).status).toBe('recreated');
    expect(readdirSync(join(scratch, 'aside-worktrees', 'lead')).filter((n) => n.startsWith('runtime.orphaned-'))).toHaveLength(1);

    // A valid worktree whose git dir is unreadable for the moment (here: its HEAD is broken): not a mismatch.
    const gitFile = readFileSync(join(ws.dir, '.git'), 'utf8');
    const gitdir = /^gitdir:\s*(.+)$/m.exec(gitFile)?.[1]?.trim() ?? '';
    const head = readFileSync(join(gitdir, 'HEAD'), 'utf8');
    writeFileSync(join(gitdir, 'HEAD'), 'garbage\n');
    try {
      await expect(ensureWorktree({ base, ...ws })).rejects.toThrow();
      expect(existsSync(join(ws.dir, '.git'))).toBe(true);
      expect(readdirSync(join(scratch, 'aside-worktrees', 'lead')).filter((n) => n.startsWith('runtime.orphaned-'))).toHaveLength(1);
    } finally {
      writeFileSync(join(gitdir, 'HEAD'), head);
    }
    expect((await ensureWorktree({ base, ...ws })).status).toBe('kept');
  });
});

describe('sim seed keeps the synthetic base (D-274)', () => {
  it('built once, then kept: a Lead\'s branch and its commits survive a re-seed', async () => {
    const base = mirrorDir(join(scratch, 'seed-mirrors'), 'test-org/runtime-synth');
    const first = await seedSyntheticRepo(FIXTURE, base);
    expect(first.status).toBe('built');
    const ws = leadWorkspace(join(scratch, 'seed-worktrees'), 'pl:runtime');
    const wt = await ensureWorktree({ base, ...ws });
    writeFileSync(join(wt.dir, 'LEAD.md'), 'mine\n');
    gitIn(wt.dir, 'add', '-A');
    gitIn(wt.dir, 'commit', '-q', '-m', 'lead work');
    const mine = gitIn(wt.dir, 'rev-parse', 'HEAD');

    const again = await seedSyntheticRepo(FIXTURE, base);
    expect(again).toMatchObject({ status: 'kept', commit: first.commit });
    expect(gitIn(base, 'rev-parse', 'refs/heads/lead/runtime')).toBe(mine);
    expect(await ensureWorktree({ base, ...ws })).toMatchObject({ status: 'kept', commit: mine });

    // The fixture moved on (here: main is elsewhere): main is fetched back, the Lead's branch stays.
    gitIn(base, 'update-ref', 'refs/heads/main', mine);
    const updated = await seedSyntheticRepo(FIXTURE, base);
    expect(updated.status).toBe('updated');
    expect(gitIn(base, 'rev-parse', 'refs/heads/main')).toBe(first.commit);
    expect(gitIn(base, 'rev-parse', 'refs/heads/lead/runtime')).toBe(mine);
    expect(readdirSync(join(scratch, 'seed-mirrors', 'test-org')).filter((n) => n.includes('.seed-'))).toEqual([]);
  });
});
