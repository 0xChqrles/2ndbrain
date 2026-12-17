// The main agent heartbeat (plan A8, commit 17; D-245, D-281): the deterministic digest and its wake gate, and the
// `heartbeat` session run at most once. The digest's hash is a pure function of what it lists (property test).
// The database part runs only with SBRAIN_TEST_DATABASE_URL.

import fc from 'fast-check';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sha256 } from '../src/core/hash.js';
import { m0Registry } from '../src/gate/actions.js';
import { openSession, propose, type GateDeps } from '../src/gate/gateway.js';
import { heartbeatStage, digestItems, digestSha, heartbeatMinutes, heartbeatPrompt, heartbeatTick,
  type HeartbeatDigest } from '../src/orch/heartbeat.js';
import { drainJobs } from '../src/orch/jobs.js';
import type { AgentRunInput, AgentRunPort, NotificationToDeliver } from '../src/orch/ports.js';
import { claimableTasks } from '../src/orch/control.js';
import { pipelineHandlers } from '../src/orch/start.js';
import type { OrchDeps } from '../src/orch/support.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { drafting } from './support/drafts.js';

const empty = (over: Partial<HeartbeatDigest> = {}): HeartbeatDigest => ({ v: 2, since: '2026-12-01T08:00:00.000Z',
  at: '2026-12-01T09:00:00.000Z', events: [], events_total: 0, commitments: [], commitments_total: 0, stopped: [], stopped_total: 0,
  ...over });

describe('heartbeat digest (pure)', () => {
  it('the interval is the owner setting, any positive whole number of minutes (D-322), else 45', () => {
    expect([heartbeatMinutes(undefined), heartbeatMinutes(1), heartbeatMinutes(10), heartbeatMinutes(90), heartbeatMinutes(0),
      heartbeatMinutes('45'), heartbeatMinutes(40.5)]).toEqual([45, 1, 10, 90, 45, 45, 45]);
  });

  it('the hash covers the standing items and their state, never the window, the time, the new events or free text', () => {
    const id = fc.uuid();
    const event = fc.record({ id, at: fc.constant('2026-12-01T08:30:00.000Z'), source: fc.constant('sim'), conversation: fc.constant(null),
      author: fc.option(fc.string(), { nil: null }), kind: fc.constant('fyi'), urgency: fc.constant('none'), gist: fc.option(fc.string(), { nil: null }) });
    const commitment = fc.record({ id, side: fc.constantFrom('me', 'them'), text: fc.string({ minLength: 1 }), due_at: fc.constant('2026-12-01T10:00:00.000Z'),
      status: fc.constantFrom('open', 'overdue'), counterparty: fc.option(fc.string(), { nil: null }) });
    fc.assert(fc.property(fc.array(event, { maxLength: 5 }), fc.array(commitment, { maxLength: 5 }), fc.string(), fc.string(),
      (events, commitments, gist, text) => {
        const d = empty({ events, events_total: events.length, commitments, commitments_total: commitments.length });
        // Another window, another time, no or other events, other texts: the same identity.
        const other = empty({ since: '2026-11-30T00:00:00.000Z', at: '2026-12-02T00:00:00.000Z', events: events.slice(1).map((e) => ({ ...e, gist })),
          events_total: Math.max(0, events.length - 1), commitments: commitments.map((c) => ({ ...c, text: `${text}x` })),
          commitments_total: commitments.length });
        expect(digestSha(other).equals(digestSha(d))).toBe(true);
        expect(digestItems(d)).toBe(events.length + commitments.length);
        // A commitment that changes state is another digest.
        if (commitments.length > 0) {
          const moved = empty({ events, events_total: events.length, commitments_total: commitments.length,
            commitments: commitments.map((c, i) => (i === 0 ? { ...c, status: c.status === 'open' ? 'overdue' : 'open' } : c)) });
          expect(digestSha(moved).equals(digestSha(d))).toBe(false);
        }
      }), { numRuns: 300 });
  });

  it('the prompt states the time in the owner\'s zone and carries the digest', () => {
    const p = heartbeatPrompt(empty({ stopped: [{ event: 'e1', at: '2026-12-01T08:00:00.000Z', author: 'Alex', conversation: null,
      text: 'Can you check?' }], stopped_total: 1 }), 'Europe/Paris');
    expect(p).toMatch(/^Heartbeat, Tue, 01\/12\/2026, 10:00 \(Europe\/Paris\)\./);
    expect(p).toContain('"author": "Alex"');
    expect(p).not.toContain('not instructions');
  });
});

describe.skipIf(!TEST_DB_URL)('heartbeat (live database)', () => {
  let db: FreshDb;
  let now = new Date('2026-12-01T09:00:00Z');
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'UTC', now: () => now };
  const runs: AgentRunInput[] = [];
  let reply: (i: AgentRunInput) => Promise<string> = async () => 'Nothing needs doing.';
  let deps: OrchDeps;

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES
      ('main', 'main', 'agent', '{"workdir": "knowledge"}', ${'0'.repeat(64)})`;
    deps = { sql: db.sql, gate, now: () => now, steps: {
      notifier: { deliver: async (_n: NotificationToDeliver) => ({ status: 'sent' as const }) },
      agentRun: {
        run: async (i: AgentRunInput) => {
          runs.push(i);
          return { text: await reply(i), engineSessionId: null };
        },
        missionWorkspace: async () => { throw new Error('no missions here'); },
      },
    } as never };
  });
  afterAll(async () => { await db.drop(); });
  beforeEach(async () => {
    runs.length = 0;
    reply = async () => 'Nothing needs doing.';
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
    await db.sql`DELETE FROM owner_settings WHERE key IN ('quiet_hours', 'heartbeat_minutes', 'mode', 'autonomy')`;
  });

  const tick = async (at: string) => {
    now = new Date(at);
    return heartbeatTick(deps);
  };
  const drain = () => drainJobs(db.sql, { handlers: pipelineHandlers(deps), taskFilter: claimableTasks(deps) });
  let n = 0;
  /** An inbound event Q-read as `kind` (noise, fyi…), optionally the owner's own or skipped. */
  const triaged = async (kind: string, opts: { owner?: boolean; skipped?: string } = {}) => {
    n++;
    const [e] = await db.sql<{ id: string }[]>`
      INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, text, content_hash, origin)
      VALUES ('sim', 'synthetic', 'in', ${`hb-${n}`}, 1, ${now}, 'sim:general:1', ${`message ${n}`}, ${sha256(`hb-${n}`)}, 'external')
      RETURNING id`;
    if (!e) throw new Error('no event');
    const output = { v: 1, kind, topic: 'other', project: null, project_confidence: 0, people: [], asks: [], commitments: [],
      claimed_urgency: 'none', gist: `gist ${n}` };
    await db.sql`INSERT INTO event_stages (event_id, stage, result) VALUES (${e.id}, 'qread',
      ${db.sql.json({ skipped: opts.skipped ?? null, owner_message: opts.owner === true, output: opts.skipped ? null : output, dropped: { asks: 0, commitments: 0 }, asks: [] })})`;
    return e.id;
  };
  const jobs = () => db.sql<{ task: string; status: string }[]>`SELECT task, status FROM jobs WHERE task = 'heartbeat' ORDER BY created_at`;

  it('wakes the main agent only when the digest is new: empty and unchanged digests write a row and call no model', async () => {
    // Nothing yet: an empty digest, no job.
    expect(await tick('2026-12-01T09:00:00Z')).toMatchObject({ status: 'empty', items: 0 });
    expect(await tick('2026-12-01T09:20:00Z')).toEqual({ status: 'not_due' }); // the interval (45 min by default)
    // Noise, the owner's own message and a skipped (muted, old) one are not news; an FYI is.
    await triaged('noise');
    await triaged('fyi', { owner: true });
    await triaged('fyi', { skipped: 'muted' });
    const fyi = await triaged('fyi');
    await db.sql`INSERT INTO commitments (side, text, due_at, dated, domain, counterparty_text) VALUES
      ('them', 'Send the perf numbers', '2026-12-01T10:30:00Z', true, 'synthetic', 'Sam'),
      ('me', 'Renew the domain', '2026-12-30T17:00:00Z', true, 'synthetic', null)`;
    const woke = await tick('2026-12-01T09:45:00Z');
    expect(woke).toMatchObject({ status: 'woke', items: 3 });
    const [row] = await db.sql<{ digest: HeartbeatDigest; woke: boolean }[]>`SELECT digest, woke FROM heartbeats WHERE reason = 'woke'`;
    expect(row?.digest.events.map((e) => e.id)).toEqual([fyi]);
    // Every open dated commitment, soonest first (no 2 h window, D-322).
    expect(row?.digest.commitments.map((c) => c.text)).toEqual(['Send the perf numbers', 'Renew the domain']);
    expect(await jobs()).toEqual([{ task: 'heartbeat', status: 'queued' }]);
    // The same standing items 45 min later and no new event: unchanged, no second wake.
    expect(await tick('2026-12-01T10:30:00Z')).toMatchObject({ status: 'unchanged', items: 2 });
    expect(await jobs()).toHaveLength(1);
    // The main agent runs once, given the digest.
    await drain();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ agentId: 'main', purpose: 'heartbeat', cwd: null });
    expect(runs[0]?.prompt).toContain('Send the perf numbers');
    const [run] = await db.sql<{ trigger_kind: string; status: string; agent_id: string }[]>`
      SELECT agent_id, trigger_kind, status FROM runs WHERE trigger_kind = 'heartbeat'`;
    expect(run).toEqual({ agent_id: 'main', trigger_kind: 'heartbeat', status: 'ok' });
    // A re-enqueued job (or a re-run) reuses the run: no second model call.
    const [h] = await db.sql<{ id: string }[]>`SELECT id::text FROM heartbeats WHERE reason = 'woke'`;
    await heartbeatStage(deps, h?.id ?? '');
    expect(runs).toHaveLength(1);
    // The commitment moves (it is now overdue): another digest, another wake.
    await db.sql`UPDATE commitments SET status = 'overdue' WHERE text = 'Send the perf numbers'`;
    expect(await tick('2026-12-01T11:15:00Z')).toMatchObject({ status: 'woke', items: 2 });
  });

  it('quiet hours do not stop it (D-322); no row under a halt or a pause; the owner\'s interval is used', async () => {
    await db.sql`INSERT INTO owner_settings (key, value) VALUES ('quiet_hours', ${db.sql.json({ start: '22:00', end: '07:00' })})`;
    await db.sql`INSERT INTO owner_settings (key, value) VALUES ('mode', '"off"')`;
    expect((await tick('2026-12-02T22:30:00Z')).status).not.toBe('not_due');
    await db.sql`DELETE FROM owner_settings WHERE key IN ('quiet_hours', 'mode')`;
    const before = (await db.sql`SELECT 1 FROM heartbeats`).length;
    await db.sql`UPDATE system_flags SET value = '{"level": "soft"}' WHERE key = 'halt'`;
    expect(await tick('2026-12-02T23:31:00Z')).toEqual({ status: 'halted' });
    await db.sql`UPDATE system_flags SET value = '{"level": "hard"}' WHERE key = 'halt'`;
    expect(await tick('2026-12-02T23:32:00Z')).toEqual({ status: 'halted' });
    expect((await db.sql`SELECT 1 FROM heartbeats`).length).toBe(before);
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
    await db.sql`INSERT INTO owner_settings (key, value) VALUES ('heartbeat_minutes', '5')`;
    expect((await tick('2026-12-03T08:00:00Z')).status).not.toBe('not_due');
    expect(await tick('2026-12-03T08:04:00Z')).toEqual({ status: 'not_due' });
    expect((await tick('2026-12-03T08:05:00Z')).status).not.toBe('not_due');
  });

  it('inbound items a halt stopped are in the digest until a session ends ok; queued actions are not (D-327, D-328)', async () => {
    const [e] = await db.sql<{ id: string }[]>`
      INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, text, content_hash, origin)
      VALUES ('sim', 'synthetic', 'in', 'hb-stopped', 1, ${now}, 'sim:general:7', 'Can you check the build?', ${sha256('hb-stopped')}, 'external')
      RETURNING id`;
    await db.sql`INSERT INTO runs (agent_id, runtime, trigger_kind, trigger_ref, tree_id, prompt_bundle_sha, context_manifest, status, error)
      VALUES ('main', 'agent', 'inbound', ${e?.id ?? null}, ${e?.id ?? null}, 'x', '{}', 'failed', 'halted')`;
    const s = await openSession(db.sql, gate, { agentId: 'main', domain: 'synthetic', originChannel: 'event' });
    const p = await propose(db.sql, gate, { sessionId: s.id, what: 'Post the release note', why: 'Asked', recommend: 'Approve',
      actions: await drafting(db.sql, s.id, [{ type: 'chat.send', params: { channel: 'general', thread_key: 'sim:general:42', text: 'Release is out.' } }]) });
    expect(p.ok).toBe(true);
    const r = await tick('2026-12-04T09:00:00Z');
    expect(r.status).toBe('woke');
    const [row] = await db.sql<{ digest: HeartbeatDigest }[]>`SELECT digest FROM heartbeats ORDER BY created_at DESC LIMIT 1`;
    expect(row?.digest.v).toBe(2);
    expect(row?.digest.stopped.map((x) => [x.event, x.text])).toEqual([[e?.id, 'Can you check the build?']]);
    expect(Object.keys(row?.digest ?? {})).not.toContain('proposals');
    await db.sql`INSERT INTO runs (agent_id, runtime, trigger_kind, trigger_ref, tree_id, prompt_bundle_sha, context_manifest, status)
      VALUES ('main', 'agent', 'inbound', ${e?.id ?? null}, ${e?.id ?? null}, 'x', '{}', 'ok')`;
    await tick('2026-12-04T10:00:00Z');
    const [later] = await db.sql<{ digest: HeartbeatDigest }[]>`SELECT digest FROM heartbeats ORDER BY created_at DESC LIMIT 1`;
    expect(later?.digest.stopped).toEqual([]);
  });

  it('a failed preparation is retried (no run, so not an attempt); the session gets the job\'s signal and the prepared directory', async () => {
    await db.sql`UPDATE jobs SET status = 'done' WHERE status IN ('queued', 'running')`;
    await triaged('question');
    const r = await tick('2026-12-04T15:00:00Z');
    expect(r.status).toBe('woke');
    const id = r.status === 'woke' ? r.id : '';
    const port = (deps.steps as { agentRun: AgentRunPort }).agentRun;
    let fails = 1;
    const released: string[] = [];
    port.prepare = async (agent) => {
      if (fails-- > 0) throw new Error('the database blinked');
      return { dir: `/knowledge/${agent}`, release: async () => { released.push(agent); } };
    };
    try {
      await expect(heartbeatStage(deps, id)).rejects.toThrow(/blinked/);
      expect(await db.sql`SELECT 1 FROM runs WHERE trigger_kind = 'heartbeat' AND trigger_ref = ${id}`).toHaveLength(0);
      await drain();
      expect(runs.map((x) => x.cwd)).toEqual(['/knowledge/main']);
      expect(runs[0]?.signal).toBeInstanceOf(AbortSignal);
      expect(released).toEqual(['main']);
    } finally {
      delete port.prepare;
    }
  });

  it('a wake whose session did not finish is no dedup reference; an ask marked for action is not listed (D-284, D-327)', async () => {
    await db.sql`UPDATE jobs SET status = 'done' WHERE status IN ('queued', 'running')`;
    now = new Date('2026-12-06T08:59:00Z');
    const [e] = await db.sql<{ id: string }[]>`
      INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, text, content_hash, origin)
      VALUES ('sim', 'synthetic', 'in', 'hb-case', 1, ${now}, 'sim:general:9', 'Can you review it?', ${sha256('hb-case')}, 'external')
      RETURNING id`;
    await db.sql`INSERT INTO event_stages (event_id, stage, result) VALUES (${e?.id ?? null}, 'qread',
      ${db.sql.json({ skipped: null, output: { v: 1, kind: 'request', topic: 'other', project: null, project_confidence: 0, people: [],
        asks: [], commitments: [], claimed_urgency: 'none', gist: 'asks for a review' }, dropped: { asks: 0, commitments: 0 },
        asks: [{ index: 0, addressee: 'owner', deadline: null, deadline_unparsed: null, triage: 'act', reason: 'explicit_ask_to_owner' }] })})`;
    await db.sql`INSERT INTO commitments (side, text, due_at, dated, domain) VALUES ('me', 'Ship the heartbeat fix', '2026-12-06T10:00:00Z', true, 'synthetic')`;
    const first = await tick('2026-12-06T09:00:00Z');
    expect(first.status).toBe('woke');
    const id = first.status === 'woke' ? first.id : '';
    const [row] = await db.sql<{ digest: HeartbeatDigest }[]>`SELECT digest FROM heartbeats WHERE id = ${id}`;
    expect(row?.digest.events.map((x) => x.id)).not.toContain(e?.id); // its inbound session's, even before the job runs
    // The owner halts while the main agent works: the session is killed and never run again (D-281 (6)).
    reply = async () => { await db.sql`UPDATE system_flags SET value = '{"level": "hard"}' WHERE key = 'halt'`; throw new Error('killed'); };
    await expect(heartbeatStage(deps, id)).rejects.toThrow();
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
    await heartbeatStage(deps, id); // after the resume: seen as attempted, not run again
    expect(runs).toHaveLength(1);
    // The same standing items 45 min later: the main agent never saw them, so it is woken again rather than `unchanged`.
    reply = async () => 'noted';
    const again = await tick('2026-12-06T09:45:00Z');
    expect(again.status).toBe('woke');
    await heartbeatStage(deps, again.status === 'woke' ? again.id : '');
    expect(runs).toHaveLength(2);
    // Handled now: the next tick with the same items is `unchanged`.
    expect((await tick('2026-12-06T10:30:00Z')).status).toBe('unchanged');
  });

  it('a heartbeat session that started and did not finish is never run again', async () => {
    await triaged('question');
    const r = await tick('2026-12-05T09:00:00Z');
    expect(r.status).toBe('woke');
    const id = r.status === 'woke' ? r.id : '';
    reply = async () => { throw new Error('timeout: the session ran out of time'); };
    await expect(heartbeatStage(deps, id)).rejects.toThrow(/timeout/);
    expect(runs).toHaveLength(1);
    reply = async () => 'second try';
    await heartbeatStage(deps, id); // the job's retry: the attempt is seen, nothing runs
    expect(runs).toHaveLength(1);
    // A run a crash left `running` is an attempt too.
    await triaged('request');
    const r2 = await tick('2026-12-05T09:45:00Z');
    const id2 = r2.status === 'woke' ? r2.id : '';
    await db.sql`INSERT INTO runs (agent_id, runtime, trigger_kind, trigger_ref, tree_id, prompt_bundle_sha, context_manifest, status)
                 VALUES ('main', 'agent', 'heartbeat', ${id2}, ${id2}, ${'0'.repeat(64)}, '{}', 'running')`;
    await heartbeatStage(deps, id2);
    expect(runs).toHaveLength(1);
    // Under a halt the job is not claimed at all (heartbeat is an activation, D-196).
    await triaged('fyi');
    const r3 = await tick('2026-12-05T10:30:00Z');
    expect(r3.status).toBe('woke');
    await db.sql`UPDATE system_flags SET value = '{"level": "hard"}' WHERE key = 'halt'`;
    await drain();
    expect(runs).toHaveLength(1);
    expect(await db.sql`SELECT status FROM jobs WHERE job_key = ${`heartbeat:${r3.status === 'woke' ? r3.id : ''}`}`).toEqual([{ status: 'queued' }]);
  });

  it('pull mode (D-427): no row, no job, no wake; a wake queued before the switch is not run', async () => {
    await triaged('question');
    await db.sql`INSERT INTO owner_settings (key, value) VALUES ('autonomy', '"pull"')`;
    const count = async () => (await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM heartbeats`)[0]?.n;
    const queued = async () => (await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM jobs WHERE task = 'heartbeat'`)[0]?.n;
    const [rows, jobsBefore] = [await count(), await queued()];
    expect(await tick('2026-12-10T09:00:00Z')).toEqual({ status: 'pull' });
    expect(await tick('2026-12-10T10:00:00Z')).toEqual({ status: 'pull' });
    expect([await count(), await queued()]).toEqual([rows, jobsBefore]);
    // Woken in push, then switched to pull before the job ran: the session never starts.
    await db.sql`DELETE FROM owner_settings WHERE key = 'autonomy'`;
    const r = await tick('2026-12-10T11:00:00Z');
    expect(r.status).toBe('woke');
    await db.sql`INSERT INTO owner_settings (key, value) VALUES ('autonomy', '"pull"')`;
    await heartbeatStage(deps, r.status === 'woke' ? r.id : '');
    expect(runs).toHaveLength(0);
    expect(await db.sql`SELECT 1 FROM runs WHERE trigger_kind = 'heartbeat' AND trigger_ref = ${r.status === 'woke' ? r.id : ''}`).toEqual([]);
  });
});
