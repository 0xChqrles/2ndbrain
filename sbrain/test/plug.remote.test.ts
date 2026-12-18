// The Remote Control server's supervisor (D-439; harness/remote.ts) with a stand-in `claude` that starts a child of its
// own, as the real server starts sessions: restarted when it exits; a halt kills the whole tree within a second, without
// the DB, and nothing starts while the sentinel is there, then it starts again on resume; a forget kills and restarts it
// at once after the context files went, and again when the forget's redaction is committed (D-440); the launch talks to Anthropic directly on the login's config directory.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { remoteArgs, remoteEnv, superviseRemote } from '../src/harness/remote.js';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-remote-test-')));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A stand-in claude: records its argv and env, starts a "session" child, writes both pids, then waits or exits. */
function fakeClaude(name: string, exitAfterMs: number | null, o: { leave?: boolean; firstOnly?: boolean } = {}): { bin: string; pids: () => number[][]; argv: () => Record<string, unknown> } {
  const dir = join(root, name);
  const log = join(dir, 'pids');
  const bin = join(dir, 'claude');
  mkdirSync(dir, { recursive: true });
  writeFileSync(bin, `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify([process.pid, child.pid]) + '\\n');
fs.writeFileSync(${JSON.stringify(join(dir, 'argv'))}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(),
  config: process.env.CLAUDE_CONFIG_DIR, token: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null,
  nonessential: process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC ?? null, project: process.env.SBRAIN_PROJECT }));
${exitAfterMs === null ? 'setInterval(() => {}, 1000);'
    : `const first = fs.readFileSync(${JSON.stringify(log)}, 'utf8').trim().split('\\n').length === 1;
if (${o.firstOnly ? 'first' : 'true'}) setTimeout(() => { ${o.leave ? '' : 'child.kill(); '}process.exit(4); }, ${exitAfterMs});
else setInterval(() => {}, 1000);`}
`);
  chmodSync(bin, 0o755);
  return {
    bin,
    pids: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as number[]) : []),
    argv: () => JSON.parse(readFileSync(join(dir, 'argv'), 'utf8')) as Record<string, unknown>,
  };
}
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (cond: () => boolean, ms = 5_000): Promise<number> => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
  return Date.now() - t0;
};

describe('the Remote Control supervisor', () => {
  it('the launch: worktree spawn, bypass mode, the settings file, the project prefix; direct on the login, no token, traffic on', () => {
    expect(remoteArgs({ project: 'kestrel', settingsFile: '/d/plug/kestrel/settings.json' })).toEqual(['remote-control', '--spawn',
      'worktree', '--permission-mode', 'bypassPermissions', '--settings', '/d/plug/kestrel/settings.json',
      '--remote-control-session-name-prefix', 'kestrel']);
    const env = remoteEnv({ PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'x', ANTHROPIC_BASE_URL: 'http://proxy', ANTHROPIC_API_KEY: 'k',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', SBRAIN_SESSION_TOKEN: 't', CLAUDECODE: '1' }, { configDir: '/d/lead-login', project: 'kestrel' });
    expect(env).toEqual({ PATH: '/bin', SHELL: '/bin/bash', CLAUDE_CONFIG_DIR: '/d/lead-login', SBRAIN_PROJECT: 'kestrel', DISABLE_AUTOUPDATER: '1' });
  });

  it('restarts the server when it exits by itself', async () => {
    const f = fakeClaude('exits', 150);
    const sup = superviseRemote({ project: 'kestrel', checkout: root, settingsFile: '/s.json', configDir: '/c', claudeBin: f.bin,
      sentinel: join(root, 'HALT-exits'), restartMs: 50, parentEnv: { PATH: process.env['PATH'] ?? '' } });
    await until(() => sup.starts() >= 3);
    sup.stop();
    await sup.done;
    expect(f.argv()).toMatchObject({ cwd: root, config: '/c', token: null, nonessential: null, project: 'kestrel' });
  });

  it('a halt kills the server and its sessions within a second; nothing starts under it; resume starts it again', async () => {
    const f = fakeClaude('halt', null);
    const sentinel = join(root, 'halt-dir', 'HALT');
    const sup = superviseRemote({ project: 'kestrel', checkout: root, settingsFile: '/s.json', configDir: '/c', claudeBin: f.bin,
      sentinel, restartMs: 50, pollMs: 50 });
    await until(() => f.pids().length === 1);
    const [server, session] = f.pids()[0] ?? [];
    expect(alive(server ?? 0) && alive(session ?? 0)).toBe(true);
    mkdirSync(join(root, 'halt-dir'), { recursive: true });
    writeFileSync(sentinel, '{"by":"test"}\n');
    const took = await until(() => !alive(server ?? 0) && !alive(session ?? 0), 1_000);
    expect(took).toBeLessThan(1_000);
    await new Promise((r) => setTimeout(r, 600));
    expect(sup.starts()).toBe(1); // not restarted under the halt
    expect(sup.pid()).toBeNull();
    rmSync(sentinel);
    await until(() => sup.starts() === 2);
    sup.stop();
    await sup.done;
    const last = f.pids().at(-1) ?? [];
    await until(() => !alive(last[0] ?? 0) && !alive(last[1] ?? 0), 1_000);
  });

  it('started under a halt, it waits for the resume', async () => {
    const f = fakeClaude('pre-halted', null);
    const sentinel = join(root, 'HALT-pre');
    writeFileSync(sentinel, 'x');
    const sup = superviseRemote({ project: 'kestrel', checkout: root, settingsFile: '/s.json', configDir: '/c', claudeBin: f.bin,
      sentinel, pollMs: 50 });
    await new Promise((r) => setTimeout(r, 400));
    expect(sup.starts()).toBe(0);
    rmSync(sentinel);
    await until(() => sup.starts() === 1);
    sup.stop();
    await sup.done;
  });

  it('a server that exits by itself: what it left in its group is killed at once, and a halt still reaches the new one', async () => {
    const f = fakeClaude('leaves', 200, { leave: true, firstOnly: true });
    const sentinel = join(root, 'HALT-leaves');
    const sup = superviseRemote({ project: 'kestrel', checkout: root, settingsFile: '/s.json', configDir: '/c', claudeBin: f.bin,
      sentinel, restartMs: 50, pollMs: 50 });
    await until(() => f.pids().length === 2);
    const [server1, session1] = f.pids()[0] ?? [];
    const [server2, session2] = f.pids()[1] ?? [];
    expect(alive(server1 ?? 0)).toBe(false);
    await until(() => !alive(session1 ?? 0), 1_000); // the first server's session did not outlive it
    expect(alive(server2 ?? 0) && alive(session2 ?? 0)).toBe(true);
    writeFileSync(sentinel, 'x');
    await until(() => !alive(server2 ?? 0) && !alive(session2 ?? 0), 1_000);
    await new Promise((r) => setTimeout(r, 300));
    expect(sup.starts()).toBe(2);
    sup.stop();
    await sup.done;
  });

  it('--setup (terminal): a halt kills the server and its sessions, nothing starts again, and the run ends with 75', async () => {
    const f = fakeClaude('terminal', null);
    const sentinel = join(root, 'HALT-terminal');
    const sup = superviseRemote({ project: 'kestrel', checkout: root, settingsFile: '/s.json', configDir: '/c', claudeBin: f.bin,
      sentinel, restartMs: 50, pollMs: 50, terminal: true });
    await until(() => f.pids().length === 1);
    const [server, session] = f.pids()[0] ?? [];
    expect(alive(process.pid)).toBe(true);
    writeFileSync(sentinel, 'x');
    const took = await until(() => !alive(server ?? 0) && !alive(session ?? 0), 1_000);
    expect(took).toBeLessThan(1_000);
    await sup.done;
    expect(sup.exitCode()).toBe(75);
    expect(sup.starts()).toBe(1);
    rmSync(sentinel);
    // One that exits by itself ends the run with its code: never started again.
    const g = fakeClaude('terminal-exits', 100);
    const once = superviseRemote({ project: 'kestrel', checkout: root, settingsFile: '/s.json', configDir: '/c', claudeBin: g.bin,
      sentinel, restartMs: 50, pollMs: 50, terminal: true });
    await once.done;
    expect(once.exitCode()).toBe(4);
    expect(once.starts()).toBe(1);
  });

  it('a forget: the context files go, then the server and its sessions are killed and started again at once', async () => {
    const f = fakeClaude('forget', null);
    let seq = '10';
    const order: string[] = [];
    const sup = superviseRemote({ project: 'kestrel', checkout: root, settingsFile: '/s.json', configDir: '/c', claudeBin: f.bin,
      sentinel: join(root, 'HALT-forget'), restartMs: 10_000, forgetPollMs: 50,
      forgetSeq: async () => seq, onForget: async () => { order.push(`files:${sup.starts()}`); } });
    await until(() => f.pids().length === 1);
    const [server, session] = f.pids()[0] ?? [];
    seq = '11';
    await until(() => sup.starts() === 2);
    expect(alive(server ?? 0) || alive(session ?? 0)).toBe(false);
    expect(order).toEqual(['files:1']);
    sup.stop();
    await sup.done;
  });

  it('a forget whose redaction is committed later: restarted again when the knowledge HEAD moves, once (D-440)', async () => {
    const f = fakeClaude('forget-commit', null);
    let seq = '20';
    let head = 'a'.repeat(40);
    const order: string[] = [];
    const sup = superviseRemote({ project: 'kestrel', checkout: root, settingsFile: '/s.json', configDir: '/c', claudeBin: f.bin,
      sentinel: join(root, 'HALT-forget-commit'), restartMs: 10_000, forgetPollMs: 50,
      forgetSeq: async () => seq, knowledgeHead: async () => head,
      onForget: async () => { order.push(`files:${sup.starts()}`); } });
    await until(() => f.pids().length === 1);
    seq = '21';
    await until(() => f.pids().length === 2);
    // A session started now built its context at the HEAD that still held the forgotten note.
    const [server2, session2] = f.pids()[1] ?? [];
    await new Promise((r) => setTimeout(r, 300));
    expect(sup.starts()).toBe(2);
    head = 'b'.repeat(40); // serve's commit queue committed the redaction
    await until(() => sup.starts() === 3);
    expect(alive(server2 ?? 0) || alive(session2 ?? 0)).toBe(false);
    expect(order).toEqual(['files:1', 'files:2']);
    head = 'c'.repeat(40); // later commits restart nothing
    await new Promise((r) => setTimeout(r, 300));
    expect(sup.starts()).toBe(3);
    sup.stop();
    await sup.done;
  });
});
