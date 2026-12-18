// The Remote Control server of a connected project (D-439): `sbrain remote <project>`, run by the systemd template
// unit sbrain-remote@<project>.service. It runs `claude remote-control --spawn worktree` in the project's checkout, so
// the owner starts sessions on the project from the Claude app (each in its own worktree, the model picked there), and
// keeps it running:
//
//   • restarted when it exits (Claude Code stops it after about 10 minutes without network, exit 4; it cannot register,
//     exit 69): after REMOTE_RESTART_MS, REMOTE_UNREGISTERED_MS after a 69;
//   • a halt kills its whole process tree (its sessions, their tools and bridges) within the sentinel watch's 250 ms poll,
//     without the DB, and nothing starts again while the sentinel is there; it starts again once the halt is resumed;
//   • a forget (the newest `memory.forget` audit row moved) kills it too, so no session keeps forgotten text in memory,
//     and the context files are removed (plug.ts removePlugContexts) before it starts again; the knowledge HEAD then is
//     kept until a commit moves it (the notes' redaction, committed later by serve's commit queue), when the same is
//     done again, since a session started in between built its context at the HEAD that still held the text (D-440,
//     as the Ask page's pool does, orch/quick.ts);
//   • a server that exits by itself (a 4, a 69, a crash) may leave a session or a session's background command
//     running in its process group: that group is killed at the exit, before the restart, and kept in a set the halt,
//     forget and stop kills walk again until it is empty (as harness/warm.ts kills its group's leftovers);
//   • `--setup` (`terminal`) runs the same launch in the owner's terminal, in its process group so it reads the keyboard:
//     the same halt watch kills its tree, and it is never started again (it ends at its exit or at a halt, with 75);
//   • it talks to Anthropic directly on the owner's full login (`sbrain lead login`, its config directory): Remote
//     Control needs it (no ANTHROPIC_BASE_URL, no setup token, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC unset), so these
//     sessions are outside the metering proxy (D-179). The Claude token stays in Claude Code's own config directory.

import { spawn, type ChildProcess } from 'node:child_process';
import { register } from '../core/children.js';
import type { Logger } from '../core/log.js';
import { killTree } from '../core/proctree.js';
import { sentinelPresent } from '../halt/sentinel.js';
import { watchSentinel } from '../halt/watch.js';
import { STRIPPED_ENV } from './claude.js';

export const REMOTE_RESTART_MS = 2_000;
export const REMOTE_UNREGISTERED_MS = 30_000;
export const FORGET_POLL_MS = 5_000;
/** After a forget, how long the redaction's commit is waited for; none came: the forget touched no file in knowledge/. */
export const FORGET_COMMIT_WAIT_MS = 10 * 60_000;

/** Variables that turn Remote Control off or route the session away from Anthropic's API. */
const REMOTE_STRIPPED = [...STRIPPED_ENV, 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_DISABLE_FEATURE_FLAGS',
  'DISABLE_GROWTHBOOK', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'];

export function remoteArgs(o: { project: string; settingsFile: string }): string[] {
  return ['remote-control', '--spawn', 'worktree', '--permission-mode', 'bypassPermissions', '--settings', o.settingsFile,
    '--remote-control-session-name-prefix', o.project];
}

export function remoteEnv(parent: NodeJS.ProcessEnv, o: { configDir: string; project: string }): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(parent)) if (v !== undefined && !REMOTE_STRIPPED.includes(k)) env[k] = v;
  env['SHELL'] ??= '/bin/bash';
  return { ...env, CLAUDE_CONFIG_DIR: o.configDir, SBRAIN_PROJECT: o.project, DISABLE_AUTOUPDATER: '1' };
}

export interface RemoteOptions {
  project: string;
  checkout: string;
  settingsFile: string;
  configDir: string;
  claudeBin: string;
  sentinel: string;
  parentEnv?: NodeJS.ProcessEnv;
  /** The newest forget's audit seq (gate/forget.ts lastForget); absent: forgets are not watched. */
  forgetSeq?: () => Promise<string | null>;
  /** Removes the context files (plug.ts removePlugContexts) after a forget, before the server starts again. */
  onForget?: () => Promise<void>;
  /** The knowledge repository's HEAD (orch/quick.ts knowledgeHead): after a forget, its next move restarts again. */
  knowledgeHead?: () => Promise<string | null>;
  /** How long a forget's redaction commit is waited for (default FORGET_COMMIT_WAIT_MS). */
  forgetCommitWaitMs?: number;
  restartMs?: number;
  unregisteredMs?: number;
  forgetPollMs?: number;
  /** Polls of the sentinel while halted (default 250 ms). */
  pollMs?: number;
  /**
   * The owner's terminal (`sbrain remote <p> --setup`): stdio inherited, the server in the terminal's process group (it
   * reads the keyboard; a halt kills its tree), and run once: not started again when it exits or a halt kills it.
   */
  terminal?: boolean;
  log?: Logger;
}

export interface RemoteSupervisor {
  /** Kills the server's tree and ends the loop. */
  stop(): void;
  /** Resolves once stopped. */
  done: Promise<void>;
  /** How many times the server was started. */
  starts(): number;
  /** The running server's pid, or null. */
  pid(): number | null;
  /** The last server's exit code (null: killed by a signal, or none ran); 75 when a halt ended a terminal run. */
  exitCode(): number | null;
}

/** Whether a process group has no member left. */
const groupGone = (pgid: number): boolean => {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
};

const sleep = (ms: number, cancel: { on: (f: () => void) => void }): Promise<void> => new Promise((r) => {
  const t = setTimeout(r, ms);
  cancel.on(() => { clearTimeout(t); r(); });
});

/** Runs the server until stop() (see the header). */
export function superviseRemote(o: RemoteOptions): RemoteSupervisor {
  let stopped = false;
  let started = 0;
  let child: ChildProcess | null = null;
  let killReason: 'halt' | 'forget' | 'stop' | null = null;
  let lastCode: number | null = null;
  const terminal = o.terminal === true;
  /** The process groups of servers that exited, until nothing is left in them (see the header). */
  const leftovers = new Set<number>();
  const sweep = (): void => {
    for (const g of [...leftovers]) {
      if (groupGone(g)) {
        leftovers.delete(g);
        continue;
      }
      killTree(g, { group: true, exited: true });
    }
  };
  const wakers = new Set<() => void>();
  const cancel = { on: (f: () => void) => { wakers.add(f); } };
  const wake = (): void => { for (const f of [...wakers]) f(); wakers.clear(); };
  const exited = (c: ChildProcess): boolean => c.exitCode !== null || c.signalCode !== null;
  const kill = (why: 'halt' | 'forget' | 'stop'): void => {
    sweep();
    const c = child;
    if (c?.pid === undefined || exited(c)) return;
    killReason = why;
    killTree(c.pid, { group: !terminal });
  };

  // The halt: kill at once, and again while it stays (a server started in the same tick).
  const watch = watchSentinel(o.sentinel, () => { kill('halt'); wake(); }, { whileHalted: () => kill('halt'),
    ...(o.pollMs !== undefined ? { pollMs: o.pollMs } : {}) });

  // Forgets.
  let lastSeq: string | null | undefined;
  let forgetTimer: NodeJS.Timeout | null = null;
  /** The context files' removal after a forget: the server starts again only once it is done. */
  let forgetting: Promise<void> | null = null;
  /** The knowledge HEAD when the newest forget was seen, until a commit moves it (the redaction's), and since when. */
  let forgetHead: { commit: string | null; since: number } | null = null;
  const head = async (): Promise<string | null> => (o.knowledgeHead ? o.knowledgeHead().catch(() => null) : null);
  const restartForForget = async (why: string): Promise<void> => {
    o.log?.warn(why, { project: o.project });
    const removing = (async () => { await o.onForget?.().catch(() => undefined); })();
    forgetting = removing;
    kill('forget');
    await removing;
    if (forgetting === removing) forgetting = null;
  };
  let polling: Promise<void> | null = null;
  const pollForget = (): Promise<void> => {
    polling ??= (async () => {
      try {
        if (!o.forgetSeq) return;
        const seq = await o.forgetSeq().catch(() => undefined);
        if (seq === undefined) return;
        if (lastSeq !== undefined && seq !== lastSeq) {
          if (o.knowledgeHead) forgetHead = { commit: await head(), since: Date.now() };
          await restartForForget('remote: a forget ran: the server and its sessions are restarted');
        } else if (forgetHead !== null) {
          if ((await head()) !== forgetHead.commit) {
            forgetHead = null;
            await restartForForget('remote: a forget\'s redaction was committed: the server and its sessions are restarted');
          } else if (Date.now() - forgetHead.since > (o.forgetCommitWaitMs ?? FORGET_COMMIT_WAIT_MS)) {
            forgetHead = null;
          }
        }
        lastSeq = seq;
      } finally {
        polling = null;
      }
    })();
    return polling;
  };
  if (o.forgetSeq) {
    forgetTimer = setInterval(() => { void pollForget(); }, o.forgetPollMs ?? FORGET_POLL_MS);
    forgetTimer.unref();
  }

  const loop = async (): Promise<void> => {
    await pollForget();
    while (!stopped) {
      if (sentinelPresent(o.sentinel)) {
        if (terminal) {
          lastCode = 75;
          break;
        }
        await sleep(o.pollMs ?? 250, cancel);
        continue;
      }
      if (forgetting) await forgetting;
      killReason = null;
      const c = spawn(o.claudeBin, remoteArgs(o), { cwd: o.checkout, env: remoteEnv(o.parentEnv ?? process.env, o),
        stdio: terminal ? 'inherit' : ['ignore', 'inherit', 'inherit'], detached: !terminal });
      child = c;
      started++;
      const pid = c.pid;
      if (pid !== undefined) {
        register({ get exitCode() { return c.exitCode; }, get signalCode() { return c.signalCode; },
          get tree() { return { pid, group: !terminal, exited: exited(c) }; }, kill: () => { kill('stop'); return true; },
          once: (e, l) => c.once(e, l) });
      }
      o.log?.info('remote: server started', { project: o.project, pid: pid ?? null, starts: started });
      // A halt that landed between the check and the spawn.
      if (sentinelPresent(o.sentinel)) kill('halt');
      const code = await new Promise<number | null>((r) => {
        c.once('error', () => r(null));
        c.once('exit', (x) => r(x));
      });
      child = null;
      lastCode = code;
      // What it left in its group (a session, a session's background command): killed now, and by every later kill
      // until the group is empty. A terminal run shares the terminal's group: nothing of its own to sweep.
      if (pid !== undefined && !terminal) {
        killTree(pid, { group: true, exited: true });
        leftovers.add(pid);
      }
      o.log?.info('remote: server exited', { project: o.project, code, killed: killReason });
      if (stopped) break;
      if (killReason === 'halt' || sentinelPresent(o.sentinel)) {
        if (terminal) {
          lastCode = 75;
          break;
        }
        continue; // waits above until the halt is resumed
      }
      if (killReason === 'forget') continue;
      if (terminal) break;
      await sleep(code === 69 ? o.unregisteredMs ?? REMOTE_UNREGISTERED_MS : o.restartMs ?? REMOTE_RESTART_MS, cancel);
    }
  };
  const done = loop().finally(() => {
    sweep();
    watch.stop();
    if (forgetTimer) clearInterval(forgetTimer);
  });
  return {
    stop() {
      stopped = true;
      kill('stop');
      wake();
    },
    done,
    starts: () => started,
    pid: () => (child?.pid !== undefined && !exited(child) ? child.pid : null),
    exitCode: () => lastCode,
  };
}
