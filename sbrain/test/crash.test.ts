// S-crash (ROADMAP.md §15.6; issue #17; ARCHITECTURE.md §13.2 "Crash points"): `kill -9` of orch, runner and gate
// between steps, plus re-enqueue of completed job keys → exactly-once end state; no duplicate card; no duplicate send.
//
// For every crash point (src/core/crash.ts CRASH_POINTS, plus nth variants and S-stale follow-ups) on a fresh database:
//   1. start `sbrain serve` as a real child process (test/support/crash-child.ts: startServe with the `main-flow`
//      scenario's cassettes and its fixture Lead reply, test/support/crash-flow.ts) with SBRAIN_CRASH_AT=<point>,
//      talking to a mock Telegram Bot API over HTTP;
//   2. Alex says the main-flow message (and the same delivery again: the duplicate is dropped); the harness plays the
//      owner: it taps Approve on every live card that reaches the mock (an orphan copy is tapped first and must be
//      refused, the Telegram resend rule);
//   3. the child must SIGKILL itself at the point (a point the flow never reaches fails the test);
//   4. restart it without the variable (boot recovery takes over) and drive the flow to its end;
//   5. re-enqueue every completed job (same task, payload and key) and let them run;
//   6. assert the exactly-once end state: one case `done`, one live card per proposal and one proposal (two only after
//      a follow-up, or when a crash stopped the bundle before any effect: the CoS re-proposes, the owner approves
//      again), one approval per approved proposal used once per action, one `sim_outbox` row and one commitment equal
//      to the approved bundle, no failed or pending job, no open session, at most one `ok` run per activation, the
//      Lead's reply used, and a valid audit chain.
//
// A child process and two boots per point (about 15 s for the file on 4 cores, five runs in parallel):
// `SBRAIN_SKIP_CRASH=1 pnpm test` skips it, `pnpm test:crash` runs it alone.

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect as globalExpect, it } from 'vitest';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import type { TgUpdate } from '../src/cockpit/telegram.js';
import { simSay } from '../src/conn/sim.js';
import { CRASH_POINTS, parseCrashAt } from '../src/core/crash.js';
import type { Sql } from '../src/core/db.js';
import { buildSyntheticRepo, mirrorDir, removeCheckouts } from '../src/harness/repo.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { FOLLOW_UP, OWNER, T, TEXT } from './support/crash-flow.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { TelegramBotMock, type MockCall } from './support/telegram-bot-mock.js';

type Expect = typeof globalExpect;

const SBRAIN_DIR = fileURLToPath(new URL('..', import.meta.url));
const CHILD = fileURLToPath(new URL('./support/crash-child.ts', import.meta.url));
const SKIP = !TEST_DB_URL || process.env['SBRAIN_SKIP_CRASH'] === '1';

interface Scenario {
  /** `<point>[:<nth>]`, or null for a run without a crash. */
  crashAt: string | null;
  /** A crash that stopped the bundle before any effect: the case goes back to the CoS for a second card. */
  proposals?: number;
  /** The card's message id was lost after the send: the card is sent again and the first copy is an orphan. */
  orphanCopy?: boolean;
  /** Re-enqueue every completed job while the card waits for the owner too (not only at the end). */
  reenqueueAtCard?: boolean;
  /**
   * S-stale: Alex writes again in the thread while the first card waits (the owner never taps it). The newer message
   * invalidates it and the CoS rechecks: two proposals, the first `invalidated`, only the second approved and sent.
   */
  followUp?: boolean;
}

const SCENARIOS: Scenario[] = [
  ...CRASH_POINTS.map((p): Scenario => ({
    crashAt: p,
    ...(p === 'gate.outbox.after_claim' ? { proposals: 2 } : {}),
    ...(p === 'cockpit.deliver.after_send' ? { orphanCopy: true } : {}),
    ...(p === 'orch.recheck.after_transition' ? { followUp: true, proposals: 2 } : {}),
  })),
  // nth variants: the jobs of other stages, the commitment (the bundle's 2nd action, transactional), later outcomes
  { crashAt: 'orch.job.after_claim:6' },
  { crashAt: 'orch.job.before_complete:4' },
  { crashAt: 'orch.job.before_complete:9' },
  { crashAt: 'gate.outbox.after_use_insert:2' },
  { crashAt: 'gate.outbox.after_claim:2' },
  { crashAt: 'gate.outbox.after_execute:2' },
  { crashAt: 'orch.outcome.after_transition:3' },
  { crashAt: null, reenqueueAtCard: true },
  // S-stale under crash: the follow-up's normalize (event, invalidation, stage and route job in one transaction)
  { crashAt: 'orch.normalize.after_stage_write:2', followUp: true, proposals: 2 },
  { crashAt: null, followUp: true, proposals: 2 },
];

// ─────────────────────────────── the child ───────────────────────────────

interface Child {
  proc: ChildProcess;
  ready: Promise<void>;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stderr: () => string;
}

function spawnChild(dataDir: string, dbUrl: string, tgUrl: string, crashAt: string | null, extraEnv: NodeJS.ProcessEnv = {}): Child {
  const proc = spawn(process.execPath, ['--import', 'tsx', CHILD], {
    cwd: SBRAIN_DIR,
    env: { ...process.env, SBRAIN_ENV: 'dev', SBRAIN_CRASH_AT: crashAt ?? '', CRASH_CHILD_DB_URL: dbUrl,
      CRASH_CHILD_DATA_DIR: dataDir, CRASH_CHILD_TG_URL: tgUrl, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = '';
  let out = '';
  proc.stderr?.on('data', (b: Buffer) => { err += b.toString('utf8'); });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    proc.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const ready = new Promise<void>((resolve, reject) => {
    proc.stdout?.on('data', (b: Buffer) => {
      out += b.toString('utf8');
      if (out.includes('ready\n')) resolve();
    });
    void exited.then((e) => reject(new Error(`child exited before ready (${e.code ?? e.signal}):\n${err.slice(-3000)}`)));
  });
  ready.catch(() => undefined);
  return { proc, ready, exited, stderr: () => err };
}

// ─────────────────────────────── the owner ───────────────────────────────

class Owner {
  readonly tapped = new Set<string>();
  orphansTapped = 0;
  #update = 1;
  private readonly sql: Sql;
  private readonly tg: TelegramBotMock;
  constructor(sql: Sql, tg: TelegramBotMock) {
    this.sql = sql;
    this.tg = tg;
  }

  /** Taps Approve on every live card not yet tapped; an orphan copy of it is tapped first. Returns how many. */
  async tapCards(): Promise<number> {
    const rows = await this.sql<{ proposal_id: string; msg: string }[]>`
      SELECT n.proposal_id, n.telegram_msg_id AS msg FROM notifications n JOIN proposals p ON p.id = n.proposal_id
      WHERE p.status = 'pending' AND n.delivered_at IS NOT NULL ORDER BY n.created_at`;
    let n = 0;
    for (const r of rows) {
      if (this.tapped.has(r.proposal_id)) continue;
      const copies = cardCopies(this.tg, r.proposal_id);
      const live = copies.find((c) => messageId(c) === Number(r.msg));
      if (!live) continue;
      for (const o of copies.filter((c) => c !== live)) {
        this.tap(o);
        this.orphansTapped++;
      }
      this.tap(live);
      this.tapped.add(r.proposal_id);
      n++;
    }
    return n;
  }

  private tap(card: MockCall): void {
    const markup = card.params['reply_markup'] as { inline_keyboard: { text: string; callback_data: string }[][] };
    const approve = markup.inline_keyboard.flat().find((b) => b.text === 'Approve')?.callback_data ?? '';
    const u: TgUpdate = { update_id: this.#update++, callback_query: { id: `cq${this.#update}`, from: { id: OWNER, first_name: 'Owner' },
      chat_instance: 'ci', data: approve, message: { message_id: messageId(card), date: Math.floor(Date.now() / 1000),
        chat: { id: OWNER, type: 'private' } } } };
    this.tg.queue.push(u);
  }
}

/** Every sendMessage that carried this proposal's buttons. */
function cardCopies(tg: TelegramBotMock, proposalId: string): MockCall[] {
  const hex = proposalId.replaceAll('-', '');
  return tg.calls.filter((c) => c.method === 'sendMessage' && c.result !== undefined
    && JSON.stringify(c.params['reply_markup'] ?? {}).includes(hex));
}

const messageId = (c: MockCall): number => (c.result as { message_id: number }).message_id;

// ─────────────────────────────── state ───────────────────────────────

async function finished(sql: Sql): Promise<boolean> {
  const [r] = await sql<{ ok: boolean }[]>`
    SELECT (SELECT count(*) FROM cases WHERE state = 'done') = 1
       AND NOT EXISTS (SELECT 1 FROM jobs WHERE status IN ('queued', 'running'))
       AND NOT EXISTS (SELECT 1 FROM executions WHERE status IN ('queued', 'executing')) AS ok`;
  return r?.ok === true;
}

async function quiet(sql: Sql): Promise<boolean> {
  const [r] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM jobs WHERE status IN ('queued', 'running')`;
  return r?.n === 0;
}

/** Inserts a copy of every completed job (task, payload, key): their re-runs must change nothing. */
async function reenqueueDone(sql: Sql): Promise<number> {
  const rows = await sql`
    INSERT INTO jobs (task, payload, job_key)
    SELECT DISTINCT ON (coalesce(job_key, id::text)) task, payload, job_key FROM jobs WHERE status = 'done'
    ORDER BY coalesce(job_key, id::text), id
    ON CONFLICT (job_key) WHERE status IN ('queued', 'running') DO NOTHING
    RETURNING id`;
  return rows.length;
}

async function waitFor(what: string, fn: () => Promise<boolean>, ms: number, tick?: () => Promise<unknown>): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    await tick?.();
    if (await fn()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

// ─────────────────────────────── the end state ───────────────────────────────

async function assertExactlyOnce(expect: Expect, sql: Sql, tg: TelegramBotMock, threadKey: string, s: Scenario): Promise<void> {
  const proposalsWanted = s.proposals ?? 1;
  const count = async (q: Promise<{ n: number }[]>): Promise<number> => (await q)[0]?.n ?? -1;

  // Each message stored once (the duplicate delivery dropped), one case, done.
  const messages = s.followUp === true ? 2 : 1;
  expect(await count(sql`SELECT count(*)::int AS n FROM raw_inbound`)).toBe(messages);
  expect(await count(sql`SELECT count(*)::int AS n FROM events`)).toBe(messages);
  const cases = await sql<{ id: string; state: string; consult_status: string }[]>`SELECT id, state, consult_status FROM cases`;
  expect(cases).toEqual([expect.objectContaining({ state: 'done', consult_status: 'answered' })]);

  // Proposals and cards: one card per proposal (dedup_key); one live (approvable) Telegram message per card.
  const proposals = await sql<{ id: string; status: string }[]>`SELECT id, status FROM proposals ORDER BY created_at`;
  expect(proposals).toHaveLength(proposalsWanted);
  const notes = await sql<{ proposal_id: string; msg: string | null; delivered: boolean }[]>`
    SELECT proposal_id, telegram_msg_id AS msg, delivered_at IS NOT NULL AS delivered FROM notifications ORDER BY created_at`;
  expect(notes.map((n) => [n.proposal_id, n.delivered])).toEqual(proposals.map((p) => [p.id, true]));
  if (s.followUp === true) expect(proposals.map((p) => p.status)).toEqual(['invalidated', 'approved']);
  for (const [i, p] of proposals.entries()) {
    const copies = cardCopies(tg, p.id);
    expect(copies.length).toBe(s.orphanCopy === true && i === 0 ? 2 : 1);
    expect(copies.filter((c) => messageId(c) === Number(notes[i]?.msg))).toHaveLength(1);
  }
  if (s.orphanCopy === true) {
    // The orphan copy's tap was refused and its buttons taken away; only the live copy approved.
    expect(tg.sent('answerCallbackQuery').map((a) => a['text'])).toContain(
      'This copy of the card was replaced by a newer one below. Nothing changed.');
    expect(tg.sent('editMessageText').some((e) => String(e['text']).includes('Replaced by a newer copy of this card.'))).toBe(true);
  }

  // One approval per proposal, from the live card; each action's approval used at most once (approval_uses PK).
  const approvals = await sql<{ proposal_id: string; channel_ref: string; uses: number }[]>`
    SELECT a.proposal_id, a.channel_ref, (SELECT count(*)::int FROM approval_uses u WHERE u.approval_id = a.id) AS uses
    FROM approvals a ORDER BY a.decided_at`;
  expect(approvals.map((a) => a.proposal_id)).toEqual(proposals.filter((p) => p.status !== 'invalidated').map((p) => p.id));
  for (const a of approvals) expect(a.channel_ref).toBe(`${OWNER}:${notes.find((n) => n.proposal_id === a.proposal_id)?.msg}`);
  expect(approvals.at(-1)?.uses).toBe(2);

  // Every execution finished; exactly one send and one commitment, each once.
  const execs = await sql<{ type: string; status: string }[]>`
    SELECT a.type, e.status FROM executions e JOIN actions a ON a.id = e.action_id WHERE e.authorization_kind = 'approval'
    ORDER BY a.created_at, a.seq`;
  expect(execs.filter((e) => ['queued', 'executing', 'unknown'].includes(e.status))).toEqual([]);
  expect(execs.filter((e) => e.status === 'succeeded').map((e) => e.type).sort()).toEqual(['chat.send', 'commitment.record']);
  // What went out is exactly the approved card's bundle, once.
  const bundle = await sql<{ type: string; params: { text: string } }[]>`
    SELECT type, params FROM actions WHERE proposal_id = ${proposals.at(-1)?.id ?? null} ORDER BY seq`;
  expect(bundle.map((a) => a.type)).toEqual(['chat.send', 'commitment.record']);
  expect(await sql`SELECT channel, thread_key, text FROM sim_outbox`)
    .toEqual([{ channel: 'runtime', thread_key: threadKey, text: bundle[0]?.params.text }]);
  expect(await sql`SELECT side, text, thread_key FROM commitments`)
    .toEqual([{ side: 'me', text: bundle[1]?.params.text, thread_key: threadKey }]);

  // The Lead was consulted and its reply used, once.
  expect(await sql`SELECT status FROM agent_messages WHERE kind = 'consult.request' AND status <> 'cancelled'`)
    .toEqual([{ status: 'answered' }]);

  // Nothing failed, nothing left running or open.
  expect(await sql`SELECT task, last_error FROM jobs WHERE status <> 'done'`).toEqual([]);
  expect(await sql`SELECT agent_id FROM sessions WHERE closed_at IS NULL AND revoked_at IS NULL`).toEqual([]);
  expect(await sql`SELECT agent_id FROM runs WHERE status IN ('queued', 'running')`).toEqual([]);
  expect(await sql`SELECT agent_id, trigger_kind FROM runs WHERE status = 'ok'
                   GROUP BY agent_id, trigger_kind, trigger_ref HAVING count(*) > 1`).toEqual([]);
  const [audit] = await sql<{ v: string | null }[]>`SELECT audit_verify()::text AS v`;
  expect(audit?.v).toBeNull();
}

// ─────────────────────────────── the scenarios ───────────────────────────────

describe.skipIf(SKIP).concurrent('S-crash: kill -9 at every crash point → exactly-once end state', () => {
  it('every crash point name parses, and an unknown one is refused', () => {
    for (const p of CRASH_POINTS) globalExpect(parseCrashAt(`${p}:2`)).toEqual({ name: p, nth: 2 });
    globalExpect(() => parseCrashAt('orch.nowhere')).toThrow(/unknown crash point/);
    globalExpect(CRASH_POINTS.length).toBeGreaterThanOrEqual(20);
  });

  it('a second serve on the same database refuses to start (boot recovery needs the single-instance lock)', async ({ expect }) => {
    const db = await freshDb();
    const dataDir = mkdtempSync(join(tmpdir(), 'sbrain-crash-'));
    const tg = new TelegramBotMock(OWNER);
    await tg.start();
    const first = spawnChild(join(dataDir, 'a'), db.url, tg.baseUrl, null);
    let second: Child | null = null;
    try {
      await first.ready;
      second = spawnChild(join(dataDir, 'b'), db.url, tg.baseUrl, null, { CRASH_CHILD_LOCK_WAIT_MS: '300' });
      await expect(second.ready).rejects.toThrow(/another sbrain serve is running on this database/);
      expect((await second.exited).code).not.toBe(0);
      first.proc.kill('SIGTERM');
      expect(await first.exited).toEqual({ code: 0, signal: null });
    } finally {
      const all = second ? [first, second] : [first];
      for (const c of all) if (c.proc.exitCode === null && c.proc.signalCode === null) c.proc.kill('SIGKILL');
      await Promise.all(all.map((c) => c.exited));
      await tg.stop();
      await db.drop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 30_000);

  it.for(SCENARIOS.map((s) => [`${s.crashAt ?? 'no crash'}${s.followUp === true ? ' (S-stale follow-up)' : ''}${s.reenqueueAtCard === true ? ' (re-enqueue at the card)' : ''}`, s] as const))('%s', { timeout: 120_000 }, async ([, s], { expect }) => {
    const db: FreshDb = await freshDb();
    const dataDir = mkdtempSync(join(tmpdir(), 'sbrain-crash-'));
    const tg = new TelegramBotMock(OWNER);
    tg.pollDelayMs = 50;
    await tg.start();
    const children: Child[] = [];
    const start = async (crashAt: string | null): Promise<Child> => {
      const c = spawnChild(dataDir, db.url, tg.baseUrl, crashAt);
      children.push(c);
      await c.ready;
      return c;
    };
    try {
      await seedWorld(db.sql, await loadWorld(DEFAULT_WORLD_DIR));
      await buildSyntheticRepo(join(DEFAULT_WORLD_DIR, '..', 'repos', 'runtime-synth'), mirrorDir(join(dataDir, 'mirrors'), 'test-org/runtime-synth'));
      // The clock runs one second ahead of the scenario's start, as in the replay harness, so the cassettes key the same.
      const offset = T.getTime() + 1000 - Date.now();
      await db.sql`INSERT INTO sim_clock (id, offset_ms) VALUES (true, ${offset})
                   ON CONFLICT (id) DO UPDATE SET offset_ms = EXCLUDED.offset_ms`;
      const owner = new Owner(db.sql, tg);
      let reenqueued = s.reenqueueAtCard !== true;
      let followedUp = s.followUp !== true;
      let firstEvent = '';
      const play = async (): Promise<void> => {
        // A card waits for its decision window (INTERFACE.md §11.3): fast-forward the child's clock to it, as the main
        // flow's step 9 does (orch reads the offset every outbox tick).
        await db.sql`
          UPDATE sim_clock SET offset_ms = 1000 + (SELECT ceil(extract(epoch FROM min(deliver_at) - now()) * 1000)::bigint
            FROM notifications WHERE delivery = 'window' AND delivered_at IS NULL)
          WHERE id AND EXISTS (SELECT 1 FROM notifications WHERE delivery = 'window' AND delivered_at IS NULL
                               AND deliver_at > now() + offset_ms * interval '1 millisecond')`;
        if (!followedUp) {
          const [first] = await db.sql<{ proposal_id: string }[]>`SELECT proposal_id FROM notifications WHERE delivered_at IS NOT NULL`;
          if (!first) return;
          followedUp = true;
          owner.tapped.add(first.proposal_id); // the owner hasn't looked yet: this card dies unseen
          await simSay(db.sql, { as: 'alex', channel: 'runtime', thread: firstEvent, text: FOLLOW_UP, at: new Date(T.getTime() + 30_000) });
        }
        if (!reenqueued && (await db.sql`SELECT 1 FROM notifications WHERE delivered_at IS NOT NULL`).length > 0) {
          // A completed job re-enqueued while the card waits: nothing may move (no second card, no second step).
          reenqueued = true;
          expect(await reenqueueDone(db.sql)).toBeGreaterThan(5);
          await waitFor('the re-enqueued jobs', () => quiet(db.sql), 20_000);
          expect(await db.sql`SELECT 1 FROM proposals`).toHaveLength(1);
        }
        await owner.tapCards();
      };

      let child = await start(s.crashAt);
      const said = await simSay(db.sql, { as: 'alex', channel: 'runtime', text: TEXT, at: T, dup: true });
      firstEvent = said.id;
      expect(said.deliveries[1]).toBeNull(); // the duplicate delivery is dropped

      if (s.crashAt !== null) {
        const spec = parseCrashAt(s.crashAt);
        let died: { code: number | null; signal: NodeJS.Signals | null } | null = null;
        void child.exited.then((e) => { died = e; });
        await waitFor(`the crash at ${s.crashAt}`, async () => {
          if (died) return true;
          if (await finished(db.sql)) {
            // A point right after the last write (the case's `done`) commits before the kill lands: give the exit a moment.
            await Promise.race([child.exited, new Promise((r) => setTimeout(r, 3000))]);
            if (!died) throw new Error(`the flow finished without reaching ${s.crashAt}`);
          }
          return false;
        }, 30_000, play);
        expect(died).toEqual({ code: null, signal: 'SIGKILL' });
        expect(child.stderr()).toContain(`sbrain: crash point ${spec?.name}:${spec?.nth}`);
        child = await start(null);
      }

      await waitFor('the exactly-once end state', () => finished(db.sql), 30_000, play);
      await assertExactlyOnce(expect, db.sql, tg, said.threadKey, s);

      // Re-enqueue of completed job keys: every done job again, with the same task, payload and key.
      expect(await reenqueueDone(db.sql)).toBeGreaterThan(5);
      await waitFor('the re-enqueued jobs', () => quiet(db.sql), 30_000);
      await assertExactlyOnce(expect, db.sql, tg, said.threadKey, s);

      child.proc.kill('SIGTERM');
      expect(await child.exited).toEqual({ code: 0, signal: null });
      // No Lead checkout left behind (a dead process's is removed at the next boot).
      const checkouts = join(dataDir, 'checkouts');
      expect(existsSync(checkouts) ? readdirSync(checkouts) : []).toEqual([]);
    } catch (err) {
      const logs = children.map((c, i) => `--- child ${i} stderr ---\n${c.stderr().slice(-4000)}`).join('\n');
      throw new Error(`${err instanceof Error ? err.message : String(err)}\n${logs}`, { cause: err });
    } finally {
      for (const c of children) if (c.proc.exitCode === null && c.proc.signalCode === null) c.proc.kill('SIGKILL');
      await Promise.all(children.map((c) => c.exited));
      await tg.stop();
      await db.drop();
      await removeCheckouts(join(dataDir, 'checkouts')); // read-only trees, if a run failed before its boot recovery
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
