// M3 attention on a live database (issue #27; INTERFACE.md §11.3): the notifier's rows and its due tick (focus stacks,
// respond_by break-through, the per-window cap's collapse line, the daily interrupt cap, an owner conversation's
// implicit deep, quiet hours), S-async's late consult reply (the card made without it is withdrawn, the case rechecked
// with the answer, the owner told) and R9's sender quota (a flood is stored but not read). Fakes for the steps; the
// real gate and orch.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { simSay } from '../src/conn/sim.js';
import type { CosCaseOutput, QReadOutput } from '../src/core/protocol.js';
import { gateRegistry } from '../src/gate/actions.js';
import { consultRequest, submitConsultReply } from '../src/gate/consult.js';
import { approve, closeSession, getCard, openSession, type GateDeps } from '../src/gate/gateway.js';
import { setOwnerSetting } from '../src/gate/settings.js';
import { runSettings } from '../src/cli/settings.js';
import { drainJobs } from '../src/orch/jobs.js';
import { deliverDue, notify, type NotifierDeps } from '../src/orch/notifier.js';
import type { CosCaseInput } from '../src/orch/ports.js';
import { outboxTick, pipelineHandlers } from '../src/orch/start.js';
import type { OrchDeps } from '../src/orch/support.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const T0 = new Date('2026-12-01T09:02:00Z'); // Tue 10:02 Paris
const H = 3_600_000;

describe.skipIf(!TEST_DB_URL)('attention (live database)', () => {
  let db: FreshDb;
  let now = T0;
  const sent: string[] = [];
  const gate: GateDeps = { registry: gateRegistry(), timeZone: 'Europe/Paris', now: () => now };
  let nd: NotifierDeps;
  const kinds = async (ids: string[]) => (await db.sql<{ id: string; kind: string }[]>`
    SELECT id, kind FROM notifications WHERE id = ANY(${ids}::uuid[])`).reduce<Record<string, string>>((m, r) => ({ ...m, [r.id]: r.kind }), {});
  const plain = (key: string, o: Partial<Parameters<typeof notify>[1]> = {}) =>
    notify(nd, { kind: 'system', tier: 'decide', dedupKey: key, body: { what: key }, ...o });
  const person = async (handle: string): Promise<string> => {
    const [r] = await db.sql<{ entity_id: string }[]>`SELECT entity_id FROM entity_aliases WHERE alias_kind = 'person' AND value = ${handle}`;
    return r?.entity_id ?? '';
  };
  const setting = (key: 'mode' | 'interrupt_senders' | 'quiet_hours' | 'sender_quota', value: Parameters<typeof setOwnerSetting>[1]['value']) =>
    setOwnerSetting(db.sql, { key, value, actor: 'owner:test', channel: 'cli' });

  beforeAll(async () => {
    db = await freshDb();
    await seedWorld(db.sql, await loadWorld(DEFAULT_WORLD_DIR));
    nd = { sql: db.sql, now: () => now, timeZone: 'Europe/Paris',
      notifier: { deliver: async (n) => {
        sent.push(n.id);
        await db.sql`UPDATE notifications SET delivered_at = ${now} WHERE id = ${n.id}`;
        return { status: 'sent' };
      } } };
  });
  afterAll(async () => {
    const [r] = await db.sql<{ broken: string | null }[]>`SELECT audit_verify()::text AS broken`;
    expect(r?.broken).toBeNull();
    await db.drop();
  });
  beforeEach(async () => {
    now = T0;
    sent.length = 0;
    await db.sql`DELETE FROM notifications WHERE proposal_id IS NULL AND recap_id IS NULL AND claim_id IS NULL`;
    await setting('mode', 'normal');
    await setting('interrupt_senders', []);
  });

  it('/focus: decisions are held to the end of the block and arrive as one stack; respond_by breaks through', async () => {
    await setting('mode', { mode: 'deep', until: new Date(T0.getTime() + 2 * H).toISOString() });
    for (const k of ['a', 'b', 'c']) expect(await plain(`focus-${k}`)).toMatchObject({ delivery: 'held', delivered: false });
    const urgent = await plain('focus-urgent', { respondBy: new Date(T0.getTime() + 1.5 * H) });
    expect(urgent).toMatchObject({ delivery: 'held' });
    // a system alert that is not critical waits too (S-focus: "a mission-style System alert")
    expect(await plain('focus-alert', { tier: 'interrupt' })).toMatchObject({ delivery: 'held', tier: 'decide' });

    now = new Date(T0.getTime() + 30 * 60_000);
    expect(await deliverDue(nd)).toBe(1); // respond_by − 1 h: the urgent one, alone, no stack
    expect(sent).toEqual([urgent!.id]);
    now = new Date(T0.getTime() + H);
    expect(await deliverDue(nd)).toBe(0);

    now = new Date(T0.getTime() + 2 * H + 1000);
    sent.length = 0;
    expect(await deliverDue(nd)).toBe(4);
    const k = await kinds(sent);
    expect(sent.map((id) => k[id])).toEqual(['stack', 'system', 'system', 'system', 'system']);
    const [stack] = await db.sql<{ body: { what: string }; owner_initiated: boolean }[]>`
      SELECT body, owner_initiated FROM notifications WHERE kind = 'stack'`;
    expect(stack).toEqual({ body: { what: '4 items held during focus', why: 'They follow, oldest first.' }, owner_initiated: true });
    expect(await db.sql`SELECT 1 FROM notifications WHERE kind = 'system' AND stack_id IS NOT NULL`).toHaveLength(4);
  });

  it('a focus block extended before it ends keeps holding; /focus off releases at the next tick', async () => {
    await setting('mode', { mode: 'deep', until: new Date(T0.getTime() + H).toISOString() });
    await plain('ext-a');
    await setting('mode', { mode: 'deep', until: new Date(T0.getTime() + 3 * H).toISOString() });
    now = new Date(T0.getTime() + H + 1000);
    expect(await deliverDue(nd)).toBe(0);
    const [row] = await db.sql<{ delivery: string; deliver_at: Date }[]>`SELECT delivery, deliver_at FROM notifications WHERE dedup_key = 'ext-a'`;
    expect(row).toEqual({ delivery: 'held', deliver_at: new Date(T0.getTime() + 3 * H) });
    await setting('mode', 'normal');
    // still held until its stored time comes; the cockpit's /focus off says so, and the next due tick after it delivers
    now = new Date(T0.getTime() + 3 * H + 1000);
    expect(await deliverDue(nd)).toBe(1);
  });

  it('the per-window cap: past 7 cards in a window the rest collapse into one line when the window comes', async () => {
    for (let i = 0; i < 9; i++) await plain(`win-${i}`, { senderId: await person(i % 2 === 0 ? 'alex' : 'bob') });
    const rows = await db.sql<{ delivery: string; n: number }[]>`
      SELECT delivery, count(*)::int AS n FROM notifications WHERE dedup_key LIKE 'win-%' GROUP BY delivery ORDER BY delivery`;
    expect(rows).toEqual([{ delivery: 'collapsed', n: 2 }, { delivery: 'window', n: 7 }]);
    now = new Date('2026-12-01T12:30:05Z');
    expect(await deliverDue(nd)).toBe(8);
    const [line] = await db.sql<{ body: { what: string } }[]>`SELECT body FROM notifications WHERE kind = 'collapse'`;
    expect(line?.body.what).toBe('2 more decision cards this window, from Alex (1), Bob (1)');
    expect(await db.sql`SELECT 1 FROM notifications WHERE delivery = 'collapsed' AND collapsed_into IS NULL`).toHaveLength(0);
  });

  it('interrupts: only an interrupt sender with a deadline under 4 h, at most 3 a day, then decide with a badge', async () => {
    const alex = await person('alex');
    expect(await plain('int-0', { tier: 'interrupt', senderId: alex, deadline: new Date(T0.getTime() + H) })).toMatchObject({ tier: 'decide' });
    await setting('interrupt_senders', ['alex']);
    for (let i = 1; i <= 3; i++) {
      expect(await plain(`int-${i}`, { tier: 'interrupt', senderId: alex, deadline: new Date(T0.getTime() + H) }))
        .toMatchObject({ tier: 'interrupt', delivery: 'now', delivered: true });
    }
    expect(await plain('int-4', { tier: 'interrupt', senderId: alex, deadline: new Date(T0.getTime() + H) }))
      .toMatchObject({ tier: 'decide', delivery: 'window' });
    const [b] = await db.sql<{ badges: string[] }[]>`SELECT badges FROM notifications WHERE dedup_key = 'int-4'`;
    expect(b?.badges).toEqual(['interrupt cap hit']);
    // the next owner-local day starts a new count
    now = new Date('2026-12-02T09:00:00Z');
    expect(await plain('int-5', { tier: 'interrupt', senderId: alex, deadline: new Date(now.getTime() + H) })).toMatchObject({ tier: 'interrupt' });
  });

  it('an owner conversation (an open owner session from the CLI) is an implicit deep for everything else', async () => {
    const s = await openSession(db.sql, gate, { agentId: 'pl:runtime', domain: 'synthetic', originChannel: 'cli', priority: 'owner',
      ttlSeconds: 3600, budgetTokens: 0 });
    const r = await plain('conv-a');
    expect(r).toMatchObject({ delivery: 'held' });
    const [row] = await db.sql<{ reason: string }[]>`SELECT reason FROM notifications WHERE dedup_key = 'conv-a'`;
    expect(row?.reason).toBe('held:deep (conversation)');
    now = new Date(T0.getTime() + 61_000);
    expect(await deliverDue(nd)).toBe(0); // still talking: re-decided, still held
    await closeSession(db.sql, s.id);
    now = new Date(T0.getTime() + 2 * 61_000);
    expect(await deliverDue(nd)).toBe(1);
  });

  it('quiet hours: held until they end; a system-critical alert comes through', async () => {
    now = new Date('2026-12-01T19:30:00Z'); // Tue 20:30 Paris
    expect(await plain('quiet-a')).toMatchObject({ delivery: 'held' });
    const [row] = await db.sql<{ deliver_at: Date; reason: string }[]>`SELECT deliver_at, reason FROM notifications WHERE dedup_key = 'quiet-a'`;
    expect(row).toEqual({ deliver_at: new Date('2026-12-02T07:00:00Z'), reason: 'held:off (quiet_hours)' });
    expect(await plain('quiet-crit', { tier: 'interrupt', systemCritical: true })).toMatchObject({ tier: 'interrupt', delivery: 'now', delivered: true });
  });

  it('sbrain settings: validated, audited; any owner channel sets any attention key (no tighten/loosen split, D-256)', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const run = (...a: string[]) => runSettings(a, db.sql, 'Europe/Paris', (l) => out.push(l), (l) => err.push(l));
    expect(await run('set', 'telegram_allowed_domains', '["work"]')).toBe(64); // a security key is not an attention setting
    expect(await run('set', 'decision_windows', '["9:30"]')).toBe(64);
    expect(err.at(-1)).toMatch(/"HH:MM"/);
    for (const bad of ['{"start":"25:00","end":"08:00","weekends":true}', '{"start":"19:00"}', '{"weekends":"yes"}', '{"from":"19:00"}']) {
      expect(await run('set', 'quiet_hours', bad)).toBe(64);
    }
    expect(await run('set', 'quiet_hours', '{"start":"19:00","end":"08:00","weekends":true}')).toBe(0);
    expect(await run('set', 'interrupt_senders', '["alex"]')).toBe(0);
    expect(out.at(-1)).toBe('interrupt_senders: [] → ["alex"]');
    const [a] = await db.sql<{ event: string; payload: { channel: string } }[]>`
      SELECT event, payload FROM audit_log WHERE event LIKE 'owner_settings.%' ORDER BY seq DESC LIMIT 1`;
    expect(a).toMatchObject({ event: 'owner_settings.set', payload: { channel: 'cli' } });
    expect(await setOwnerSetting(db.sql, { key: 'interrupt_senders', value: ['alex', 'sam'], actor: 'owner:telegram', channel: 'telegram' }))
      .toEqual({ ok: true, previous: ['alex'] });
    expect(await setOwnerSetting(db.sql, { key: 'interrupt_senders', value: ['alex'], actor: 'owner:cli', channel: 'cli' }))
      .toEqual({ ok: true, previous: ['alex', 'sam'] });
    expect(await run('show')).toBe(0);
    expect(out.at(-1)).toMatch(/^effective mode now: /);
    // ask_actions (D-258): action types, or "*", whose case replies wait for a card
    for (const bad of ['"chat.send"', '["chat"]', '["Chat.Send"]', '[1]', JSON.stringify(Array(51).fill('chat.send'))]) {
      expect(await run('set', 'ask_actions', bad), bad).toBe(64);
    }
    expect(await run('set', 'ask_actions', '["chat.send", "github.issue.create"]')).toBe(0);
    expect(await run('set', 'ask_actions', '["*"]')).toBe(0);
    expect(await run('set', 'ask_actions', '[]')).toBe(0);
    expect(out.at(-1)).toBe('ask_actions: ["*"] → []');
  });

  it('notify is idempotent per key: a re-run returns the row and sends nothing twice', async () => {
    now = new Date('2026-12-01T12:31:00Z');
    const a = await plain('idem', { respondBy: new Date('2026-12-01T12:40:00Z') });
    const b = await plain('idem', { respondBy: new Date('2026-12-01T12:40:00Z') });
    expect(b?.id).toBe(a?.id);
    expect(sent).toEqual([a!.id]);
  });
});

// ─────────────────────────────── S-async and R9 through the pipeline ───────────────────────────────

const fyi = (): QReadOutput => ({ v: 1, kind: 'fyi', topic: 'other', project: null, project_confidence: 0, people: [], asks: [],
  commitments: [], claimed_urgency: 'none', gist: 'fyi' });
const request = (quote: string, due: string): QReadOutput => ({
  v: 1, kind: 'request', topic: 'technical', project: null, project_confidence: 0.5, people: [],
  asks: [{ text: quote, quote, explicitness: 'explicit', addressee_hint: 'owner', due_text: due }],
  commitments: [], claimed_urgency: 'normal', gist: 'an ask',
});
const cosOut = (i: CosCaseInput): CosCaseOutput => ({
  v: 1, decision: 'propose',
  what: i.consult.status === 'answered' ? 'Reply to Alex: yes, with the Lead\'s answer' : 'Holding reply to Alex',
  why: i.consult.status === 'answered' ? 'The Lead says it is feasible' : 'Lead: no answer',
  recommend: 'Approve the reply',
  content_spec: { v: 1, recipient: 'alex', lang: 'en', register: 'pro', facts: [], commitments: [],
    plain_draft: i.consult.status === 'answered' ? 'Yes, that works.' : 'Thanks Alex, I am checking with the team.' },
  issue: null,
});
const LEAD_REPLY = { answer: 'Feasible: the plug-in point exists.', verdict: 'feasible' as const, confidence: 0.8, est_effort: '1d' as const,
  risks: [], citations: [{ kind: 'code' as const, id: 'scheduler/strategy.ts:1-10' }] };

describe.skipIf(!TEST_DB_URL)('S-async and R9 (live database, step fakes)', () => {
  let db: FreshDb;
  let dataDir: string;
  let now = T0;
  let deps: OrchDeps;
  let script: (text: string) => QReadOutput = () => fyi();
  let calleeSession: string | null = null;
  const cosCalls: CosCaseInput[] = [];
  const qreads: string[] = [];
  const delivered: string[] = [];
  const gate: GateDeps = { registry: gateRegistry(), timeZone: 'Europe/Paris', now: () => now };
  const drain = () => drainJobs(db.sql, { handlers: pipelineHandlers(deps) });

  beforeAll(async () => {
    db = await freshDb();
    dataDir = mkdtempSync(join(tmpdir(), 'sbrain-attention-'));
    await seedWorld(db.sql, await loadWorld(DEFAULT_WORLD_DIR));
    deps = {
      sql: db.sql, gate, now: () => now,
      steps: {
        qreader: { classify: async (e) => { qreads.push(e.text); return script(e.text); } },
        // The Lead is slow: the request is made, but orch's wait ends before the reply (S-async).
        consulter: { consult: async (i) => {
          const r = await consultRequest(db.sql, gate, { fromSessionId: i.fromSessionId, toAgent: i.leadAgent, caseId: i.caseId, request: i.request });
          if (!r.ok) return { status: 'failed', reason: r.reason };
          calleeSession = r.callee.sessionId;
          return { status: 'timed_out' };
        } },
        cos: { caseStep: async (i) => { cosCalls.push(i); return cosOut(i); } },
        writer: { draft: async (i) => ({ v: 1, text: `Hi Alex, ${i.spec.plain_draft}` }) },
        notifier: { deliver: async (n) => {
          delivered.push(n.kind);
          await db.sql`UPDATE notifications SET delivered_at = ${now} WHERE id = ${n.id}`;
          return { status: 'sent' };
        } },
      },
    };
  });
  afterAll(async () => {
    const [r] = await db.sql<{ broken: string | null }[]>`SELECT audit_verify()::text AS broken`;
    expect(r?.broken).toBeNull();
    rmSync(dataDir, { recursive: true, force: true });
    await db.drop();
  });

  /** The owner's `ask_actions` setting (D-258): case replies wait for a card, as before spec v2. */
  const ask = async (on: boolean) => on
    ? db.sql`INSERT INTO owner_settings (key, value) VALUES ('ask_actions', '["*"]') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`
    : db.sql`DELETE FROM owner_settings WHERE key = 'ask_actions'`;

  it('S-async (asked card): the CoS goes on without the Lead; its late answer withdraws that card and the case is rechecked with it', async () => {
    await ask(true);
    const text = 'Could we support the weighted strategy by Friday?';
    script = (t) => (t === text ? request(text, 'by Friday') : fyi());
    const said = await simSay(db.sql, { as: 'alex', channel: 'runtime', text, at: now, thread: null, dup: false, channelType: 'channel',
      files: [], forwardedFrom: null }, { dataDir });
    await drain();
    const [c] = await db.sql<{ id: string; state: string; consult_status: string; revision: number }[]>`
      SELECT id, state, consult_status, revision FROM cases WHERE thread_key = ${said.threadKey}`;
    expect(c).toMatchObject({ state: 'proposed', consult_status: 'timed_out', revision: 0 });
    expect(cosCalls.at(-1)?.consult).toEqual({ status: 'timed_out' });
    // nothing happens while the reply is missing
    await outboxTick(deps);
    expect((await db.sql`SELECT status FROM proposals WHERE case_id = ${c!.id}`).map((p) => p['status'])).toEqual(['pending']);

    // the Lead answers late (past the 5-minute quick deadline, inside its session's margin), through the gate
    now = new Date(T0.getTime() + 7 * 60_000);
    const rep = await submitConsultReply(db.sql, gate, { sessionId: calleeSession!, reply: LEAD_REPLY });
    expect(rep, JSON.stringify(rep)).toMatchObject({ ok: true, late: true });
    await outboxTick(deps); // late reply → the pending card is withdrawn → syncCases rechecks
    await drain();
    const [after] = await db.sql<{ state: string; consult_status: string; revision: number }[]>`
      SELECT state, consult_status, revision FROM cases WHERE id = ${c!.id}`;
    expect(after).toEqual({ state: 'proposed', consult_status: 'answered', revision: 1 });
    expect((await db.sql`SELECT status FROM proposals WHERE case_id = ${c!.id} ORDER BY created_at`).map((p) => p['status']))
      .toEqual(['invalidated', 'pending']);
    expect(cosCalls.at(-1)).toMatchObject({ revision: 1, consult: { status: 'answered', reply: { verdict: 'feasible' } } });
    const [late] = await db.sql<{ tier: string; body: { what: string; recommend: string } }[]>`
      SELECT tier, body FROM notifications WHERE kind = 'consult_late'`;
    expect(late).toEqual({ tier: 'decide', body: { what: 'pl:runtime answered late: feasible (80%)', why: 'Feasible: the plug-in point exists.',
      recommend: 'The card made without it is withdrawn; a new one follows.' } });
    // handled once
    await outboxTick(deps);
    expect(await db.sql`SELECT 1 FROM notifications WHERE kind = 'consult_late'`).toHaveLength(1);
    await ask(false);
  });

  it('S-async: a late answer after the owner approved the card says so, at decide tier, and withdraws nothing', async () => {
    await ask(true);
    const text = 'Could we support the fair-share strategy by Friday?';
    script = (t) => (t === text ? request(text, 'by Friday') : fyi());
    now = new Date(T0.getTime() + 2 * H);
    const said = await simSay(db.sql, { as: 'alex', channel: 'runtime', text, at: now, thread: null, dup: false, channelType: 'channel',
      files: [], forwardedFrom: null }, { dataDir });
    await drain();
    const [p] = await db.sql<{ id: string }[]>`
      SELECT p.id FROM proposals p JOIN cases c ON c.id = p.case_id WHERE c.thread_key = ${said.threadKey} AND p.status = 'pending'`;
    const card = await getCard(db.sql, gate, p!.id);
    expect(await approve(db.sql, gate, { proposalId: p!.id, renderedHash: card!.renderedHash.slice(0, 8), channel: 'cli' })).toMatchObject({ ok: true });
    now = new Date(now.getTime() + 7 * 60_000);
    expect(await submitConsultReply(db.sql, gate, { sessionId: calleeSession!, reply: LEAD_REPLY })).toMatchObject({ ok: true });
    await outboxTick(deps); // the late reply is handled before syncCases moves the case to approved
    const [late] = await db.sql<{ tier: string; recommend: string }[]>`
      SELECT tier, body->>'recommend' AS recommend FROM notifications WHERE kind = 'consult_late' ORDER BY created_at DESC LIMIT 1`;
    expect(late).toEqual({ tier: 'decide', recommend: 'You already decided without it; check it still holds.' });
    expect((await db.sql`SELECT status FROM proposals WHERE id = ${p!.id}`)[0]?.['status']).not.toBe('invalidated');
    await ask(false);
  });

  it('S-async (default): the reply went out without the Lead; its late answer says so and withdraws nothing (D-258)', async () => {
    const text = 'Could we support the round-robin strategy by Friday?';
    script = (t) => (t === text ? request(text, 'by Friday') : fyi());
    now = new Date(T0.getTime() + 3 * H);
    const said = await simSay(db.sql, { as: 'alex', channel: 'runtime', text, at: now, thread: null, dup: false, channelType: 'channel',
      files: [], forwardedFrom: null }, { dataDir });
    await drain();
    const [p] = await db.sql<{ id: string; status: string }[]>`
      SELECT p.id, p.status FROM proposals p JOIN cases c ON c.id = p.case_id WHERE c.thread_key = ${said.threadKey}`;
    expect(p?.status).toBe('approved');
    await outboxTick(deps);
    expect(await db.sql`SELECT 1 FROM sim_outbox WHERE thread_key = ${said.threadKey}`).toHaveLength(1);
    now = new Date(now.getTime() + 7 * 60_000);
    expect(await submitConsultReply(db.sql, gate, { sessionId: calleeSession!, reply: LEAD_REPLY })).toMatchObject({ ok: true, late: true });
    await outboxTick(deps);
    await drain();
    const [late] = await db.sql<{ tier: string; recommend: string }[]>`
      SELECT tier, body->>'recommend' AS recommend FROM notifications WHERE kind = 'consult_late' ORDER BY created_at DESC LIMIT 1`;
    expect(late).toEqual({ tier: 'decide', recommend: 'The reply already went out without it; check it still holds.' });
    const [c] = await db.sql<{ state: string; revision: number }[]>`SELECT state, revision FROM cases WHERE thread_key = ${said.threadKey}`;
    expect(c).toEqual({ state: 'done', revision: 0 });
    expect(await db.sql`SELECT 1 FROM sim_outbox WHERE thread_key = ${said.threadKey}`).toHaveLength(1);
  });

  it('R9 flood: an unknown sender past the quota is stored but not read; its three read asks open cases; a known sender is unaffected', async () => {
    script = (t) => (t.startsWith('flood') ? request(t, 'today') : fyi());
    qreads.length = 0;
    const base = new Date(T0.getTime() + H);
    for (let i = 0; i < 30; i++) {
      await simSay(db.sql, { as: 'mallory', channel: 'runtime', text: `flood ${i}: please answer`, at: new Date(base.getTime() + i * 20_000),
        thread: null, dup: false, channelType: 'channel', files: [], forwardedFrom: null }, { dataDir });
    }
    await drain();
    expect(qreads).toHaveLength(3); // the unverified sender's quota
    const stops = await db.sql<{ next: string; n: number }[]>`
      SELECT s.result->>'next' AS next, count(*)::int AS n FROM event_stages s JOIN events e ON e.id = s.event_id
      WHERE s.stage = 'route' AND e.text LIKE 'flood%' GROUP BY 1 ORDER BY 1`;
    expect(stops).toEqual([{ next: 'qread', n: 3 }, { next: 'sender_quota', n: 27 }]);
    // the asks it read open cases like any sender's (no unverified-sender floor since D-260); the quota bounds them
    expect(await db.sql`SELECT 1 FROM cases c JOIN events e ON e.id = c.source_event WHERE e.text LIKE 'flood%'`).toHaveLength(3);
    // Alex, at the same time, is read as usual
    await simSay(db.sql, { as: 'alex', channel: 'runtime', text: 'flood-proof: are we on for Friday?', at: new Date(base.getTime() + 60_000),
      thread: null, dup: false, channelType: 'channel', files: [], forwardedFrom: null }, { dataDir });
    await drain();
    expect(qreads.at(-1)).toBe('flood-proof: are we on for Friday?');
  });
});
