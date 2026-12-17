// S-crash (ROADMAP.md §15.6; issue #17; ARCHITECTURE.md §13.2 "Crash points"): `kill -9` of orch, runner and gate
// between steps, plus re-enqueue of completed job keys → exactly-once end state; no duplicate card; no duplicate send.
//
// For every crash point (src/core/crash.ts CRASH_POINTS, plus fixed nth variants, S-stale follow-ups and a seeded random
// draw of further nth variants, see "Randomized nth variants" below) on a fresh database:
//   1. start `sbrain serve` as a real child process (test/support/crash-child.ts: startServe with the `main-flow`
//      scenario's Q-read cassette and the fixture engine's scripted inbound sessions, test/support/crash-flow.ts) with
//      SBRAIN_CRASH_AT=<point>, talking to a mock Telegram Bot API over HTTP;
//   2. Alex says the main-flow message (and the same delivery again: the duplicate is dropped). Q-read marks it for
//      action and one main agent session (D-327) replies (a Writer draft, then message_send, D-334), records the
//      commitment and tells the owner, through the real MCP endpoint. Send mode is review (D-353): the reply is a card the
//      owner taps Send on twice in Telegram the moment it arrives (the second tap sends nothing); the commitment
//      executes at once (D-241, D-318)
//      and the note reaches the owner in its window. In the `followUp` flow Alex then asks again in the thread and the
//      follow-up's own session answers. The first session also writes a knowledge file, which orch commits (D-342),
//      and an owner conversation with the main agent closes: its recap runs and its note is committed (D-343); another,
//      open, whose last turn filled 70% of the window, takes the owner's next message: it rolls over (D-345); once all
//      that is done, a message Alex sent the day before the sim source's activation is absorbed (D-349), then the
//      knowledge curator runs on the root and merges the notes (D-346);
//   3. the child must SIGKILL itself at the point (a point the flow never reaches fails the test);
//   4. restart it without the variable (boot recovery takes over) and drive the flow to its end;
//   5. re-enqueue every completed job (same task, payload and key) and let them run;
//   6. assert the exactly-once end state: one `ok` session per message (a crashed one run once more, never more), one
//      proposal per action submitted (a re-run's calls return the first ones, D-277), one Writer draft per reply and
//      the reply carrying it (D-333, D-334), the owner told once per session (and once, by code, of a reply not sent),
//      no approval but the owner's Send on each reply's review card (one card, sent once), each reply sent at most once (a crash between the outbox claim and the send leaves it reconciled
//      `not_sent`, never re-sent, §9.6) and the commitment recorded once, no failed or pending job, no notification
//      still due, no open session, at most one `ok` run per activation; the knowledge file, the thread's note and each
//      inbound session's note (D-344) committed once; the rolling conversation's part stored once and its turn answered
//      once (D-345); the history message absorbed once: never Q-read, one absorb merge, its commitment and ask stored
//      once (D-349); the curator's merge made once, the watermark past every note and none past it unmerged (D-346).
//
// Randomized nth variants (M4, issue #37; D-218): HITS records how many times each point is reached in the first
// process of each flow (main, follow-up). Two traced runs without a crash
// (SBRAIN_CRASH_TRACE=1) check the table against the code, so it can't go stale silently. From the hits no fixed
// scenario covers, RANDOM_DRAWS nth variants are drawn per flow with a seeded PRNG: the seed is SBRAIN_CRASH_SEED
// (default DEFAULT_SEED, so CI is deterministic), shown in each drawn scenario's name and in every failure, so
// `SBRAIN_CRASH_SEED=<seed> pnpm test:crash` replays a failing draw (`SBRAIN_CRASH_DRAWS=<n>` draws n per flow).
//
// A child process and two boots per scenario (about 30 s for the file on 4 cores, five runs in parallel):
// `SBRAIN_SKIP_CRASH=1 pnpm test` skips it, `pnpm test:crash` runs it alone.

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect as globalExpect, it } from 'vitest';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { simSay } from '../src/conn/sim.js';
import { CRASH_POINTS, parseCrashAt, type CrashPoint } from '../src/core/crash.js';
import type { Sql } from '../src/core/db.js';
import { buildSyntheticRepo, mirrorDir } from '../src/harness/repo.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { appendMessage, enqueueThreadClose, openThread } from '../src/orch/threads.js';
import { closeSession, openSession } from '../src/gate/gateway.js';
import { m0Registry } from '../src/gate/actions.js';
import { enqueue } from '../src/orch/jobs.js';
import { readParts } from '../src/orch/rollover.js';
import { COMMITMENT, CURATOR_MEMORY, FOLLOW_UP, FOLLOW_UP_REPLY, HISTORY_ASK, HISTORY_AT, HISTORY_COMMITMENT, HISTORY_FILE,
  HISTORY_TEXT, NOTE_PATH, NOTE_SUMMARY, NOTE_TEXT, OWNER, OWNER_TURNS, REPLY, ROLLING_ASK, ROLLING_REPLY, ROLLING_TURNS, T,
  TEXT } from './support/crash-flow.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { TelegramBotMock, type MockCall } from './support/telegram-bot-mock.js';

type Expect = typeof globalExpect;

const SBRAIN_DIR = fileURLToPath(new URL('..', import.meta.url));
const CHILD = fileURLToPath(new URL('./support/crash-child.ts', import.meta.url));
const SKIP = !TEST_DB_URL || process.env['SBRAIN_SKIP_CRASH'] === '1';

interface Scenario {
  /** `<point>[:<nth>]`, or null for a run without a crash. */
  crashAt: string | null;
  /** Which flow (default `main`). */
  flow?: Flow;
  /** A run without a crash that counts every point's hits (SBRAIN_CRASH_TRACE=1) and checks them against HITS. */
  trace?: Flow;
  /** Drawn by the seeded PRNG (its name carries the seed). */
  drawn?: boolean;
}

/**
 * `main`: one inbound session; its reply and commitment execute at once (D-241, D-318). `followUp`: once they ran, Alex
 * asks again in the thread; the follow-up's own session answers it: two sessions on one thread, two replies.
 */
type Flow = 'main' | 'followUp';
const FLOWS: readonly Flow[] = ['main', 'followUp'];
const flowOf = (s: Scenario): Flow => s.flow ?? 'main';

/**
 * How many times each point is reached in the first process, up to the end state, without a crash, per flow. The
 * traced scenarios fail with the observed table when the code changes it.
 */
const HITS: Record<Flow, Partial<Record<CrashPoint, number>>> = {
  main: {
    'gate.commitment.after_insert': 1, 'gate.draft.after_store': 1, 'gate.outbox.after_auto_checks': 2,
    'gate.outbox.after_claim': 2, 'gate.outbox.after_execute': 2, 'gate.propose.after_bind_claims': 2,
    'gate.review.after_send': 1, 'gate.review.before_send': 2,
    'gate.send.after_propose': 1, 'orch.absorb.after_merge': 1, 'orch.commit.after_git_commit': 3, 'orch.curator.after_merge': 1,
    'orch.curator.before_merge': 1, 'orch.inbound.after_run': 1, 'orch.job.after_claim': 13, 'orch.job.before_complete': 13,
    'orch.normalize.after_stage_write': 2, 'orch.note.after_commit': 2, 'orch.note.after_write': 2, 'orch.notifier.after_write': 2, 'orch.notifier.release.after_decide': 1,
    'orch.qread.after_stage_write': 1, 'orch.rollover.after_part': 1, 'orch.route.after_stage_write': 2, 'orch.step.qreader.after_model_call': 1,
    'orch.step.writer.after_model_call': 1,
  },
  followUp: {
    'gate.commitment.after_insert': 1, 'gate.draft.after_store': 2, 'gate.outbox.after_auto_checks': 3,
    'gate.outbox.after_claim': 3, 'gate.outbox.after_execute': 3, 'gate.propose.after_bind_claims': 3,
    'gate.review.after_send': 2, 'gate.review.before_send': 4,
    'gate.send.after_propose': 2, 'orch.absorb.after_merge': 1, 'orch.commit.after_git_commit': 4, 'orch.curator.after_merge': 1,
    'orch.curator.before_merge': 1, 'orch.inbound.after_run': 2, 'orch.job.after_claim': 18, 'orch.job.before_complete': 18,
    'orch.normalize.after_stage_write': 3, 'orch.note.after_commit': 3, 'orch.note.after_write': 3, 'orch.notifier.after_write': 4, 'orch.notifier.release.after_decide': 2,
    'orch.qread.after_stage_write': 2, 'orch.rollover.after_part': 1, 'orch.route.after_stage_write': 3, 'orch.step.qreader.after_model_call': 2,
    'orch.step.writer.after_model_call': 2,
  },
};

const pointScenario = (p: CrashPoint): Scenario => ({ crashAt: p });

const FIXED: Scenario[] = [
  ...CRASH_POINTS.map((p) => pointScenario(p)),
  // nth variants: the inbound job's claim and completion, the commitment (transactional), the outbox's second action
  { crashAt: 'orch.job.after_claim:4' },
  { crashAt: 'orch.job.before_complete:4' },
  { crashAt: 'gate.outbox.after_auto_checks:2' },
  { crashAt: 'gate.outbox.after_claim:2' },
  { crashAt: 'gate.outbox.after_execute:2' },
  // the follow-up's session crashes after it answered
  { crashAt: 'orch.inbound.after_run:2', flow: 'followUp' },
  // the follow-up's reply: its draft stored, its card made (D-333, D-334, D-353)
  { crashAt: 'gate.draft.after_store:2', flow: 'followUp' },
  { crashAt: 'gate.send.after_propose:2', flow: 'followUp' },
  // the owner's Send (D-353): the second tap's, before it finds the card sent; the follow-up card's first tap, before and after
  { crashAt: 'gate.review.before_send:2' },
  { crashAt: 'gate.review.before_send:3', flow: 'followUp' },
  { crashAt: 'gate.review.after_send:2', flow: 'followUp' },
  // the follow-up's normalize (event, invalidation, stage and route job in one transaction)
  { crashAt: 'orch.normalize.after_stage_write:2', flow: 'followUp' },
  { crashAt: null, flow: 'followUp', trace: 'followUp' },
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
/**
 * Drawn per flow (SBRAIN_CRASH_DRAWS, default `all`: every candidate, the seed only orders them; a count draws that
 * many). The inbound flow is shorter than the case pipeline was (D-327): with the fixed ones, ≥ 40 crash scenarios.
 */
const RANDOM_DRAWS = (() => {
  const v = process.env['SBRAIN_CRASH_DRAWS'];
  if (v === undefined || v === '' || v === 'all') return Number.MAX_SAFE_INTEGER;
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
 * The nth variants no fixed scenario covers. Main flow: every hit from the 2nd on. Follow-up flow: only the hits past
 * the main flow's count (the recheck's path, the second proposal).
 */
function candidates(flow: Flow, fixed: ReadonlySet<string>): Scenario[] {
  const out: Scenario[] = [];
  for (const p of CRASH_POINTS) {
    const hits = HITS[flow][p] ?? 0;
    const from = flow === 'followUp' ? (HITS.main[p] ?? 0) + 1 : 2;
    for (let nth = from; nth <= hits; nth++) {
      const crashAt = `${p}:${nth}`;
      if (fixed.has(`${crashAt}${flow === 'main' ? '' : `+${flow}`}`)) continue;
      out.push(flow === 'main' ? { crashAt, drawn: true } : { crashAt, drawn: true, flow });
    }
  }
  return out;
}

/** A scenario's crash identity: `<point>:<nth>`, plus `+followUp` outside the main flow. */
const crashKey = (s: Scenario): string | null => {
  if (s.crashAt === null) return null;
  const spec = parseCrashAt(s.crashAt);
  return `${spec?.name}:${spec?.nth}${flowOf(s) === 'main' ? '' : `+${flowOf(s)}`}`;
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
  + `${flowOf(s) === 'followUp' ? ' (follow-up)' : ''}`
  + `${s.trace ? ' (traced: hit table)' : ''}`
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
    // 'close', not 'exit': 'exit' can come before the last stderr chunk (the crash point's own line) is read.
    proc.once('close', (code, signal) => resolve({ code, signal }));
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

/** Every sendMessage that carried this proposal's buttons (an action card: none since D-318). */
function cardCopies(tg: TelegramBotMock, proposalId: string): MockCall[] {
  const hex = proposalId.replaceAll('-', '');
  return tg.calls.filter((c) => c.method === 'sendMessage' && c.result !== undefined
    && JSON.stringify(c.params['reply_markup'] ?? {}).includes(hex));
}

// ─────────────────────────────── state ───────────────────────────────

/** The end state's sessions: one per message. */
const sessionsOf = (flow: Flow): number => (flow === 'followUp' ? 2 : 1);

async function finished(sql: Sql, flow: Flow): Promise<boolean> {
  const [r] = await sql<{ ok: boolean }[]>`
    SELECT (SELECT count(*) FROM runs WHERE agent_id = 'main' AND trigger_kind = 'inbound' AND status = 'ok') = ${sessionsOf(flow)}
       AND (SELECT count(*) FROM notifications WHERE kind = 'agent' AND delivered_at IS NOT NULL) = ${sessionsOf(flow)}
       AND NOT EXISTS (SELECT 1 FROM jobs WHERE status IN ('queued', 'running'))
       AND NOT EXISTS (SELECT 1 FROM executions WHERE status IN ('queued', 'executing'))
       AND NOT EXISTS (SELECT 1 FROM notifications WHERE delivered_at IS NULL AND delivery IN ('now', 'window', 'held'))
       AND NOT EXISTS (SELECT 1 FROM message_drafts WHERE review IN ('waiting', 'redrafting'))
       AND EXISTS (SELECT 1 FROM jobs WHERE task = 'curator' AND status = 'done') AS ok`;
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

async function assertExactlyOnce(expect: Expect, sql: Sql, tg: TelegramBotMock, threadKey: string, s: Scenario, dataDir: string)
  : Promise<void> {
  const count = async (q: Promise<{ n: number }[]>): Promise<number> => (await q)[0]?.n ?? -1;
  const flow = flowOf(s);
  // Each message stored once (the duplicate delivery dropped), the history message too.
  const messages = sessionsOf(flow);
  expect(await count(sql`SELECT count(*)::int AS n FROM raw_inbound`)).toBe(messages + 1);
  expect(await count(sql`SELECT count(*)::int AS n FROM events`)).toBe(messages + 1);

  // One `ok` session per message, run at most twice (once more after a crash, D-327).
  const runs = await sql<{ ref: string; ok: number; all: number }[]>`
    SELECT trigger_ref::text AS ref, count(*) FILTER (WHERE status = 'ok')::int AS ok, count(*)::int AS all FROM runs
    WHERE agent_id = 'main' AND trigger_kind = 'inbound' GROUP BY trigger_ref`;
  expect(runs).toHaveLength(messages);
  for (const r of runs) {
    expect(r.ok).toBe(1);
    expect(r.all).toBeLessThanOrEqual(2);
  }

  // One proposal per action submitted (a re-run's calls return the first ones), every one approved, no card.
  const proposals = await sql<{ id: string; status: string; type: string; text: string | null }[]>`
    SELECT p.id, p.status, a.type, a.params->>'text' AS text FROM proposals p JOIN actions a ON a.proposal_id = p.id
    ORDER BY p.created_at, a.seq`;
  const sends = flow === 'followUp' ? [REPLY, FOLLOW_UP_REPLY] : [REPLY];
  expect(proposals.map((p) => p.type).sort()).toEqual([...sends.map(() => 'chat.send'), 'commitment.record'].sort());
  expect(proposals.map((p) => p.status)).toEqual(proposals.map(() => 'approved'));
  for (const p of proposals) expect(cardCopies(tg, p.id)).toEqual([]);
  expect(await sql`SELECT 1 FROM executions WHERE authorization_kind <> 'auto'`).toEqual([]);
  // The owner is told once per session (notify_owner keyed on the activation), and, by code, once of a reply that was
  // not sent (a crash between the outbox claim and the send, D-335); nothing else was written.
  const notes = await sql<{ kind: string; delivered: boolean }[]>`
    SELECT kind, delivered_at IS NOT NULL AS delivered FROM notifications ORDER BY created_at`;
  expect(notes.filter((n) => n.kind === 'agent')).toEqual(sends.map(() => ({ kind: 'agent', delivered: true })));
  const [unsent] = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM executions e JOIN actions a ON a.id = e.action_id WHERE a.type = 'chat.send' AND e.status = 'failed'`;
  expect(notes.filter((n) => n.kind !== 'agent' && n.kind !== 'send'))
    .toEqual(Array.from({ length: unsent?.n ?? 0 }, () => ({ kind: 'system', delivered: true })));
  // Send mode review (D-353): one card per reply, delivered once, and each sent once by the owner's tap whatever
  // crashed (a second tap, or the tap Telegram redelivers after a crash, sends nothing).
  expect(notes.filter((n) => n.kind === 'send')).toEqual(sends.map(() => ({ kind: 'send', delivered: true })));
  expect(await sql`SELECT review, send_proposal IS NOT NULL AS sent FROM message_drafts ORDER BY created_at`)
    .toEqual(sends.map(() => ({ review: 'sent', sent: true })));

  // One Writer draft per reply, written by one `ok` Writer run, whatever crashed (a re-run reuses the stored draft or
  // the run's output, D-333); each reply carries its draft and its text is the draft's (D-334).
  const drafts = await sql<{ id: string; text: string; ok: number }[]>`
    SELECT d.id::text, d.text, (SELECT count(*)::int FROM runs r WHERE r.agent_id = 'writer' AND r.trigger_kind = 'draft'
                                AND r.trigger_ref = d.id AND r.status = 'ok') AS ok
    FROM message_drafts d ORDER BY d.created_at`;
  expect(drafts.map((d) => d.text)).toEqual(sends);
  expect(drafts.map((d) => d.ok)).toEqual(sends.map(() => 1));
  const replies = await sql<{ draft: string | null; text: string | null }[]>`
    SELECT params->>'draft_id' AS draft, params->>'text' AS text FROM actions WHERE type = 'chat.send' ORDER BY created_at`;
  expect(replies).toEqual(drafts.map((d) => ({ draft: d.id, text: d.text })));

  // Every execution finished, auto (D-318). A reply runs at most once: sent, or (a crash between the claim and the send)
  // reconciled `not_sent` and never re-sent (§9.6). The commitment is recorded once.
  const execs = await sql<{ type: string; status: string; kind: string; error: string | null; text: string | null }[]>`
    SELECT a.type, e.status, e.authorization_kind AS kind, e.error, a.params->>'text' AS text
    FROM executions e JOIN actions a ON a.id = e.action_id
    WHERE e.authorization_kind <> 'builtin' ORDER BY a.created_at, a.seq`;
  expect([...new Set(execs.map((e) => e.kind))]).toEqual(['auto']);
  expect(execs.filter((e) => ['queued', 'executing', 'unknown'].includes(e.status))).toEqual([]);
  // A crash at any point can land while the outbox is between its claim and the send (it runs next to the jobs): the
  // reply is then reconciled `not_sent` the same way; without a crash, every reply is sent.
  const notSent = execs.filter((e) => e.type === 'chat.send' && e.status !== 'succeeded');
  expect(notSent.map((e) => e.error)).toEqual(notSent.map(() => 'reconcile:not_sent'));
  expect(notSent.length).toBeLessThanOrEqual(s.crashAt === null ? 0 : 1);
  const sent = execs.filter((e) => e.type === 'chat.send' && e.status === 'succeeded').map((e) => e.text);
  expect(sent.length + notSent.length).toBe(sends.length);
  expect((await sql<{ text: string }[]>`SELECT channel, thread_key, text FROM sim_outbox ORDER BY id`))
    .toEqual(sent.map((text) => ({ channel: 'runtime', thread_key: threadKey, text })));
  expect(execs.filter((e) => e.type === 'commitment.record').map((e) => e.status)).toEqual(['succeeded']);
  expect(await sql`SELECT side, text, thread_key FROM commitments WHERE source_event IS NULL`).toEqual([{ side: 'me', text: COMMITMENT, thread_key: threadKey }]);
  // Bound claims (D-58): one for the commitment's proposal, never duplicated by a re-run; it stays `proposed` for the
  // owner (an auto send confirms nothing, G9), and the commitment points at it.
  const bound = await sql<{ proposal_id: string; status: string; current_id: string }[]>`
    SELECT pc.proposal_id, c.status, c.id AS current_id FROM proposal_claims pc
    JOIN claims b ON b.id = pc.claim_id JOIN claims c ON c.lineage_id = b.lineage_id AND upper_inf(c.recorded)`;
  expect(bound.map((b) => b.proposal_id)).toEqual(proposals.filter((p) => p.type === 'commitment.record').map((p) => p.id));
  expect(await count(sql`SELECT count(DISTINCT lineage_id)::int AS n FROM claims WHERE kind = 'commitment'`)).toBe(1);
  expect(bound[0]?.status).toBe('proposed');
  expect(await sql`SELECT claim_id FROM commitments WHERE source_event IS NULL`).toEqual([{ claim_id: bound[0]?.current_id }]);

  // The first session's knowledge file, committed once by orch whatever crashed (D-342), and the index at that commit.
  const knowledge = join(dataDir, 'knowledge');
  const gitOut = (...args: string[]): string => execFileSync('git', ['-C', knowledge, ...args], { encoding: 'utf8' }).trim();
  const [commitJob] = await sql<{ message: string }[]>`
    SELECT DISTINCT payload->>'message' AS message FROM jobs WHERE task = 'knowledge.commit'`;
  expect(commitJob?.message).toMatch(/^inbound [0-9a-f-]{36}$/);
  expect(gitOut('log', '--format=%s', '--', NOTE_PATH)).toBe(commitJob?.message);
  expect(gitOut('status', '--porcelain', '--', NOTE_PATH)).toBe('');
  expect(gitOut('show', `HEAD:${NOTE_PATH}`)).toBe(NOTE_TEXT.trim());
  expect(await sql`SELECT head FROM knowledge_index`).toEqual([{ head: gitOut('rev-parse', 'HEAD') }]);

  // The owner conversation's note, written and committed once whatever crashed (D-343).
  const [thread] = await sql<{ id: string; noted: boolean }[]>`
    SELECT id::text, note_committed_at IS NOT NULL AS noted FROM threads WHERE agent_id = 'main' AND surface = 'chat'`;
  expect(thread?.noted).toBe(true);
  expect(await count(sql`SELECT count(*)::int AS n FROM runs WHERE agent_id = 'recap' AND trigger_kind = 'thread' AND status = 'ok'`)).toBe(1);
  const notePaths = gitOut('ls-files', 'notes/').split('\n').filter((p) => p !== '' && p !== 'notes/.gitkeep');
  const threadNote = notePaths.filter((p) => p.endsWith(`/thread-${thread?.id}.md`));
  expect(threadNote).toEqual([expect.stringMatching(new RegExp(`^notes/\\d{4}-\\d{2}-\\d{2}/thread-${thread?.id}\\.md$`))]);
  expect(gitOut('log', '--format=%s', '--', threadNote[0] ?? 'notes/')).toBe(`thread ${thread?.id} note`);
  expect(gitOut('status', '--porcelain', '--', 'notes/')).toBe('');
  expect(gitOut('show', `HEAD:${threadNote[0]}`)).toContain(`## Summary\n\n${NOTE_SUMMARY}`);
  // Each inbound session's note, committed once (D-344); no other note.
  const handled = (await sql<{ ev: string }[]>`
    SELECT trigger_ref AS ev FROM runs WHERE agent_id = 'main' AND trigger_kind = 'inbound' AND status = 'ok'`).map((r) => r.ev).sort();
  expect(handled.length).toBeGreaterThan(0);
  const inboundNotes = notePaths.filter((p) => !threadNote.includes(p));
  expect(inboundNotes.map((p) => /\/inbound-([0-9a-f-]{36})\.md$/.exec(p)?.[1]).sort()).toEqual(handled);
  for (const p of inboundNotes) {
    expect(gitOut('log', '--format=%s', '--', p)).toBe(`inbound ${/inbound-([0-9a-f-]{36})/.exec(p)?.[1]} note`);
    expect(gitOut('show', `HEAD:${p}`)).toContain('## Summary\n\nInbound: ');
  }

  // The rolling conversation (D-345): one part over its first two turns, whatever crashed (a re-run of the turn finds its
  // part), one recap run for it, and its turn answered once, on a fresh session.
  const [rolling] = await sql<{ id: string; parts: unknown }[]>`
    SELECT id::text, parts FROM threads WHERE agent_id = 'main' AND surface = 'telegram'`;
  expect(readParts(rolling?.parts)).toEqual([expect.objectContaining({ n: 1, upto_seq: 2, reason: 'context', tokens: 140_000 })]);
  expect(readParts(rolling?.parts)[0]?.note).toContain(NOTE_SUMMARY);
  expect(await count(sql`SELECT count(*)::int AS n FROM runs WHERE agent_id = 'recap' AND trigger_kind = 'thread_part' AND status = 'ok'`)).toBe(1);
  expect(await sql`SELECT author, text FROM messages WHERE thread_id = ${rolling?.id ?? null} ORDER BY seq`)
    .toEqual([...ROLLING_TURNS, ['owner', ROLLING_ASK], ['agent', ROLLING_REPLY]].map(([author, text]) => ({ author, text })));
  expect(await sql`SELECT engine_session_id FROM threads WHERE id = ${rolling?.id ?? null}`).toEqual([{ engine_session_id: null }]);

  // History (D-349): Alex's message from before the activation, never Q-read nor handled, absorbed by one run merged
  // once whatever crashed (the watermark names it); its candidate in the merge; its commitment and its ask stored once.
  const [history] = await sql<{ id: string }[]>`SELECT id::text FROM events WHERE text = ${HISTORY_TEXT}`;
  expect(await sql`SELECT stage FROM event_stages WHERE event_id = ${history?.id ?? null} ORDER BY stage`)
    .toEqual([{ stage: 'absorb' }, { stage: 'normalize' }, { stage: 'route' }]);
  const absorbRuns = await sql<{ ref: string; key: string }[]>`
    SELECT trigger_ref::text AS ref, context_manifest->>'key' AS key FROM runs WHERE trigger_kind = 'absorb' AND status = 'ok'`;
  expect(absorbRuns).toHaveLength(1);
  const merges = gitOut('log', '--merges', '--format=%s').split('\n');
  expect(merges.filter((m) => m.startsWith('absorb '))).toEqual([expect.stringMatching(/^absorb absorb\/sim\/\S+: merge 1 message up to [0-9a-f]{12}$/)]);
  expect((JSON.parse(gitOut('show', 'HEAD:.sbrain/watermarks.json')) as Record<string, { run?: string }>)[absorbRuns[0]?.key ?? '']?.run)
    .toBe(absorbRuns[0]?.ref);
  const absorbed = gitOut('log', '--merges', '--grep=^absorb ', '--format=%H');
  expect(JSON.parse(gitOut('show', `${absorbed}:.observations/${absorbRuns[0]?.ref}.jsonl`))).toMatchObject({
    text: HISTORY_FILE.trim(), evidence: [{ id: history?.id }],
  });
  expect(gitOut('branch', '--list', 'absorb/*')).toBe('');
  expect(await sql`SELECT side, text, source_event::text AS event FROM commitments WHERE source_event IS NOT NULL`)
    .toEqual([{ side: 'them', text: HISTORY_COMMITMENT, event: history?.id }]);
  expect(await sql`SELECT result->'asks' AS asks FROM event_stages WHERE event_id = ${history?.id ?? null} AND stage = 'absorb'`)
    .toEqual([{ asks: [{ index: 0, text: HISTORY_ASK, triage: 'brief', reason: 'unanswered' }] }]);

  // The knowledge curator (D-346): one merge whatever crashed, MEMORY.md as its session left it, the watermark in the
  // merge: every note at HEAD is at or before it (none past it unmerged), and its worktree and branch are gone.
  expect(merges.filter((m) => m.startsWith('curator '))).toEqual([expect.stringMatching(/^curator root: merge \d+ notes? up to [0-9a-f]{12}$/)]);
  expect(gitOut('show', 'HEAD:MEMORY.md')).toBe(CURATOR_MEMORY.trim());
  const mark = (JSON.parse(gitOut('show', 'HEAD:.sbrain/watermarks.json')) as { root?: { commit?: string } }).root?.commit ?? '';
  expect(gitOut('ls-tree', '-r', '--name-only', mark, '--', 'notes/')).toBe(gitOut('ls-tree', '-r', '--name-only', 'HEAD', '--', 'notes/'));
  expect(gitOut('branch', '--list', 'curator/*')).toBe('');
  expect(existsSync(join(dataDir, 'curator', 'root'))).toBe(false);
  expect(await count(sql`SELECT count(*)::int AS n FROM runs WHERE agent_id = 'curator' AND trigger_kind = 'curator' AND status = 'ok'`)).toBe(1);

  // Nothing failed, nothing left running or open.
  expect(await sql`SELECT task, last_error FROM jobs WHERE status <> 'done'`).toEqual([]);
  expect(await sql`SELECT agent_id FROM sessions WHERE closed_at IS NULL AND revoked_at IS NULL`).toEqual([]);
  expect(await sql`SELECT agent_id FROM runs WHERE status IN ('queued', 'running')`).toEqual([]);
  expect(await sql`SELECT agent_id, trigger_kind FROM runs WHERE status = 'ok'
                   GROUP BY agent_id, trigger_kind, trigger_ref HAVING count(*) > 1`).toEqual([]);
}

// ─────────────────────────────── the scenarios ───────────────────────────────

describe.skipIf(SKIP).concurrent('S-crash: kill -9 at every crash point → exactly-once end state', () => {
  it('every crash point name parses, and an unknown one is refused', () => {
    for (const p of CRASH_POINTS) globalExpect(parseCrashAt(`${p}:2`)).toEqual({ name: p, nth: 2 });
    globalExpect(() => parseCrashAt('orch.nowhere')).toThrow(/unknown crash point/);
    globalExpect(CRASH_POINTS.length).toBeGreaterThanOrEqual(20); // 17 with the Writer path (D-334), 18 with commits (D-342), 20 with notes (D-343), 21 with rollover (D-345), 23 with the curator (D-346), 24 with the absorb pass (D-349), 26 with the review cards (D-353)
  });

  it(`≥ 40 distinct crash scenarios, the nth variants drawn with seed ${SEED} (SBRAIN_CRASH_SEED)`, () => {
    const crashes = SCENARIOS.flatMap((s) => crashKey(s) ?? []);
    globalExpect(new Set(crashes).size).toBe(crashes.length);
    globalExpect(crashes.length).toBeGreaterThanOrEqual(40);
    const pools = FLOWS.map((f) => candidates(f, new Set(FIXED.flatMap((s) => crashKey(s) ?? []))).length);
    globalExpect(SCENARIOS.filter((s) => s.drawn === true)).toHaveLength(pools.reduce((n, size) => n + Math.min(size, RANDOM_DRAWS), 0));
    // Every point is in the table (the traced runs check the counts); the draw depends on the seed alone.
    for (const p of CRASH_POINTS) globalExpect(HITS.followUp[p] ?? 0, p).toBeGreaterThanOrEqual(HITS.main[p] ?? 0);
    // Every live point is reached by the main flow, and each fixed scenario's flow reaches its point.
    for (const p of CRASH_POINTS) globalExpect(HITS.main[p] ?? 0, p).toBeGreaterThanOrEqual(1);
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
      // Send mode review (D-353): the world seeds auto; this flow reviews every reply.
      await db.sql`UPDATE owner_settings SET value = '"review"' WHERE key = 'send_mode'`;
      const tapped = new Set<string>();
      let nextUpdate = 1;
      let followedUp = flowOf(s) !== 'followUp';
      let firstEvent = '';
      let historySaid = false;
      // History (D-349): what Alex said before the sim source's activation is absorbed, never Q-read.
      await db.sql`UPDATE sources SET activated_at = ${T} WHERE id = 'sim'`;
      const play = async (): Promise<void> => {
        // The owner taps Send twice on each review card once it is delivered (D-353): the second tap, and a tap Telegram
        // redelivers after a crash, send nothing more.
        const cards = await db.sql<{ draft: string; msg: string }[]>`
          SELECT d.id::text AS draft, n.telegram_msg_id AS msg FROM notifications n
            JOIN message_drafts d ON n.dedup_key = 'send:' || d.id::text
          WHERE n.kind = 'send' AND n.telegram_msg_id IS NOT NULL AND d.review = 'waiting'`;
        for (const c of cards) {
          if (tapped.has(c.draft)) continue;
          tapped.add(c.draft);
          for (let i = 0; i < 2; i++) {
            const id = nextUpdate++;
            tg.queue.push({ update_id: id, callback_query: { id: `tap${id}`, from: { id: OWNER, first_name: 'owner' }, chat_instance: 'ci',
              data: `v5:s:${c.draft.replaceAll('-', '')}`, message: { message_id: Number(c.msg), date: 1, chat: { id: OWNER, type: 'private' } } } });
          }
        }
        // A notification waits for its decision window (INTERFACE.md §11.3): fast-forward the child's clock to it, as the main
        // flow's step 9 does (orch reads the offset every outbox tick). Only while the child is quiet, so the clock never
        // moves under a stage that is still running.
        await db.sql`
          UPDATE sim_clock SET offset_ms = 1000 + (SELECT ceil(extract(epoch FROM min(deliver_at) - now()) * 1000)::bigint
            FROM notifications WHERE delivery = 'window' AND delivered_at IS NULL)
          WHERE id AND EXISTS (SELECT 1 FROM notifications WHERE delivery = 'window' AND delivered_at IS NULL
                               AND deliver_at > now() + offset_ms * interval '1 millisecond')
            AND NOT EXISTS (SELECT 1 FROM jobs WHERE status IN ('queued', 'running'))`;
        if (!followedUp && firstEvent !== '') {
          // The first inbound session ended, its two actions ran and its knowledge commit and note too: Alex asks again in the
          // thread (a later message does not stop actions that already ran, so the end state does not depend on the
          // outbox's pace; the first note is released before the follow-up's session writes the second).
          const [ready] = await db.sql`
            SELECT 1 WHERE EXISTS (SELECT 1 FROM runs WHERE agent_id = 'main' AND trigger_kind = 'inbound' AND status = 'ok')
              AND (SELECT count(*) FROM executions WHERE status NOT IN ('queued', 'executing')) >= 2
              AND NOT EXISTS (SELECT 1 FROM executions WHERE status IN ('queued', 'executing'))
              AND NOT EXISTS (SELECT 1 FROM jobs WHERE task IN ('knowledge.commit', 'note') AND status IN ('queued', 'running'))`;
          if (!ready) return;
          followedUp = true;
          await simSay(db.sql, { as: 'alex', channel: 'runtime', thread: firstEvent, text: FOLLOW_UP, at: new Date(T.getTime() + 30_000) });
          return;
        }
        // Everything else is done: a message from before the activation arrives (Alex's, the day before), and is absorbed
        // (D-349); then tonight's knowledge curator run on the root (D-346), enqueued as its timer would.
        if (followedUp && !historySaid) {
          const [quietNow] = await db.sql`
            SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE status IN ('queued', 'running'))
              AND NOT EXISTS (SELECT 1 FROM executions WHERE status IN ('queued', 'executing'))
              AND (SELECT count(*) FROM runs WHERE agent_id = 'main' AND trigger_kind = 'inbound' AND status = 'ok') = ${sessionsOf(flowOf(s))}`;
          if (!quietNow) return;
          historySaid = true;
          await simSay(db.sql, { as: 'alex', channel: 'runtime', text: HISTORY_TEXT, at: HISTORY_AT });
          return;
        }
        if (followedUp) {
          await db.sql`
            INSERT INTO jobs (task, payload, job_key)
            SELECT 'curator', ${db.sql.json({ root: 'root', date: T.toISOString().slice(0, 10) })}, ${`curator:root:${T.toISOString().slice(0, 10)}`}
            WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE task = 'curator')
              AND NOT EXISTS (SELECT 1 FROM jobs WHERE status IN ('queued', 'running'))
              AND NOT EXISTS (SELECT 1 FROM executions WHERE status IN ('queued', 'executing'))
              AND EXISTS (SELECT 1 FROM jobs WHERE task = 'absorb' AND status = 'done')
              AND (SELECT count(*) FROM runs WHERE agent_id = 'main' AND trigger_kind = 'inbound' AND status = 'ok') = ${sessionsOf(flowOf(s))}`;
        }
      };

      let child = await start(s.crashAt);
      // An owner conversation with the main agent, ended: its recap and its note run next to the inbound flow (D-343).
      const thread = await openThread(db.sql, { agentId: 'main', surface: 'chat', mode: 'discuss', domain: 'synthetic', projectId: null });
      for (const [author, text] of OWNER_TURNS) await appendMessage(db.sql, thread, { author, text });
      await enqueueThreadClose(db.sql, thread);
      // An open owner conversation whose last turn filled 70% of the window (a ledger row on that turn's session, as the
      // proxy writes it): the owner's next message rolls it over (D-345). A Telegram one: a web turn's open owner session
      // would hold the inbound session's note for the owner (the notifier's implicit focus, §11.3) past the harness's wait.
      const rolling = await openThread(db.sql, { agentId: 'main', surface: 'telegram', mode: 'discuss', domain: 'synthetic', projectId: null });
      const asked: { id: string }[] = [];
      for (const [author, text] of ROLLING_TURNS) {
        const m = await appendMessage(db.sql, rolling, { author, text });
        if (author === 'owner') asked.push(m);
      }
      const earlier = await openSession(db.sql, { registry: m0Registry(), timeZone: 'UTC' }, { agentId: 'main', domain: 'synthetic',
        originChannel: 'telegram', priority: 'owner' });
      await closeSession(db.sql, earlier.id);
      await db.sql`INSERT INTO runs (session_id, agent_id, runtime, trigger_kind, trigger_ref, tree_id, prompt_bundle_sha, context_manifest, status)
        VALUES (${earlier.id}, 'main', 'agent', 'message', ${asked[0]?.id ?? null}, ${asked[0]?.id ?? null}, ${'0'.repeat(64)}, '{}', 'ok')`;
      await db.sql`INSERT INTO ledger (session_id, provider, model, kind, tokens, usage)
        VALUES (${earlier.id}, 'anthropic', 'claude-opus-5-5', 'settle', 1, ${db.sql.json({ input_tokens: 140_000 })})`;
      await db.sql`UPDATE threads SET engine_session_id = '01890000-0000-7000-8000-00000000e551' WHERE id = ${rolling}`;
      const ask = await appendMessage(db.sql, rolling, { author: 'owner', text: ROLLING_ASK });
      await enqueue(db.sql, 'lead.turn', { thread_id: rolling, message_id: ask.id }, { jobKey: `thread:${rolling}:turn:${ask.id}`, maxAttempts: 2 });
      const said = await simSay(db.sql, { as: 'alex', channel: 'runtime', text: TEXT, at: T, dup: true });
      firstEvent = said.id;
      expect(said.deliveries[1]).toBeNull(); // the duplicate delivery is dropped

      if (s.crashAt !== null) {
        const spec = parseCrashAt(s.crashAt);
        let died: { code: number | null; signal: NodeJS.Signals | null } | null = null;
        void child.exited.then((e) => { died = e; });
        await waitFor(`the crash at ${s.crashAt}`, async () => {
          if (died) return true;
          if (await finished(db.sql, flowOf(s))) {
            // A point right after the last write commits before the kill lands: give the exit a moment.
            await Promise.race([child.exited, new Promise((r) => setTimeout(r, 3000))]);
            if (!died) throw new Error(`the flow finished without reaching ${s.crashAt}`);
          }
          return false;
        }, 30_000, play);
        expect(died).toEqual({ code: null, signal: 'SIGKILL' });
        expect(child.stderr()).toContain(`sbrain: crash point ${spec?.name}:${spec?.nth}`);
        child = await start(null);
      }

      await waitFor('the exactly-once end state', () => finished(db.sql, flowOf(s)), 30_000, play);
      if (s.trace) {
        // A point right after the last write fires just after the end state is visible: let its line arrive.
        await new Promise((r) => setTimeout(r, 500));
        const observed = tracedHits(child.stderr());
        const sorted = Object.fromEntries(Object.entries(observed).sort(([a], [b]) => a.localeCompare(b)));
        expect(observed, `the hit table (HITS.${s.trace}) no longer matches the code: update it to ${JSON.stringify(sorted)}`)
          .toEqual(HITS[s.trace]);
      }
      await assertExactlyOnce(expect, db.sql, tg, said.threadKey, s, dataDir);

      // Re-enqueue of completed job keys: every done job again, with the same task, payload and key.
      expect(await reenqueueDone(db.sql)).toBeGreaterThanOrEqual(4);
      await waitFor('the re-enqueued jobs', () => quiet(db.sql), 30_000);
      await assertExactlyOnce(expect, db.sql, tg, said.threadKey, s, dataDir);

      child.proc.kill('SIGTERM');
      expect(await child.exited).toEqual({ code: 0, signal: null });
      // No session works in a worktree in this flow (the main agent's directory is its own, D-325).
      expect(existsSync(join(dataDir, 'worktrees'))).toBe(false);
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
