// The gemini-plan usage poller (D-354): what the owner's Google AI plan has left, in plan_windows (lane gemini-plan,
// account default), so the picker, the brief's Lanes line, `sbrain status` and `/status` see it as they see the other
// plans. Information only: it sets no cap; the picker skips the lane only on a window the vendor reports exhausted.
//   • Every AGY_POLL_MS (5 min, the first at start) and after each agy call: `agy usage --output-format json` (the
//     unmodified binary, the lane's home and env: runner/agy.ts agyEnv), its own process group registered for halt
//     (core/children.ts), none spawned while the halt sentinel exists, one at a time (a read asked for during one runs
//     once after it).
//   • The Gemini group's five-hour and weekly buckets become the `5h` and `7d` rows (./agy.ts agyUsageWindows). A home
//     that is not signed in ("Please sign in", "authentication required") writes the `overall` rejected row, so the
//     Writer runs on gemini-api until `sbrain agy login`; the next good read replaces it. Any other failed read (a
//     timeout, a dead binary) is logged and writes nothing: the rows keep their last value until their reset.
//   • onCall (the agy step engine's hook): one ledger row per call, then a read.

import { existsSync, mkdirSync } from 'node:fs';
import type { Sql } from '../core/db.js';
import type { AgyLaneConfig } from '../core/lanes.js';
import type { Logger } from '../core/log.js';
import { AGY_SIGNED_OUT_RE, agyEnv, runAgy, type AgyCall } from '../runner/agy.js';
import { agyMeter, agyUsageWindows, AGY_SIGNED_OUT, type AgyMeter } from './agy.js';
import type { PlanWindow } from './usage.js';

/** How often the plan's usage is read. */
export const AGY_POLL_MS = 5 * 60_000;
/** How long one read may stay silent. */
export const AGY_POLL_REQUEST_MS = 60_000;

/** agy's answer for a home that is not signed in (`agy usage`, `agy -p`): the step engine's own pattern. */
export const AGY_SIGNED_OUT_TEXT = AGY_SIGNED_OUT_RE;

export type AgyUsageRead = { kind: 'windows'; windows: PlanWindow[]; unmapped: string[] } | { kind: 'signed_out' };

/** One `agy usage` read. Throws on a failure that says nothing about the plan (no binary, a timeout, an unknown shape). */
export async function readAgyUsage(o: { lane: AgyLaneConfig; parentEnv?: NodeJS.ProcessEnv; requestMs?: number;
  onChild?: (kill: () => void) => void }): Promise<AgyUsageRead> {
  mkdirSync(o.lane.home, { recursive: true, mode: 0o700 });
  const r = await runAgy(o.lane.bin, ['usage', '--output-format', 'json'], '', agyEnv(o.lane.home, o.parentEnv), o.lane.home,
    o.requestMs ?? AGY_POLL_REQUEST_MS, o.onChild);
  if (r.timedOut) throw new Error('agy usage: timed out');
  const parsed = r.result === null ? null : agyUsageWindows(r.result);
  if (parsed !== null) return { kind: 'windows', ...parsed };
  const text = `${typeof r.result?.['error'] === 'string' ? r.result['error'] : ''} ${r.stderr}`;
  if (AGY_SIGNED_OUT_TEXT.test(text)) return { kind: 'signed_out' };
  throw new Error(`agy usage: exit ${r.code ?? r.signal ?? 'null'}: ${text.replace(/\s+/g, ' ').trim().slice(0, 200)}`);
}

export interface AgyPollerOptions {
  sql: Sql;
  lane: AgyLaneConfig;
  haltSentinel: string;
  log?: Logger;
  /** Default AGY_POLL_MS; null: no timer, reads only through pollNow() and onCall (tests). */
  everyMs?: number | null;
  parentEnv?: NodeJS.ProcessEnv;
  requestMs?: number;
  /** The writer (tests); default agyMeter(sql). */
  meter?: AgyMeter;
}

export interface AgyPoller {
  /** One read now (skipped while the halt sentinel exists). */
  pollNow(): Promise<void>;
  /** The agy step engine's hook: one ledger row, then a read. */
  onCall(c: AgyCall): Promise<void>;
  /** Stops the timer, waits for a read in flight and pending writes. */
  stop(): Promise<void>;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function startAgyPoller(o: AgyPollerOptions): AgyPoller {
  const meter = o.meter ?? agyMeter(o.sql);
  let stopped = false;
  let inFlight: Promise<void> | null = null;
  let again = false;
  let killCurrent: (() => void) | null = null;

  const pollOnce = async (): Promise<void> => {
    if (stopped) return;
    if (existsSync(o.haltSentinel)) {
      o.log?.info('agy_poll_skipped_halted', {});
      return;
    }
    try {
      const r = await readAgyUsage({ lane: o.lane, ...(o.parentEnv ? { parentEnv: o.parentEnv } : {}),
        ...(o.requestMs !== undefined ? { requestMs: o.requestMs } : {}), onChild: (kill) => { killCurrent = kill; } });
      killCurrent = null;
      if (stopped) return;
      if (r.kind === 'signed_out') {
        o.log?.warn('agy_not_signed_in', { home: o.lane.home });
        await meter.observe([AGY_SIGNED_OUT], new Date());
        return;
      }
      if (r.unmapped.length > 0) o.log?.warn('agy_window_unmapped', { windows: r.unmapped.join(',') });
      await meter.observe(r.windows, new Date());
    } catch (e) {
      killCurrent = null;
      if (!stopped) o.log?.warn('agy_poll_failed', { error: message(e).slice(0, 300) });
    }
  };

  const pollNow = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (inFlight !== null) {
      again = true; // one more read after this one: a call ended while it ran
      return inFlight;
    }
    inFlight = (async () => {
      do {
        again = false;
        await pollOnce();
      } while (again && !stopped);
    })().finally(() => { inFlight = null; });
    return inFlight;
  };

  const everyMs = o.everyMs === undefined ? AGY_POLL_MS : o.everyMs;
  let timer: NodeJS.Timeout | null = null;
  if (everyMs !== null) {
    void pollNow();
    timer = setInterval(() => { void pollNow(); }, everyMs);
    timer.unref();
  }

  return {
    pollNow,
    async onCall(c) {
      if (stopped) return;
      try {
        await meter.recordCall(c);
      } catch (e) {
        o.log?.warn('agy_call_not_metered', { error: message(e).slice(0, 200) });
      }
      void pollNow();
    },
    async stop() {
      stopped = true;
      if (timer !== null) clearInterval(timer);
      killCurrent?.();
      await inFlight?.catch(() => undefined);
    },
  };
}
