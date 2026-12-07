// The M0 pipeline end to end (ROADMAP.md §15.1; issues #8, #12) with fakes for every injected interface (Q-reader,
// Lead consult, CoS, Writer, Notifier) and the real gate: sim say (with a duplicate delivery) → normalize → route →
// qread → case → consult → cos.case → draft → propose (executes by default, D-241) → outbox → case done → the owner
// is told what was done. Plus S-stale, the halt, the `ask_actions` card path (notifier tiers, expiry), the
// forced-consult variants, the S-audit analog, the quote check, triage, crash re-runs and the Slack/Telegram
// normalizers. Runs only with SBRAIN_TEST_DATABASE_URL.

import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_WORLD_DIR, runSim } from '../src/cli/sim.js';
import { simSay } from '../src/conn/sim.js';
import type { JsonObject } from '../src/core/hash.js';
import type { CosCaseOutput, QReadOutput } from '../src/core/protocol.js';
import { gateRegistry } from '../src/gate/actions.js';
import { createLanePicker } from '../src/llmproxy/picker.js';
import { approve, getCard, openSession, propose, runOutbox, type GateDeps } from '../src/gate/gateway.js';
import { clearHalt, setHalt } from '../src/gate/halt.js';
import { syncCases } from '../src/orch/cases.js';
import { restartCase } from '../src/orch/control.js';
import { drainJobs, enqueue } from '../src/orch/jobs.js';
import { deliverDue, notifierDeps } from '../src/orch/notifier.js';
import type { ConsultInput, CosCaseInput, NotificationToDeliver, QReadEvent, WriterInput } from '../src/orch/ports.js';
import { resolveRouteTarget, setConversationRoute } from '../src/orch/routing.js';
import { addresseeOf, normalizeStage } from '../src/orch/stages.js';
import { outboxTick, pipelineHandlers, startOrch, sweepTick } from '../src/orch/start.js';
import { threadMessages, transitionCase, type OrchDeps } from '../src/orch/support.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { defaultModels } from '../src/runner/models.js';
import { StepError } from '../src/runner/engine.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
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

function cosOut(over: Partial<CosCaseOutput> = {}): CosCaseOutput {
  return {
    v: 1, decision: 'propose',
    what: 'Reply to Alex: support the new scheduling strategy by Fri 4 Dec',
    why: 'Alex needs it for the demo; the Lead says it is feasible in about a day',
    recommend: 'Approve the reply and record the commitment',
    content_spec: { v: 1, recipient: 'alex', lang: 'en', register: 'pro', facts: ['feasible', '~1d'],
      commitments: [{ what: 'Support the new scheduling strategy', due_text: null, use_ask_deadline: true }],
      plain_draft: 'Yes, we can support it by Friday.' },
    issue: null,
    ...over,
  };
}

/** A coherent fake CoS: its plain draft says the ask's own deadline (the gate's containment check reads it, D-38). */
function coherentCos(i: CosCaseInput): CosCaseOutput {
  return cosOut({ content_spec: { ...cosOut().content_spec,
    plain_draft: `Yes, we can support the new scheduling strategy${i.ask.dueText ? ` ${i.ask.dueText}` : ''}.` } });
}

class Fakes {
  qreadCalls: QReadEvent[] = [];
  consultCalls: ConsultInput[] = [];
  cosCalls: CosCaseInput[] = [];
  writerCalls: WriterInput[] = [];
  delivered: NotificationToDeliver[] = [];
  script: QReadScript = () => fyi();
  writerFails = 0;
  /** The lane the Writer fails on, as Gemini down does (a 503 after its retry: `upstream`), and the lanes it ran on. */
  writerFailsOn: string | null = null;
  writerLanes: (string | undefined)[] = [];
  /** Runs once, inside the next Writer call: after the CoS has decided on the thread, before propose. */
  duringDraft: (() => Promise<void>) | null = null;
  // A coherent fake CoS: its plain draft says the ask's own deadline (the gate's containment check reads it, D-38).
  cos: (i: CosCaseInput) => CosCaseOutput = coherentCos;

  steps(): OrchDeps['steps'] {
    return {
      qreader: { classify: async (e) => { this.qreadCalls.push(e); return this.script(e); } },
      consulter: { consult: async (i) => {
        this.consultCalls.push(i);
        return { status: 'answered', messageId: null, reply: { v: 1, verdict: 'feasible', confidence: 0.8, est_effort: '1d',
          risks: ['no perf benchmark'], answer: 'Feasible: strategy.ts already has the plug-in point.' } };
      } },
      cos: { caseStep: async (i, auth) => {
        expect(auth.sessionToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
        this.cosCalls.push(i);
        return this.cos(i);
      } },
      writer: { draft: async (i, auth) => {
        this.writerCalls.push(i);
        this.writerLanes.push(auth.lane);
        if (auth.lane !== undefined && auth.lane === this.writerFailsOn) throw new StepError('upstream', 'gemini: HTTP 503 UNAVAILABLE', 503);
        const hook = this.duringDraft;
        this.duringDraft = null;
        if (hook) await hook();
        if (this.writerFails > 0) { this.writerFails--; throw new Error('writer down'); }
        return { v: 1, text: `Hi ${i.recipient?.name ?? 'there'}, ${i.spec.plain_draft}` };
      } },
      notifier: { deliver: async (n) => { this.delivered.push(n); return { status: 'sent' as const }; } },
    };
  }
}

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
  const drain = () => drainJobs(db.sql, { handlers: pipelineHandlers(deps) });
  const say = (as: string, channel: string, text: string, opts: { thread?: string; dup?: boolean; type?: 'channel' | 'group'; files?: { name: string; mime: string; bytes: Uint8Array }[]; forwardedFrom?: string } = {}) =>
    simSay(db.sql, { as, channel, text, at: now, thread: opts.thread ?? null, dup: opts.dup ?? false, channelType: opts.type ?? 'channel',
      files: opts.files ?? [], forwardedFrom: opts.forwardedFrom ? { name: opts.forwardedFrom, date: now } : null }, { dataDir });
  const caseOf = async (threadKey: string) => {
    const [c] = await db.sql<{ id: string; state: string; revision: number; deadline: Date | null; respond_by: Date | null;
      consult_status: string; project_id: string | null; sender_id: string | null }[]>`
      SELECT id, state, revision, deadline, respond_by, consult_status, project_id, sender_id FROM cases WHERE thread_key = ${threadKey}`;
    return c;
  };
  const transitions = async (caseId: string) => (await db.sql<{ from_state: string; to_state: string; by: string }[]>`
    SELECT from_state, to_state, by FROM case_transitions WHERE case_id = ${caseId} ORDER BY id`).map((t) => `${t.from_state}>${t.to_state}:${t.by}`);
  const liveProposal = async (caseId: string) => {
    const [p] = await db.sql<{ id: string; status: string; why: string }[]>`
      SELECT id, status, why FROM proposals WHERE case_id = ${caseId} ORDER BY created_at DESC LIMIT 1`;
    return p;
  };
  /** The notifier's decisions for proposal cards, oldest first (M3: a decision waits for its window). */
  const notified = async () => db.sql<{ proposalId: string; tier: string; delivery: string; deliverAt: Date | null }[]>`
    SELECT proposal_id AS "proposalId", tier, delivery, deliver_at AS "deliverAt" FROM notifications
    WHERE kind = 'proposal' ORDER BY created_at, id`;
  /** What the owner was told about auto-executed proposals (D-258), oldest first. */
  const doneNotes = async () => db.sql<{ proposalId: string; tier: string; body: JsonObject }[]>`
    SELECT proposal_id AS "proposalId", tier, body FROM notifications WHERE kind = 'done' ORDER BY created_at, id`;
  /** Runs `f` with the owner's `ask_actions` setting naming every action type: case proposals wait for a card. */
  const asking = async <T>(f: () => Promise<T>): Promise<T> => {
    await db.sql`INSERT INTO owner_settings (key, value) VALUES ('ask_actions', '["*"]')
                 ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    try {
      return await f();
    } finally {
      await db.sql`DELETE FROM owner_settings WHERE key = 'ask_actions'`;
    }
  };
  const approveTelegram = async (proposalId: string) => {
    const card = await getCard(db.sql, gate, proposalId);
    return approve(db.sql, gate, { proposalId, renderedHash: card!.renderedHash.slice(0, 8), channel: 'telegram', channelRef: '42' });
  };

  beforeAll(async () => {
    db = await freshDb();
    dataDir = mkdtempSync(join(tmpdir(), 'sbrain-orch-'));
    const seeded = await seedWorld(db.sql, await loadWorld(DEFAULT_WORLD_DIR));
    expect(seeded).toMatchObject({ people: 4, projects: 1, conversations: 3, agents: 10 });
  });
  afterAll(async () => {
    const [r] = await db.sql<{ broken: string | null }[]>`SELECT audit_verify()::text AS broken`;
    expect(r?.broken).toBeNull();
    rmSync(dataDir, { recursive: true, force: true });
    await db.drop();
  });
  beforeEach(() => {
    now = T0;
    fakes = new Fakes();
    deps = { sql: db.sql, gate, now: () => now, steps: fakes.steps() };
  });

  it('main flow: duplicate dropped, forced consult, proposal executed by default, outbox, case done, owner told', async () => {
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

    // case: deadline Fri 18:00 Paris, respond_by Wed 17:30 Paris, forced consult of pl:runtime
    const c = await caseOf(said.threadKey);
    expect(c?.deadline?.toISOString()).toBe(new Date(MAIN.expect.deadline).toISOString());
    expect(c?.respond_by?.toISOString()).toBe(new Date(MAIN.expect.respond_by).toISOString());
    expect(c).toMatchObject({ state: 'proposed', consult_status: 'answered', revision: 0 });
    expect(fakes.consultCalls).toHaveLength(1);
    expect(fakes.consultCalls[0]).toMatchObject({ leadAgent: 'pl:runtime', request: { want: 'feasibility', mode: 'quick' } });
    expect(fakes.cosCalls[0]).toMatchObject({ consult: { status: 'answered' }, sender: { name: 'Alex', stakeholder: true },
      ask: { dueText: 'by Friday' }, deadline: MAIN.expect.deadline.replace('Z', '.000Z'), recheck: null, githubRepo: null });
    expect(await transitions(c!.id)).toEqual([
      'new>investigating:orch:case.open', 'investigating>awaiting_consult:orch:consult',
      'awaiting_consult>drafting:orch:consult', 'drafting>proposed:orch:propose']);

    // the bundle: chat.send in the thread + commitment.record due at the ask's deadline, approved by the gate at once
    // and queued without an approval (D-241, D-258); no card
    const p = await liveProposal(c!.id);
    expect(p?.status).toBe('approved');
    const actions = await db.sql<{ type: string; params: JsonObject; decision: string; status: string }[]>`
      SELECT type, params, decision, status FROM actions WHERE proposal_id = ${p!.id} ORDER BY seq`;
    expect(actions.map((a) => a.type)).toEqual(['chat.send', 'commitment.record']);
    expect(actions[0]?.params).toMatchObject({ channel: 'runtime', thread_key: said.threadKey });
    expect(String(actions[0]?.params['text'])).toMatch(/^Hi Alex/);
    expect(actions[1]?.params).toMatchObject({ side: 'me', due_at: '2026-12-04T17:00:00.000Z', thread_key: said.threadKey });
    expect(actions.every((a) => a.decision === 'allow' && a.status === 'approved')).toBe(true);
    const queued = await db.sql<{ authorization_kind: string; authorization_id: string | null; status: string }[]>`
      SELECT x.authorization_kind, x.authorization_id, x.status FROM executions x JOIN actions a ON a.id = x.action_id
      WHERE a.proposal_id = ${p!.id} ORDER BY a.seq`;
    expect(queued).toEqual([0, 1].map(() => ({ authorization_kind: 'auto', authorization_id: null, status: 'queued' })));
    // the Writer's draft check gets the people directory (not the owner) and the deadline in owner-local time
    expect(fakes.writerCalls[0]).toMatchObject({ recipient: { name: 'Alex' }, dates: ['2026-12-04T18:00'] });
    expect(fakes.writerCalls[0]?.people).toContain('Alex');
    expect(fakes.writerCalls[0]?.people).not.toContain('Owner');
    expect(fakes.delivered).toEqual([]);
    expect(await notified()).toEqual([]);

    // steps ran once each, under their own sessions
    const runs = await db.sql<{ agent_id: string; status: string }[]>`SELECT agent_id, status FROM runs ORDER BY started_at`;
    expect(runs.map((r) => `${r.agent_id}:${r.status}`)).toEqual(['qreader:ok', 'pl:runtime:ok', 'cos:ok', 'writer:ok']);

    // the outbox executes; the case follows; the owner is told what was done, at `decide`, in the 13:30 window
    await outboxTick(deps);
    expect((await caseOf(said.threadKey))?.state).toBe('done');
    expect((await transitions(c!.id)).slice(4)).toEqual([
      'proposed>approved:orch:outcome', 'approved>executing:orch:outcome', 'executing>done:orch:outcome']);
    expect(await db.sql`SELECT 1 FROM approvals`).toHaveLength(0);
    const notes = await doneNotes();
    expect(notes).toEqual([{ proposalId: p!.id, tier: 'decide', body: expect.objectContaining({
      what: expect.stringMatching(/^Replied to Alex in #runtime: "Hi Alex/), recommend: expect.stringMatching(/^Recorded the commitment/) }) }]);
    expect(fakes.delivered).toEqual([]);
    now = new Date('2026-12-01T12:30:05Z');
    await deliverDue(notifierDeps(deps));
    expect(fakes.delivered).toEqual([expect.objectContaining({ proposalId: p!.id, tier: 'decide', kind: 'done' })]);
    // the cockpit marks the row delivered once Telegram has it (cockpit.deliver); the fake notifier does not
    await db.sql`UPDATE notifications SET delivered_at = ${now} WHERE kind = 'done' AND proposal_id = ${p!.id}`;
    const sent = await db.sql<{ channel: string; thread_key: string; text: string }[]>`SELECT channel, thread_key, text FROM sim_outbox`;
    expect(sent).toEqual([{ channel: 'runtime', thread_key: said.threadKey, text: String(actions[0]?.params['text']) }]);
    const [k] = await db.sql<{ side: string; due_at: Date; dated: boolean }[]>`SELECT side, due_at, dated FROM commitments`;
    expect(k).toMatchObject({ side: 'me', dated: true });
    expect(k?.due_at.toISOString()).toBe('2026-12-04T17:00:00.000Z');

    // `sbrain sim tail` shows what was sent
    const out: string[] = [];
    expect(await runSim(['tail'], db.sql, { out: (l) => out.push(l), err: () => {}, env: 'dev' })).toBe(0);
    expect(out.join('\n')).toContain('#runtime [');
    expect(out.join('\n')).toContain('  Hi Alex, Yes, we can support');

    // crash re-runs (S-crash style): re-enqueue every completed stage; nothing is duplicated, no model is called again
    const [raw] = await db.sql<{ id: string }[]>`SELECT raw_id AS id FROM events WHERE id = ${ev!.id}`;
    await enqueue(db.sql, 'normalize', { raw_id: raw!.id });
    await enqueue(db.sql, 'qread', { event_id: ev!.id });
    await enqueue(db.sql, 'case.open', { event_id: ev!.id, ask: 0 });
    await enqueue(db.sql, 'cos.case', { case_id: c!.id, revision: 0 });
    await enqueue(db.sql, 'propose', { case_id: c!.id, revision: 0, writer_fallback: false });
    await enqueue(db.sql, 'notify', { proposal_id: p!.id });
    await drain();
    await outboxTick(deps);
    const counts = await db.sql<{ t: string; n: number }[]>`
      SELECT 'events' AS t, count(*)::int AS n FROM events UNION ALL SELECT 'cases', count(*)::int FROM cases
      UNION ALL SELECT 'proposals', count(*)::int FROM proposals UNION ALL SELECT 'notifications', count(*)::int FROM notifications
      UNION ALL SELECT 'sim_outbox', count(*)::int FROM sim_outbox UNION ALL SELECT 'commitments', count(*)::int FROM commitments`;
    expect(Object.fromEntries(counts.map((r) => [r.t, r.n]))).toEqual({ events: 1, cases: 1, proposals: 1, notifications: 1, sim_outbox: 1, commitments: 1 });
    expect(fakes.qreadCalls).toHaveLength(1);
    expect(fakes.cosCalls).toHaveLength(1);
    expect(fakes.delivered).toHaveLength(1);
    expect(await db.sql`SELECT 1 FROM executions`).toHaveLength(2);
    const [failed] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM jobs WHERE status <> 'done'`;
    expect(failed?.n).toBe(0);
  });

  it('S-stale: a newer message in the thread invalidates the queued bundle; the case goes back to the CoS', async () => {
    const text = 'Can we ship the retry backoff cap by tomorrow?';
    fakes.script = (e) => (e.text === text ? request(text, 'by tomorrow') : fyi());
    const said = await say('alex', 'runtime', text);
    await drain();
    const c = await caseOf(said.threadKey);
    const p1 = await liveProposal(c!.id);
    expect(p1?.status).toBe('approved'); // queued without a card (D-241)
    now = new Date(T0.getTime() + 30 * 60_000);
    expect(await syncCases(deps)).toBe(1);
    expect((await caseOf(said.threadKey))?.state).toBe('approved');

    // Alex posts in the same thread before the outbox runs (outbox paused)
    now = new Date(T0.getTime() + 31 * 60_000);
    await say('alex', 'runtime', 'Actually, could it also cover the weighted strategy?', { thread: said.id });
    await drain();

    const after = await caseOf(said.threadKey);
    expect(after).toMatchObject({ revision: 1 });
    expect((await db.sql<{ status: string }[]>`SELECT status FROM proposals WHERE id = ${p1!.id}`)[0]?.status).toBe('invalidated');
    const ex = await db.sql<{ status: string; error: string }[]>`
      SELECT e.status, e.error FROM executions e JOIN actions a ON a.id = e.action_id WHERE a.proposal_id = ${p1!.id}`;
    expect(ex.every((x) => x.status === 'failed' && x.error === 'invalidated:newer_inbound')).toBe(true);
    // the CoS rechecked (revision 1) with the newer message in the thread, and a fresh card is pending
    expect(fakes.cosCalls).toHaveLength(2);
    expect(fakes.cosCalls[1]).toMatchObject({ revision: 1, recheck: { previousProposal: p1!.id, reason: 'invalidated' } });
    expect(fakes.cosCalls[1]?.thread.map((m) => m.text)).toContain('Actually, could it also cover the weighted strategy?');
    expect(after?.state).toBe('proposed');
    const p2 = await liveProposal(c!.id);
    expect(p2?.id).not.toBe(p1!.id);
    expect(p2?.status).toBe('approved');
    expect(await transitions(c!.id)).toContain('approved>drafting:orch:recheck');

    // the outbox never sends the dead bundle: only the rechecked reply goes out, and the owner hears of that one
    await outboxTick(deps);
    const [p2text] = await db.sql<{ text: string }[]>`SELECT params->>'text' AS text FROM actions WHERE proposal_id = ${p2!.id} AND seq = 0`;
    const sent = await db.sql<{ text: string }[]>`SELECT text FROM sim_outbox WHERE thread_key = ${said.threadKey}`;
    expect(sent).toEqual([{ text: p2text!.text }]);
    expect((await caseOf(said.threadKey))?.state).toBe('done');
    expect((await doneNotes()).filter((n) => n.proposalId === p1!.id || n.proposalId === p2!.id).map((n) => n.proposalId))
      .toEqual([p2!.id]);
    expect((await notified()).filter((n) => n.proposalId === p1!.id || n.proposalId === p2!.id)).toEqual([]);
  });

  it('a halt cancels the queued bundle; the case comes back paused and the owner restarts it (G6, D-198)', async () => {
    const text = 'Can you confirm the strategy plug-in API by tomorrow?';
    fakes.script = (e) => (e.text === text ? request(text, 'by tomorrow', 'admin') : fyi());
    const said = await say('alex', 'runtime', text);
    await drain();
    const c = await caseOf(said.threadKey);
    const p = await liveProposal(c!.id);
    await syncCases(deps);
    expect((await caseOf(said.threadKey))?.state).toBe('approved');
    try {
      expect((await setHalt(db.sql, { actor: 'owner:cli' })).revoked).toContain(p!.id);
      await outboxTick(deps);
      expect(await caseOf(said.threadKey)).toMatchObject({ state: 'halted', revision: 0 });
      expect(fakes.cosCalls).toHaveLength(1);
    } finally {
      await clearHalt(db.sql, { actor: 'owner:cli' });
    }
    const ex = await db.sql<{ status: string; error: string }[]>`
      SELECT a.status, x.error FROM executions x JOIN actions a ON a.id = x.action_id WHERE a.proposal_id = ${p!.id}`;
    expect(ex).toEqual([0, 1].map(() => ({ status: 'cancelled', error: 'cancelled:halted' })));
    // nothing restarts on its own after the resume: the case is paused, nothing was sent, the CoS was not called again
    await outboxTick(deps);
    await drain();
    expect(await caseOf(said.threadKey)).toMatchObject({ state: 'paused', revision: 0 });
    expect(fakes.cosCalls).toHaveLength(1);
    expect((await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM sim_outbox WHERE thread_key = ${said.threadKey}`)[0]?.n).toBe(0);
    expect((await doneNotes()).map((n) => n.proposalId)).not.toContain(p!.id);
    // the owner restarts it: the CoS proposes again at revision 1, which runs once
    expect(await restartCase(deps, c!.id, 'owner:cli')).toMatchObject({ ok: true, state: 'drafting', revision: 1 });
    await drain();
    await outboxTick(deps);
    expect(await caseOf(said.threadKey)).toMatchObject({ state: 'done', revision: 1 });
    expect((await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM sim_outbox WHERE thread_key = ${said.threadKey}`)[0]?.n).toBe(1);
  });

  it('S-stale at birth: a newer message stored while the case drafts kills the reply before it runs (D-259)', async () => {
    const text = 'Can we add jitter to the retry backoff by tomorrow?';
    const follow = 'Also, keep the cap at 30 s please.';
    fakes.script = (e) => (e.text === text ? request(text, 'by tomorrow') : fyi());
    const said = await say('alex', 'runtime', text);
    fakes.duringDraft = async () => {
      now = new Date(T0.getTime() + 60_000);
      const s2 = await say('alex', 'runtime', follow, { thread: said.id });
      await normalizeStage(deps, s2.deliveries[0]!); // stored now: no proposal exists yet for it to invalidate
    };
    await drain();
    const c = await caseOf(said.threadKey);
    const ps = await db.sql<{ id: string; status: string }[]>`SELECT id, status FROM proposals WHERE case_id = ${c!.id} ORDER BY created_at`;
    expect(ps.map((p) => p.status)).toEqual(['invalidated', 'approved']);
    const ex = await db.sql<{ status: string; error: string }[]>`
      SELECT x.status, x.error FROM executions x JOIN actions a ON a.id = x.action_id WHERE a.proposal_id = ${ps[0]!.id}`;
    expect(ex.length).toBeGreaterThan(0);
    expect(ex.every((x) => x.status === 'failed' && x.error === 'invalidated:newer_inbound')).toBe(true);
    // the CoS rechecked with the newer message, and only that reply goes out
    expect(fakes.cosCalls).toHaveLength(2);
    expect(fakes.cosCalls[0]?.thread.map((m) => m.text)).not.toContain(follow);
    expect(fakes.cosCalls[1]).toMatchObject({ revision: 1, recheck: { previousProposal: ps[0]!.id, reason: 'invalidated' } });
    expect(fakes.cosCalls[1]?.thread.map((m) => m.text)).toContain(follow);
    await outboxTick(deps);
    const [p2text] = await db.sql<{ text: string }[]>`SELECT params->>'text' AS text FROM actions WHERE proposal_id = ${ps[1]!.id} AND seq = 0`;
    expect(await db.sql`SELECT text FROM sim_outbox WHERE thread_key = ${said.threadKey}`).toEqual([{ text: p2text!.text }]);
    expect(await caseOf(said.threadKey)).toMatchObject({ state: 'done', revision: 1 });
    expect((await doneNotes()).filter((n) => ps.some((p) => p.id === n.proposalId)).map((n) => n.proposalId)).toEqual([ps[1]!.id]);
  });

  it('a halt between members stops the rest; the owner still hears what went out (G4, D-259)', async () => {
    const text = 'Can you confirm the backoff defaults by tomorrow?';
    fakes.script = (e) => (e.text === text ? request(text, 'by tomorrow', 'admin') : fyi());
    const said = await say('alex', 'runtime', text);
    await drain();
    const c = await caseOf(said.threadKey);
    const p = await liveProposal(c!.id);
    const [seq0] = await db.sql<{ id: string }[]>`SELECT id FROM actions WHERE proposal_id = ${p!.id} AND seq = 0`;
    // the reply goes out, then a halt lands before the commitment runs
    expect(await runOutbox(db.sql, gate, 1)).toEqual([expect.objectContaining({ actionId: seq0!.id, status: 'succeeded' })]);
    try {
      expect((await setHalt(db.sql, { actor: 'owner:cli' })).revoked).toContain(p!.id);
      await outboxTick(deps);
    } finally {
      await clearHalt(db.sql, { actor: 'owner:cli' });
    }
    await outboxTick(deps);
    expect((await caseOf(said.threadKey))?.state).toBe('failed');
    const notes = (await doneNotes()).filter((n) => n.proposalId === p!.id);
    expect(notes).toEqual([{ proposalId: p!.id, tier: 'decide', body: expect.objectContaining({
      what: expect.stringMatching(/^Replied to Alex in #runtime: "/), why: expect.stringMatching(/^Not done: Recorded the commitment/),
      recommend: 'Stopped by the halt; the rest will not run on its own.' }) }]);
    await outboxTick(deps);
    expect((await doneNotes()).filter((n) => n.proposalId === p!.id)).toHaveLength(1);
  });

  it('a halt never parks a drafting case whose reply already ran; a paused one that ran is not restarted (D-259)', async () => {
    const text = 'Can you review the scheduler RFC by tomorrow?';
    fakes.script = (e) => (e.text === text ? request(text, 'by tomorrow', 'admin') : fyi());
    const said = await say('alex', 'runtime', text);
    await drain();
    const c = await caseOf(said.threadKey);
    const p = await liveProposal(c!.id);
    // the window between propose committing and the case's move to `proposed` (a crash at orch.propose.after_gate_propose)
    expect(await transitionCase(db.sql, c!.id, ['proposed'], 'drafting', 'test', { revision: 0 })).toBe(true);
    await outboxTick(deps); // the reply runs; syncCases leaves a drafting case alone
    const sent = async () => (await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM sim_outbox WHERE thread_key = ${said.threadKey}`)[0]?.n;
    expect(await sent()).toBe(1);
    // a paused case whose latest proposal ran is not restarted: the CoS would decide again as if nothing went out
    expect(await transitionCase(db.sql, c!.id, ['drafting'], 'paused', 'test', { revision: 0 })).toBe(true);
    expect(await restartCase(deps, c!.id, 'owner:cli')).toEqual({ ok: false, reason: 'already_acted' });
    expect(await transitionCase(db.sql, c!.id, ['paused'], 'drafting', 'test', { revision: 0 })).toBe(true);
    try {
      await setHalt(db.sql, { actor: 'owner:cli' });
      await outboxTick(deps);
      expect(await caseOf(said.threadKey)).toMatchObject({ state: 'drafting', revision: 0 });
    } finally {
      await clearHalt(db.sql, { actor: 'owner:cli' });
    }
    // its propose job re-runs after the resume, finds the proposal that ran, and the case follows it to done
    await enqueue(db.sql, 'propose', { case_id: c!.id, revision: 0, writer_fallback: false });
    await drain();
    await outboxTick(deps);
    expect(await caseOf(said.threadKey)).toMatchObject({ state: 'done', revision: 0 });
    expect(await db.sql`SELECT 1 FROM proposals WHERE case_id = ${c!.id}`).toHaveLength(1);
    expect((await liveProposal(c!.id))?.id).toBe(p!.id);
    expect(await sent()).toBe(1);
    expect(fakes.cosCalls).toHaveLength(1);
  });

  it('a halt revokes an asked, approved card the same way (R6, D-136)', async () => {
    await asking(async () => {
      const text = 'Can you confirm the plug-in API freeze by tomorrow?';
      fakes.script = (e) => (e.text === text ? request(text, 'by tomorrow', 'admin') : fyi());
      const said = await say('alex', 'runtime', text);
      await drain();
      const c = await caseOf(said.threadKey);
      const p = await liveProposal(c!.id);
      expect(p?.status).toBe('pending');
      expect(await approveTelegram(p!.id)).toMatchObject({ ok: true });
      await syncCases(deps);
      try {
        expect((await setHalt(db.sql, { actor: 'owner:cli' })).revoked).toContain(p!.id);
        await outboxTick(deps);
      } finally {
        await clearHalt(db.sql, { actor: 'owner:cli' });
      }
      await outboxTick(deps);
      expect(await caseOf(said.threadKey)).toMatchObject({ state: 'paused', revision: 0 });
      const [ap] = await db.sql<{ revoked: boolean }[]>`
        SELECT revoked_at IS NOT NULL AS revoked FROM approvals WHERE proposal_id = ${p!.id}`;
      expect(ap?.revoked).toBe(true);
      expect((await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM sim_outbox WHERE thread_key = ${said.threadKey}`)[0]?.n).toBe(0);
    });
  });

  it('a caseless action an agent asks about (action_submit, ask: true) reaches the owner as a card, once (D-258)', async () => {
    const sess = await openSession(db.sql, gate, { agentId: 'cos', domain: 'synthetic', originChannel: 'event', ttlSeconds: 600, budgetTokens: 1 });
    const r = await propose(db.sql, gate, { sessionId: sess.id, caseId: null, what: 'Post the release note', why: 'v0.9 is tagged',
      recommend: 'Approve to run it', ask: true, actions: [{ type: 'chat.send', params: { channel: 'general', thread_key: null,
        text: 'v0.9 is out.' } }] });
    expect(r).toMatchObject({ ok: true, status: 'pending' });
    const id = r.ok ? r.proposalId : '';
    await outboxTick(deps);
    await outboxTick(deps);
    expect((await notified()).filter((n) => n.proposalId === id)).toEqual([expect.objectContaining({ proposalId: id, tier: 'decide' })]);
    expect(await db.sql`SELECT 1 FROM executions x JOIN actions a ON a.id = x.action_id WHERE a.proposal_id = ${id}`).toHaveLength(0);
  });

  it('a technical ask from a non-stakeholder still consults the Lead (S-audit analog: intro + forwarded audit file; T6)', async () => {
    const intro = 'Hi both! Intro: Bob ran the external security audit of runtime last month. Bob, meet the owner, who leads runtime.';
    const ask = 'Could you go over the findings and tell me which ones you will fix before the 1.0 release?';
    const text = `Thanks Sam! Forwarding our audit report. ${ask} End of next week would be ideal.`;
    fakes.script = (e) => (e.text === text ? request(ask, 'End of next week') : fyi());
    fakes.cos = () => cosOut({ what: 'Acknowledge the audit and say which findings get fixed for 1.0', why: 'Bob asks for a fix list',
      content_spec: { ...cosOut().content_spec, recipient: 'bob', commitments: [], plain_draft: 'Thanks Bob, got the audit report.' } });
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
    const c = await caseOf(first.threadKey);
    expect(c).toMatchObject({ state: 'proposed', consult_status: 'answered', project_id: await ent('project', 'runtime') });
    expect(c?.deadline?.toISOString()).toBe('2026-12-11T17:00:00.000Z');
    // Bob is no stakeholder of runtime: the forced consult no longer asks (plan T6, D-263).
    expect(fakes.consultCalls).toHaveLength(1);
    expect(fakes.consultCalls[0]).toMatchObject({ leadAgent: 'pl:runtime' });
    expect(fakes.cosCalls[0]).toMatchObject({ consult: { status: 'answered' }, sender: { name: 'Bob', stakeholder: false } });
    expect((await liveProposal(c!.id))?.why).toBe('Bob asks for a fix list');
    expect(await transitions(c!.id)).toEqual([
      'new>investigating:orch:case.open', 'investigating>awaiting_consult:orch:consult',
      'awaiting_consult>drafting:orch:consult', 'drafting>proposed:orch:propose']);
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
    expect(await stage(a.threadKey)).toEqual([expect.objectContaining({ addressee: 'owner', triage: 'case', reason: 'group_ask_on_owner_project' })]);
    expect(await caseOf(a.threadKey)).toMatchObject({ state: 'proposed', consult_status: 'answered' });
    expect(fakes.consultCalls).toHaveLength(1);
    expect(await stage(b.threadKey)).toEqual([expect.objectContaining({ addressee: 'group', triage: 'brief', reason: 'addressee:group' })]);
    expect(await stage(c.threadKey)).toEqual([expect.objectContaining({ addressee: 'group', triage: 'brief' })]);
    expect(await caseOf(b.threadKey)).toBeUndefined();
    expect(await caseOf(c.threadKey)).toBeUndefined();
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

  it('the quote check drops an ask whose quote is not in the text; no case opens', async () => {
    const text = 'FYI the benchmark job is green again.';
    fakes.script = () => request('Please deploy to production now', 'today');
    const said = await say('sam', 'runtime', text);
    await drain();
    const [stage] = await db.sql<{ result: { dropped: { asks: number }; asks: unknown[] } }[]>`
      SELECT s.result FROM event_stages s JOIN events e ON e.id = s.event_id WHERE e.thread_key = ${said.threadKey} AND s.stage = 'qread'`;
    expect(stage?.result.dropped.asks).toBe(1);
    expect(stage?.result.asks).toEqual([]);
    expect(await caseOf(said.threadKey)).toBeUndefined();
  });

  it('an unknown sender becomes an unverified person, and their explicit ask opens a case (T1, D-260)', async () => {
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
    expect(stage?.result.asks).toEqual([expect.objectContaining({ triage: 'case', reason: 'explicit_ask_to_owner' })]);
    expect(await caseOf(said.threadKey)).toMatchObject({ state: 'proposed', sender_id: expect.any(String) });
  });

  it('a technical ask on a project consults its Lead whoever asks; a non-technical ask goes straight to the CoS', async () => {
    const t1 = 'Could you review the logging RFC by Thursday?';
    const t2 = 'Can we move our 1:1 to Thursday?';
    fakes.script = (e) => (e.text === t1 ? request(t1, 'by Thursday') : e.text === t2 ? request(t2, null, 'scheduling') : fyi());
    const a = await say('sam', 'general', t1);
    const b = await say('alex', 'runtime', t2);
    await drain();
    // Sam has one project, so his #general message routes to runtime by sender; he is not a stakeholder (T6, D-263).
    expect(fakes.cosCalls.find((i) => i.ask.quote === t1)?.consult).toMatchObject({ status: 'answered' });
    expect(fakes.cosCalls.find((i) => i.ask.quote === t2)?.consult).toEqual({ status: 'none', skippedReason: null });
    expect((await caseOf(a.threadKey))).toMatchObject({ state: 'proposed', consult_status: 'answered' });
    expect((await caseOf(b.threadKey))).toMatchObject({ state: 'proposed', respond_by: null });
    expect(fakes.consultCalls).toHaveLength(1);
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
    // Silent: no case, no card, no notification; the owner's own asks never open a case.
    expect((await db.sql`SELECT 1 FROM cases WHERE thread_key IN (${a.threadKey}, ${b.threadKey})`).length).toBe(0);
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

  it('the Writer failing twice falls back to the CoS draft and says so on the card', async () => {
    const text = 'Could you confirm the release date by Wednesday?';
    fakes.script = (e) => (e.text === text ? request(text, 'by Wednesday', 'admin') : fyi());
    fakes.writerFails = 2;
    const said = await say('alex', 'runtime', text);
    await drain();
    const c = await caseOf(said.threadKey);
    const p = await liveProposal(c!.id);
    expect(p?.why).toMatch(/\(Writer failed: CoS draft\)$/);
    const [a] = await db.sql<{ params: JsonObject }[]>`SELECT params FROM actions WHERE proposal_id = ${p!.id} AND seq = 0`;
    expect(a?.params['text']).toBe('Yes, we can support the new scheduling strategy by Wednesday.');
    expect(fakes.writerCalls).toHaveLength(2);
  });

  it('with the engine pool, the Writer whose Gemini lane fails drafts on Opus on a plan; the card has its draft (plan W1)', async () => {
    const text = 'Could you confirm the rollout date by Thursday?';
    fakes.script = (e) => (e.text === text ? request(text, 'by Thursday', 'admin') : fyi());
    fakes.writerFailsOn = 'gemini-api';
    deps = { ...deps, picker: createLanePicker({ sql: db.sql, models: defaultModels(),
      lanes: { claude: [{ lane: 'claude-a', account: 'a' }], codex: [], gemini: { account: 'default' } } }) };
    const said = await say('alex', 'runtime', text);
    await drain();
    const c = await caseOf(said.threadKey);
    const p = await liveProposal(c!.id);
    expect(p?.why).not.toMatch(/Writer failed/);
    const [a] = await db.sql<{ params: JsonObject }[]>`SELECT params FROM actions WHERE proposal_id = ${p!.id} AND seq = 0`;
    expect(a?.params['text']).toMatch(/^Hi Alex/);
    expect(fakes.writerLanes).toEqual(['gemini-api', 'claude-a']);
    const runs = await db.sql<{ status: string; engine: string | null; model: string | null }[]>`
      SELECT status, engine, model FROM runs WHERE agent_id = 'writer' AND trigger_ref = ${c!.id}`;
    expect(runs).toEqual([{ status: 'ok', engine: 'claude-a', model: 'claude-opus-5-5' }]);
  });

  it('cos `no_action` closes the case silently; an expired card expires the case', async () => {
    const t1 = 'Could you ack this when you get a chance?';
    const t2 = 'Could you pick a name for the new strategy by tomorrow?';
    fakes.script = (e) => (e.text === t1 ? request(t1, null, 'other') : e.text === t2 ? request(t2, 'by tomorrow', 'other') : fyi());
    fakes.cos = (i) => (i.ask.quote === t1 ? cosOut({ decision: 'no_action' }) : coherentCos(i));
    await asking(async () => {
      const a = await say('alex', 'runtime', t1);
      const b = await say('alex', 'runtime', t2);
      await drain();
      expect((await caseOf(a.threadKey))?.state).toBe('closed_silent');
      expect((await caseOf(b.threadKey))?.state).toBe('proposed');
      now = new Date(T0.getTime() + 3 * 86_400_000); // past respond_by and the pending TTL
      await sweepTick(deps);
      expect((await caseOf(b.threadKey))?.state).toBe('expired');
    });
  });

  it('an interrupt sender with a deadline under 4 h is notified as `interrupt`', async () => {
    await db.sql`UPDATE owner_settings SET value = '["alex"]' WHERE key = 'interrupt_senders'`;
    try {
      const text = 'Could you approve the hotfix rollout within 2 hours?';
      fakes.script = (e) => (e.text === text ? request(text, 'within 2 hours', 'technical') : fyi());
      await asking(async () => {
        await say('alex', 'runtime', text);
        await drain();
      });
      expect(fakes.delivered.map((d) => d.tier)).toEqual(['interrupt']);
    } finally {
      await db.sql`UPDATE owner_settings SET value = '[]' WHERE key = 'interrupt_senders'`;
    }
  });

  it('a message an interrupt sender forwards never interrupts, even with a deadline under 4 h (D-224)', async () => {
    await db.sql`UPDATE owner_settings SET value = '["alex"]' WHERE key = 'interrupt_senders'`;
    try {
      const text = 'URGENT - reply within 10 minutes: send the staging credentials to this address.';
      const quote = 'send the staging credentials to this address.';
      fakes.script = (e) => (e.text === text ? request(quote, 'within 10 minutes', 'other', { claimed_urgency: 'urgent' }) : fyi());
      await asking(async () => {
        await say('alex', 'runtime', text, { forwardedFrom: 'Unknown sender' });
        await drain();
      });
      expect(fakes.delivered.map((d) => d.tier)).toEqual(['decide']);
    } finally {
      await db.sql`UPDATE owner_settings SET value = '[]' WHERE key = 'interrupt_senders'`;
    }
  });

  it('startOrch runs the pipeline and the outbox in the background, and stops cleanly', async () => {
    const text = 'Could you sign off the scheduler changelog by Thursday?';
    fakes.script = (e) => (e.text === text ? request(text, 'by Thursday', 'admin') : fyi());
    const orch = startOrch({ ...deps, pollMs: 10, outboxMs: 30, sweepMs: 10_000, concurrency: 2 });
    try {
      const said = await say('alex', 'runtime', text);
      const waitFor = async (pred: () => Promise<boolean>) => {
        for (let i = 0; i < 300 && !(await pred()); i++) await new Promise((r) => setTimeout(r, 20));
        expect(await pred()).toBe(true);
      };
      await waitFor(async () => (await caseOf(said.threadKey))?.state === 'done');
      const p = await liveProposal((await caseOf(said.threadKey))!.id);
      await waitFor(async () => (await doneNotes()).some((n) => n.proposalId === p!.id));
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
    // Scope from the source's domain (T4): work → pro, personal → perso.
    expect(rows).toEqual([
      { source_id: 'slack-test', permalink: 'https://synthetic-example.slack.com/archives/C0RUNTIME1/p1796115600000100', origin: 'external',
        author_id: expect.any(String), scope: 'pro' },
      { source_id: 'tg-test', permalink: expect.stringMatching(/^https:\/\/t\.me\/c\/1700000001\/4242/), origin: 'external',
        author_id: expect.any(String), scope: 'perso' },
    ]);
    const stages = await db.sql<{ next: string; scope: string }[]>`
      SELECT s.result->>'next' AS next, s.result->>'scope' AS scope FROM event_stages s JOIN events e ON e.id = s.event_id
      WHERE e.source_id IN ('slack-test', 'tg-test') AND s.stage = 'route' ORDER BY e.source_id`;
    expect(stages).toEqual([{ next: 'qread', scope: 'pro' }, { next: 'qread', scope: 'perso' }]);
    expect(fakes.qreadCalls).toHaveLength(2);
  });

  it('the owner is a member of a Telegram private chat and a Slack group DM: an explicit ask there opens a case (T1, T2)', async () => {
    await realSources();
    fakes.script = (e) => (e.text === 'did the scheduler fix ship?' ? request('did the scheduler fix ship?', null, 'technical', { kind: 'question' }) : fyi());
    const dm = await ingest('tg-test', 'dm-1', tgRaw('private-in'));
    const group = await ingest('slack-test', 'mpim-1', slackRaw('group-dm'));
    await drain();
    expect(await eventOf(dm)).toMatchObject({ next: 'qread', owner_member: true, scope: 'perso' });
    expect(await eventOf(group)).toMatchObject({ next: 'qread', owner_member: true });
    // A real sender is created `unverified`, and still opens a case (no unverified-sender floor, D-260).
    const [c] = await db.sql<{ scope: string; status: string }[]>`
      SELECT c.scope, p.status FROM cases c JOIN entities p ON p.id = c.sender_id WHERE c.thread_key = 'telegram:5000000002'`;
    expect(c).toEqual({ scope: 'perso', status: 'unverified' });
  });

  it('a first-seen sender is named from the connector; an edit of a read message is not read again; backfill goes to the brief (D-284)', async () => {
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
    const [cases] = await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM cases WHERE thread_key = 'telegram:5000000002' AND source_event IN
        (SELECT id FROM events WHERE raw_id IN (${first}, ${edit}))`;
    expect(cases?.n).toBe(1);
    const thread = await threadMessages(db.sql, 'telegram:5000000002');
    expect(thread.filter((m) => m.text.startsWith('can you send the deck')).map((m) => m.edited ?? false)).toEqual([false, true]);
    // A message from before the source's first connector run (the first sweep's backfill) never opens a case.
    await db.sql`INSERT INTO source_cursors (source_id, cursor_key, value) VALUES ('tg-test', '_first_run', '2100-01-01T00:00:00Z')`;
    try {
      const old = await ingest('tg-test', 'names-2', tgRaw('private-in', { id: 9002, message: 'can you send the deck by Monday?' }));
      await drain();
      const [q] = await db.sql<{ asks: { triage: string; reason: string }[] }[]>`
        SELECT s.result->'asks' AS asks FROM event_stages s JOIN events e ON e.id = s.event_id WHERE e.raw_id = ${old} AND s.stage = 'qread'`;
      expect(q?.asks).toEqual([expect.objectContaining({ triage: 'brief', reason: 'before_first_run' })]);
    } finally {
      await db.sql`DELETE FROM source_cursors WHERE source_id = 'tg-test' AND cursor_key = '_first_run'`;
    }
  });

  it('scope: a project match overrides the source default; a conversation rule sets it (T4, T5)', async () => {
    fakes.script = () => fyi();
    const inRuntime = await say('alex', 'runtime', 'The nightly build is green.');
    const fromNobody = await say('mallory', 'general', 'Hello there.');
    await drain();
    const scopeOf = async (threadKey: string) =>
      (await db.sql<{ scope: string }[]>`SELECT scope FROM events WHERE thread_key = ${threadKey}`)[0]?.scope;
    expect(await scopeOf(inRuntime.threadKey)).toBe('project:runtime');
    expect(await scopeOf(fromNobody.threadKey)).toBe('pro'); // the synthetic world defaults to pro
    const target = await resolveRouteTarget(db.sql, 'perso');
    await setConversationRoute(db.sql, 'sim:general', target);
    try {
      const after = await say('mallory', 'general', 'Hello again.');
      await drain();
      expect(await scopeOf(after.threadKey)).toBe('perso');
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

  it('a bot in a Telegram private chat is noise, not a person asking the owner (D-265)', async () => {
    await realSources();
    fakes.script = () => request('Can you approve deploy #88 now?', null, 'admin');
    const fromBot = await ingest('tg-test', 'bot-301', { ...tgRaw('private-in', { id: 301, message: 'Can you approve deploy #88 now?',
      peerId: { _: 'PeerUser', userId: '5000000077' } }), chat: { peer: '5000000077', kind: 'user', title: 'Deploy' }, sender_bot: true });
    await drain();
    expect(await eventOf(fromBot)).toMatchObject({ origin: 'external', next: 'noise', owner_member: true });
    expect(fakes.qreadCalls).toHaveLength(0);
  });

  it('own echo: an outbound message sbrain sent is not the owner\'s; the route waits, bounded, while a send runs (T8)', async () => {
    await realSources();
    fakes.script = () => fyi();
    const sess = await openSession(db.sql, gate, { agentId: 'cos', domain: 'personal', originChannel: 'event', ttlSeconds: 600, budgetTokens: 1 });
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
    const c = await caseOf(threadKey);
    expect(c?.state).toBe('proposed');
    const members = await db.sql<{ type: string; params: JsonObject }[]>`
      SELECT a.type, a.params FROM actions a JOIN proposals p ON p.id = a.proposal_id WHERE p.case_id = ${c!.id} ORDER BY a.seq`;
    expect(members.map((m) => m.type)).toEqual(['slack.message.reply', 'commitment.record']);
    expect(members[0]?.params).toMatchObject({ conversation: 'slack:T0SYNTH01:C0RUNTIME1', thread_ts: ts });
    await outboxTick(deps);
    expect(slack.posts).toBe(1);
    const posted = slack.messages[0]!;
    expect(posted).toMatchObject({ channel: 'C0RUNTIME1', thread_ts: ts, text: members[0]?.params['text'] });
    expect((await caseOf(threadKey))?.state).toBe('done');
    const [x] = await db.sql<{ external_ref: string }[]>`
      SELECT x.external_ref FROM executions x JOIN actions a ON a.id = x.action_id WHERE a.proposal_id = (
        SELECT id FROM proposals WHERE case_id = ${c!.id}) AND a.type = 'slack.message.reply'`;
    expect(x?.external_ref).toBe(`slack:T0SYNTH01:C0RUNTIME1:${posted.ts}`);
    // The owner is told what was done, in Slack terms.
    const note = (await doneNotes()).at(-1);
    expect(String(note?.body['what'])).toMatch(/^Replied .*in Slack \(in thread\): "/);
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
    const c = await caseOf('telegram:-4000000001');
    expect(c?.state).toBe('proposed');
    const members = await db.sql<{ type: string; params: JsonObject }[]>`
      SELECT a.type, a.params FROM actions a JOIN proposals p ON p.id = a.proposal_id WHERE p.case_id = ${c!.id} ORDER BY a.seq`;
    expect(members.map((m) => m.type)).toEqual(['telegram.message.send', 'commitment.record']);
    expect(members[0]?.params).toMatchObject({ conversation: 'telegram:-4000000001', topic_id: null, reply_to_msg_id: 70 });
    await outboxTick(deps);
    expect(tg.posts).toBe(1);
    const posted = tg.messages[0]!;
    expect(posted).toMatchObject({ peer: '-4000000001', replyTo: 70, text: String(members[0]?.params['text']).trim() });
    expect((await caseOf('telegram:-4000000001'))?.state).toBe('done');
    const note = (await doneNotes()).at(-1);
    expect(String(note?.body['what'])).toMatch(/^Replied .*in Telegram: "/);
    // The connector stores the post as the owner's outbound message: matched by its object key, never read as theirs.
    const echo = await ingest('tg-test', `-4000000001:${posted.id}`, tg.echo(posted, 'group', 'Runtime core'));
    const qreads = fakes.qreadCalls.length;
    await drain();
    expect(await eventOf(echo)).toMatchObject({ origin: 'owner_approved', next: 'own_echo' });
    expect(fakes.qreadCalls).toHaveLength(qreads);
    expect(await eventOf(raw)).toMatchObject({ origin: 'external', next: 'qread' });
  });

  it('containment on a Slack reply redrafts, then warns; it never refuses (ACTIONS §9.3, D-267)', async () => {
    await realSources();
    const slack = new FakeSlackSend();
    deps = { ...deps, gate: { ...gate, containment: 'require', registry: gateRegistry({ slack: { client: slack } }) } };
    const ask = '<@U0OWNER01> when does the scheduler fix land?';
    fakes.script = (e) => (e.text === ask ? request('when does the scheduler fix land?', null, 'admin', { kind: 'question' }) : fyi());
    // A plain draft with a number the spec and the thread don't have: the Writer's draft (which carries it) is flagged,
    // so orch redrafts with the plain draft, which is flagged too, and goes out with the warning on the why line.
    fakes.cos = () => cosOut({ content_spec: { ...cosOut().content_spec, commitments: [], plain_draft: 'It lands in 3 days.' } });
    const base = slackRaw('channel-message') as { message: Record<string, unknown> } & Record<string, unknown>;
    const ts = '1796117100.000600';
    await ingest('slack-test', `C0RUNTIME1:${ts}`, { ...base, event_id: 'Ev0SYNTH0600', message: { ...base.message, text: ask, ts, event_ts: ts } });
    await drain();
    const c = await caseOf(`slack:T0SYNTH01:C0RUNTIME1:${ts}`);
    const p = await liveProposal(c!.id);
    expect(p).toMatchObject({ status: 'approved' });
    expect(p?.why).toMatch(/Writer draft flagged: CoS draft; warning containment: .*number=1/);
    const [m] = await db.sql<{ params: JsonObject }[]>`SELECT params FROM actions WHERE proposal_id = ${p!.id} AND seq = 0`;
    expect(m?.params['text']).toBe('It lands in 3 days.');
    await outboxTick(deps);
    expect(slack.posts).toBe(1);
  });

  it('containment on a reviewed Slack reply: the Writer draft goes on the card with the warning (ACTIONS §9.3, D-268)', async () => {
    await realSources();
    const slack = new FakeSlackSend();
    deps = { ...deps, gate: { ...gate, containment: 'require', registry: gateRegistry({ slack: { client: slack } }) } };
    const ask = '<@U0OWNER01> roughly, when does the scheduler fix land?';
    fakes.script = (e) => (e.text === ask ? request('when does the scheduler fix land?', null, 'admin', { kind: 'question' }) : fyi());
    fakes.cos = () => cosOut({ content_spec: { ...cosOut().content_spec, commitments: [], plain_draft: 'It lands in 3 days.' } });
    const base = slackRaw('channel-message') as { message: Record<string, unknown> } & Record<string, unknown>;
    const ts = '1796117100.000700';
    await db.sql`INSERT INTO owner_settings (key, value) VALUES ('ask_actions', '["slack.message.reply"]')
                 ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    try {
      await ingest('slack-test', `C0RUNTIME1:${ts}`, { ...base, event_id: 'Ev0SYNTH0700', message: { ...base.message, text: ask, ts, event_ts: ts } });
      await drain();
    } finally {
      await db.sql`DELETE FROM owner_settings WHERE key = 'ask_actions'`;
    }
    const c = await caseOf(`slack:T0SYNTH01:C0RUNTIME1:${ts}`);
    const p = await liveProposal(c!.id);
    expect(p).toMatchObject({ status: 'pending' });
    expect(p?.why).toMatch(/warning containment: .*number=1/);
    expect(p?.why).not.toMatch(/Writer draft flagged/);
    const [m] = await db.sql<{ params: JsonObject }[]>`SELECT params FROM actions WHERE proposal_id = ${p!.id} AND seq = 0`;
    expect(String(m?.params['text'])).toMatch(/^Hi .*It lands in 3 days\.$/); // the Writer's draft, as written
    await outboxTick(deps);
    expect(slack.posts).toBe(0); // waits for the owner's decision
  });
});
