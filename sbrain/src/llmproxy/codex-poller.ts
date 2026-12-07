// The codex rate-limit poller (ROADMAP §16 step 4, plan C5, C7; D-303): what each configured codex account has left,
// in plan_windows (lane `codex`), so the picker, the brief's Lanes line, `sbrain status` and `/status` see it as they see
// the Claude plans.
//   • Every CODEX_POLL_MS (5 min, the first at start) each account in turn gets a short-lived stdio `codex app-server`
//     under its CODEX_HOME (every codex child's env: the parent's minus vendor credentials, D-243): `initialize`,
//     `account/rateLimits/read` (no reset-credit details), then its stdin is closed and what is left of it killed. Never the managed daemon (C1).
//   • Halt (C5): each child is registered in core/children.ts (a halt kills its tree within a second, without the DB),
//     and none is spawned while the halt sentinel exists. stop() kills a poll in flight. A poll that skipped an account
//     for the sentinel is run again as soon as the sentinel is gone (checked every CODEX_RESUME_CHECK_MS, a file test,
//     no process), so a resume after a long halt has fresh readings in seconds, not at the next 5-minute tick (D-307).
//   • Between polls, the codex driver's `account/rateLimits/updated` notifications (onRateLimits) are merged into the
//     account's last read (./codex.ts mergeCodexUpdate) and written the same way; writes are serialized.
//   • A failed read (not signed in: -32600 "codex account authentication required…", a timeout, a dead binary) is
//     logged and writes nothing: the rows keep their last value until their reset.
//   • No account configured: nothing starts, nothing is spawned (CI, replay and the crash harness never run codex).
// Writes go through ./codex.ts (the llmproxy module is the only writer of plan_windows and ledger).

import { existsSync } from 'node:fs';
import type { Sql } from '../core/db.js';
import type { CodexLaneConfig } from '../core/lanes.js';
import type { Logger } from '../core/log.js';
import { killTree } from '../core/proctree.js';
import { codexHomeEnv, endAppServer, spawnAppServer, type CodexTurnUsage } from '../harness/codex/driver.js';
import type { RateLimitSnapshot } from '../harness/codex/protocol/v2/RateLimitSnapshot.js';
import { CodexRpc } from '../harness/codex/rpc.js';
import { codexLimitsFromRead, codexMeter, codexPlanWindows, mergeCodexUpdate, type CodexLimits, type CodexMeter } from './codex.js';

/** How often each account is polled (plan C7). */
export const CODEX_POLL_MS = 5 * 60_000;
/** How often the poller checks whether a halt that made it skip an account has ended (D-307). */
export const CODEX_RESUME_CHECK_MS = 2_000;
/** How long one poll's requests may take. */
export const CODEX_POLL_REQUEST_MS = 30_000;

export interface CodexPollerOptions {
  sql: Sql;
  accounts: readonly CodexLaneConfig[];
  /** The Codex CLI (core/lanes.ts CodexRuntime.bin). */
  codexBin: string;
  haltSentinel: string;
  log?: Logger;
  /** Default CODEX_POLL_MS; null: no timer, polls only through pollNow() (tests). */
  everyMs?: number | null;
  /** Default CODEX_RESUME_CHECK_MS (only with a timer). */
  resumeCheckMs?: number;
  /** The env the child inherits (minus vendor credentials); default process.env. */
  parentEnv?: NodeJS.ProcessEnv;
  requestMs?: number;
  /** The writer (tests); default codexMeter(sql). */
  meter?: CodexMeter;
}

export interface CodexPoller {
  /** One poll of every account now (an account is skipped while the halt sentinel exists). */
  pollNow(): Promise<void>;
  /** The codex driver's `account/rateLimits/updated` (CodexEngine.onRateLimits): merged and written. */
  onRateLimits(account: string, r: RateLimitSnapshot): void;
  /** The codex driver's per-turn usage (CodexEngine.onTurnUsage): one ledger row. */
  onTurnUsage(u: CodexTurnUsage): Promise<void>;
  /** Stops the timer, kills a poll in flight, waits for pending writes. */
  stop(): Promise<void>;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** One account's `account/rateLimits/read` through a short-lived app-server; `onChild` sees it (stop() kills it). */
export async function readCodexLimits(o: { account: CodexLaneConfig; codexBin: string; parentEnv?: NodeJS.ProcessEnv; requestMs?: number;
  log?: Logger; onChild?: (kill: () => void) => void }): Promise<CodexLimits> {
  const env = codexHomeEnv({ parentEnv: o.parentEnv ?? process.env, home: o.account.home });
  const child = spawnAppServer(o.codexBin, env, o.account.home);
  let stderr = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (c: string) => { stderr = (stderr + c).slice(-2000); });
  const rpc = CodexRpc.overChild(child, o.log ? { log: o.log } : {});
  o.onChild?.(() => {
    rpc.close('poll stopped');
    if (child.pid !== undefined) killTree(child.pid, { group: true, exited: child.exitCode !== null || child.signalCode !== null });
  });
  const t = { timeoutMs: o.requestMs ?? CODEX_POLL_REQUEST_MS };
  try {
    await rpc.initialize({ name: 'sbrain-poller', title: null, version: '0' }, t);
    return codexLimitsFromRead(await rpc.request('account/rateLimits/read', { excludeResetCreditDetails: true }, t));
  } catch (e) {
    const tail = stderr.trim().slice(-200);
    throw new Error(`${message(e)}${tail === '' ? '' : ` (stderr: ${tail})`}`);
  } finally {
    await endAppServer(child, rpc, 2_000, 'poll done');
  }
}

export function startCodexPoller(o: CodexPollerOptions): CodexPoller {
  const meter = o.meter ?? codexMeter(o.sql);
  const last = new Map<string, CodexLimits>();
  let writes: Promise<void> = Promise.resolve();
  let stopped = false;
  let inFlight: Promise<void> | null = null;
  let killCurrent: (() => void) | null = null;
  let skippedHalted = false; // an account was skipped for the halt sentinel: poll again once it is gone

  const write = (account: string, limits: CodexLimits, why: 'poll' | 'update'): Promise<void> => {
    const { windows, unmapped } = codexPlanWindows(limits);
    if (unmapped.length > 0) o.log?.warn('codex_window_unmapped', { account, minutes: unmapped.join(',') });
    const observedAt = new Date();
    writes = writes.then(() => meter.observe(account, windows, observedAt)).catch((e: unknown) => {
      o.log?.warn('codex_windows_not_written', { account, why, error: message(e).slice(0, 200) });
    });
    return writes;
  };

  async function pollAll(): Promise<void> {
    for (const account of o.accounts) {
      if (stopped) return;
      if (existsSync(o.haltSentinel)) {
        o.log?.info('codex_poll_skipped_halted', { account: account.account });
        skippedHalted = true;
        continue;
      }
      try {
        const limits = await readCodexLimits({ account, codexBin: o.codexBin, ...(o.parentEnv ? { parentEnv: o.parentEnv } : {}),
          ...(o.requestMs !== undefined ? { requestMs: o.requestMs } : {}), ...(o.log ? { log: o.log } : {}),
          onChild: (kill) => { killCurrent = kill; } });
        killCurrent = null;
        if (stopped) return;
        last.set(account.account, limits);
        await write(account.account, limits, 'poll');
      } catch (e) {
        killCurrent = null;
        if (!stopped) o.log?.warn('codex_poll_failed', { account: account.account, error: message(e).slice(0, 300) });
      }
    }
  }

  const pollNow = (): Promise<void> => {
    if (stopped || o.accounts.length === 0) return Promise.resolve();
    if (inFlight !== null) return inFlight; // one poll at a time
    inFlight = pollAll().finally(() => { inFlight = null; });
    return inFlight;
  };

  const everyMs = o.everyMs === undefined ? CODEX_POLL_MS : o.everyMs;
  let timer: NodeJS.Timeout | null = null;
  let resumeTimer: NodeJS.Timeout | null = null;
  if (o.accounts.length > 0 && everyMs !== null) {
    void pollNow();
    timer = setInterval(() => { void pollNow(); }, everyMs);
    timer.unref();
    resumeTimer = setInterval(() => {
      if (!skippedHalted || inFlight !== null || existsSync(o.haltSentinel)) return;
      skippedHalted = false;
      o.log?.info('codex_poll_after_halt', {});
      void pollNow();
    }, o.resumeCheckMs ?? CODEX_RESUME_CHECK_MS);
    resumeTimer.unref();
  }

  return {
    pollNow,
    onRateLimits(account, r) {
      if (stopped || !o.accounts.some((a) => a.account === account)) return;
      const merged = mergeCodexUpdate(last.get(account) ?? null, r);
      if (merged === null) return;
      last.set(account, merged);
      void write(account, merged, 'update');
    },
    onTurnUsage: (u) => meter.recordTurn(u),
    async stop() {
      stopped = true;
      if (timer !== null) clearInterval(timer);
      if (resumeTimer !== null) clearInterval(resumeTimer);
      killCurrent?.();
      await inFlight?.catch(() => undefined);
      await writes;
    },
  };
}
