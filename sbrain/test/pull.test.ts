// Pull mode (D-427): with the owner setting `autonomy` = "pull", agents act when the owner asks. An ask from someone
// else starts no inbound session and other people's messages are not Q-read (yet stored and searchable); the owner's
// own messages are still read for their commitments; a message that stopped a send the owner asked for still gets its
// session; background sessions' notes are logged, not delivered, while what the owner started (owner turns, missions,
// a brief ask they handed over), system alerts and send failures still reach them. Absent or "push": as before.
// Plus the Slack channel name as the conversation title (D-430). The database part runs only with SBRAIN_TEST_DATABASE_URL.

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { validSetting } from '../src/cli/settings.js';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { simSay } from '../src/conn/sim.js';
import { sha256 } from '../src/core/hash.js';
import type { QReadOutput } from '../src/core/protocol.js';
import { gateRegistry } from '../src/gate/actions.js';
import { memorySearch } from '../src/gate/memory.js';
import { openSession, propose, type GateDeps } from '../src/gate/gateway.js';
import { getAutonomy, setOwnerSetting } from '../src/gate/settings.js';
import { experiences, localDate } from '../src/orch/day.js';
import { drainJobs } from '../src/orch/jobs.js';
import { deliverDue, notifierDeps, notify } from '../src/orch/notifier.js';
import type { AgentRunInput, NotificationToDeliver, QReadEvent } from '../src/orch/ports.js';
import { normalizeRaw } from '../src/orch/stages.js';
import { pipelineHandlers } from '../src/orch/start.js';
import type { OrchDeps } from '../src/orch/support.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { drafting } from './support/drafts.js';

const reading = (e: QReadEvent): QReadOutput => (e.direction === 'out'
  ? { v: 1, kind: 'fyi', topic: 'other', project: null, project_confidence: 0, people: [], asks: [],
    commitments: [{ who: 'owner', to_owner: false, text: e.text, due_text: 'Friday', quote: e.text }], claimed_urgency: 'none', gist: 'a promise' }
  : { v: 1, kind: 'request', topic: 'other', project: null, project_confidence: 0, people: [],
    asks: [{ text: e.text, quote: e.text, explicitness: 'explicit', addressee_hint: 'owner', due_text: null }], commitments: [],
    claimed_urgency: 'normal', gist: 'an ask' });

describe('the autonomy setting and the Slack title (pure)', () => {
  it('accepts only "pull" or "push"', () => {
    expect([validSetting('autonomy', 'pull'), validSetting('autonomy', 'push')]).toEqual([null, null]);
    expect(validSetting('autonomy', 'auto')).not.toBeNull();
    expect(validSetting('autonomy', true)).not.toBeNull();
    expect(validSetting('autonomy', null)).not.toBeNull();
  });

  it('the conversation title is the channel name the connector stored, else null', () => {
    const raw = (extra: Record<string, unknown>) => ({ v: 1, via: 'history', team_id: 'T0SYNTH01', owner_user_id: 'U0OWNER01',
      team_url: 'https://synthetic-example.slack.com/', channel: 'C0RUNTIME1', channel_type: 'channel', event_id: null,
      message: { type: 'message', user: 'U0ALEX001', text: 'did the fix ship?', ts: '1796115600.000100' }, ...extra });
    expect(normalizeRaw('slack', raw({ channel_name: 'runtime' }))?.conversation)
      .toEqual({ key: 'slack:T0SYNTH01:C0RUNTIME1', type: 'channel', title: '#runtime' });
    expect(normalizeRaw('slack', raw({}))?.conversation.title).toBeNull();
    expect(normalizeRaw('slack', raw({ channel: 'D0ALEX0001', channel_type: 'im', channel_name: 'Alex Synthetic' }))?.conversation.title)
      .toBe('Alex Synthetic');
    expect(normalizeRaw('slack', raw({ channel_name: '  ' }))?.conversation.title).toBeNull();
    expect(normalizeRaw('slack', raw({ channel_name: 42 }))?.conversation.title).toBeNull();
  });
});

describe.skipIf(!TEST_DB_URL)('pull mode (live database)', () => {
  let db: FreshDb;
  let now = new Date('2026-12-01T09:02:00Z');
  const gate: GateDeps = { registry: gateRegistry(), timeZone: 'UTC', now: () => now };
  const delivered: NotificationToDeliver[] = [];
  const read: string[] = [];
  const runs: AgentRunInput[] = [];
  let deps: OrchDeps;

  const autonomy = async (v: 'pull' | 'push' | null) => {
    if (v === null) await db.sql`DELETE FROM owner_settings WHERE key = 'autonomy'`;
    else expect((await setOwnerSetting(db.sql, { key: 'autonomy', value: v, actor: 'owner:cli', channel: 'cli' })).ok).toBe(true);
  };
  const say = (text: string, o: { as?: string; thread?: string | null } = {}) =>
    simSay(db.sql, { as: o.as ?? 'alex', channel: 'general', text, at: now, thread: o.thread ?? null });
  const drain = (skip: string[] = []) => drainJobs(db.sql, { handlers: Object.fromEntries(Object.entries(pipelineHandlers(deps))
    .filter(([t]) => !skip.includes(t))), backoffMs: () => 0 });
  const eventOf = async (text: string): Promise<string> =>
    (await db.sql<{ id: string }[]>`SELECT id::text FROM events WHERE text = ${text}`)[0]?.id ?? '';
  const stage = async (ev: string, s: string) =>
    (await db.sql<{ result: Record<string, unknown> }[]>`SELECT result FROM event_stages WHERE event_id = ${ev} AND stage = ${s}`)[0]?.result;
  const inboundJob = async (ev: string) => (await db.sql`SELECT 1 FROM jobs WHERE job_key = ${`event:${ev}:inbound`}`).length > 0;
  const qreaderRuns = async (ev: string) =>
    (await db.sql`SELECT 1 FROM runs WHERE agent_id = 'qreader' AND trigger_ref = ${ev}`).length;

  beforeAll(async () => {
    db = await freshDb();
    await seedWorld(db.sql, await loadWorld(DEFAULT_WORLD_DIR));
    await db.sql`DELETE FROM owner_settings WHERE key = 'quiet_hours'`; // the world's evenings and weekends would hold notes
    deps = { sql: db.sql, gate, now: () => now, steps: {
      qreader: { classify: async (e: QReadEvent) => { read.push(e.eventId); return reading(e); } },
      notifier: { deliver: async (n: NotificationToDeliver) => { delivered.push(n); return { status: 'sent' as const }; } },
      agentRun: {
        run: async (i: AgentRunInput) => { runs.push(i); return { text: 'handled', engineSessionId: null }; },
        missionWorkspace: async () => { throw new Error('no missions here'); },
      },
    } as never };
  });
  afterAll(async () => { await db.drop(); });
  beforeEach(async () => {
    delivered.length = 0;
    read.length = 0;
    runs.length = 0;
    now = new Date(now.getTime() + 3_600_000);
    await autonomy('pull');
  });

  it('reads the setting: "pull" only when set exactly so', async () => {
    expect(await getAutonomy(db.sql)).toBe('pull');
    await autonomy('push');
    expect(await getAutonomy(db.sql)).toBe('push');
    await autonomy(null);
    expect(await getAutonomy(db.sql)).toBe('push');
    await db.sql`INSERT INTO owner_settings (key, value) VALUES ('autonomy', ${db.sql.json({ mode: 'pull' })})`;
    expect(await getAutonomy(db.sql)).toBe('push');
    await autonomy('pull');
  });

  it('another person\'s message: no Q-read, no record, no session, yet in the day\'s experiences and memory_search', async () => {
    const word = `quokka${now.getTime()}`;
    const text = `Can you review the ${word} plan?`;
    await say(text);
    await drain();
    const ev = await eventOf(text);
    expect(ev).not.toBe('');
    expect(await stage(ev, 'route')).toMatchObject({ next: 'qread' });
    expect(read).toEqual([]);
    expect(await qreaderRuns(ev)).toBe(0);
    expect(await stage(ev, 'qread')).toBeUndefined();
    expect(await inboundJob(ev)).toBe(false);
    expect(runs).toEqual([]);
    expect((await experiences(db.sql, localDate(now, 'UTC'), 'UTC')).map((x) => x.id)).toContain(ev);
    expect((await memorySearch(db.sql, null, word)).map((h) => h.id)).toContain(ev);
    expect(await db.sql`SELECT task, last_error FROM jobs WHERE status <> 'done'`).toEqual([]);
  });

  it('an ask already read as `act` starts no inbound session in pull mode; in push it does', async () => {
    for (const mode of ['pull', 'push'] as const) {
      await autonomy(mode);
      const text = `Could you send the invoice, ${mode} ${now.getTime()}?`;
      await say(text);
      await drain(['qread']); // routed; its qread job waits
      const ev = await eventOf(text);
      // Read before the switch (or by a burst): the record says `act`.
      await db.sql`INSERT INTO event_stages (event_id, stage, result) VALUES (${ev}, 'qread', ${db.sql.json({ skipped: null,
        output: reading({ eventId: ev, text, direction: 'in' } as QReadEvent), unquoted: { asks: 0, commitments: 0 },
        asks: [{ index: 0, addressee: 'owner', deadline: null, deadline_unparsed: null, triage: 'act', reason: 'explicit_ask_to_owner' }] })})`;
      await drain(['inbound']);
      expect(await stage(ev, 'qread')).toMatchObject({ asks: [{ triage: 'act' }] });
      expect(await inboundJob(ev)).toBe(mode === 'push');
    }
    await drain(); // the push one runs, so later tests start clean
  });

  it('an inbound job queued in push mode runs no session after the switch to pull, unless the owner handed it over', async () => {
    const queued = async (tag: string) => {
      await autonomy('push');
      const text = `Could you check the contract, ${tag} ${now.getTime()}?`;
      await say(text);
      await drain(['qread', 'inbound']);
      const ev = await eventOf(text);
      await db.sql`INSERT INTO event_stages (event_id, stage, result) VALUES (${ev}, 'qread', ${db.sql.json({ skipped: null,
        output: reading({ eventId: ev, text, direction: 'in' } as QReadEvent), unquoted: { asks: 0, commitments: 0 },
        asks: [{ index: 0, addressee: 'owner', deadline: null, deadline_unparsed: null, triage: 'act', reason: 'explicit_ask_to_owner' }] })})`;
      await drain(['inbound']);
      expect(await inboundJob(ev)).toBe(true); // queued while in push, not yet run
      return ev;
    };
    const unasked = await queued('unasked');
    const handed = await queued('handed');
    const [brief] = await db.sql<{ id: string }[]>`
      INSERT INTO briefs (local_date, time_zone, since, built_at, since_db, card_text, rendered_hash)
      VALUES ('2026-11-29', 'UTC', ${now}, ${now}, now(), 'Brief', ${sha256(`Brief ${handed}`)}) RETURNING id::text`;
    await db.sql`INSERT INTO brief_items (brief_id, n, kind, event_id, ask_index, outcome, decided_at)
                 VALUES (${brief?.id ?? null}, 1, 'ask', ${handed}, 0, 'handled', ${now})`;
    await autonomy('pull');
    await drain();
    expect(runs.map((r) => r.prompt.includes(handed))).toEqual([true]);
    expect(await db.sql`SELECT 1 FROM runs WHERE trigger_kind = 'inbound' AND trigger_ref = ${unasked}`).toEqual([]);
    expect(await db.sql`SELECT status FROM jobs WHERE job_key = ${`event:${unasked}:inbound`}`).toEqual([{ status: 'done' }]);
  });

  it('a message that stopped a queued send on its thread still gets its inbound session', async () => {
    const first = await say(`The deploy is at noon ${now.getTime()}.`);
    await drain();
    const s = await openSession(db.sql, gate, { agentId: 'main', domain: 'synthetic', originChannel: 'event' });
    const p = await propose(db.sql, gate, { sessionId: s.id, what: 'Reply', why: 'Asked', recommend: 'Send',
      actions: await drafting(db.sql, s.id, [{ type: 'chat.send', params: { channel: 'general', thread_key: first.threadKey, text: 'Noted.' } }]) });
    expect(p.ok).toBe(true);
    now = new Date(now.getTime() + 60_000);
    const text = `Actually it moved to 3pm ${now.getTime()}.`;
    await say(text, { thread: first.id });
    await drain(['inbound']);
    const ev = await eventOf(text);
    expect((await stage(ev, 'normalize'))?.['invalidated']).toHaveLength(1);
    expect(read).toEqual([]); // still not Q-read
    expect(await inboundJob(ev)).toBe(true);
    await drain();
    expect(runs.map((r) => r.purpose)).toEqual(['inbound']);
  });

  it('the owner\'s own message is still Q-read and its commitment recorded', async () => {
    const text = `I'll send the deck to Sam ${now.getTime()}`;
    await say(text, { as: 'me' });
    await drain();
    const ev = await eventOf(text);
    expect(read).toEqual([ev]);
    expect(await stage(ev, 'qread')).toMatchObject({ owner_message: true });
    expect(await db.sql`SELECT side, text FROM commitments WHERE text = ${text}`).toEqual([{ side: 'me', text }]);
  });

  it('an owner message\'s burst leaves out the inbound messages queued on its thread', async () => {
    deps.steps.qreader.classifyBurst = async (items) => {
      read.push(...items.map((e) => e.eventId));
      return items.map((e) => ({ eventId: e.eventId, reading: reading(e) }));
    };
    try {
      const ask = `Anyone free for the review ${now.getTime()}?`;
      const root = await say(ask);
      const mine = `I'll take it ${now.getTime()}`;
      await say(mine, { as: 'me', thread: root.id });
      await drain(['qread']); // both routed, both qread jobs queued
      const [theirs, ev] = [await eventOf(ask), await eventOf(mine)];
      await drain();
      expect(read).toEqual([ev]);
      expect(await stage(ev, 'qread')).toMatchObject({ owner_message: true });
      expect(await stage(theirs, 'qread')).toBeUndefined();
    } finally {
      delete deps.steps.qreader.classifyBurst;
    }
  });

  /** A session whose run is `trigger` (on `ref`), as runStep opens one. */
  const sessionOf = async (trigger: string, ref: string = randomUUID()) => {
    const s = await openSession(db.sql, gate, { agentId: 'main', domain: 'synthetic', originChannel: 'event' });
    await db.sql`INSERT INTO runs (session_id, agent_id, runtime, trigger_kind, trigger_ref, tree_id, prompt_bundle_sha, context_manifest, status)
                 VALUES (${s.id}, 'main', 'agent', ${trigger}, ${ref}, ${s.treeId}, ${'0'.repeat(64)}, '{}', 'running')`;
    return s.id;
  };
  const note = (session: string | null, tier: 'interrupt' | 'decide' | 'brief' = 'interrupt') =>
    notify(notifierDeps(deps), { kind: 'agent', tier, dedupKey: `note:${randomUUID()}`,
      body: { what: 'main: something', text: 'something', ...(session ? { session } : {}) } });
  const row = async (id: string) => (await db.sql<{ delivery: string; reason: string; delivered_at: Date | null }[]>`
    SELECT delivery, reason, delivered_at FROM notifications WHERE id = ${id}`)[0];
  /** An inbound event of the sim world (for brief items and normalize records). */
  const anEvent = async (invalidated: string[] = []) => {
    const k = randomUUID();
    const [e] = await db.sql<{ id: string }[]>`
      INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, text, content_hash, origin)
      VALUES ('sim', 'synthetic', 'in', ${k}, 1, ${now}, ${`sim:general:${k}`}, 'a message', ${sha256(k)}, 'external') RETURNING id::text`;
    await db.sql`INSERT INTO event_stages (event_id, stage, result) VALUES (${e?.id ?? null}, 'normalize',
      ${db.sql.json({ kind: 'message', conversation: { key: 'sim:general', type: 'channel', title: 'general' }, author: null,
        mentions_owner: false, badges: [], forwarded: null, attachments: [], invalidated })})`;
    return e?.id ?? '';
  };

  it('notes from a heartbeat or an unasked inbound session are logged, never handed to the cockpit', async () => {
    for (const trigger of ['heartbeat', 'inbound']) {
      const n = await note(await sessionOf(trigger, trigger === 'inbound' ? await anEvent() : randomUUID()));
      expect(n).toMatchObject({ delivery: 'log', delivered: false });
      expect(await row(n?.id ?? '')).toMatchObject({ delivery: 'log', reason: 'pull', delivered_at: null });
    }
    // A brief-tier note too: it would come back in the next brief.
    const b = await note(await sessionOf('heartbeat'), 'brief');
    expect(b?.delivery).toBe('log');
    expect(delivered).toEqual([]);
    await deliverDue(notifierDeps(deps));
    expect(delivered).toEqual([]);
  });

  it('what the owner started still reaches them: owner turns, missions, an ask they handed over, a stopped send of theirs', async () => {
    const handed = await anEvent();
    const [brief] = await db.sql<{ id: string }[]>`
      INSERT INTO briefs (local_date, time_zone, since, built_at, since_db, card_text, rendered_hash)
      VALUES ('2026-11-30', 'UTC', ${now}, ${now}, now(), 'Brief', ${sha256('Brief')}) RETURNING id::text`;
    await db.sql`INSERT INTO brief_items (brief_id, n, kind, event_id, ask_index, outcome, decided_at)
                 VALUES (${brief?.id ?? null}, 1, 'ask', ${handed}, 0, 'handled', ${now})`;
    const sessions = [await sessionOf('message'), await sessionOf('mission'), await sessionOf('mission_report'),
      await sessionOf('inbound', handed), await sessionOf('inbound', await anEvent([randomUUID()]))];
    for (const s of sessions) expect(await note(s)).toMatchObject({ delivery: 'now', delivered: true });
    // A mission's topic line (no session) and the system rows: an alert, a send failure.
    expect(await note(null)).toMatchObject({ delivered: true });
    expect(await notify(notifierDeps(deps), { kind: 'system', tier: 'interrupt', systemCritical: true, dedupKey: `alert:${randomUUID()}`,
      body: { what: 'A connector is down' } })).toMatchObject({ delivered: true });
    expect(await notify(notifierDeps(deps), { kind: 'system', tier: 'decide', ownerInitiated: true, dedupKey: `send-outcome:${randomUUID()}`,
      body: { what: 'A message to sim:general was not sent' } })).toMatchObject({ delivered: true });
    expect(delivered).toHaveLength(sessions.length + 3);
  });

  it('deliverDue logs a background note that came due after the switch; a mission\'s due note is delivered', async () => {
    await autonomy('push');
    const inbound = await note(await sessionOf('inbound', await anEvent()), 'decide');
    const mission = await note(await sessionOf('mission'), 'decide');
    expect([inbound?.delivery, mission?.delivery]).toEqual(['window', 'window']);
    await autonomy('pull');
    now = new Date(now.getTime() + 2 * 86_400_000);
    await deliverDue(notifierDeps(deps)); // with whatever earlier tests left due
    expect(delivered.map((d) => d.id)).toContain(mission?.id);
    expect(delivered.map((d) => d.id)).not.toContain(inbound?.id);
    expect(await row(inbound?.id ?? '')).toMatchObject({ delivery: 'log', reason: 'pull', delivered_at: null });
  });

  it('push (absent): a background note is delivered as before', async () => {
    await autonomy(null);
    expect(await note(await sessionOf('heartbeat'))).toMatchObject({ delivery: 'now', delivered: true });
    expect(delivered).toHaveLength(1);
  });
});
