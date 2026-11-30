// The M0 main flow through `sbrain serve` (ROADMAP.md §15.1; issue #15), as a regression test: the real composition
// (startServe: metering proxy, gate MCP endpoint, orch with the real ports, cockpit, halt watcher) on a fresh database,
// with the step traffic replayed from the live demo run's cassettes (fixtures/synthetic/cassettes/main-flow/, stable
// ids, D-TBD-int-3), the fixture Lead answering through the real MCP endpoint with the live Lead's reply, and a mock
// Telegram Bot API. The owner's tap is simulated as the callback update Telegram would deliver.
//
//   1. main flow (the live run 3 replayed): sim say (+ duplicate) → normalize → route → Q-read → case (deadline
//      Fri 18:00) → forced consult → Lead → cos.case → Writer (first draft flagged by the draft check, second kept)
//      → proposal → card in Telegram → tap Approve → outbox → sim_outbox → case done. Live, the CoS chose to ask Alex
//      which strategy he meant before committing, so this bundle is chat.send only.
//   2. S-stale: approve, then Alex writes again before the outbox runs → bundle invalidated → recheck (revision 1,
//      scripted CoS: reply + commitment.record) → new card → approve → only the new text is sent, the commitment is
//      recorded
//
// The recheck's CoS and Writer calls were not part of the live run; they fall back to a scripted fake engine (the
// main flow asserts that it needed none).

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { SYNTHETIC_LABEL } from '../src/cockpit/cockpit.js';
import { telegramBotApi, type TgUpdate } from '../src/cockpit/telegram.js';
import { simSay } from '../src/conn/sim.js';
import { OffsetClock } from '../src/core/clock.js';
import type { JsonObject } from '../src/core/hash.js';
import type { CosCaseOutput, QReadOutput } from '../src/core/protocol.js';
import { buildSyntheticRepo, mirrorDir } from '../src/harness/repo.js';
import { outboxTick } from '../src/orch/start.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { createCassetteEngine } from '../src/runner/cassette.js';
import { StepError, type StepEngine } from '../src/runner/engine.js';
import { createFakeEngine } from '../src/runner/fake.js';
import { startServe, type Served } from '../src/serve.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { MOCK_TOKEN, TelegramBotMock } from './support/telegram-bot-mock.js';

const FIXTURES = fileURLToPath(new URL('../../fixtures/synthetic/', import.meta.url));
const CASSETTES = join(FIXTURES, 'cassettes', 'main-flow');
const LIVE = JSON.parse(readFileSync(join(FIXTURES, 'steps', 'main-flow-live.json'), 'utf8')) as
  { occurredAt: string; leadReply: JsonObject };
const MAIN = JSON.parse(readFileSync(join(DEFAULT_WORLD_DIR, 'scenarios', 'main-flow.json'), 'utf8')) as
  { steps: { say: { text: string } }[] };
const TEXT = MAIN.steps[0]?.say.text ?? '';
const T = new Date(LIVE.occurredAt);
const OWNER = 4242;
const DEADLINE = '2026-12-04T17:00:00.000Z'; // Fri 4 Dec 18:00 Paris

/** Cassettes first; a miss (the S-stale recheck, never part of the live run) goes to the scripted fake. */
function replayThenFake(): { engine: StepEngine; fakeCalls: () => string[] } {
  const replay = createCassetteEngine({ dir: CASSETTES, mode: 'replay', stableIds: true });
  const fake = createFakeEngine({
    qreader: (input) => {
      const { event, candidates } = input as { event: { text: string }; candidates: { projects: { id: string }[] } };
      if (event.text !== TEXT) {
        return { v: 1, kind: 'fyi', topic: 'technical', project: null, project_confidence: 0, people: [], asks: [], commitments: [],
          claimed_urgency: 'none', gist: 'A follow-up in the thread.' } satisfies QReadOutput;
      }
      const q: QReadOutput = { v: 1, kind: 'request', topic: 'technical', project: candidates.projects[0]?.id ?? null,
        project_confidence: 0.9, people: [], asks: [{ text: 'Support the new scheduling strategy by Friday.',
          quote: 'Could we support the new scheduling strategy by Friday?', explicitness: 'explicit', addressee_hint: 'group',
          due_text: 'by Friday' }], commitments: [], claimed_urgency: 'soon', gist: 'Alex asks for the new strategy by Friday.' };
      return q;
    },
    cos: (input) => {
      const recheck = (input as { recheck: unknown }).recheck !== null;
      const out: CosCaseOutput = { v: 1, decision: 'propose', what: 'Reply to Alex about the scheduling strategy and the weighted one',
        why: recheck ? 'Alex added the weighted strategy; the earlier card is void' : 'Alex needs it for the demo',
        recommend: 'Approve the reply and record the commitment',
        content_spec: { v: 1, recipient: 'alex', lang: 'en', register: 'pro', facts: ['feasible', 'weighted is a second strategy'],
          commitments: [{ what: 'Support the new scheduling strategy', due_text: null, use_ask_deadline: true }],
          plain_draft: 'Yes for the new strategy by Friday; the weighted one is a separate piece of work.' },
        issue: null };
      return out;
    },
    writer: () => ({ v: 1, text: 'Yes for the new strategy by Friday. The weighted one is a separate piece of work.' }),
  });
  const calls: string[] = [];
  return {
    fakeCalls: () => calls,
    engine: {
      name: 'replay-then-fake',
      async run(spec, auth) {
        try {
          return await replay.run(spec, auth);
        } catch (err) {
          if (!(err instanceof StepError && err.code === 'cassette_miss')) throw err;
          calls.push(spec.agent);
          return fake.run(spec, auth);
        }
      },
    },
  };
}

async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe.skipIf(!TEST_DB_URL)('sbrain serve: the M0 main flow end to end (cassettes, fixture Lead, mock Telegram)', () => {
  let tmp: string;
  let tg: TelegramBotMock;
  let updateId = 1;

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'sbrain-serve-'));
    tg = new TelegramBotMock(OWNER);
    tg.pollDelayMs = 50;
    await tg.start();
  });
  afterAll(async () => {
    await tg.stop();
    rmSync(tmp, { recursive: true, force: true });
  });

  /** A fresh database with the world and the repo mirror, and serve running on it at the live run's time. */
  async function boot(name: string, outboxMs: number): Promise<{ db: FreshDb; served: Served; fakeCalls: () => string[]; dataDir: string }> {
    const db = await freshDb();
    const dataDir = join(tmp, name);
    const mirrors = join(dataDir, 'mirrors');
    const world = await loadWorld(DEFAULT_WORLD_DIR);
    await seedWorld(db.sql, world);
    await buildSyntheticRepo(join(FIXTURES, 'repos', 'runtime-synth'), mirrorDir(mirrors, 'test-org/runtime-synth'));
    // The clock stands at the live run's message time, so the deadline and respond_by come out as they did live.
    const offset = T.getTime() + 60_000 - Date.now();
    await db.sql`INSERT INTO sim_clock (id, offset_ms) VALUES (true, ${offset})
                 ON CONFLICT (id) DO UPDATE SET offset_ms = EXCLUDED.offset_ms`;
    const { engine, fakeCalls } = replayThenFake();
    const served = await startServe({
      sql: db.sql, env: 'dev', log: { debug() {}, info() {}, warn() {}, error() {} }, clock: new OffsetClock(offset),
      haltSentinel: join(dataDir, 'halt', 'HALT'), dataDir, mirrorsDir: mirrors, stepEngine: engine,
      leadEngine: { kind: 'fixture', reply: LIVE.leadReply },
      proxy: { host: '127.0.0.1', port: 0, googleApiKey: null }, mcp: { host: '127.0.0.1', port: 0 },
      telegram: { api: telegramBotApi({ token: MOCK_TOKEN, baseUrl: tg.baseUrl }), ownerId: OWNER, ownerChatId: OWNER },
      orch: { pollMs: 25, outboxMs, sweepMs: 3_600_000 },
    });
    return { db, served, fakeCalls, dataDir };
  }

  const say = (db: FreshDb, text: string, opts: { dup?: boolean; thread?: string } = {}) =>
    simSay(db.sql, { as: 'alex', channel: 'runtime', text, at: T, dup: opts.dup ?? false, thread: opts.thread ?? null });

  /** The card Telegram got for a proposal: its message id and the Approve button's data. */
  async function cardFor(proposalId: string) {
    const hex = proposalId.replaceAll('-', '');
    const msg = await until('the card in Telegram', async () => tg.calls.find((c) => c.method === 'sendMessage'
      && JSON.stringify(c.params['reply_markup'] ?? {}).includes(hex)));
    const buttons = (msg.params['reply_markup'] as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard.flat();
    return { text: String(msg.params['text']), approve: buttons[0]?.callback_data ?? '', all: buttons };
  }

  function tap(data: string, messageId: number): void {
    const u: TgUpdate = { update_id: updateId++, callback_query: { id: `cq${updateId}`, from: { id: OWNER, first_name: 'Owner' },
      chat_instance: 'ci', data, message: { message_id: messageId, date: Math.floor(Date.now() / 1000), chat: { id: OWNER, type: 'private' } } } };
    tg.queue.push(u);
  }

  it('main flow: a real card reaches Telegram; the tap executes the bundle and the case is done', async () => {
    const { db, served, fakeCalls } = await boot('main', 100);
    try {
      const said = await say(db, TEXT, { dup: true });
      expect(said.deliveries[1]).toBeNull(); // the duplicate delivery is dropped

      const c = await until('the proposed case', async () => (await db.sql<{ id: string; state: string; deadline: Date; respond_by: Date;
        consult_status: string }[]>`SELECT id, state, deadline, respond_by, consult_status FROM cases WHERE thread_key = ${said.threadKey}
        AND state = 'proposed'`)[0]);
      expect(c.deadline.toISOString()).toBe(DEADLINE);
      expect(c.consult_status).toBe('answered');
      const [stage] = await db.sql<{ result: { asks: { addressee: string; triage: string; reason: string }[] } }[]>`
        SELECT s.result FROM event_stages s JOIN events e ON e.id = s.event_id WHERE e.thread_key = ${said.threadKey} AND s.stage = 'qread'`;
      expect(stage?.result.asks).toEqual([expect.objectContaining({ addressee: 'owner', triage: 'case' })]);
      const runs = await db.sql<{ agent_id: string; status: string }[]>`SELECT agent_id, status FROM runs ORDER BY started_at`;
      expect(runs.map((r) => `${r.agent_id}:${r.status}`)).toEqual(['qreader:ok', 'pl:runtime:ok', 'cos:ok', 'writer:ok']);
      expect(fakeCalls()).toEqual([]); // every step of the main flow came from the live run's cassettes

      // The Lead answered through the real MCP endpoint, as a callee of the CoS session, and its session is closed.
      const [reply] = await db.sql<{ body: JsonObject; closed: Date | null }[]>`
        SELECT m.body, s.closed_at AS closed FROM agent_messages m JOIN sessions s ON s.id = m.from_session
        WHERE m.kind = 'consult.reply'`;
      expect(reply?.body).toMatchObject({ v: 1, verdict: LIVE.leadReply['verdict'] });
      expect(reply?.closed).toBeInstanceOf(Date);

      // The proposal: the live CoS asked Alex to confirm the strategy before committing (no commitment.record), and
      // the Writer's second draft is on it: the first said "I commit to Friday", which the draft check refused.
      const [p] = await db.sql<{ id: string; status: string }[]>`SELECT id, status FROM proposals WHERE case_id = ${c.id}`;
      const actions = await db.sql<{ type: string; params: JsonObject }[]>`SELECT type, params FROM actions WHERE proposal_id = ${p!.id} ORDER BY seq`;
      expect(actions.map((a) => a.type)).toEqual(['chat.send']);
      expect(actions[0]?.params).toMatchObject({ channel: 'runtime', thread_key: said.threadKey });
      expect(String(actions[0]?.params['text'])).not.toMatch(/i commit/i);
      const [writer] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM runs WHERE agent_id = 'writer' AND status = 'ok'`;
      expect(writer?.n).toBe(1); // no CoS fallback

      // The card in Telegram: labelled synthetic, bound to the gate's rendered hash, recorded on the notification.
      const card = await cardFor(p!.id);
      expect(card.text.startsWith(SYNTHETIC_LABEL)).toBe(true);
      expect(card.all.map((b) => b.text)).toEqual(['Approve', 'Reject', 'Not needed']);
      const n = await until('the delivery record', async () => (await db.sql<{ telegram_msg_id: string | null }[]>`
        SELECT telegram_msg_id FROM notifications WHERE proposal_id = ${p!.id} AND delivered_at IS NOT NULL`)[0]);
      expect(served.gate.timeZone).toBe('Europe/Paris');

      // The owner taps Approve (simulated); the outbox executes and the case follows.
      tap(card.approve, Number(n.telegram_msg_id));
      await until('case done', async () => (await db.sql`SELECT 1 FROM cases WHERE id = ${c.id} AND state = 'done'`)[0]);
      const [ap] = await db.sql<{ channel: string }[]>`SELECT channel FROM approvals WHERE proposal_id = ${p!.id}`;
      expect(ap?.channel).toBe('telegram');
      const sent = await db.sql<{ channel: string; thread_key: string; text: string }[]>`SELECT channel, thread_key, text FROM sim_outbox`;
      expect(sent).toEqual([{ channel: 'runtime', thread_key: said.threadKey, text: String(actions[0]?.params['text']) }]);
      expect((await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM commitments`)[0]?.n).toBe(0);
      await until('the card edited to the outcome', async () => tg.calls.find((x) => x.method === 'editMessageText'
        && String(x.params['text']).endsWith('Approved in Telegram.')));
      const [broken] = await db.sql<{ v: string | null }[]>`SELECT audit_verify()::text AS v`;
      expect(broken?.v).toBeNull();
    } finally {
      await served.stop();
      await db.drop();
    }
  }, 60_000);

  it('S-stale: Alex writes again after the approval, before the outbox runs; the recheck sends only the new answer', async () => {
    const { db, served, fakeCalls } = await boot('stale', 3_600_000); // outbox held: it runs only when called below
    const outbox = () => outboxTick({ sql: db.sql, gate: served.gate, now: served.gate.now ?? (() => new Date()),
      steps: undefined as never });
    try {
      const said = await say(db, TEXT);
      const c = await until('the proposed case', async () => (await db.sql<{ id: string }[]>`
        SELECT id FROM cases WHERE thread_key = ${said.threadKey} AND state = 'proposed'`)[0]);
      const [p0] = await db.sql<{ id: string }[]>`SELECT id FROM proposals WHERE case_id = ${c.id}`;
      const card0 = await cardFor(p0!.id);
      const n0 = await until('delivered', async () => (await db.sql<{ telegram_msg_id: string }[]>`
        SELECT telegram_msg_id FROM notifications WHERE proposal_id = ${p0!.id} AND delivered_at IS NOT NULL`)[0]);
      tap(card0.approve, Number(n0.telegram_msg_id));
      await until('approved', async () => (await db.sql`SELECT 1 FROM proposals WHERE id = ${p0!.id} AND status = 'approved'`)[0]);

      // Alex posts again in the thread before anything executed: the approved bundle dies, the CoS rechecks.
      await simSay(db.sql, { as: 'alex', channel: 'runtime', thread: said.id, text: 'Actually, could it also cover the weighted strategy?',
        at: new Date(T.getTime() + 30_000) });
      const c1 = await until('the recheck proposed', async () => (await db.sql<{ revision: number }[]>`
        SELECT revision FROM cases WHERE id = ${c.id} AND state = 'proposed' AND revision = 1`)[0]);
      expect(c1.revision).toBe(1);
      expect((await db.sql<{ status: string }[]>`SELECT status FROM proposals WHERE id = ${p0!.id}`)[0]?.status).toBe('invalidated');
      // The follow-up's Q-read and the recheck's steps were never recorded live.
      expect([...fakeCalls()].sort()).toEqual(['cos', 'qreader', 'writer']);

      const [p1] = await db.sql<{ id: string }[]>`SELECT id FROM proposals WHERE case_id = ${c.id} AND status = 'pending'`;
      const card1 = await cardFor(p1!.id);
      const n1 = await until('delivered', async () => (await db.sql<{ telegram_msg_id: string }[]>`
        SELECT telegram_msg_id FROM notifications WHERE proposal_id = ${p1!.id} AND delivered_at IS NOT NULL`)[0]);
      tap(card1.approve, Number(n1.telegram_msg_id));
      await until('approved', async () => (await db.sql`SELECT 1 FROM proposals WHERE id = ${p1!.id} AND status = 'approved'`)[0]);
      await outbox();
      await until('case done', async () => (await db.sql`SELECT 1 FROM cases WHERE id = ${c.id} AND state = 'done'`)[0]);
      const sent = await db.sql<{ text: string }[]>`SELECT text FROM sim_outbox`;
      expect(sent.map((s) => s.text)).toEqual(['Yes for the new strategy by Friday. The weighted one is a separate piece of work.']);
      const [k] = await db.sql<{ side: string; due_at: Date; dated: boolean }[]>`SELECT side, due_at, dated FROM commitments`;
      expect(k).toMatchObject({ side: 'me', dated: true });
      expect(k?.due_at.toISOString()).toBe(DEADLINE); // the ask's deadline, from deadline.ts, never from a model
    } finally {
      await served.stop();
      await db.drop();
    }
  }, 60_000);
});
