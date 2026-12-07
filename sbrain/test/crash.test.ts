// S-crash (ROADMAP.md §15.6; issue #17; ARCHITECTURE.md §13.2 "Crash points"): `kill -9` of orch, runner and gate
// between steps, plus re-enqueue of completed job keys → exactly-once end state; no duplicate card; no duplicate send.
//
// For every crash point (src/core/crash.ts CRASH_POINTS, plus fixed nth variants, S-stale follow-ups and a seeded random
// draw of further nth variants, see "Randomized nth variants" below) on a fresh database:
//   1. start `sbrain serve` as a real child process (test/support/crash-child.ts: startServe with the `main-flow`
//      scenario's cassettes and its fixture Lead reply, test/support/crash-flow.ts) with SBRAIN_CRASH_AT=<point>,
//      talking to a mock Telegram Bot API over HTTP;
//   2. Alex says the main-flow message (and the same delivery again: the duplicate is dropped). In the `main` flow the
//      reply executes by default (D-241, D-258): no card, an auto execution, then one `done` notification the owner
//      gets in its window. In the `ask` and `followUp` flows the owner's `ask_actions` setting asks for a card and the
//      harness plays the owner: it taps Approve on every live card that reaches the mock (an orphan copy is tapped
//      first and must be refused, the Telegram resend rule);
//   3. the child must SIGKILL itself at the point (a point the flow never reaches fails the test);
//   4. restart it without the variable (boot recovery takes over) and drive the flow to its end;
//   5. re-enqueue every completed job (same task, payload and key) and let them run;
//   6. assert the exactly-once end state: one case `done`, one proposal (two only after a follow-up, or when a crash
//      stopped the bundle before any effect: the CoS re-proposes) with one owner notification each (its card, or what
//      was done), one approval per approved asked proposal used once per action and none in the `main` flow, one
//      `sim_outbox` row and one commitment equal to the last bundle, no failed or pending job, no notification still
//      due, no open session, at most one `ok` run per activation, the Lead's reply used, and a valid audit chain.
//
// Randomized nth variants (M4, issue #37; D-218): HITS records how many times each point is reached in the first
// process of each flow (auto main, asked main, asked S-stale follow-up). Three traced runs without a crash
// (SBRAIN_CRASH_TRACE=1) check the table against the code, so it can't go stale silently. From the hits no fixed
// scenario covers, RANDOM_DRAWS nth variants are drawn per flow with a seeded PRNG: the seed is SBRAIN_CRASH_SEED
// (default DEFAULT_SEED, so CI is deterministic), shown in each drawn scenario's name and in every failure, so
// `SBRAIN_CRASH_SEED=<seed> pnpm test:crash` replays a failing draw (`SBRAIN_CRASH_DRAWS=all` runs every candidate).
//
// A child process and two boots per scenario (about 30 s for the file on 4 cores, five runs in parallel):
// `SBRAIN_SKIP_CRASH=1 pnpm test` skips it, `pnpm test:crash` runs it alone.

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect as globalExpect, it } from 'vitest';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import type { TgUpdate } from '../src/cockpit/telegram.js';
import { simSay } from '../src/conn/sim.js';
import { CRASH_POINTS, parseCrashAt, type CrashPoint } from '../src/core/crash.js';
import type { Sql } from '../src/core/db.js';
import { buildSyntheticRepo, mirrorDir } from '../src/harness/repo.js';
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
  /** Which flow (default `main`, auto-executed); `ask` and `followUp` run with `ask_actions: ["*"]`. */
  flow?: Flow;
  /** A crash that stopped the bundle before any effect: the case goes back to the CoS for a second card. */
  proposals?: number;
  /** The card's message id was lost after the send: that proposal's card (by index) is sent again, the first copy an orphan. */
  orphanCopy?: number;
  /** Re-enqueue every completed job while the card waits for the owner too (not only at the end; `ask` flow). */
  reenqueueAtCard?: boolean;
  /** A run without a crash that counts every point's hits (SBRAIN_CRASH_TRACE=1) and checks them against HITS. */
  trace?: Flow;
  /** Drawn by the seeded PRNG (its name carries the seed). */
  drawn?: boolean;
}

/**
 * `main`: the default, the reply executes without a card (D-241). `ask`: the same message with the owner's
 * `ask_actions` setting naming every type, so a card and an approval (the approval crash points live here).
 * `followUp`: S-stale on the asked path: Alex writes again in the thread while the first card waits (the owner never
 * taps it); the newer message invalidates it and the CoS rechecks: two proposals, the first `invalidated`, only the
 * second approved and sent.
 */
type Flow = 'main' | 'ask' | 'followUp';
const FLOWS: readonly Flow[] = ['main', 'ask', 'followUp'];
const flowOf = (s: Scenario): Flow => s.flow ?? 'main';
const asked = (s: Scenario): boolean => flowOf(s) !== 'main';

/**
 * How many times each point is reached in the first process, up to the end state, without a crash, per flow. The
 * traced scenarios fail with the observed table when the code changes it.
 */
const HITS: Record<Flow, Partial<Record<CrashPoint, number>>> = {
  main: {
    'gate.commitment.after_insert': 1, 'gate.consult_reply.after_store': 1, 'gate.outbox.after_auto_checks': 2,
    'gate.outbox.after_claim': 2, 'gate.outbox.after_execute': 2, 'gate.propose.after_bind_claims': 1,
    'orch.case_open.after_insert': 1, 'orch.case_open.after_transition': 1, 'orch.consult.after_request': 1,
    'orch.consult.after_transition': 1, 'orch.cos.before_enqueue_draft': 1, 'orch.job.after_claim': 8,
    'orch.job.before_complete': 8, 'orch.normalize.after_stage_write': 1, 'orch.notifier.after_write': 1,
    'orch.notifier.release.after_decide': 1, 'orch.outcome.after_transition': 3, 'orch.propose.after_gate_propose': 1,
    'orch.propose.after_transition': 1, 'orch.qread.after_stage_write': 1, 'orch.route.after_stage_write': 1,
    'orch.step.consult.after_model_call': 1, 'orch.step.cos.after_model_call': 1, 'orch.step.qreader.after_model_call': 1,
    'orch.step.writer.after_model_call': 1,
  },
  ask: {
    'cockpit.approve.after_gate': 1, 'cockpit.approve.before_gate': 1, 'cockpit.deliver.after_send': 1, 'gate.approve.before_commit': 1,
    'gate.commitment.after_insert': 1, 'gate.consult_reply.after_store': 1, 'gate.outbox.after_claim': 2, 'gate.outbox.after_execute': 2,
    'gate.outbox.after_use_insert': 2, 'gate.propose.after_bind_claims': 1, 'orch.case_open.after_insert': 1,
    'orch.case_open.after_transition': 1, 'orch.consult.after_request': 1, 'orch.consult.after_transition': 1,
    'orch.cos.before_enqueue_draft': 1, 'orch.job.after_claim': 9, 'orch.job.before_complete': 9, 'orch.normalize.after_stage_write': 1,
    'orch.notifier.after_write': 1, 'orch.notifier.release.after_decide': 1, 'orch.notify.after_deliver': 1, 'orch.notify.after_insert': 1,
    'orch.outcome.after_transition': 3, 'orch.propose.after_gate_propose': 1, 'orch.propose.after_transition': 1,
    'orch.qread.after_stage_write': 1, 'orch.route.after_stage_write': 1, 'orch.step.consult.after_model_call': 1,
    'orch.step.cos.after_model_call': 1, 'orch.step.qreader.after_model_call': 1, 'orch.step.writer.after_model_call': 1,
  },
  followUp: {
    'cockpit.approve.after_gate': 1, 'cockpit.approve.before_gate': 1, 'cockpit.deliver.after_send': 2, 'gate.approve.before_commit': 1,
    'gate.commitment.after_insert': 1, 'gate.consult_reply.after_store': 1, 'gate.outbox.after_claim': 2, 'gate.outbox.after_execute': 2,
    'gate.outbox.after_use_insert': 2, 'gate.propose.after_bind_claims': 2, 'orch.case_open.after_insert': 1,
    'orch.case_open.after_transition': 1, 'orch.consult.after_request': 1, 'orch.consult.after_transition': 1,
    'orch.cos.before_enqueue_draft': 2, 'orch.job.after_claim': 16, 'orch.job.before_complete': 16, 'orch.normalize.after_stage_write': 2,
    'orch.notifier.after_write': 2, 'orch.notifier.release.after_decide': 2, 'orch.notify.after_deliver': 2, 'orch.notify.after_insert': 2,
    'orch.outcome.after_transition': 3, 'orch.propose.after_gate_propose': 2, 'orch.propose.after_transition': 2,
    'orch.qread.after_stage_write': 2, 'orch.recheck.after_transition': 1, 'orch.route.after_stage_write': 2,
    'orch.step.consult.after_model_call': 1, 'orch.step.cos.after_model_call': 2, 'orch.step.qreader.after_model_call': 2,
    'orch.step.writer.after_model_call': 1,
  },
};

/** Points only the asked path reaches: the card's delivery and notify job, the approval and its single use. */
const ASK_ONLY: ReadonlySet<CrashPoint> = new Set<CrashPoint>(['cockpit.deliver.after_send', 'cockpit.approve.before_gate',
  'cockpit.approve.after_gate', 'gate.approve.before_commit', 'gate.outbox.after_use_insert', 'orch.notify.after_insert',
  'orch.notify.after_deliver']);
/** Points both paths cross with different state around them: run in the `ask` flow too. */
const BOTH: readonly CrashPoint[] = ['gate.outbox.after_claim', 'gate.outbox.after_execute', 'gate.commitment.after_insert',
  'orch.propose.after_gate_propose', 'orch.propose.after_transition', 'orch.outcome.after_transition'];
const homeFlow = (p: CrashPoint): Flow => (p === 'orch.recheck.after_transition' ? 'followUp' : ASK_ONLY.has(p) ? 'ask' : 'main');
const pointScenario = (p: CrashPoint, flow: Flow): Scenario => ({
  crashAt: p,
  ...(flow === 'main' ? {} : { flow }),
  ...(p === 'gate.outbox.after_claim' || flow === 'followUp' ? { proposals: 2 } : {}),
  ...(p === 'cockpit.deliver.after_send' ? { orphanCopy: 0 } : {}),
});

const FIXED: Scenario[] = [
  ...CRASH_POINTS.map((p) => pointScenario(p, homeFlow(p))),
  ...BOTH.map((p) => pointScenario(p, 'ask')),
  // nth variants: the jobs of other stages, the commitment (the bundle's 2nd action, transactional), later outcomes
  { crashAt: 'orch.job.after_claim:6' },
  { crashAt: 'orch.job.before_complete:4' },
  { crashAt: 'orch.job.before_complete:8' },
  { crashAt: 'gate.outbox.after_auto_checks:2' },
  { crashAt: 'gate.outbox.after_claim:2' },
  { crashAt: 'gate.outbox.after_execute:2' },
  { crashAt: 'orch.outcome.after_transition:3' },
  { crashAt: 'orch.job.before_complete:9', flow: 'ask' },
  { crashAt: 'gate.outbox.after_use_insert:2', flow: 'ask' },
  { crashAt: null, flow: 'ask', reenqueueAtCard: true },
  // S-stale under crash: the follow-up's normalize (event, invalidation, stage and route job in one transaction)
  { crashAt: 'orch.normalize.after_stage_write:2', flow: 'followUp', proposals: 2 },
  { crashAt: null, flow: 'followUp', proposals: 2, trace: 'followUp' },
  { crashAt: null, flow: 'ask', trace: 'ask' },
  { crashAt: null, trace: 'main' },
];

// ─────────────────────────────── randomized nth variants ───────────────────────────────

const DEFAULT_SEED = 20261204;
const SEED = (() => {
  const v = process.env['SBRAIN_CRASH_SEED'];
  if (v === undefined || v === '') return DEFAULT_SEED;
  if (!/^\d{1,10}$/.test(v)) throw new Error('SBRAIN_CRASH_SEED must be a non-negative integer');
  return Number(v);
})();
/** Drawn per flow (SBRAIN_CRASH_DRAWS, default 8, `all` for every candidate); with the fixed ones, ≥ 50 crash scenarios. */
const RANDOM_DRAWS = (() => {
  const v = process.env['SBRAIN_CRASH_DRAWS'];
  if (v === undefined || v === '') return 8;
  if (v === 'all') return Number.MAX_SAFE_INTEGER;
  if (!/^\d{1,3}$/.test(v)) throw new Error('SBRAIN_CRASH_DRAWS must be a count or all');
  return Number(v);
})();

/** mulberry32: a tiny seeded PRNG, enough to shuffle a list reproducibly. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The nth variants no fixed scenario covers. Main and ask flows: every hit from the 2nd on. Follow-up flow: only the
 * hits past the ask flow's count (the recheck's path, the second card); the gate's approval and outbox points are hit
 * as often as in the ask flow (one card is approved), so they never qualify.
 */
function candidates(flow: Flow, fixed: ReadonlySet<string>): Scenario[] {
  const out: Scenario[] = [];
  for (const p of CRASH_POINTS) {
    const hits = HITS[flow][p] ?? 0;
    const from = flow === 'followUp' ? (HITS.ask[p] ?? 0) + 1 : 2;
    for (let nth = from; nth <= hits; nth++) {
      const crashAt = `${p}:${nth}`;
      if (fixed.has(`${crashAt}${flow === 'main' ? '' : `+${flow}`}`)) continue;
      out.push(flow === 'main' ? { crashAt, drawn: true } : flow === 'ask' ? { crashAt, drawn: true, flow }
        : { crashAt, drawn: true, flow, proposals: 2, ...(p === 'cockpit.deliver.after_send' ? { orphanCopy: 1 } : {}) });
    }
  }
  return out;
}

/** A scenario's crash identity: `<point>:<nth>`, plus `+ask` or `+followUp` outside the main flow. */
const crashKey = (s: Scenario): string | null => {
  if (s.crashAt === null) return null;
  const spec = parseCrashAt(s.crashAt);
  return `${spec?.name}:${spec?.nth}${asked(s) ? `+${flowOf(s)}` : ''}`;
};

function draw(seed: number): Scenario[] {
  const rnd = prng(seed);
  const fixed = new Set(FIXED.flatMap((s) => crashKey(s) ?? []));
  return FLOWS.flatMap((flow) => {
    const pool = candidates(flow, fixed);
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [pool[i], pool[j]] = [pool[j] as Scenario, pool[i] as Scenario];
    }
    return pool.slice(0, RANDOM_DRAWS);
  });
}

const SCENARIOS: Scenario[] = [...FIXED, ...draw(SEED)];

const scenarioName = (s: Scenario): string => `${s.crashAt ?? 'no crash'}`
  + `${flowOf(s) === 'followUp' ? ' (asked, S-stale follow-up)' : flowOf(s) === 'ask' ? ' (asked)' : ''}`
  + `${s.reenqueueAtCard === true ? ' (re-enqueue at the card)' : ''}${s.trace ? ' (traced: hit table)' : ''}`
  + `${s.drawn === true ? ` (drawn, seed ${SEED})` : ''}`;

/** Every point's hits in a traced child's stderr. */
function tracedHits(stderr: string): Partial<Record<CrashPoint, number>> {
  const counts: Partial<Record<CrashPoint, number>> = {};
  for (const m of stderr.matchAll(/^sbrain: crash hit ([a-z_.]+)$/gm)) {
    const p = m[1] as CrashPoint;
    counts[p] = (counts[p] ?? 0) + 1;
  }
  return counts;
}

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
       AND NOT EXISTS (SELECT 1 FROM executions WHERE status IN ('queued', 'executing'))
       AND NOT EXISTS (SELECT 1 FROM notifications WHERE delivered_at IS NULL AND delivery IN ('now', 'window', 'held'))
       -- every finished auto proposal has told the owner what was done (orch's outcome pass, D-258)
       AND NOT EXISTS (SELECT 1 FROM proposals p WHERE p.status IN ('approved', 'invalidated')
                         AND EXISTS (SELECT 1 FROM actions a JOIN executions x ON x.action_id = a.id
                                     WHERE a.proposal_id = p.id AND x.authorization_kind = 'auto')
                         AND EXISTS (SELECT 1 FROM actions a WHERE a.proposal_id = p.id
                                     AND a.status IN ('succeeded', 'failed', 'unknown'))
                         AND NOT EXISTS (SELECT 1 FROM actions a WHERE a.proposal_id = p.id AND a.status IN ('approved', 'executing'))
                         AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.proposal_id = p.id AND n.kind = 'done')) AS ok`;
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

  const flow = flowOf(s);
  // Each message stored once (the duplicate delivery dropped), one case, done.
  const messages = flow === 'followUp' ? 2 : 1;
  expect(await count(sql`SELECT count(*)::int AS n FROM raw_inbound`)).toBe(messages);
  expect(await count(sql`SELECT count(*)::int AS n FROM events`)).toBe(messages);
  const cases = await sql<{ id: string; state: string; consult_status: string }[]>`SELECT id, state, consult_status FROM cases`;
  expect(cases).toEqual([expect.objectContaining({ state: 'done', consult_status: 'answered' })]);

  // Proposals and what the owner got: one notification per proposal (dedup_key; notifications_one_per_proposal), its
  // card on the asked path (one live, approvable Telegram message), what was done in the main flow (no card, D-258).
  const proposals = await sql<{ id: string; status: string }[]>`SELECT id, status FROM proposals ORDER BY created_at`;
  expect(proposals).toHaveLength(proposalsWanted);
  const notes = await sql<{ proposal_id: string; kind: string; msg: string | null; delivered: boolean; body: { what?: string; recommend?: string } | null }[]>`
    SELECT proposal_id, kind, telegram_msg_id AS msg, delivered_at IS NOT NULL AS delivered, body FROM notifications ORDER BY created_at`;
  expect(notes.map((n) => [n.proposal_id, n.kind, n.delivered])).toEqual(proposals.map((p) => [p.id, asked(s) ? 'proposal' : 'done', true]));
  if (flow === 'followUp') expect(proposals.map((p) => p.status)).toEqual(['invalidated', 'approved']);
  else expect(proposals.map((p) => p.status)).toEqual(proposals.map(() => 'approved'));
  for (const [i, p] of proposals.entries()) {
    const copies = cardCopies(tg, p.id);
    if (!asked(s)) {
      expect(copies).toEqual([]);
      continue;
    }
    expect(copies.length).toBe(s.orphanCopy === i ? 2 : 1);
    expect(copies.filter((c) => messageId(c) === Number(notes[i]?.msg))).toHaveLength(1);
  }
  if (!asked(s)) {
    // What was done, in the owner's words; a bundle a crash stopped before any effect says so (G5: never re-sent
    // silently: the CoS re-proposed, and the owner hears of both).
    expect(notes.at(-1)?.body?.what).toMatch(/^Replied to Alex in #runtime: "/);
    for (const n of notes.slice(0, -1)) {
      expect(n.body).toMatchObject({ what: expect.stringMatching(/^Not sent: /), recommend: 'Nothing went out; the CoS decides whether to try again.' });
    }
  }
  if (s.orphanCopy !== undefined) {
    // The orphan copy's tap was refused and its buttons taken away; only the live copy approved.
    expect(tg.sent('answerCallbackQuery').map((a) => a['text'])).toContain(
      'This copy of the card was replaced by a newer one below. Nothing changed.');
    expect(tg.sent('editMessageText').some((e) => String(e['text']).includes('Replaced by a newer copy of this card.'))).toBe(true);
  }

  // Asked: one approval per proposal, from the live card; each action's approval used at most once (approval_uses
  // PK). Main: no approval at all.
  const approvals = await sql<{ proposal_id: string; channel_ref: string; uses: number }[]>`
    SELECT a.proposal_id, a.channel_ref, (SELECT count(*)::int FROM approval_uses u WHERE u.approval_id = a.id) AS uses
    FROM approvals a ORDER BY a.decided_at`;
  if (asked(s)) {
    expect(approvals.map((a) => a.proposal_id)).toEqual(proposals.filter((p) => p.status !== 'invalidated').map((p) => p.id));
    for (const a of approvals) expect(a.channel_ref).toBe(`${OWNER}:${notes.find((n) => n.proposal_id === a.proposal_id)?.msg}`);
    expect(approvals.at(-1)?.uses).toBe(2);
  } else {
    expect(approvals).toEqual([]);
  }

  // Every execution finished, under the flow's authorization; exactly one send and one commitment, each once.
  const execs = await sql<{ type: string; status: string; kind: string }[]>`
    SELECT a.type, e.status, e.authorization_kind AS kind FROM executions e JOIN actions a ON a.id = e.action_id
    WHERE e.authorization_kind <> 'builtin' ORDER BY a.created_at, a.seq`;
  expect([...new Set(execs.map((e) => e.kind))]).toEqual([asked(s) ? 'approval' : 'auto']);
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
  // Bound claims (D-58): one per proposal, never duplicated by a re-run; the approved one is confirmed by the send (an
  // auto one stays `proposed` for the owner, G9), and the commitment points at it.
  const bound = await sql<{ proposal_id: string; status: string; current_id: string }[]>`
    SELECT pc.proposal_id, c.status, c.id AS current_id FROM proposal_claims pc
    JOIN claims b ON b.id = pc.claim_id JOIN claims c ON c.lineage_id = b.lineage_id AND upper_inf(c.recorded)`;
  expect(bound.map((b) => b.proposal_id).sort()).toEqual(proposals.map((p) => p.id).sort());
  expect(await count(sql`SELECT count(DISTINCT lineage_id)::int AS n FROM claims WHERE kind = 'commitment'`)).toBe(proposalsWanted);
  const confirmed = bound.find((b) => b.proposal_id === proposals.at(-1)?.id);
  expect(confirmed?.status).toBe(asked(s) ? 'confirmed' : 'proposed');
  expect(await sql`SELECT claim_id FROM commitments`).toEqual([{ claim_id: confirmed?.current_id }]);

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

  it(`≥ 50 distinct crash scenarios, the nth variants drawn with seed ${SEED} (SBRAIN_CRASH_SEED)`, () => {
    const crashes = SCENARIOS.flatMap((s) => crashKey(s) ?? []);
    globalExpect(new Set(crashes).size).toBe(crashes.length);
    globalExpect(crashes.length).toBeGreaterThanOrEqual(50);
    const pools = FLOWS.map((f) => candidates(f, new Set(FIXED.flatMap((s) => crashKey(s) ?? []))).length);
    globalExpect(SCENARIOS.filter((s) => s.drawn === true)).toHaveLength(pools.reduce((n, size) => n + Math.min(size, RANDOM_DRAWS), 0));
    // Every point is in the table (the traced runs check the counts); the draw depends on the seed alone.
    for (const p of CRASH_POINTS) globalExpect(HITS.followUp[p] ?? 0, p).toBeGreaterThanOrEqual(HITS.ask[p] ?? 0);
    // Every point is reached by the main or the asked flow (the recheck by the follow-up), and each fixed scenario's
    // flow reaches its point.
    for (const p of CRASH_POINTS) {
      if (p !== 'orch.recheck.after_transition') globalExpect(Math.max(HITS.main[p] ?? 0, HITS.ask[p] ?? 0), p).toBeGreaterThanOrEqual(1);
    }
    for (const f of FIXED) {
      const spec = f.crashAt === null ? null : parseCrashAt(f.crashAt);
      if (spec) globalExpect(HITS[flowOf(f)][spec.name as CrashPoint] ?? 0, scenarioName(f)).toBeGreaterThanOrEqual(spec.nth);
    }
    globalExpect(draw(SEED)).toEqual(draw(SEED));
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

  it.for(SCENARIOS.map((s) => [scenarioName(s), s] as const))('%s', { timeout: 120_000 }, async ([, s], { expect }) => {
    const db: FreshDb = await freshDb();
    const dataDir = mkdtempSync(join(tmpdir(), 'sbrain-crash-'));
    const tg = new TelegramBotMock(OWNER);
    tg.pollDelayMs = 50;
    await tg.start();
    const children: Child[] = [];
    const start = async (crashAt: string | null): Promise<Child> => {
      const c = spawnChild(dataDir, db.url, tg.baseUrl, crashAt, s.trace ? { SBRAIN_CRASH_TRACE: '1' } : {});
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
      let followedUp = flowOf(s) !== 'followUp';
      // The asked path: the owner's setting makes every case reply wait for a card (D-258).
      if (asked(s)) await db.sql`INSERT INTO owner_settings (key, value) VALUES ('ask_actions', '["*"]')`;
      let firstEvent = '';
      const play = async (): Promise<void> => {
        // A card waits for its decision window (INTERFACE.md §11.3): fast-forward the child's clock to it, as the main
        // flow's step 9 does (orch reads the offset every outbox tick). Only while the child is quiet: a jump in the
        // middle of the CoS → draft → propose chain (each stage enqueues the next before its own job completes, so a
        // job is pending throughout) would expire the proposal's 600 s session and the gate would deny every action
        // (`session_invalid`), a harness artifact that timed out one scenario under full-suite database load.
        await db.sql`
          UPDATE sim_clock SET offset_ms = 1000 + (SELECT ceil(extract(epoch FROM min(deliver_at) - now()) * 1000)::bigint
            FROM notifications WHERE delivery = 'window' AND delivered_at IS NULL)
          WHERE id AND EXISTS (SELECT 1 FROM notifications WHERE delivery = 'window' AND delivered_at IS NULL
                               AND deliver_at > now() + offset_ms * interval '1 millisecond')
            AND NOT EXISTS (SELECT 1 FROM jobs WHERE status IN ('queued', 'running'))
            AND NOT EXISTS (SELECT 1 FROM cases WHERE state = 'drafting')`;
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
      if (s.trace) {
        // A point right after the last write fires just after the end state is visible: let its line arrive.
        await new Promise((r) => setTimeout(r, 500));
        const observed = tracedHits(child.stderr());
        const sorted = Object.fromEntries(Object.entries(observed).sort(([a], [b]) => a.localeCompare(b)));
        expect(observed, `the hit table (HITS.${s.trace}) no longer matches the code: update it to ${JSON.stringify(sorted)}`)
          .toEqual(HITS[s.trace]);
      }
      await assertExactlyOnce(expect, db.sql, tg, said.threadKey, s);

      // Re-enqueue of completed job keys: every done job again, with the same task, payload and key.
      expect(await reenqueueDone(db.sql)).toBeGreaterThan(5);
      await waitFor('the re-enqueued jobs', () => quiet(db.sql), 30_000);
      await assertExactlyOnce(expect, db.sql, tg, said.threadKey, s);

      child.proc.kill('SIGTERM');
      expect(await child.exited).toEqual({ code: 0, signal: null });
      // The Lead's persistent worktree survived every crash and restart (D-273: never removed at boot), and nothing
      // else was left in the worktrees directory but, after a kill -9, the dead holder's lease, which the next run
      // takes over (D-274).
      const worktrees = join(dataDir, 'worktrees');
      if (existsSync(worktrees)) {
        expect(readdirSync(worktrees)).toEqual(['lead']);
        expect(readdirSync(join(worktrees, 'lead')).filter((n) => n !== 'runtime.lease')).toEqual(['runtime']);
        const lease = join(worktrees, 'lead', 'runtime.lease');
        if (existsSync(lease)) {
          const holder = (JSON.parse(readFileSync(lease, 'utf8')) as { pid: number }).pid;
          expect(children.some((c) => c.proc.pid === holder && c.proc.exitCode === null && c.proc.signalCode === null)).toBe(false);
        }
        expect(existsSync(join(worktrees, 'lead', 'runtime', '.git'))).toBe(true);
      }
      expect(existsSync(join(dataDir, 'checkouts'))).toBe(false);
    } catch (err) {
      const logs = children.map((c, i) => `--- child ${i} stderr ---\n${c.stderr().replaceAll(/^sbrain: crash hit .*\n/gm, '').slice(-4000)}`)
        .join('\n');
      throw new Error(`[SBRAIN_CRASH_SEED=${SEED}] ${err instanceof Error ? err.message : String(err)}\n${logs}`, { cause: err });
    } finally {
      for (const c of children) if (c.proc.exitCode === null && c.proc.signalCode === null) c.proc.kill('SIGKILL');
      await Promise.all(children.map((c) => c.exited));
      await tg.stop();
      await db.drop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
