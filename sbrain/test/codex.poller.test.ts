// The codex lane's metering and accounts (ROADMAP §16 step 4, plan commit 11; C5, C7, C8, C9, C10; D-303), against
// the fake app-server only (never a real account): the windows mapped from `account/rateLimits/read` (300 min → 5h,
// 10080 min → 7d, `rejected` when ordinary usage is not allowed or a limit was reached), rolling updates merged, the
// poller writing plan_windows through llmproxy/ (never while the halt sentinel exists, nothing without an account, its
// child killed by halt and by stop), one ledger row per codex turn, the per-account session cap, the codex runtime
// config, `sbrain codex login|status` (a failed login leaves no home, D-304), serve's wiring and the deploy pin. DB cases
// run only with SBRAIN_TEST_DATABASE_URL.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runCodexCli } from '../src/cli/codex.js';
import { killAll } from '../src/core/children.js';
import { codexAccounts, codexHome, codexRuntime, type CodexLaneConfig } from '../src/core/lanes.js';
import type { Logger, LogFields } from '../src/core/log.js';
import { m0Registry } from '../src/gate/actions.js';
import { openSession } from '../src/gate/gateway.js';
import { codexDriver, codexHomeEnv, codexSessionsOpen, takeCodexSlot, type CodexEngine, type CodexSlot, type CodexTurnUsage } from '../src/harness/codex/driver.js';
import type { GetAccountRateLimitsResponse } from '../src/harness/codex/protocol/index.js';
import type { RateLimitSnapshot } from '../src/harness/codex/protocol/v2/RateLimitSnapshot.js';
import { runOneTurn, type DriverOpen } from '../src/harness/driver.js';
import { codexLimitsFromRead, codexMeter, codexPlanWindows, mergeCodexUpdate, type CodexLimits } from '../src/llmproxy/codex.js';
import { startCodexPoller } from '../src/llmproxy/codex-poller.js';
import { DATA_PATHS } from '../src/ops/backup.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { writeFakeCodexBin, type FakeScript } from './support/codex-app-server-fake.js';

const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-codex-poller-')));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const QUIET: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const DAY_S = 86_400;
const nowS = (): number => Math.floor(Date.now() / 1000);

/** A recording logger: event names with their fields. */
function recorder(): Logger & { events: Array<[string, LogFields | undefined]> } {
  const events: Array<[string, LogFields | undefined]> = [];
  const rec = (m: string, f?: LogFields): void => { events.push([m, f]); };
  return { events, debug: rec, info: rec, warn: rec, error: rec };
}

function snapshot(o: Partial<RateLimitSnapshot> = {}): RateLimitSnapshot {
  return { limitId: 'codex', limitName: null, normalModelSlug: null, primary: null, secondary: null, credits: null, individualLimit: null,
    spendControlReached: null, planType: 'plus', rateLimitReachedType: null, ...o };
}
function read(o: Partial<RateLimitSnapshot> = {}, r: Partial<GetAccountRateLimitsResponse> = {}): GetAccountRateLimitsResponse {
  return { ordinaryUsageAllowed: true, rateLimits: snapshot(o), rateLimitsByLimitId: null, rateLimitResetCredits: null, accountId: null,
    rateLimitUpsell: null, ...r };
}
const win = (usedPercent: number, windowDurationMins: number | null, resetsAt: number | null) => ({ usedPercent, windowDurationMins, resetsAt });

// ─────────────────────────────── pure ───────────────────────────────

describe('codex windows (llmproxy/codex.ts, plan L2, C7)', () => {
  const R5 = nowS() + 3 * 3600;
  const R7 = nowS() + 4 * DAY_S;

  it('maps windows by duration: 300 min → 5h, 10080 min → 7d; usedPercent → 0..1; resets from Unix seconds; the binding one representative', () => {
    const { windows, unmapped } = codexPlanWindows(codexLimitsFromRead(read({ primary: win(12, 300, R5), secondary: win(40, 10_080, R7) })));
    expect(unmapped).toEqual([]);
    expect(windows).toEqual([
      { window: '5h', status: 'allowed', utilization: 0.12, resetsAt: new Date(R5 * 1000), representative: false },
      { window: '7d', status: 'allowed', utilization: 0.4, resetsAt: new Date(R7 * 1000), representative: true }]);
    // the order of primary and secondary does not matter; a tie goes to the longer window
    const swapped = codexPlanWindows(codexLimitsFromRead(read({ primary: win(30, 10_080, R7), secondary: win(30, 300, R5) }))).windows;
    expect(swapped.map((w) => [w.window, w.representative])).toEqual([['5h', false], ['7d', true]]);
    // a millisecond reset is read as one
    expect(codexPlanWindows(codexLimitsFromRead(read({ primary: win(1, 300, R5 * 1000) }))).windows[0]?.resetsAt).toEqual(new Date(R5 * 1000));
  });

  it('a duration with no window name is reported, not written; a missing window is skipped; a read with none left keeps an allowed marker (D-307)', () => {
    const marker = { window: 'overall', status: 'allowed', utilization: null, resetsAt: null, representative: false };
    const r = codexPlanWindows(codexLimitsFromRead(read({ primary: win(10, 60, R5), secondary: win(50, null, null) })));
    expect(r).toEqual({ windows: [marker], unmapped: [60, -1] });
    // both windows null (the fake app-server's default): a signed-in read all the same
    expect(codexPlanWindows(codexLimitsFromRead(read({})))).toEqual({ windows: [marker], unmapped: [] });
    // one mapped window: no marker
    expect(codexPlanWindows(codexLimitsFromRead(read({ primary: win(10, 60, R5), secondary: win(5, 300, R5) }))).windows.map((w) => w.window))
      .toEqual(['5h']);
  });

  it('rejected when ordinary usage is not allowed (every window) or a limit was reached (the full windows, else every one)', () => {
    const both = { primary: win(100, 300, R5), secondary: win(70, 10_080, R7) };
    const status = (l: CodexLimits): Array<[string, string | null]> => codexPlanWindows(l).windows.map((w) => [w.window, w.status]);
    expect(status(codexLimitsFromRead(read(both, { ordinaryUsageAllowed: false })))).toEqual([['5h', 'rejected'], ['7d', 'rejected']]);
    expect(status(codexLimitsFromRead(read({ ...both, rateLimitReachedType: 'rate_limit_reached' })))).toEqual([['5h', 'rejected'], ['7d', 'allowed']]);
    expect(status(codexLimitsFromRead(read({ primary: win(20, 300, R5), rateLimitReachedType: 'workspace_member_credits_depleted' }))))
      .toEqual([['5h', 'rejected']]);
    // null permission means unknown: not a rejection
    expect(status(codexLimitsFromRead(read(both, { ordinaryUsageAllowed: null })))).toEqual([['5h', 'allowed'], ['7d', 'allowed']]);
    // no window to carry the refusal: an `overall` row does
    expect(codexPlanWindows(codexLimitsFromRead(read({}, { ordinaryUsageAllowed: false }))).windows)
      .toEqual([{ window: 'overall', status: 'rejected', utilization: null, resetsAt: null, representative: false }]);
  });

  it('reads the codex bucket of the multi-bucket view when there is one', () => {
    const l = codexLimitsFromRead(read({ primary: win(1, 300, R5) }, { rateLimitsByLimitId: { codex: snapshot({ primary: win(77, 300, R5) }),
      other: snapshot({ limitId: 'other', primary: win(99, 300, R5) }) } }));
    expect(l.snapshot.primary?.usedPercent).toBe(77);
  });

  it('a rolling update keeps what it leaves null; another bucket is ignored; with no read the update stands alone', () => {
    const prev = codexLimitsFromRead(read({ primary: win(10, 300, R5), secondary: win(20, 10_080, R7), rateLimitReachedType: 'rate_limit_reached' },
      { ordinaryUsageAllowed: true }));
    const m = mergeCodexUpdate(prev, snapshot({ limitId: null, primary: win(15, 300, R5), planType: null }));
    expect(m?.snapshot.primary?.usedPercent).toBe(15);
    expect(m?.snapshot.secondary?.usedPercent).toBe(20); // kept
    expect(m?.snapshot.rateLimitReachedType).toBe('rate_limit_reached'); // kept until the next full read
    expect(m?.snapshot.planType).toBe('plus');
    expect(m?.ordinaryUsageAllowed).toBe(true);
    expect(mergeCodexUpdate(prev, snapshot({ limitId: 'other', primary: win(99, 300, R5) }))).toBeNull();
    expect(mergeCodexUpdate(null, snapshot({ primary: win(5, 300, R5) }))).toEqual({ ordinaryUsageAllowed: null, snapshot: snapshot({ primary: win(5, 300, R5) }) });
  });
});

describe('codex runtime config (core/lanes.ts codexRuntime, codexHome; plan C9, L3)', () => {
  it('SBRAIN_CODEX_BIN and SBRAIN_CODEX_MAX_SESSIONS, defaults codex and 2; a malformed cap throws', () => {
    expect(codexRuntime({})).toEqual({ bin: 'codex', maxSessions: 2 });
    expect(codexRuntime({ SBRAIN_CODEX_BIN: '/opt/sbrain/codex/bin/codex', SBRAIN_CODEX_MAX_SESSIONS: '3' }))
      .toEqual({ bin: '/opt/sbrain/codex/bin/codex', maxSessions: 3 });
    for (const bad of ['0', '-1', '1.5', 'two', '65']) expect(() => codexRuntime({ SBRAIN_CODEX_MAX_SESSIONS: bad })).toThrow(/SBRAIN_CODEX_MAX_SESSIONS/);
  });

  it('a codex home is <dataDir>/codex/<label>; a name that is not a label is refused', () => {
    expect(codexHome('/d', 'main')).toBe('/d/codex/main');
    for (const bad of ['', 'Main', '../x', 'a/b', 'me@example.com', 'x'.repeat(40)]) expect(() => codexHome('/d', bad)).toThrow(/short labels/);
  });

  it('the codex homes are not in the backup (sign in again after a restore, plan C9)', () => {
    expect(DATA_PATHS as readonly string[]).not.toContain('codex');
  });

  it('every codex child env is the allowlist with CODEX_HOME, no other vendor credential and no session token (D-243)', () => {
    const env = codexHomeEnv({ parentEnv: { PATH: '/bin', HOME: '/h', CLAUDE_CODE_OAUTH_TOKEN: 'x', ANTHROPIC_API_KEY: 'x', OPENAI_API_KEY: 'x',
      CODEX_API_KEY: 'x', GEMINI_API_KEY: 'x', SBRAIN_CRED_CLAUDE_OAUTH_TOKEN_B: 'x', SBRAIN_SESSION_TOKEN: 'x', CODEX_HOME: '/elsewhere' }, home: '/d/codex/main' });
    expect(env).toEqual({ PATH: '/bin', HOME: '/h', SHELL: '/bin/bash', CODEX_HOME: '/d/codex/main' });
  });
});

// ─────────────────────────────── driver: usage and the cap ───────────────────────────────

const TOKEN = 'P'.repeat(43);
let nBin = 0;
const fakeBin = (script: FakeScript): ReturnType<typeof writeFakeCodexBin> => writeFakeCodexBin(scratch, `codex-p${++nBin}`, script);
const OPEN: DriverOpen = { start: { kind: 'fresh' }, sessionToken: TOKEN, mcpUrl: 'http://127.0.0.1:1/mcp', cwd: scratch, mode: 'quick', systemAppend: 'x' };
function engine(bin: string, o: Partial<CodexEngine> = {}): CodexEngine {
  return { kind: 'codex', account: 'main', home: join(scratch, 'home-main'), codexBin: bin, model: 'gpt-6.2-sol', effort: 'medium',
    parentEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: scratch }, timeouts: { requestMs: 5_000, interruptGraceMs: 1_000, closeGraceMs: 2_000 }, ...o };
}

describe('codex driver metering and cap (plan C8, C9)', () => {
  it('each turn that reported tokens goes to onTurnUsage once, with that turn\'s delta and the session token', async () => {
    const seen: CodexTurnUsage[] = [];
    const f = fakeBin({ usage: { input: 1000, cachedInput: 400, output: 50 } });
    const d = codexDriver(engine(f.bin, { onTurnUsage: async (u) => { await new Promise((r) => setTimeout(r, 20)); seen.push(u); } }));
    const s = await d.open(OPEN);
    try {
      expect((await s.turn('one', { timeoutMs: 5_000 })).ok).toBe(true);
      expect(seen).toHaveLength(1); // awaited before the turn returned
      expect((await s.turn('two', { timeoutMs: 5_000 })).ok).toBe(true);
    } finally {
      await s.close();
    }
    expect(seen).toHaveLength(2);
    for (const u of seen) {
      expect(u).toMatchObject({ account: 'main', sessionToken: TOKEN, model: 'gpt-6.2-sol', inputTokens: 1000, cachedInputTokens: 400, outputTokens: 50,
        totalTokens: 1050, completed: true });
      expect(u.threadId).toMatch(/^thread-/);
    }
    expect(seen[0]?.turnId).not.toBe(seen[1]?.turnId);
  });

  it('an interrupted turn is metered as not completed; a hook that throws is logged, never the turn\'s failure', async () => {
    const seen: CodexTurnUsage[] = [];
    const f = fakeBin({ hang: true, usageEarly: true });
    const r = await runOneTurn(codexDriver(engine(f.bin, { onTurnUsage: (u) => { seen.push(u); } })), OPEN, 'p', { timeoutMs: 300 });
    expect(r).toMatchObject({ ok: false, reason: 'timeout' });
    expect(seen.map((u) => u.completed)).toEqual([false]);
    const log = recorder();
    const ok = await runOneTurn(codexDriver(engine(fakeBin({}).bin, { log, onTurnUsage: () => { throw new Error('db down'); } })), OPEN, 'p', { timeoutMs: 5_000 });
    expect(ok.ok).toBe(true);
    expect(log.events.find(([m]) => m === 'codex_turn_usage_not_recorded')?.[1]).toMatchObject({ error: 'db down' });
  });

  it('at most maxSessions sessions per account: one more is refused before any process starts; close frees the slot', async () => {
    const f = fakeBin({});
    const e = engine(f.bin, { account: 'capped', maxSessions: 2 });
    const a = await codexDriver(e).open(OPEN);
    const b = await codexDriver(e).open(OPEN);
    expect(codexSessionsOpen('capped')).toBe(2);
    const spawnsBefore = readFileSync(f.argv, 'utf8');
    rmSync(f.argv);
    await expect(codexDriver(e).open(OPEN)).rejects.toThrow(/codex account capped has 2 sessions open, its cap \(2\): no session started/);
    expect(existsSync(f.argv)).toBe(false); // nothing was spawned
    expect(spawnsBefore).toContain('app-server');
    // another account is not affected
    const other = await codexDriver(engine(f.bin, { account: 'other', maxSessions: 2 })).open(OPEN);
    await other.close();
    await a.close();
    await a.close(); // idempotent: releases once
    expect(codexSessionsOpen('capped')).toBe(1);
    const c = await codexDriver(e).open(OPEN);
    await Promise.all([b.close(), c.close()]);
    expect(codexSessionsOpen('capped')).toBe(0);
    // a session whose open failed releases its slot too
    await expect(codexDriver(engine(fakeBin({ models: ['other-model'] }).bin, { account: 'capped', maxSessions: 1 })).open(OPEN)).rejects.toThrow(/model\/list/);
    expect(codexSessionsOpen('capped')).toBe(0);
  });

  it('a slot taken ahead (a mission\'s pick, D-307) counts against the cap; the session opens on it, once, and close releases it', async () => {
    const f = fakeBin({});
    const e = engine(f.bin, { account: 'slotted', maxSessions: 1 });
    const take = (account: string): CodexSlot => {
      const s = takeCodexSlot(account, 1);
      if (s === null) throw new Error(`no free slot on ${account}`);
      return s;
    };
    const slot = take('slotted');
    expect(slot.held).toBe(true);
    expect(codexSessionsOpen('slotted')).toBe(1);
    expect(takeCodexSlot('slotted', 1)).toBeNull(); // the last slot: a second taker loses at once
    await expect(codexDriver(e).open(OPEN)).rejects.toThrow(/has 1 sessions open, its cap \(1\)/); // nor can an open without it
    const s = await codexDriver({ ...e, slot }).open(OPEN);
    expect(codexSessionsOpen('slotted')).toBe(1); // the session took the slot over: not counted twice
    await expect(codexDriver({ ...e, slot }).open(OPEN)).rejects.toThrow(/its cap \(1\)/); // a slot opens one session
    await s.close();
    expect(slot.held).toBe(false);
    expect(codexSessionsOpen('slotted')).toBe(0);
    slot.release(); // the holder's own release after the session's: a no-op
    expect(codexSessionsOpen('slotted')).toBe(0);
    // a slot released before any session (a deferral after the pick) frees it; one failed open releases its slot
    const unused = take('slotted');
    unused.release();
    unused.release();
    expect(codexSessionsOpen('slotted')).toBe(0);
    const doomed = take('slotted');
    await expect(codexDriver(engine(fakeBin({ models: ['other-model'] }).bin, { account: 'slotted', maxSessions: 1, slot: doomed })).open(OPEN))
      .rejects.toThrow(/model\/list/);
    expect(doomed.held).toBe(false);
    expect(codexSessionsOpen('slotted')).toBe(0);
    // a slot of another account is ignored: the session takes its own
    const elsewhere = take('elsewhere');
    const t = await codexDriver({ ...e, slot: elsewhere }).open(OPEN);
    expect([codexSessionsOpen('slotted'), codexSessionsOpen('elsewhere')]).toEqual([1, 1]);
    await t.close();
    elsewhere.release();
    expect([codexSessionsOpen('slotted'), codexSessionsOpen('elsewhere')]).toEqual([0, 0]);
  });
});

// ─────────────────────────────── `sbrain codex login|status` ───────────────────────────────

/** A stand-in `codex` for the CLI: records argv and CODEX_HOME; with `<bin>.wait` it waits for `<bin>.go`; with
 * `<bin>.int` it dies of SIGINT; it exits with the code in `<bin>.exit`, else in `<home>/.exit` (default 0). */
function cliBin(): { bin: string; calls: () => Array<{ args: string[]; home: string; claude: string }> } {
  const bin = join(scratch, `codex-cli-${++nBin}`);
  const log = `${bin}.log`;
  writeFileSync(bin, ['#!/bin/sh', `printf '%s|%s|%s\\n' "$*" "$CODEX_HOME" "\${CLAUDE_CODE_OAUTH_TOKEN:-none}" >> '${log}'`,
    `if [ -f '${bin}.wait' ]; then while [ ! -f '${bin}.go' ]; do sleep 0.05; done; fi`,
    `if [ -f '${bin}.int' ]; then kill -INT $$; fi`,
    `if [ -f '${bin}.exit' ]; then exit "$(cat '${bin}.exit')"; fi`,
    'if [ -f "$CODEX_HOME/.exit" ]; then exit "$(cat "$CODEX_HOME/.exit")"; fi', 'exit 0', ''].join('\n'));
  chmodSync(bin, 0o755);
  return { bin, calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => {
    const [args = '', home = '', claude = ''] = l.split('|');
    return { args: args.split(' '), home, claude };
  }) : []) };
}

describe('sbrain codex login | status (cli/codex.ts, plan C9)', () => {
  it('login makes the home 0700 (tightening an existing one) and runs `codex login --device-auth` with CODEX_HOME, nothing else inherited', async () => {
    const dataDir = mkdtempSync(join(scratch, 'data-'));
    const c = cliBin();
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(`ERR ${l}`) };
    const deps = { dataDir, codexBin: c.bin, parentEnv: { PATH: process.env['PATH'] ?? '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x' } };
    expect(await runCodexCli(['login', 'main'], deps, io)).toBe(0);
    const home = join(dataDir, 'codex', 'main');
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(c.calls()).toEqual([{ args: ['login', '--device-auth'], home, claude: 'none' }]);
    chmodSync(home, 0o755);
    writeFileSync(join(home, '.exit'), '3');
    expect(await runCodexCli(['login', 'main'], deps, io)).toBe(3);
    expect(statSync(home).mode & 0o777).toBe(0o700); // a re-login that fails keeps the home it found
    expect(out.at(-1)).toBe('ERR codex login exited 3: the account is not signed in');
    expect(await runCodexCli(['login', 'me@example.com'], deps, io)).toBe(64);
    expect(await runCodexCli(['login'], deps, io)).toBe(64);
    expect(existsSync(join(dataDir, 'codex', 'me@example.com'))).toBe(false);
    expect(await runCodexCli(['login', 'x'], { ...deps, codexBin: join(scratch, 'no-such-codex') }, io)).toBe(1);
    expect(out.at(-1)).toMatch(/codex not found/);
    expect(existsSync(join(dataDir, 'codex', 'x'))).toBe(false);
    expect(codexAccounts(dataDir).map((a) => a.account)).toEqual(['main']);
  });

  it('a login that fails removes the home it made (serve would take it for an account); Ctrl-C reaches codex, not sbrain', async () => {
    const dataDir = mkdtempSync(join(scratch, 'data-'));
    const c = cliBin();
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(`ERR ${l}`) };
    const deps = { dataDir, codexBin: c.bin, parentEnv: { PATH: process.env['PATH'] ?? '/bin' } };
    const home = join(dataDir, 'codex', 'work');
    // the device code expired: exit 1
    writeFileSync(`${c.bin}.exit`, '1');
    expect(await runCodexCli(['login', 'work'], deps, io)).toBe(1);
    expect(existsSync(home)).toBe(false);
    expect(out.at(-1)).toBe(`ERR codex login exited 1: the account is not signed in (${home} removed)`);
    expect(codexAccounts(dataDir)).toEqual([]);
    rmSync(`${c.bin}.exit`);
    // Ctrl-C: codex dies of SIGINT
    writeFileSync(`${c.bin}.int`, '');
    expect(await runCodexCli(['login', 'work'], deps, io)).toBe(128);
    expect(existsSync(home)).toBe(false);
    rmSync(`${c.bin}.int`);
    // while codex runs, SIGINT and SIGHUP are kept from ending sbrain and a SIGTERM is passed on to codex; then released
    const before = (['SIGINT', 'SIGHUP', 'SIGTERM'] as const).map((sig) => process.listenerCount(sig));
    const waitFor = async (n: number): Promise<void> => {
      const end = Date.now() + 10_000;
      while (c.calls().length < n && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    };
    writeFileSync(`${c.bin}.wait`, '');
    const terminated = runCodexCli(['login', 'work'], deps, io);
    await waitFor(3);
    expect((['SIGINT', 'SIGHUP', 'SIGTERM'] as const).map((sig) => process.listenerCount(sig))).toEqual(before.map((n) => n + 1));
    const passOn = process.listeners('SIGTERM').at(-1) as () => void;
    passOn(); // what a SIGTERM to sbrain runs (not sent for real: the test runner has its own handlers)
    expect(await terminated).toBe(128);
    expect(existsSync(home)).toBe(false);
    expect((['SIGINT', 'SIGHUP', 'SIGTERM'] as const).map((sig) => process.listenerCount(sig))).toEqual(before);
    // a login that succeeds keeps it
    const signedIn = runCodexCli(['login', 'work'], deps, io);
    await waitFor(4);
    writeFileSync(`${c.bin}.go`, '');
    expect(await signedIn).toBe(0);
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(codexAccounts(dataDir).map((a) => a.account)).toEqual(['work']);
  });

  it('status: each account signed in or not (codex login status), its mode and its windows; exit 1 when one is signed out', async () => {
    const dataDir = mkdtempSync(join(scratch, 'data-'));
    const c = cliBin();
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(`ERR ${l}`) };
    expect(await runCodexCli(['status'], { dataDir, codexBin: c.bin }, io)).toBe(0);
    expect(out).toEqual([`no codex account (none under ${dataDir}/codex); add one with: sbrain codex login <account>`]);
    for (const a of ['main', 'work']) mkdirSync(join(dataDir, 'codex', a), { recursive: true, mode: 0o700 });
    chmodSync(join(dataDir, 'codex', 'work'), 0o755);
    writeFileSync(join(dataDir, 'codex', 'work', '.exit'), '1');
    const now = new Date();
    const reset = new Date(now.getTime() + 2 * 3600_000);
    out.length = 0;
    const code = await runCodexCli(['status'], { dataDir, codexBin: c.bin, now: () => now, windows: async () => [
      { account: 'main', window_name: '5h', status: 'allowed', utilization: 0.12, resets_at: reset, observed_at: new Date(now.getTime() - 3 * 60_000) },
      { account: 'main', window_name: '7d', status: 'rejected', utilization: 1, resets_at: null, observed_at: now }] }, io);
    expect(code).toBe(1);
    expect(out).toEqual([
      `codex/main  signed in  ${join(dataDir, 'codex', 'main')}  mode 0700`,
      `  5h       12%  allowed  resets ${reset.toISOString().slice(0, 16).replace('T', ' ')} UTC  (observed 3 min ago)`,
      '  7d      100%  rejected  (observed 0 min ago)',
      `codex/work  not signed in  ${join(dataDir, 'codex', 'work')}  mode 0755 (expected 0700)`,
      '  windows: none observed yet']);
    expect(c.calls().map((x) => x.args)).toEqual([['login', 'status'], ['login', 'status']]);
  });
});

// ─────────────────────────────── the poller and the ledger (live database) ───────────────────────────────

describe.skipIf(!TEST_DB_URL)('codex poller and ledger rows (live database; plan C5, C7, C8)', () => {
  let db: FreshDb;
  let dir: string;
  let sentinel: string;
  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('pl:runtime', 'project_lead', 'agent', '{}', ${'0'.repeat(64)})`;
  });
  afterAll(async () => db.drop());
  beforeEach(async () => {
    dir = mkdtempSync(join(scratch, 'poll-'));
    sentinel = join(dir, 'halt', 'HALT');
    await db.sql`DELETE FROM plan_windows`;
  });

  const account = (name: string): CodexLaneConfig => {
    const home = join(dir, 'codex', name);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    return { lane: 'codex', account: name, home };
  };
  const rows = async (): Promise<Array<{ account: string; window_name: string; provider: string; status: string | null; utilization: number | null;
    representative: boolean; resets_at: Date | null }>> => db.sql`
    SELECT account, window_name, provider, status, utilization, representative, resets_at FROM plan_windows WHERE lane = 'codex'
    ORDER BY account, window_name`;
  const R5 = nowS() + 3 * 3600;
  const R7 = nowS() + 4 * DAY_S;

  it('polls each account through a short-lived app-server under its CODEX_HOME and writes its windows; the next poll replaces them as a set', async () => {
    const main = account('main');
    const work = account('work');
    const fm = fakeBin({ rateLimits: read({ primary: win(12, 300, R5), secondary: win(40, 10_080, R7) }) });
    const p = startCodexPoller({ sql: db.sql, accounts: [main], codexBin: fm.bin, haltSentinel: sentinel, everyMs: null, log: QUIET,
      parentEnv: { PATH: process.env['PATH'] ?? '/bin', HOME: dir, OPENAI_API_KEY: 'sk-poison', CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-poison' } });
    await p.pollNow();
    await p.stop();
    expect(await rows()).toEqual([
      { account: 'main', window_name: '5h', provider: 'openai', status: 'allowed', utilization: 0.12, representative: false, resets_at: new Date(R5 * 1000) },
      { account: 'main', window_name: '7d', provider: 'openai', status: 'allowed', utilization: 0.4, representative: true, resets_at: new Date(R7 * 1000) }]);
    const lines = readFileSync(fm.argv, 'utf8').trim().split('\n');
    expect(lines).toEqual([main.home, 'app-server']); // cwd, then argv
    const env = readFileSync(fm.env, 'utf8');
    expect(env).toContain(`CODEX_HOME=${main.home}\n`);
    expect(env).not.toMatch(/OPENAI_API_KEY|CLAUDE_|SBRAIN_SESSION_TOKEN/);
    const frames = readFileSync(fm.frames, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method?: string; params?: unknown });
    expect(frames.map((f) => f.method)).toEqual(['initialize', 'initialized', 'account/rateLimits/read']);
    expect(frames[2]?.params).toEqual({ excludeResetCreditDetails: true });

    // the next observation: ordinary usage refused, only a 7d window reported → 5h goes, 7d rejected
    const fw = fakeBin({ rateLimits: read({ primary: win(55, 10_080, R7) }, { ordinaryUsageAllowed: false }) });
    const q = startCodexPoller({ sql: db.sql, accounts: [main, work], codexBin: fw.bin, haltSentinel: sentinel, everyMs: null, log: QUIET });
    await q.pollNow();
    await q.stop();
    expect((await rows()).map((r) => [r.account, r.window_name, r.status, r.utilization])).toEqual([
      ['main', '7d', 'rejected', 0.55], ['work', '7d', 'rejected', 0.55]]);
  });

  /** A stand-in `codex` that runs the fake bin named for the account (the basename of its CODEX_HOME), else `other`. */
  const perAccountBin = (byAccount: Record<string, string>, other: string): string => {
    const bin = join(dir, `codex-per-account-${++nBin}`);
    writeFileSync(bin, ['#!/bin/sh', 'case "$(basename "$CODEX_HOME")" in',
      ...Object.entries(byAccount).map(([a, b]) => `  ${a}) exec '${b}' "$@" ;;`), `  *) exec '${other}' "$@" ;;`, 'esac', ''].join('\n'));
    chmodSync(bin, 0o755);
    return bin;
  };

  it('a signed-out account, or one whose app-server dies, is logged and writes nothing; the others still poll', async () => {
    const accounts = [account('main'), account('work'), account('spare')];
    await codexMeter(db.sql).observe('main', [{ window: '5h', status: 'allowed', utilization: 0.3, resetsAt: new Date(R5 * 1000), representative: true }]);
    const log = recorder();
    const healthy = fakeBin({ rateLimits: read({ primary: win(64, 300, R5) }) });
    const bin = perAccountBin({ main: fakeBin({ signedOut: true }).bin, work: fakeBin({ exitOn: { method: 'account/rateLimits/read', code: 3 } }).bin },
      healthy.bin);
    // one poller, the failing accounts first: each failure is its own, the pass goes on to the next account
    const p = startCodexPoller({ sql: db.sql, accounts, codexBin: bin, haltSentinel: sentinel, everyMs: null, log });
    await p.pollNow();
    await p.stop();
    expect(log.events.filter(([m]) => m === 'codex_poll_failed').map(([, f]) => f)).toEqual([
      { account: 'main', error: expect.stringMatching(/authentication required to read rate limits/) },
      { account: 'work', error: expect.stringMatching(/exited \(code 3\)/) }]);
    expect((await rows()).map((r) => [r.account, r.window_name, r.utilization])).toEqual([
      ['main', '5h', 0.3], // kept until its reset
      ['spare', '5h', 0.64]]);
    expect(readFileSync(healthy.env, 'utf8')).toContain(`CODEX_HOME=${accounts[2]?.home}\n`);
  });

  it('an observation older than the account\'s rows writes nothing: no value overwritten, no window deleted or brought back', async () => {
    const meter = codexMeter(db.sql);
    const t2 = new Date();
    const t1 = new Date(t2.getTime() - 60_000);
    const w = (window: string, utilization: number, representative = false) =>
      ({ window, status: 'allowed' as const, utilization, resetsAt: new Date(R5 * 1000), representative });
    await meter.observe('main', [w('5h', 0.8, true), w('7d', 0.4)], t2);
    const kept = [['main', '5h', 0.8, true], ['main', '7d', 0.4, false]];
    const now = async (): Promise<unknown[]> => (await rows()).map((r) => [r.account, r.window_name, r.utilization, r.representative]);
    await meter.observe('main', [w('5h', 0.1, true)], t1); // would lower 5h and delete 7d
    expect(await now()).toEqual(kept);
    await meter.observe('main', [w('5h', 0.2), w('7d', 0.3), w('overall', 0.9, true)], t1); // would bring back a window
    expect(await now()).toEqual(kept);
    // a newer one still replaces the set
    await meter.observe('main', [w('7d', 0.5, true)], new Date(t2.getTime() + 1_000));
    expect(await now()).toEqual([['main', '7d', 0.5, true]]);
  });

  it('never spawns while the halt sentinel exists, and spawns nothing without an account', async () => {
    const a = account('main');
    const f = fakeBin({ rateLimits: read({ primary: win(12, 300, R5) }) });
    mkdirSync(join(dir, 'halt'), { recursive: true });
    writeFileSync(sentinel, 'halt');
    const log = recorder();
    const p = startCodexPoller({ sql: db.sql, accounts: [a], codexBin: f.bin, haltSentinel: sentinel, everyMs: null, log });
    await p.pollNow();
    expect(existsSync(f.argv)).toBe(false);
    expect(log.events.map(([m]) => m)).toContain('codex_poll_skipped_halted');
    rmSync(sentinel);
    await p.pollNow();
    await p.stop();
    expect(existsSync(f.argv)).toBe(true);
    expect((await rows()).map((r) => r.window_name)).toEqual(['5h']);
    // no account: no timer, no process, pollNow is a no-op
    const none = startCodexPoller({ sql: db.sql, accounts: [], codexBin: join(scratch, 'no-such-codex'), haltSentinel: sentinel, log: QUIET });
    await none.pollNow();
    await none.stop();
  });

  it('a poll that skipped an account for the halt runs again as soon as the sentinel is gone, not at the next interval (D-307)', async () => {
    const a = account('main');
    const f = fakeBin({ rateLimits: read({ primary: win(12, 300, R5) }) });
    mkdirSync(join(dir, 'halt'), { recursive: true });
    writeFileSync(sentinel, 'halt');
    const log = recorder();
    const p = startCodexPoller({ sql: db.sql, accounts: [a], codexBin: f.bin, haltSentinel: sentinel, everyMs: 3_600_000, resumeCheckMs: 50, log });
    try {
      await new Promise((r) => setTimeout(r, 300)); // the first poll at start skipped the account; the resume check sees the sentinel
      expect(existsSync(f.argv)).toBe(false);
      expect(log.events.map(([m]) => m)).toContain('codex_poll_skipped_halted');
      rmSync(sentinel); // resume
      const deadline = Date.now() + 10_000;
      while ((await rows()).length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      expect((await rows()).map((r) => r.window_name)).toEqual(['5h']);
      expect(log.events.map(([m]) => m)).toContain('codex_poll_after_halt');
      // once caught up, the check polls nothing more until the next skip
      const spawned = readFileSync(f.frames, 'utf8').split('\n').filter((l) => l.includes('"initialize"')).length;
      await new Promise((r) => setTimeout(r, 300));
      expect(readFileSync(f.frames, 'utf8').split('\n').filter((l) => l.includes('"initialize"')).length).toBe(spawned);
    } finally {
      await p.stop();
    }
  });

  it('halt kills a poll\'s app-server within a second; stop() kills one in flight', async () => {
    const a = account('main');
    const pidFile = join(dir, 'pid');
    const f = fakeBin({ ignore: ['account/rateLimits/read'], pidFile, wedged: true });
    const log = recorder();
    const p = startCodexPoller({ sql: db.sql, accounts: [a], codexBin: f.bin, haltSentinel: sentinel, everyMs: null, log, requestMs: 20_000 });
    const polled = p.pollNow();
    const end = Date.now() + 10_000;
    while (!existsSync(pidFile) && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 300)); // the read is pending
    const pid = Number(readFileSync(pidFile, 'utf8'));
    const t0 = Date.now();
    expect(killAll()).toBeGreaterThanOrEqual(1);
    while (alive(pid) && Date.now() - t0 < 1_000) await new Promise((r) => setTimeout(r, 10));
    expect(alive(pid)).toBe(false);
    await polled;
    expect(log.events.find(([m]) => m === 'codex_poll_failed')).toBeDefined();

    rmSync(pidFile);
    const q = startCodexPoller({ sql: db.sql, accounts: [a], codexBin: f.bin, haltSentinel: sentinel, everyMs: null, log: QUIET, requestMs: 20_000 });
    void q.pollNow();
    while (!existsSync(pidFile) && Date.now() < end + 10_000) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 300));
    const pid2 = Number(readFileSync(pidFile, 'utf8'));
    const t1 = Date.now();
    await q.stop();
    expect(Date.now() - t1).toBeLessThan(1_500);
    expect(alive(pid2)).toBe(false);
    expect(await rows()).toEqual([]);
  });

  it('a rolling update from a session is merged into the last read and written; one for an unknown account is ignored', async () => {
    const a = account('main');
    const f = fakeBin({ rateLimits: read({ primary: win(12, 300, R5), secondary: win(40, 10_080, R7) }) });
    const p = startCodexPoller({ sql: db.sql, accounts: [a], codexBin: f.bin, haltSentinel: sentinel, everyMs: null, log: QUIET });
    await p.pollNow();
    p.onRateLimits('main', snapshot({ limitId: null, primary: win(80, 300, R5), planType: null }));
    p.onRateLimits('stranger', snapshot({ primary: win(99, 300, R5) }));
    await p.stop();
    expect((await rows()).map((r) => [r.account, r.window_name, r.utilization, r.representative])).toEqual([
      ['main', '5h', 0.8, true], ['main', '7d', 0.4, false]]);
  });

  it('through a codex session: its rate-limit updates reach plan_windows and each turn writes one ledger row on its session', async () => {
    const a = account('main');
    const s = await openSession(db.sql, { registry: m0Registry(), timeZone: 'UTC' },
      { agentId: 'pl:runtime', domain: 'personal', originChannel: 'telegram', ttlSeconds: 600, budgetTokens: 50_000, priority: 'event' });
    const f = fakeBin({ usage: { input: 900, cachedInput: 300, output: 60 }, rateLimits: read({ primary: win(5, 300, R5) }),
      rateLimitsUpdate: snapshot({ limitId: 'codex', secondary: win(33, 10_080, R7), planType: null }) });
    const p = startCodexPoller({ sql: db.sql, accounts: [a], codexBin: f.bin, haltSentinel: sentinel, everyMs: null, log: QUIET });
    await p.pollNow();
    const d = codexDriver(engine(f.bin, { account: 'main', home: a.home, onRateLimits: (acc, r) => p.onRateLimits(acc, r), onTurnUsage: (u) => p.onTurnUsage(u) }));
    const sess = await d.open({ ...OPEN, sessionToken: s.token });
    try {
      expect((await sess.turn('one', { timeoutMs: 5_000 })).ok).toBe(true);
      expect((await sess.turn('two', { timeoutMs: 5_000 })).ok).toBe(true);
    } finally {
      await sess.close();
    }
    await p.stop();
    const ledger = await db.sql<{ session_id: string | null; provider: string; model: string; kind: string; tokens: string; incomplete: boolean;
      lane: string; account: string; usd_micros: string | null; usage: Record<string, unknown> }[]>`
      SELECT session_id, provider, model, kind, tokens::text, incomplete, lane, account, usd_micros::text, usage FROM ledger WHERE lane = 'codex' ORDER BY at, id`;
    expect(ledger).toHaveLength(2);
    for (const r of ledger) {
      expect(r).toMatchObject({ session_id: s.id, provider: 'openai', model: 'gpt-6.2-sol', kind: 'settle', tokens: '960', incomplete: false, lane: 'codex',
        account: 'main', usd_micros: null });
      expect(r.usage).toMatchObject({ input_tokens: 900, cached_input_tokens: 300, output_tokens: 60, total_tokens: 960 });
    }
    expect(new Set(ledger.map((r) => r.usage['turn_id'])).size).toBe(2);
    // the proxy's session spend now counts them (the session budget is one sum over the ledger)
    const [spent] = await db.sql<{ t: string }[]>`SELECT sum(tokens)::text AS t FROM ledger WHERE session_id = ${s.id}`;
    expect(spent?.t).toBe('1920');
    expect((await rows()).map((r) => [r.window_name, r.utilization])).toEqual([['5h', 0.05], ['7d', 0.33]]);
    // a turn whose session is gone still writes its row, with no session
    await codexMeter(db.sql).recordTurn({ account: 'main', sessionToken: 'Z'.repeat(43), threadId: null, turnId: null, model: 'gpt-6.2-sol',
      inputTokens: 1, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 1, totalTokens: 2, completed: false });
    const [orphan] = await db.sql<{ session_id: string | null; incomplete: boolean }[]>`
      SELECT session_id, incomplete FROM ledger WHERE lane = 'codex' AND tokens = 2`;
    expect(orphan).toEqual({ session_id: null, incomplete: true });
  });

  it('serve starts the poller for the configured accounts, polls again every interval and stops it with itself; without an account nothing is spawned', async () => {
    // and hands its step-engine builder the codex step engine only with an account (D-312, plan W3)
    const built: string[][] = [];
    const stepEngine = (extra: { openai?: { name: string } }) => {
      built.push(Object.entries(extra).map(([k, e]) => `${k}:${e.name}`));
      return { name: 'none', run: () => Promise.reject(new Error('no model in this test')) };
    };
    const { startServe } = await import('../src/serve.js');
    const a = account('main');
    const f = fakeBin({ rateLimits: read({ primary: win(21, 300, R5) }) });
    const base = { sql: db.sql, env: 'dev' as const, log: QUIET, haltSentinel: sentinel, dataDir: dir, mirrorsDir: join(dir, 'mirrors'),
      knowledgeDir: join(dir, 'knowledge'), stepEngine,
      leadEngine: { kind: 'fixture', reply: null } as never, proxy: { host: '127.0.0.1', port: 0 }, mcp: { host: '127.0.0.1', port: 0 } };
    // each poll's app-server sends one `initialize`
    const polls = (): number => (existsSync(f.frames) ? readFileSync(f.frames, 'utf8').split('\n').filter((l) => l.includes('"initialize"')).length : 0);
    const served = await startServe({ ...base, codex: { accounts: [a], bin: f.bin, pollMs: 100 } });
    let stopped = false;
    try {
      const end = Date.now() + 15_000;
      while ((await rows()).length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 30));
      expect((await rows()).map((r) => [r.account, r.window_name, r.utilization])).toEqual([['main', '5h', 0.21]]);
      while (polls() < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 30));
      expect(polls()).toBeGreaterThanOrEqual(2); // the timer polls again
      await served.stop();
      stopped = true;
      const atStop = polls();
      await new Promise((r) => setTimeout(r, 600)); // several intervals
      expect(polls()).toBe(atStop); // stopped with serve: no app-server spawned after stop
    } finally {
      if (!stopped) await served.stop();
    }
    const none = fakeBin({});
    const s2 = await startServe({ ...base, codex: { accounts: [], bin: none.bin } });
    await new Promise((r) => setTimeout(r, 200));
    await s2.stop();
    expect(existsSync(none.argv)).toBe(false);
    expect(built).toEqual([['openai:codex'], []]);
  }, 30_000);
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('the codex pin (deploy/codex, plan C10)', () => {
  const root = fileURLToPath(new URL('../../deploy/', import.meta.url));
  it('pins @openai/codex 0.173.0 with integrity in a committed lockfile, matching the vendored protocol\'s VERSION; deploy.sh installs it', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'codex', 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
    expect(pkg.dependencies).toEqual({ '@openai/codex': '0.173.0' });
    const lock = JSON.parse(readFileSync(join(root, 'codex', 'package-lock.json'), 'utf8')) as { packages: Record<string, { version?: string; integrity?: string }> };
    const entries = Object.entries(lock.packages).filter(([k]) => k.startsWith('node_modules/'));
    expect(lock.packages['node_modules/@openai/codex']?.version).toBe('0.173.0');
    for (const [k, v] of entries) {
      expect(v.integrity, k).toMatch(/^sha512-/);
      expect(v.version, k).toMatch(/^0\.173\.0(-|$)/);
    }
    expect(entries.map(([k]) => k)).toEqual(expect.arrayContaining(['node_modules/@openai/codex-linux-x64', 'node_modules/@openai/codex-linux-arm64']));
    const vendored = readFileSync(fileURLToPath(new URL('../src/harness/codex/protocol/VERSION', import.meta.url)), 'utf8');
    expect(vendored).toContain('0.173.0');
    const deploy = readFileSync(join(root, 'deploy.sh'), 'utf8');
    expect(deploy).toContain('deploy/codex/package-lock.json');
    expect(deploy).toContain('/opt/sbrain/codex/bin/codex --version');
    expect(readFileSync(join(root, 'systemd', 'sbrain.service'), 'utf8')).toContain('/opt/sbrain/codex/bin');
  });
});
