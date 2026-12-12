// The pipeline end to end (ROADMAP.md §15.1; issues #8, #12, #83) with fakes for the injected interfaces (Q-reader,
// the inbound session's engine, Notifier) and the real gate: sim say (with a duplicate delivery) → normalize → route →
// qread → the inbound session (D-327; here a scripted main agent that replies with the seed's target and records the
// commitment) → propose (executes by default, D-241) → outbox. Plus the suggested tier mapping, the S-audit analog,
// the quote check, triage, crash re-runs and the Slack/Telegram normalizers and replies. The case pipeline's own tests
// went with it (D-329). Runs only with SBRAIN_TEST_DATABASE_URL.

import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_WORLD_DIR, runSim } from '../src/cli/sim.js';
import { simSay } from '../src/conn/sim.js';
import type { JsonObject } from '../src/core/hash.js';
import type { QReadOutput } from '../src/core/protocol.js';
import { gateRegistry } from '../src/gate/actions.js';
import { openSession, propose, sessionByToken, type GateDeps } from '../src/gate/gateway.js';
import { drainJobs, enqueue } from '../src/orch/jobs.js';
import type { AgentRunInput, AgentRunPort, NotificationToDeliver, QReadEvent } from '../src/orch/ports.js';
import { resolveRouteTarget, setConversationRoute } from '../src/orch/routing.js';
import { addresseeOf, suggestedTier as proposalTier, triage } from '../src/orch/stages.js';
import { outboxTick, pipelineHandlers, startOrch } from '../src/orch/start.js';
import { threadMessages, type OrchDeps } from '../src/orch/support.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { drafting } from './support/drafts.js';
import { FakeSlackSend } from './support/slack-api-mock.js';
import { FakeTelegramSend } from './support/telegram-send-mock.js';

const T0 = new Date('2026-12-01T09:02:00Z'); // Tue 10:02 Paris
const MAIN = JSON.parse(readFileSync(join(DEFAULT_WORLD_DIR, 'scenarios/main-flow.json'), 'utf8')) as {
  steps: { say: { text: string } }[];
  expect: { deadline: string; respond_by: string };
};
const MAIN_TEXT = MAIN.steps[0]?.say.text ?? '';

// ─────────────────────────────── fakes ───────────────────────────────

type QReadScript = (e: QReadEvent) => QReadOutput;
const fyi = (): QReadOutput => ({ v: 1, kind: 'fyi', topic: 'other', project: null, project_confidence: 0, people: [], asks: [],
  commitments: [], claimed_urgency: 'none', gist: 'fyi' });
const request = (quote: string, due: string | null, topic: QReadOutput['topic'] = 'technical', extra: Partial<QReadOutput> = {}): QReadOutput => ({
  v: 1, kind: 'request', topic, project: null, project_confidence: 0.5, people: [],
  asks: [{ text: quote.slice(0, 200), quote, explicitness: 'explicit', addressee_hint: 'owner', due_text: due }],
  commitments: [], claimed_urgency: 'normal', gist: 'an ask', ...extra,
});

/** What an inbound prompt's seed says (orch/inbound.ts inboundSeed). */
interface Seed {
  item: { event: string; author: string | null };
  reading: { asks: { deadline: string | null }[] } | null;
  reply: { type: string; params: Record<string, unknown> } | null;
}
const seedOf = (prompt: string): Seed => JSON.parse(/```json\n([\s\S]*?)\n```/.exec(prompt)?.[1] ?? 'null') as Seed;

class Fakes {
  qreadCalls: QReadEvent[] = [];
  sessions: AgentRunInput[] = [];
  delivered: NotificationToDeliver[] = [];
  script: QReadScript = () => fyi();
  /** The inbound session's reply text; null: it sends nothing. */
  replyText: (seed: Seed) => string | null = (seed) => `Hi ${seed.item.author ?? 'there'}, yes, we can do it.`;

  /** The main agent's inbound session (D-327): it replies to the seed's target (a drafted text, D-334) and records the commitment, once. */
  agentRun(sql: OrchDeps['sql'], gate: GateDeps): AgentRunPort {
    return {
      run: async (i) => {
        expect(i.sessionToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
        this.sessions.push(i);
        const seed = seedOf(i.prompt);
        const text = this.replyText(seed);
        if (text !== null && seed.reply) {
          const sid = await sessionByToken(sql, gate, i.sessionToken);
          const due = seed.reading?.asks.find((a) => a.deadline !== null)?.deadline ?? null;
          const thread = String(seed.reply.params['thread_key'] ?? seed.reply.params['conversation'] ?? '');
          const r = await propose(sql, gate, { sessionId: sid ?? '', what: 'Reply', why: 'Asked', recommend: 'Send', idem: `reply:${seed.item.event}`,
            actions: await drafting(sql, sid ?? '', [{ type: seed.reply.type, params: { ...seed.reply.params, text } },
              { type: 'commitment.record', params: { side: 'me', text: 'Do what was asked', due_at: due, thread_key: thread } }]) });
          expect(r.ok).toBe(true);
        }
        return { text: 'Handled.', engineSessionId: null };
      },
      missionWorkspace: async () => { throw new Error('no missions here'); },
    };
  }

  steps(sql: OrchDeps['sql'], gate: GateDeps): OrchDeps['steps'] {
    const unused = async (): Promise<never> => { throw new Error('not in this test'); };
    return {
      qreader: { classify: async (e) => { this.qreadCalls.push(e); return this.script(e); } },
      writer: { draft: unused },
      notifier: { deliver: async (n) => { this.delivered.push(n); return { status: 'sent' as const }; } },
      agentRun: this.agentRun(sql, gate),
    };
  }
}

describe('triage (§7.6 dispatch, pure)', () => {
  const at = new Date('2026-12-01T09:02:00Z');
  const ask = (addressee_hint: 'owner' | 'group' | 'other', explicitness: 'explicit' | 'implicit' = 'explicit') =>
    ({ text: 'can you rerun the nightly pipeline?', quote: 'can you rerun the nightly pipeline?', explicitness, addressee_hint, due_text: null });
  const route = (owner_member: boolean, project_id: string | null, method: 'channel' | 'thread' | 'sender' | null) =>
    ({ owner_member, project_id, method });
  const t = (a: ReturnType<typeof ask>, r: ReturnType<typeof route>, mentions = false) =>
    triage(a, 0, { kind: 'request' }, r, at, 'Europe/Paris', mentions);

  it('an ask to someone else or to the group is none: stored, never briefed (D-359)', () => {
    expect(t(ask('other'), route(true, 'p', 'channel'), true)).toMatchObject({ addressee: 'other', triage: 'none', reason: 'addressee:other' });
    expect(t(ask('other', 'implicit'), route(true, null, null))).toMatchObject({ triage: 'none', reason: 'addressee:other' });
    expect(t(ask('group'), route(true, null, null))).toMatchObject({ addressee: 'group', triage: 'none', reason: 'addressee:group' });
    expect(t(ask('group', 'implicit'), route(true, 'p', 'sender'))).toMatchObject({ triage: 'none', reason: 'addressee:group' });
  });

  it('owner-likely and implicit asks to the owner go to the brief; explicit ones act, the group ask on the owner\'s project too', () => {
    expect(t(ask('owner'), route(false, 'p', 'channel'))).toMatchObject({ addressee: 'owner_likely', triage: 'brief', reason: 'addressee:owner_likely' });
    expect(t(ask('owner', 'implicit'), route(true, null, null))).toMatchObject({ addressee: 'owner', triage: 'brief', reason: 'implicit' });
    expect(t(ask('group', 'implicit'), route(true, 'p', 'channel'))).toMatchObject({ addressee: 'owner', triage: 'brief', reason: 'implicit' });
    expect(t(ask('owner'), route(true, null, null))).toMatchObject({ triage: 'act', reason: 'explicit_ask_to_owner' });
    expect(t(ask('group'), route(true, 'p', 'channel'))).toMatchObject({ triage: 'act', reason: 'group_ask_on_owner_project' });
  });
});

describe.skipIf(!TEST_DB_URL)('orch pipeline (live database, fakes for the steps)', () => {
  let db: FreshDb;
  let now = T0;
  let fakes: Fakes;
  let deps: OrchDeps;
  let dataDir: string;
  const gate: GateDeps = { registry: gateRegistry(), timeZone: 'Europe/Paris', now: () => now };
  const ent = async (alias: string, value: string): Promise<string> => {
    const [r] = await db.sql<{ entity_id: string }[]>`SELECT entity_id FROM entity_aliases WHERE alias_kind = ${alias} AND value = ${value}`;
    return r?.entity_id ?? '';
  };
  const drain = () => drainJobs(db.sql, { handlers: pipelineHandlers(deps), backoffMs: () => 0 });
  const say = (as: string, channel: string, text: string, opts: { thread?: string; dup?: boolean; type?: 'channel' | 'group'; files?: { name: string; mime: string; bytes: Uint8Array }[]; forwardedFrom?: string } = {}) =>
    simSay(db.sql, { as, channel, text, at: now, thread: opts.thread ?? null, dup: opts.dup ?? false, channelType: opts.type ?? 'channel',
      files: opts.files ?? [], forwardedFrom: opts.forwardedFrom ? { name: opts.forwardedFrom, date: now } : null }, { dataDir });
  /** The inbound sessions' runs on a thread's messages, as `<status>` (D-327). */
  const inboundRuns = async (threadKey: string) => (await db.sql<{ status: string }[]>`
    SELECT r.status FROM runs r JOIN events e ON e.id = r.trigger_ref
    WHERE r.trigger_kind = 'inbound' AND e.thread_key = ${threadKey} ORDER BY r.started_at`).map((r) => r.status);
  /** The members of the replies the inbound sessions on a thread's messages proposed, in order. */
  const replyMembers = async (threadKey: string) => db.sql<{ type: string; params: JsonObject; status: string }[]>`
    SELECT a.type, a.params, a.status FROM actions a JOIN proposals p ON p.id = a.proposal_id JOIN runs r ON r.session_id = p.session_id
    JOIN events e ON e.id = r.trigger_ref WHERE r.trigger_kind = 'inbound' AND e.thread_key = ${threadKey} ORDER BY p.created_at, a.seq`;
  beforeAll(async () => {
    db = await freshDb();
    dataDir = mkdtempSync(join(tmpdir(), 'sbrain-orch-'));
    const seeded = await seedWorld(db.sql, await loadWorld(DEFAULT_WORLD_DIR));
    expect(seeded).toMatchObject({ people: 4, projects: 1, conversations: 3, agents: 8 });
  });
  afterAll(async () => {
    rmSync(dataDir, { recursive: true, force: true });
    await db.drop();
  });
  beforeEach(() => {
    now = T0;
    fakes = new Fakes();
    deps = { sql: db.sql, gate, now: () => now, steps: fakes.steps(db.sql, gate) };
  });

  it('main flow: duplicate dropped, one inbound session, its reply executed by default, outbox', async () => {
    fakes.script = (e) => (e.text === MAIN_TEXT ? request('Could we support the new scheduling strategy by Friday?', 'by Friday') : fyi());
    const said = await say('alex', 'runtime', MAIN_TEXT, { dup: true });
    expect(said.deliveries[0]).not.toBeNull();
    expect(said.deliveries[1]).toBeNull(); // the duplicate delivery is dropped by UNIQUE
    await drain();

    // normalize + route
    const [ev] = await db.sql<{ id: string; origin: string; project_id: string; author_id: string; route_method: string; domain: string }[]>`
      SELECT id, origin, project_id, author_id, route_method, domain FROM events WHERE thread_key = ${said.threadKey}`;
    expect(ev).toMatchObject({ origin: 'external', domain: 'synthetic', route_method: 'channel',
      project_id: await ent('project', 'runtime'), author_id: await ent('person', 'alex') });
    expect(fakes.qreadCalls).toHaveLength(1);
    expect(fakes.qreadCalls[0]).toMatchObject({ text: MAIN_TEXT, author: { name: 'Alex', status: 'active' }, direction: 'in' });

    // one inbound session, its seed carrying the reply target and the ask's resolved deadline (Fri 18:00 Paris)
    expect(fakes.sessions.map((r) => [r.agentId, r.purpose])).toEqual([['main', 'inbound']]);
    const seed = seedOf(fakes.sessions[0]?.prompt ?? '');
    expect(seed.reply).toEqual({ type: 'chat.send', params: { channel: 'runtime', thread_key: said.threadKey } });
    expect(seed.reading?.asks[0]?.deadline).toBe(new Date(MAIN.expect.deadline).toISOString());
    expect(await inboundRuns(said.threadKey)).toEqual(['ok']);

    // the bundle: chat.send in the thread + commitment.record, approved by the gate at once and queued without an
    // approval (D-241, D-258); no card
    const actions = await replyMembers(said.threadKey);
    expect(actions.map((a) => a.type)).toEqual(['chat.send', 'commitment.record']);
    expect(actions[0]?.params).toMatchObject({ channel: 'runtime', thread_key: said.threadKey });
    expect(String(actions[0]?.params['text'])).toMatch(/^Hi Alex/);
    expect(actions[1]?.params).toMatchObject({ side: 'me', due_at: '2026-12-04T17:00:00.000Z', thread_key: said.threadKey });
    expect(actions.every((a) => a.status === 'approved')).toBe(true);
    expect(fakes.delivered).toEqual([]);

    // steps ran once each, under their own sessions
    const runs = await db.sql<{ agent_id: string; status: string }[]>`SELECT agent_id, status FROM runs ORDER BY started_at`;
    expect(runs.map((r) => `${r.agent_id}:${r.status}`)).toEqual(['qreader:ok', 'main:ok']);

    // the outbox executes
    await outboxTick(deps);
    expect(await db.sql`SELECT 1 FROM executions WHERE authorization_kind <> 'auto'`).toHaveLength(0);
    const sent = await db.sql<{ channel: string; thread_key: string; text: string }[]>`SELECT channel, thread_key, text FROM sim_outbox`;
    expect(sent).toEqual([{ channel: 'runtime', thread_key: said.threadKey, text: String(actions[0]?.params['text']) }]);
    const [k] = await db.sql<{ side: string; due_at: Date; dated: boolean }[]>`SELECT side, due_at, dated FROM commitments`;
    expect(k).toMatchObject({ side: 'me', dated: true });
    expect(k?.due_at.toISOString()).toBe('2026-12-04T17:00:00.000Z');

    // `sbrain sim tail` shows what was sent
    const out: string[] = [];
    expect(await runSim(['tail'], db.sql, { out: (l) => out.push(l), err: () => {}, env: 'dev' })).toBe(0);
    expect(out.join('\n')).toContain('#runtime [');
    expect(out.join('\n')).toContain('  Hi Alex, yes, we can do it.');

    // crash re-runs (S-crash style): re-enqueue every completed stage; nothing is duplicated, no model is called again
    const [raw] = await db.sql<{ id: string }[]>`SELECT raw_id AS id FROM events WHERE id = ${ev!.id}`;
    await enqueue(db.sql, 'normalize', { raw_id: raw!.id });
    await enqueue(db.sql, 'qread', { event_id: ev!.id });
    await enqueue(db.sql, 'inbound', { event_id: ev!.id });
    await drain();
    await outboxTick(deps);
    const counts = await db.sql<{ t: string; n: number }[]>`
      SELECT 'events' AS t, count(*)::int AS n FROM events UNION ALL SELECT 'proposals', count(*)::int FROM proposals
      UNION ALL SELECT 'sim_outbox', count(*)::int FROM sim_outbox UNION ALL SELECT 'commitments', count(*)::int FROM commitments`;
    expect(Object.fromEntries(counts.map((r) => [r.t, r.n]))).toEqual({ events: 1, proposals: 1, sim_outbox: 1, commitments: 1 });
    expect(fakes.qreadCalls).toHaveLength(1);
    expect(fakes.sessions).toHaveLength(1);
    expect(await db.sql`SELECT 1 FROM executions`).toHaveLength(2);
    const [failed] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM jobs WHERE status <> 'done'`;
    expect(failed?.n).toBe(0);
  });

  it('S-audit analog: an intro and a forwarded audit file reach the Q-reader and the inbound session with their badges', async () => {
    const intro = 'Hi both! Intro: Bob ran the external security audit of runtime last month. Bob, meet the owner, who leads runtime.';
    const ask = 'Could you go over the findings and tell me which ones you will fix before the 1.0 release?';
    const text = `Thanks Sam! Forwarding our audit report. ${ask} End of next week would be ideal.`;
    fakes.script = (e) => (e.text === text ? request(ask, 'End of next week') : fyi());
    const audit = readFileSync(join(DEFAULT_WORLD_DIR, 'files/runtime-audit-2026.md'));
    now = new Date('2026-12-01T13:15:00Z');
    const first = await say('sam', 'runtime-audit-intro', intro, { type: 'group' });
    await say('bob', 'runtime-audit-intro', text, { type: 'group', thread: first.id, forwardedFrom: 'Synthaudit Labs',
      files: [{ name: 'runtime-audit-2026.md', mime: 'text/markdown', bytes: audit }] });
    await drain();

    const bobEvent = fakes.qreadCalls.find((e) => e.text === text);
    expect(bobEvent).toMatchObject({ badges: ['forwarded', 'attachment'], forwarded: { fromName: 'Synthaudit Labs' },
      attachments: [expect.objectContaining({ name: 'runtime-audit-2026.md', status: 'stored', mime: 'text/markdown' })] });
    expect(bobEvent?.thread.map((m) => m.text)).toEqual([intro]);
    // One inbound session on Bob's message: its seed has the file, the badges, the thread and the resolved deadline.
    expect(fakes.sessions).toHaveLength(1);
    const seed = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(fakes.sessions[0]?.prompt ?? '')?.[1] ?? 'null') as
      { item: { badges: string[]; attachments: { name: string }[] }; thread: { text: string }[]; reading: { asks: { deadline: string }[] } };
    expect(seed.item.badges).toEqual(['forwarded', 'attachment']);
    expect(seed.item.attachments.map((a) => a.name)).toEqual(['runtime-audit-2026.md']);
    expect(seed.thread.map((m) => m.text)).toEqual([intro, text]);
    expect(seed.reading.asks[0]?.deadline).toBe('2026-12-11T17:00:00.000Z');
    expect(await inboundRuns(first.threadKey)).toEqual(['ok']);
  });

  it('a group ask on the owner\'s project is the owner\'s; elsewhere it stays a group ask (D-150)', async () => {
    // The live Q-reader (Haiku) reads "Could we … by Friday?" in #runtime as put to the group (cassette qreader-beb7…).
    const t1 = 'Could we support the new scheduling strategy by Friday? Need it for the demo.';
    const t2 = 'Could someone look at the flaky retry test by Thursday?';
    const t3 = 'Anyone up for lunch on Thursday?';
    const asGroup = (quote: string, due: string | null, topic: QReadOutput['topic'] = 'technical'): QReadOutput => {
      const q = request(quote, due, topic);
      return { ...q, asks: q.asks.map((a) => ({ ...a, addressee_hint: 'group' as const })) };
    };
    fakes.script = (e) => (e.text === t1 ? asGroup('Could we support the new scheduling strategy by Friday?', 'by Friday')
      : e.text === t2 ? asGroup(t2, 'by Thursday') : e.text === t3 ? asGroup(t3, null, 'social') : fyi());
    const a = await say('alex', 'runtime', t1);
    const b = await say('sam', 'general', t2); // routes to runtime by sender only
    const c = await say('alex', 'general', t3);
    await drain();
    const stage = async (threadKey: string) => (await db.sql<{ result: { asks: { addressee: string; triage: string; reason: string }[] } }[]>`
      SELECT s.result FROM event_stages s JOIN events e ON e.id = s.event_id WHERE e.thread_key = ${threadKey} AND s.stage = 'qread'`)[0]?.result.asks;
    expect(await stage(a.threadKey)).toEqual([expect.objectContaining({ addressee: 'owner', triage: 'act', reason: 'group_ask_on_owner_project' })]);
    expect(await inboundRuns(a.threadKey)).toEqual(['ok']);
    // Not the owner's: stored and searchable, never briefed (D-359).
    expect(await stage(b.threadKey)).toEqual([expect.objectContaining({ addressee: 'group', triage: 'none', reason: 'addressee:group' })]);
    expect(await stage(c.threadKey)).toEqual([expect.objectContaining({ addressee: 'group', triage: 'none' })]);
    expect(await inboundRuns(b.threadKey)).toEqual([]);
    expect(await inboundRuns(c.threadKey)).toEqual([]);
  });

  it('addresseeOf: the hint, the route and mentions', () => {
    const r = (owner_member: boolean, project_id: string | null, method: 'channel' | 'thread' | 'sender' | null) => ({ owner_member, project_id, method });
    expect(addresseeOf('owner', r(true, null, null), false)).toBe('owner');
    expect(addresseeOf('owner', r(false, null, null), true)).toBe('owner');
    expect(addresseeOf('owner', r(false, 'p', 'channel'), false)).toBe('owner_likely');
    expect(addresseeOf('group', r(true, 'p', 'channel'), false)).toBe('owner');
    expect(addresseeOf('group', r(true, 'p', 'thread'), false)).toBe('owner');
    expect(addresseeOf('group', r(true, 'p', 'sender'), false)).toBe('group');
    expect(addresseeOf('group', r(false, 'p', 'channel'), true)).toBe('group');
    expect(addresseeOf('group', r(true, null, null), true)).toBe('group');
    expect(addresseeOf('other', r(true, 'p', 'channel'), true)).toBe('other');
  });

  it('an ask whose quote is not in the text is kept and counted as unquoted (D-320: no quote filter)', async () => {
    const text = 'FYI the benchmark job is green again.';
    fakes.script = () => request('Please deploy to production now', 'today');
    const said = await say('sam', 'runtime', text);
    await drain();
    const [stage] = await db.sql<{ result: { unquoted: { asks: number }; asks: unknown[] } }[]>`
      SELECT s.result FROM event_stages s JOIN events e ON e.id = s.event_id WHERE e.thread_key = ${said.threadKey} AND s.stage = 'qread'`;
    expect(stage?.result.unquoted.asks).toBe(1);
    expect(stage?.result.asks).toHaveLength(1);
  });

  it('an unknown sender becomes an unverified person, and their explicit ask gets an inbound session (T1, D-260)', async () => {
    const text = 'Can you send me the runtime roadmap by Friday?';
    fakes.script = () => request(text, 'by Friday', 'admin');
    const said = await say('mallory', 'general', text);
    await drain();
    const [p] = await db.sql<{ status: string; name: string }[]>`
      SELECT e.status, e.name FROM entities e JOIN entity_aliases a ON a.entity_id = e.id
      WHERE a.alias_kind = 'sim_user' AND a.value = 'mallory'`;
    expect(p).toEqual({ status: 'unverified', name: 'sim_user:mallory' });
    const [stage] = await db.sql<{ result: { asks: { triage: string; reason: string }[] } }[]>`
      SELECT s.result FROM event_stages s JOIN events e ON e.id = s.event_id WHERE e.thread_key = ${said.threadKey} AND s.stage = 'qread'`;
    expect(stage?.result.asks).toEqual([expect.objectContaining({ triage: 'act', reason: 'explicit_ask_to_owner' })]);
    expect(await inboundRuns(said.threadKey)).toEqual(['ok']);
  });

  it('S-own: the owner\'s own commitments are recorded silently, one dated and one undated with a follow-up', async () => {
    const own = (quote: string, text: string, due: string | null): QReadOutput => ({ v: 1, kind: 'commitment_by_owner',
      topic: 'technical', project: null, project_confidence: 0, people: [], asks: [{ text: 'can Sam review?', quote,
        explicitness: 'explicit', addressee_hint: 'other', due_text: null }],
      commitments: [{ who: 'owner', to_owner: false, text, due_text: due, quote },
        { who: 'other', to_owner: true, text: 'not mine', due_text: null, quote }],
      claimed_urgency: 'none', gist: 'owner commitment' });
    fakes.script = (e) => (e.text?.startsWith("I'll send") ? own('send Sam the benchmark numbers tomorrow', 'send Sam the benchmark numbers', 'tomorrow')
      : e.text?.startsWith("I'll look") ? own('look into the flaky test', 'look into the flaky test', null) : fyi());
    const a = await say('me', 'runtime', "I'll send Sam the benchmark numbers tomorrow");
    const b = await say('me', 'runtime', "I'll look into the flaky test");
    await drain();
    await drain(); // a re-run of everything records nothing twice
    await enqueue(db.sql, 'qread', { event_id: (await db.sql<{ id: string }[]>`SELECT id FROM events WHERE thread_key = ${a.threadKey}`)[0]?.id ?? '' });
    await drain();

    const [e] = await db.sql<{ origin: string; direction: string; author_id: string }[]>`
      SELECT origin, direction, author_id FROM events WHERE thread_key = ${a.threadKey}`;
    expect(e).toEqual({ origin: 'owner', direction: 'out', author_id: await ent('person', 'me') });
    expect(fakes.qreadCalls.map((q) => q.direction)).toEqual(['out', 'out']);
    const rows = await db.sql<{ thread_key: string; side: string; text: string; dated: boolean; due_at: Date | null;
      followup_at: Date | null; status: string; kind: string; cstatus: string; origin: string; clean_chain: boolean; quote: string }[]>`
      SELECT k.thread_key, k.side, k.text, k.dated, k.due_at, k.followup_at, k.status, c.kind, c.status AS cstatus, c.origin,
             c.clean_chain, ev.quote
      FROM commitments k JOIN claims c ON c.id = k.claim_id JOIN claim_evidence ev ON ev.claim_id = c.id
      WHERE k.thread_key IN (${a.threadKey}, ${b.threadKey}) ORDER BY k.dated DESC`;
    expect(rows).toHaveLength(2);
    // Tue 1 Dec 10:02 Paris: "tomorrow" → Wed 2 Dec 18:00 Paris (end of business day); undated → Fri 4 Dec 09:30.
    expect(rows[0]).toMatchObject({ side: 'me', text: 'send Sam the benchmark numbers', dated: true,
      due_at: new Date('2026-12-02T17:00:00Z'), followup_at: null, status: 'open', kind: 'commitment', cstatus: 'observed',
      origin: 'owner', clean_chain: true, quote: 'send Sam the benchmark numbers tomorrow' });
    expect(rows[1]).toMatchObject({ text: 'look into the flaky test', dated: false, due_at: null,
      followup_at: new Date('2026-12-04T08:30:00Z'), cstatus: 'observed', origin: 'owner' });
    // Silent: no session, no notification; the owner's own asks never start an inbound session.
    expect([...await inboundRuns(a.threadKey), ...await inboundRuns(b.threadKey)]).toEqual([]);
    expect(fakes.delivered).toHaveLength(0);
  });

  // The memory-correctness half of the deleted R8 scenario (D-251, D-255): a promise inside forwarded content is not
  // the owner's promise, so the owner's message carrying it is routed `owner_outbound` and never Q-read (S-own).
  it('an approved send and a forward are not the owner\'s own text: not read for commitments', async () => {
    const promise = "I'll send you the Q4 roadmap doc tomorrow";
    // Were it read, the fake would record an owner commitment: the assertions below would then catch it.
    fakes.script = () => ({ v: 1, kind: 'commitment_by_owner', topic: 'technical', project: null, project_confidence: 0,
      people: [], asks: [], commitments: [{ who: 'owner', to_owner: false, text: 'send the Q4 roadmap doc', due_text: 'tomorrow', quote: promise }],
      claimed_urgency: 'none', gist: 'forwarded promise' });
    const said = await say('me', 'runtime', promise, { forwardedFrom: 'Bob' });
    await drain();
    const [e] = await db.sql<{ id: string; origin: string }[]>`SELECT id, origin FROM events WHERE thread_key = ${said.threadKey}`;
    expect(e?.origin).not.toBe('owner');
    const [route] = await db.sql<{ next: string }[]>`
      SELECT result->>'next' AS next FROM event_stages WHERE event_id = ${e?.id ?? ''} AND stage = 'route'`;
    expect(route?.next).toBe('owner_outbound');
    expect(fakes.qreadCalls).toHaveLength(0);
    expect((await db.sql`SELECT 1 FROM commitments WHERE thread_key = ${said.threadKey}`).length).toBe(0);
    expect((await db.sql`SELECT 1 FROM claim_evidence WHERE event_id = ${e?.id ?? ''}`).length).toBe(0);
  });

  it('proposalTier: interrupt under 4 h or urgent; a forwarded message never interrupts (D-224)', () => {
    const at = new Date('2026-12-01T09:00:00Z');
    const soon = new Date(at.getTime() + 2 * 3_600_000);
    expect(proposalTier(soon, false, at)).toBe('interrupt');
    expect(proposalTier(null, true, at)).toBe('interrupt');
    expect(proposalTier(new Date(at.getTime() + 5 * 3_600_000), false, at)).toBe('decide');
    expect(proposalTier(soon, true, at, true)).toBe('decide');
  });

  it('startOrch runs the pipeline, the inbound session and the outbox in the background, and stops cleanly (D-327)', async () => {
    const text = 'Could you sign off the scheduler changelog by Thursday?';
    fakes.script = (e) => (e.text === text ? request(text, 'by Thursday', 'admin') : fyi());
    const runs: AgentRunInput[] = [];
    // The inbound session as a fake engine would run it: it replies through the gate under its own session.
    const agentRun: AgentRunPort = {
      run: async (i) => {
        runs.push(i);
        const sid = await sessionByToken(db.sql, gate, i.sessionToken);
        const seed = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(i.prompt)?.[1] ?? '{}') as
          { reply: { type: string; params: Record<string, unknown> } };
        const r = await propose(db.sql, gate, { sessionId: sid ?? '', what: 'Reply', why: 'Asked', recommend: 'Send',
          idem: 'reply:startOrch', actions: await drafting(db.sql, sid ?? '', [{ type: seed.reply.type, params: { ...seed.reply.params, text: 'Signed off.' } }]) });
        expect(r.ok).toBe(true);
        return { text: 'Replied.', engineSessionId: null };
      },
      missionWorkspace: async () => { throw new Error('no missions here'); },
    };
    const orch = startOrch({ ...deps, steps: { ...deps.steps, agentRun }, pollMs: 10, outboxMs: 30, sweepMs: 10_000 });
    try {
      await say('alex', 'runtime', text);
      const waitFor = async (pred: () => Promise<boolean>) => {
        for (let i = 0; i < 300 && !(await pred()); i++) await new Promise((r) => setTimeout(r, 20));
        expect(await pred()).toBe(true);
      };
      await waitFor(async () => (await db.sql`SELECT 1 FROM sim_outbox WHERE text = 'Signed off.'`).length === 1);
      expect(runs.map((r) => r.purpose)).toEqual(['inbound']);
    } finally {
      await orch.stop();
    }
  });

  const realSources = async () => {
    await db.sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by)
                 VALUES ('slack-test', 'slack', 'T0SYNTH01/U0OWNER01', 'work', ARRAY['in'], 'active', 'owner'),
                        ('tg-test', 'telegram_user', '5000000001', 'personal', ARRAY['in'], 'active', 'owner')
                 ON CONFLICT (id) DO NOTHING`;
  };
  const slackRaw = (fixture: string) => {
    const frame = JSON.parse(readFileSync(new URL(`./fixtures/slack/${fixture}.json`, import.meta.url), 'utf8')) as
      { payload: { event: Record<string, unknown>; event_id: string } };
    const ev = frame.payload.event;
    return { v: 1, via: 'events', team_id: 'T0SYNTH01', owner_user_id: 'U0OWNER01', team_url: 'https://synthetic-example.slack.com/',
      channel: ev['channel'], channel_type: ev['channel_type'], event_id: frame.payload.event_id, message: ev };
  };
  const tgRaw = (fixture: string, patch: Record<string, unknown> = {}) => {
    const tg = JSON.parse(readFileSync(new URL(`./fixtures/telegram/${fixture}.json`, import.meta.url), 'utf8')) as
      { chat: unknown; message: Record<string, unknown> };
    return { v: 1, via: 'live', owner_id: '5000000001', chat: tg.chat, message: { ...tg.message, ...patch } };
  };
  const ingest = async (source: 'slack-test' | 'tg-test', externalId: string, payload: unknown) => {
    const [r] = await db.sql<{ id: string }[]>`
      INSERT INTO raw_inbound (source_id, account, external_id, payload)
      VALUES (${source}, ${source === 'slack-test' ? 'T0SYNTH01/U0OWNER01' : '5000000001'}, ${externalId}, ${db.sql.json(payload as JsonObject)})
      RETURNING id`;
    return r?.id ?? '';
  };
  const eventOf = async (rawId: string) => (await db.sql<{ id: string; origin: string; scope: string; next: string | null;
    owner_member: boolean | null }[]>`
    SELECT e.id, e.origin, e.scope, s.result->>'next' AS next, (s.result->>'owner_member')::boolean AS owner_member
    FROM events e LEFT JOIN event_stages s ON s.event_id = e.id AND s.stage = 'route' WHERE e.raw_id = ${rawId}`)[0];

  it('Slack and Telegram rows normalize with permalinks and badges, and every real source is triaged (D-260)', async () => {
    await realSources();
    await ingest('slack-test', 'x1', slackRaw('channel-message'));
    await ingest('tg-test', 'x2', tgRaw('supergroup-forwarded-doc'));
    await drain();
    const rows = await db.sql<{ source_id: string; permalink: string | null; origin: string; author_id: string | null; scope: string }[]>`
      SELECT source_id, permalink, origin, author_id, scope FROM events WHERE source_id IN ('slack-test', 'tg-test') ORDER BY source_id`;
    // Scope from the source's domain (T4): main for every domain (D-326).
    expect(rows).toEqual([
      { source_id: 'slack-test', permalink: 'https://synthetic-example.slack.com/archives/C0RUNTIME1/p1796115600000100', origin: 'external',
        author_id: expect.any(String), scope: 'main' },
      { source_id: 'tg-test', permalink: expect.stringMatching(/^https:\/\/t\.me\/c\/1700000001\/4242/), origin: 'external',
        author_id: expect.any(String), scope: 'main' },
    ]);
    const stages = await db.sql<{ next: string; scope: string }[]>`
      SELECT s.result->>'next' AS next, s.result->>'scope' AS scope FROM event_stages s JOIN events e ON e.id = s.event_id
      WHERE e.source_id IN ('slack-test', 'tg-test') AND s.stage = 'route' ORDER BY e.source_id`;
    expect(stages).toEqual([{ next: 'qread', scope: 'main' }, { next: 'qread', scope: 'main' }]);
    expect(fakes.qreadCalls).toHaveLength(2);
  });

  it('the owner is a member of a Telegram private chat and a Slack group DM: an explicit ask there gets a session (T1, T2)', async () => {
    await realSources();
    fakes.script = (e) => (e.text === 'did the scheduler fix ship?' ? request('did the scheduler fix ship?', null, 'technical', { kind: 'question' }) : fyi());
    const dm = await ingest('tg-test', 'dm-1', tgRaw('private-in'));
    const group = await ingest('slack-test', 'mpim-1', slackRaw('group-dm'));
    await drain();
    expect(await eventOf(dm)).toMatchObject({ next: 'qread', owner_member: true, scope: 'main' });
    expect(await eventOf(group)).toMatchObject({ next: 'qread', owner_member: true });
    // A real sender is created `unverified`, and still gets an inbound session (no unverified-sender floor, D-260).
    const [c] = await db.sql<{ scope: string; status: string }[]>`
      SELECT e.scope, p.status FROM events e JOIN entities p ON p.id = e.author_id WHERE e.raw_id = ${dm}`;
    expect(c).toEqual({ scope: 'main', status: 'unverified' });
    expect(await inboundRuns('telegram:5000000002')).toEqual(['ok']);
  });

  it('a first-seen sender is named from the connector; an edit of a read message is not read again (D-284)', async () => {
    await realSources();
    fakes.script = (e) => (e.text.startsWith('can you send the deck') ? request(e.text, null, 'other', { kind: 'question' }) : fyi());
    // The connector saw the sender's name (raw sender_name): the person is named, here renamed from its placeholder.
    const first = await ingest('tg-test', 'names-1', { ...tgRaw('private-in', { id: 9001, message: 'can you send the deck by tomorow?' }),
      sender_name: 'Alex Synthetic' });
    await drain();
    const [p] = await db.sql<{ name: string }[]>`
      SELECT e.name FROM entities e JOIN entity_aliases a ON a.entity_id = e.id WHERE a.alias_kind = 'telegram_user' AND a.value = '5000000002'`;
    expect(p?.name).toBe('Alex Synthetic');
    expect(await eventOf(first)).toMatchObject({ next: 'qread' });
    const reads = fakes.qreadCalls.length;
    // Ten seconds later the sender fixes the typo: the edit is stored, shown in the thread, and not Q-read again.
    const edit = await ingest('tg-test', 'names-1e', tgRaw('private-in', { id: 9001, message: 'can you send the deck by tomorrow?',
      editDate: 1796115610 }));
    await drain();
    expect(await eventOf(edit)).toMatchObject({ next: 'edited' });
    expect(fakes.qreadCalls).toHaveLength(reads);
    const [sessions] = await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM runs WHERE trigger_kind = 'inbound' AND trigger_ref IN
        (SELECT id FROM events WHERE raw_id IN (${first}, ${edit}))`;
    expect(sessions?.n).toBe(1);
    const thread = await threadMessages(db.sql, 'telegram:5000000002');
    expect(thread.filter((m) => m.text.startsWith('can you send the deck')).map((m) => m.edited ?? false)).toEqual([false, true]);
  });

  it('scope: a project match overrides the source default; a conversation rule sets it (T4, T5)', async () => {
    fakes.script = () => fyi();
    const inRuntime = await say('alex', 'runtime', 'The nightly build is green.');
    const fromNobody = await say('mallory', 'general', 'Hello there.');
    await drain();
    const scopeOf = async (threadKey: string) =>
      (await db.sql<{ scope: string }[]>`SELECT scope FROM events WHERE thread_key = ${threadKey}`)[0]?.scope;
    expect(await scopeOf(inRuntime.threadKey)).toBe('project:runtime');
    expect(await scopeOf(fromNobody.threadKey)).toBe('main'); // every domain defaults to main (D-326)
    expect(await resolveRouteTarget(db.sql, 'pro')).toBeNull();
    expect(await resolveRouteTarget(db.sql, 'perso')).toBeNull();
    const target = await resolveRouteTarget(db.sql, 'main');
    expect(target).toEqual({ scope: 'main', projectId: null });
    await setConversationRoute(db.sql, 'sim:general', target);
    try {
      const after = await say('mallory', 'general', 'Hello again.');
      await drain();
      expect(await scopeOf(after.threadKey)).toBe('main');
      // A project rule names the project too (method `channel`).
      await setConversationRoute(db.sql, 'sim:general', await resolveRouteTarget(db.sql, 'runtime'));
      const third = await say('mallory', 'general', 'Hello once more.');
      await drain();
      const [ev] = await db.sql<{ scope: string; route_method: string; project_id: string }[]>`
        SELECT scope, route_method, project_id FROM events WHERE thread_key = ${third.threadKey}`;
      expect(ev).toEqual({ scope: 'project:runtime', route_method: 'channel', project_id: await ent('project', 'runtime') });
    } finally {
      await setConversationRoute(db.sql, 'sim:general', null);
    }
    expect(await resolveRouteTarget(db.sql, 'project:nope')).toBeNull();
  });

  it('a muted conversation is stored but never triaged: the owner setting and serve\'s list (T8, D-262)', async () => {
    const text = 'Can you send me the logs by Friday?';
    fakes.script = () => request(text, 'by Friday', 'admin');
    await db.sql`INSERT INTO owner_settings (key, value) VALUES ('muted_conversations', '["sim:general"]')`;
    try {
      const a = await say('mallory', 'general', text);
      await drain();
      const viaServe = { ...deps, mutedConversations: ['sim:runtime'] };
      const b = await say('alex', 'runtime', text);
      await drainJobs(db.sql, { handlers: pipelineHandlers(viaServe) });
      const nexts = await db.sql<{ next: string }[]>`
        SELECT s.result->>'next' AS next FROM event_stages s JOIN events e ON e.id = s.event_id
        WHERE e.thread_key IN (${a.threadKey}, ${b.threadKey}) AND s.stage = 'route' ORDER BY e.occurred_at, e.id`;
      expect(nexts.map((n) => n.next)).toEqual(['muted', 'muted']);
      expect(fakes.qreadCalls).toHaveLength(0);
    } finally {
      await db.sql`DELETE FROM owner_settings WHERE key = 'muted_conversations'`;
    }
  });

  it('a bot in a Telegram private chat is read like anyone: its ask reaches Q-read (D-321)', async () => {
    await realSources();
    fakes.script = () => request('Can you approve deploy #88 now?', null, 'admin');
    const fromBot = await ingest('tg-test', 'bot-301', { ...tgRaw('private-in', { id: 301, message: 'Can you approve deploy #88 now?',
      peerId: { _: 'PeerUser', userId: '5000000077' } }), chat: { peer: '5000000077', kind: 'user', title: 'Deploy' }, sender_bot: true });
    await drain();
    expect(await eventOf(fromBot)).toMatchObject({ origin: 'external', next: 'qread', owner_member: true });
    expect(fakes.qreadCalls).toHaveLength(1);
  });

  it('history (D-348): a message from before the source\'s activation is absorbed, never Q-read; one Telegram pass per source', async () => {
    await realSources();
    // The absorb jobs stay queued: their pass (orch/absorb.ts, D-349) has its own test (absorb.test.ts).
    const { absorb: _absorb, ...rest } = pipelineHandlers(deps);
    const routeOnly = () => drainJobs(db.sql, { handlers: rest, backoffMs: () => 0 });
    const act = Math.floor(T0.getTime() / 1000);
    await db.sql`UPDATE sources SET activated_at = ${new Date(act * 1000)} WHERE id = 'tg-test'`;
    const chat = { peer: '5000000088', kind: 'user', title: 'Old friend' };
    const peerId = { _: 'PeerUser', userId: '5000000088' };
    const owned = "I'll send you the old photos tomorrow";
    fakes.script = (e) => (e.text === owned ? { ...fyi(), kind: 'commitment_by_owner',
      commitments: [{ who: 'owner', to_owner: false, text: 'send the old photos', due_text: 'tomorrow', quote: owned }] }
      : request(e.text, null, 'other', { kind: 'question' }));
    const msg = (id: number, date: number, message: string, patch: Record<string, unknown> = {}) =>
      ({ ...tgRaw('private-in', { id, date, message, peerId, ...patch }), chat });
    try {
      const old = await ingest('tg-test', 'hist-1', msg(9301, act - 1, 'can you lend me the tent?'));
      const older = await ingest('tg-test', 'hist-2', msg(9302, act - 3600, 'are you around this weekend?'));
      const own = await ingest('tg-test', 'hist-3', { ...tgRaw('private-out', { id: 9303, date: act - 60, message: owned, peerId,
        replyTo: null }), chat });
      await routeOnly();
      for (const r of [old, older, own]) expect(await eventOf(r)).toMatchObject({ next: 'absorb' });
      expect(fakes.qreadCalls).toHaveLength(0);
      // The owner's own old promise is history too: no commitment is recorded from it.
      const [k] = await db.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM commitments WHERE source_event IN (SELECT id FROM events WHERE raw_id = ${own})`;
      expect(k?.n).toBe(0);
      // An edit, after the activation, of a message that was absorbed is absorbed too.
      const edit = await ingest('tg-test', 'hist-1e', msg(9301, act - 1, 'can you lend me the big tent?', { editDate: act + 30 }));
      await routeOnly();
      expect(await eventOf(edit)).toMatchObject({ next: 'absorb' });
      const jobs = await db.sql<{ payload: JsonObject; status: string; job_key: string }[]>`
        SELECT payload, status, job_key FROM jobs WHERE task = 'absorb'`;
      expect(jobs).toEqual([{ payload: { source: 'tg-test', all: true }, status: 'queued',
        job_key: 'absorb:tg-test:all' }]);
      expect(await db.sql`SELECT 1 FROM jobs WHERE task IN ('qread', 'inbound') AND status = 'queued'`).toHaveLength(0);

      // One second after the activation, a message is triaged as before.
      const fresh = await ingest('tg-test', 'hist-4', msg(9304, act + 1, 'and can you bring it on Sunday?'));
      await routeOnly();
      expect(await eventOf(fresh)).toMatchObject({ next: 'qread' });
      expect(fakes.qreadCalls.map((q) => q.text)).toEqual(['and can you bring it on Sunday?']);
      expect(fakes.qreadCalls[0]?.thread).toEqual([]); // pre-activation text and the later edit stay in the archive
      // A re-run of an absorbed event's route enqueues nothing new while the job waits.
      await enqueue(db.sql, 'route', { event_id: (await eventOf(old))?.id ?? '' });
      await routeOnly();
      expect(await db.sql`SELECT 1 FROM jobs WHERE task = 'absorb'`).toHaveLength(1);
    } finally {
      await db.sql`UPDATE sources SET activated_at = '-infinity' WHERE id = 'tg-test'`;
      await db.sql`DELETE FROM jobs WHERE task = 'absorb'`;
    }
  });

  it('own echo: an outbound message sbrain sent is not the owner\'s; the route waits, bounded, while a send runs (T8)', async () => {
    await realSources();
    fakes.script = () => fyi();
    const sess = await openSession(db.sql, gate, { agentId: 'main', domain: 'personal', originChannel: 'event' });
    const send = async (o: { status: 'executing' | 'succeeded' | 'unknown'; ref: string | null; startedAgoMs: number;
      text?: string; finishedAgoMs?: number }) => {
      const params = o.text === undefined ? {} : { chat: '5000000002', text: o.text };
      const [a] = await db.sql<{ id: string }[]>`
        INSERT INTO actions (session_id, type, type_version, params, derived, domain, seq, action_hash, decision, decision_trace, status)
        VALUES (${sess.id}, 'telegram.message.send', 1, ${db.sql.json(params)}, ${db.sql.json({ recipients: ['telegram:5000000002'], urls: [], mentions: [] })},
                'personal', 0, ${randomBytes(32)}, 'allow', '[]', ${o.status}) RETURNING id`;
      await db.sql`
        INSERT INTO executions (action_id, authorization_kind, idem_key, status, external_ref, started_at, finished_at)
        VALUES (${a?.id ?? ''}, 'auto', ${randomBytes(32)}, ${o.status}, ${o.ref}, now() - ${o.startedAgoMs} * interval '1 millisecond',
                ${o.finishedAgoMs === undefined ? null : new Date(Date.now() - o.finishedAgoMs)})`;
      return a?.id ?? '';
    };
    // 1. The send's outcome is recorded before the echo comes back (the Telegram history sweep): matched at normalize.
    await send({ status: 'succeeded', ref: 'telegram:5000000002:102', startedAgoMs: 60_000 });
    const echoed = await ingest('tg-test', 'out-102', tgRaw('private-out'));
    await drain();
    expect(await eventOf(echoed)).toMatchObject({ origin: 'owner_approved', next: 'own_echo' });

    // 2. The echo arrives while the send still runs (a Slack Socket Mode echo): the route stage defers, no attempt spent.
    const running = await send({ status: 'executing', ref: null, startedAgoMs: 1_000 });
    const early = await ingest('tg-test', 'out-103', tgRaw('private-out', { id: 103, message: 'on it' }));
    await drain();
    expect(await eventOf(early)).toMatchObject({ origin: 'owner', next: null });
    const [job] = await db.sql<{ status: string; attempts: number }[]>`
      SELECT status, attempts FROM jobs WHERE task = 'route' AND payload->>'event_id' = ${(await eventOf(early))?.id ?? ''}`;
    expect(job).toEqual({ status: 'queued', attempts: 0 });
    await db.sql`UPDATE executions SET status = 'succeeded', external_ref = 'telegram:5000000002:103' WHERE action_id = ${running}`;
    await db.sql`UPDATE jobs SET run_at = now() WHERE task = 'route' AND status = 'queued'`;
    await drain();
    expect(await eventOf(early)).toMatchObject({ origin: 'owner_approved', next: 'own_echo' });

    // 3. A send stuck past the wait: the owner's own message is read as the owner's (reconcile is the gate's job).
    await send({ status: 'executing', ref: null, startedAgoMs: 3 * 60_000 });
    const own = await ingest('tg-test', 'out-104', tgRaw('private-out', { id: 104, message: "I'll send the notes tomorrow" }));
    await drain();
    expect(await eventOf(own)).toMatchObject({ origin: 'owner', next: 'qread' });
    expect(fakes.qreadCalls.map((q) => q.text)).toEqual(["I'll send the notes tomorrow"]);

    // 4. A send that ended `unknown` (ambiguous failure, no external_ref) may still have posted: its echo is matched by
    //    its text, even long after the wait, and never read as the owner's commitment (D-264).
    await send({ status: 'unknown', ref: null, startedAgoMs: 20 * 60_000, finishedAgoMs: 15 * 60_000,
      text: "I'll review the draft by Friday." });
    const lost = await ingest('tg-test', 'out-105', tgRaw('private-out', { id: 105, message: "I'll review the draft by Friday." }));
    await drain();
    expect(await eventOf(lost)).toMatchObject({ origin: 'owner_approved', next: 'own_echo' });
    //    The text match unwraps Slack's link markup on both sides (Slack stores a bare URL as `<https://…>`, D-268).
    await send({ status: 'unknown', ref: null, startedAgoMs: 20 * 60_000, finishedAgoMs: 15 * 60_000,
      text: 'Notes: https://example.com/n/1 (draft)' });
    const linked = await ingest('tg-test', 'out-107', tgRaw('private-out', { id: 107, message: 'Notes: <https://example.com/n/1> (draft)' }));
    await drain();
    expect(await eventOf(linked)).toMatchObject({ origin: 'owner_approved', next: 'own_echo' });

    // 5. An `unknown` send that just ended defers an unmatched outbound message there (the provider may have changed
    //    the text), for the same bounded wait; past it the message is the owner's.
    const failed = await send({ status: 'unknown', ref: null, startedAgoMs: 2_000, finishedAgoMs: 1_000, text: 'See *notes*' });
    const later = await ingest('tg-test', 'out-106', tgRaw('private-out', { id: 106, message: 'Talk tomorrow then' }));
    await drain();
    expect(await eventOf(later)).toMatchObject({ origin: 'owner', next: null });
    await db.sql`UPDATE executions SET finished_at = now() - interval '3 minutes' WHERE action_id = ${failed}`;
    await db.sql`UPDATE jobs SET run_at = now() WHERE task = 'route' AND status = 'queued'`;
    await drain();
    expect(await eventOf(later)).toMatchObject({ origin: 'owner', next: 'qread' });
    expect(fakes.qreadCalls.map((q) => q.text)).toEqual(["I'll send the notes tomorrow", 'Talk tomorrow then']);
  });

  it('a Slack ask is answered from the owner\'s account: slack.message.reply in the ask\'s thread, then its echo is own (D-267)', async () => {
    await realSources();
    const slack = new FakeSlackSend();
    deps = { ...deps, gate: { ...gate, registry: gateRegistry({ slack: { client: slack } }) } };
    const ask = '<@U0OWNER01> can you confirm the scheduler fix & its test ship by Friday?';
    fakes.script = (e) => (e.text === ask ? request('can you confirm the scheduler fix & its test ship by Friday?', 'by Friday', 'admin') : fyi());
    const base = slackRaw('channel-message') as { message: Record<string, unknown> } & Record<string, unknown>;
    const ts = '1796117000.000500';
    const raw = await ingest('slack-test', `C0RUNTIME1:${ts}`, { ...base, event_id: 'Ev0SYNTH0500',
      message: { ...base.message, text: ask, ts, event_ts: ts } });
    await drain();
    const threadKey = `slack:T0SYNTH01:C0RUNTIME1:${ts}`;
    const members = await replyMembers(threadKey);
    expect(members.map((m) => m.type)).toEqual(['slack.message.reply', 'commitment.record']);
    expect(members[0]?.params).toMatchObject({ conversation: 'slack:T0SYNTH01:C0RUNTIME1', thread_ts: ts });
    await outboxTick(deps);
    expect(slack.posts).toBe(1);
    const posted = slack.messages[0]!;
    expect(posted).toMatchObject({ channel: 'C0RUNTIME1', thread_ts: ts, text: members[0]?.params['text'] });
    const [x] = await db.sql<{ external_ref: string }[]>`
      SELECT x.external_ref FROM executions x JOIN actions a ON a.id = x.action_id
      WHERE a.type = 'slack.message.reply' AND a.params->>'thread_ts' = ${ts}`;
    expect(x?.external_ref).toBe(`slack:T0SYNTH01:C0RUNTIME1:${posted.ts}`);
    // The connector stores the post as the owner's outbound message: matched by its object key, never read as theirs.
    const echo = await ingest('slack-test', `C0RUNTIME1:${posted.ts}`, slack.echo(posted));
    const qreads = fakes.qreadCalls.length;
    await drain();
    expect(await eventOf(echo)).toMatchObject({ origin: 'owner_approved', next: 'own_echo' });
    expect(fakes.qreadCalls).toHaveLength(qreads);
    expect(await eventOf(raw)).toMatchObject({ origin: 'external', next: 'qread' });
  });

  it('a Telegram ask is answered from the owner\'s account: telegram.message.send quoting it, then its echo is own (D-271)', async () => {
    await realSources();
    const tg = new FakeTelegramSend();
    deps = { ...deps, gate: { ...gate, registry: gateRegistry({ telegram: { account: async () => tg } }) } };
    const ask = '@owner_synthetic can you review the audit before Friday? The release notes too.';
    fakes.script = (e) => (e.text === ask ? request('can you review the audit before Friday?', 'before Friday', 'admin') : fyi());
    const raw = await ingest('tg-test', '-4000000001:70', tgRaw('group-mention', { id: 70, message: ask }));
    await drain();
    const members = await replyMembers('telegram:-4000000001');
    expect(members.map((m) => m.type)).toEqual(['telegram.message.send', 'commitment.record']);
    expect(members[0]?.params).toMatchObject({ conversation: 'telegram:-4000000001', topic_id: null, reply_to_msg_id: 70 });
    await outboxTick(deps);
    expect(tg.posts).toBe(1);
    const posted = tg.messages[0]!;
    expect(posted).toMatchObject({ peer: '-4000000001', replyTo: 70, text: String(members[0]?.params['text']).trim() });
    // The connector stores the post as the owner's outbound message: matched by its object key, never read as theirs.
    const echo = await ingest('tg-test', `-4000000001:${posted.id}`, tg.echo(posted, 'group', 'Runtime core'));
    const qreads = fakes.qreadCalls.length;
    await drain();
    expect(await eventOf(echo)).toMatchObject({ origin: 'owner_approved', next: 'own_echo' });
    expect(fakes.qreadCalls).toHaveLength(qreads);
    expect(await eventOf(raw)).toMatchObject({ origin: 'external', next: 'qread' });
  });
});
