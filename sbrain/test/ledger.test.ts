// The ledger and the correction walk (life-context design §3, §6 row 1; MEMORY §8.10; D-373 to D-380):
//   • property: the items marked suspect by a revision are exactly the ledger's reachable set (cycles included);
//   • property: a recheck that keeps an item stops the walk there (early cutoff), against a reference model;
//   • property: the walk terminates on cyclic bases, every item changing at most once per cause, nothing left suspect;
//   • property: `record` is idempotent per activation (a crashed turn's re-run stores nothing twice);
//   • `record` end to end: episodes, candidates, basis by ref, revisions and retractions, keeps, the refusals; the owner's
//     correction marks what rests on the claim; `sbrain why`.
// The DB parts run only with SBRAIN_TEST_DATABASE_URL.

import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runWhy } from '../src/cli/why.js';
import type { Sql } from '../src/core/db.js';
import { m0Registry } from '../src/gate/actions.js';
import { confirmClaims, correctClaim } from '../src/gate/claims.js';
import { openSession, type GateDeps } from '../src/gate/gateway.js';
import { addLedgerRows, keepItem, newCause, pendingRechecks, recheckDone, recheckItems, reviseItem } from '../src/gate/ledger.js';
import { recordCall, type RecordResult } from '../src/gate/record.js';
import { sectionCitations } from '../src/orch/knowledge.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const deps: GateDeps = { registry: m0Registry(), timeZone: 'Europe/Paris', now: () => new Date('2026-12-10T15:00:00Z') };

describe('sectionCitations (pure)', () => {
  it('reads [ev <id>] as sources and [cl <id>] as basis, once each', () => {
    const e = '0193a5b0-0000-7000-8000-000000000001';
    const c = '0193A5B0-0000-7000-8000-000000000002';
    expect(sectionCitations(`- Bob is at the office [ev ${e}] (and again [ev ${e}])\n- likely the same Alex [cl ${c}]\n- [bear x]`))
      .toEqual([{ on_kind: 'event', on_id: e, role: 'source' }, { on_kind: 'claim', on_id: c.toLowerCase(), role: 'basis' }]);
    expect(sectionCitations('no citation here')).toEqual([]);
  });
});

/** A random ledger over file sections: edge [a, b] means section a rests on section b. Cycles are common. */
const arbGraph = fc.integer({ min: 2, max: 9 }).chain((n) => fc.record({
  n: fc.constant(n),
  homes: fc.integer({ min: 1, max: 3 }),
  edges: fc.uniqueArray(fc.tuple(fc.nat(n - 1), fc.nat(n - 1)).filter(([a, b]) => a !== b),
    { maxLength: n * 3, selector: ([a, b]) => `${a}>${b}` }),
  root: fc.nat(n - 1),
}));
type Graph = { n: number; homes: number; edges: [number, number][]; root: number };

/** What rests on x. */
const dependents = (g: Graph, x: number): number[] => g.edges.filter(([, b]) => b === x).map(([a]) => a);

/** Every node reachable from the root through dependents, the root excluded. */
function reachable(g: Graph): Set<number> {
  const seen = new Set<number>();
  const todo = [...dependents(g, g.root)];
  while (todo.length > 0) {
    const x = todo.pop() as number;
    if (seen.has(x) || x === g.root) continue;
    seen.add(x);
    todo.push(...dependents(g, x));
  }
  return seen;
}

describe.skipIf(!TEST_DB_URL)('ledger (live database)', () => {
  let db: FreshDb;
  let run = 0;

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES
      ('main', 'main', 'agent', '{"v":1}', ${'0'.repeat(64)}), ('pl:other', 'project_lead', 'agent', '{"v":1}', ${'1'.repeat(64)})
      ON CONFLICT (id) DO NOTHING`;
  });
  afterAll(async () => {
    await db?.drop();
  });

  /** The graph's nodes as file sections of this run; node i lives in file h<i mod homes>. */
  async function plant(g: Graph): Promise<(i: number) => string> {
    const r = ++run;
    const node = (i: number): string => `r${r}/h${i % g.homes}.md#${i}`;
    for (const [a, b] of g.edges) {
      await addLedgerRows(db.sql, { kind: 'file', id: node(a) }, [{ on_kind: 'file', on_id: node(b), role: 'basis' }], null);
    }
    return node;
  }

  const openSuspects = async (cause: string): Promise<string[]> =>
    (await db.sql<{ id: string }[]>`SELECT item_id AS id FROM suspects WHERE cause = ${cause} AND outcome IS NULL ORDER BY 1`).map((r) => r.id);

  it('property: a revision marks exactly the ledger\'s reachable set, at once, and queues their homes', async () => {
    await fc.assert(fc.asyncProperty(arbGraph, async (g) => {
      const node = await plant(g);
      const cause = await newCause(db.sql);
      const n = await reviseItem(db.sql, { item: { kind: 'file', id: node(g.root) }, change: 'revised', cause, actor: 'test' });
      const want = [...reachable(g)].map(node).sort();
      expect(await openSuspects(cause)).toEqual(want);
      expect(n).toBe(want.length);
      const homes = [...new Set([...reachable(g)].map((d) => `curator:${node(d).replace(/#\d+$/, '')}`))].sort();
      const queued = (await pendingRechecks(db.sql)).filter((q) => q.cause === cause).map((q) => q.home).sort();
      expect(queued).toEqual(homes);
    }), { numRuns: 40 });
  });

  it('property: an unchanged recheck stops the walk (early cutoff), like the reference model', async () => {
    await fc.assert(fc.asyncProperty(arbGraph, fc.array(fc.nat(8), { maxLength: 12 }), async (g, keeps) => {
      const node = await plant(g);
      const cause = await newCause(db.sql);
      await reviseItem(db.sql, { item: { kind: 'file', id: node(g.root) }, change: 'revised', cause, actor: 'test' });
      const open = reachable(g);
      for (const k of keeps.map((x) => x % g.n)) {
        const cut = await keepItem(db.sql, { item: { kind: 'file', id: node(k) }, cause, actor: 'test', why: 'still right' });
        if (!open.has(k)) {
          expect(cut).toBeNull();
          continue;
        }
        open.delete(k);
        // The model: what stays suspect is what the root still reaches through items still suspect.
        const reach = new Set<number>();
        const todo = [...dependents(g, g.root)];
        while (todo.length > 0) {
          const x = todo.pop() as number;
          if (reach.has(x)) continue;
          reach.add(x);
          if (open.has(x)) todo.push(...dependents(g, x));
        }
        const before = open.size;
        for (const x of [...open]) if (!reach.has(x)) open.delete(x);
        expect(cut).toBe(before - open.size);
        expect(await openSuspects(cause)).toEqual([...open].map(node).sort());
      }
    }), { numRuns: 40 });
  });

  it('property: the walk terminates on cyclic bases; each item changes once per cause; nothing is left suspect', async () => {
    await fc.assert(fc.asyncProperty(arbGraph, fc.array(fc.boolean(), { minLength: 1, maxLength: 30 }), async (g, choices) => {
      const node = await plant(g);
      const cause = await newCause(db.sql);
      await reviseItem(db.sql, { item: { kind: 'file', id: node(g.root) }, change: 'revised', cause, actor: 'test' });
      const revised = new Map<string, number>();
      let c = 0;
      let runs = 0;
      const bound = g.homes * (g.n + 1) + 1;
      for (;;) {
        const [q] = (await pendingRechecks(db.sql)).filter((x) => x.cause === cause);
        if (!q) break;
        runs++;
        expect(runs).toBeLessThanOrEqual(bound);
        for (const item of await recheckItems(db.sql, q.home, cause)) {
          const [still] = await db.sql`SELECT 1 FROM suspects WHERE item_kind = 'file' AND item_id = ${item.id} AND cause = ${cause} AND outcome IS NULL`;
          if (!still) continue;
          if (choices[c++ % choices.length]) {
            revised.set(item.id, (revised.get(item.id) ?? 0) + 1);
            await reviseItem(db.sql, { item, change: 'revised', cause, actor: 'test' });
          } else {
            expect(await keepItem(db.sql, { item, cause, actor: 'test' })).not.toBeNull();
          }
        }
        await recheckDone(db.sql, q.home, cause);
      }
      expect([...revised.values()].every((v) => v === 1)).toBe(true);
      expect(await openSuspects(cause)).toEqual([]);
    }), { numRuns: 40 });
  });

  // ─────────────────────────────── record ───────────────────────────────

  let evN = 0;
  async function event(sql: Sql, text: string, thread: string, origin: 'owner' | 'external' = 'external'): Promise<string> {
    const [e] = await sql<{ id: string }[]>`
      INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, text, content_hash, origin)
      VALUES ('sim', 'synthetic', ${origin === 'owner' ? 'out' : 'in'}, ${`ledger:${++evN}`}, 1, '2026-12-10T13:52:00Z', ${thread},
              ${text}, '\\x00', ${origin})
      RETURNING id::text`;
    return e?.id ?? '';
  }

  /** A session of `agent` under the activation (agent, message, ref): a re-run of a crashed turn has the same. */
  async function activation(agent: string, ref: string): Promise<{ id: string; agentId: string; domain: string }> {
    const s = await openSession(db.sql, deps, { agentId: agent, domain: 'synthetic', originChannel: 'event', treeId: ref });
    await db.sql`UPDATE runs SET status = 'failed', ended_at = now()
                 WHERE agent_id = ${agent} AND trigger_kind = 'message' AND trigger_ref = ${ref} AND status = 'running'`;
    await db.sql`INSERT INTO runs (session_id, agent_id, runtime, trigger_kind, trigger_ref, tree_id, prompt_bundle_sha, context_manifest, status)
                 VALUES (${s.id}, ${agent}, 'agent', 'message', ${ref}, ${ref}, ${'0'.repeat(64)}, '{}', 'running')`;
    return { id: s.id, agentId: agent, domain: 'synthetic' };
  }
  const uuid = async (): Promise<string> => (await db.sql<{ id: string }[]>`SELECT uuidv7()::text AS id`)[0]?.id ?? '';
  const ok = (r: RecordResult): Extract<RecordResult, { ok: true }> => {
    if (!r.ok) throw new Error(r.error);
    return r;
  };
  const counts = async (): Promise<Record<string, number>> => {
    const [r] = await db.sql<Record<string, number>[]>`
      SELECT (SELECT count(*)::int FROM claims) AS claims, (SELECT count(*)::int FROM commitments) AS tasks,
             (SELECT count(*)::int FROM derived_from) AS ledger, (SELECT count(*)::int FROM record_calls) AS calls,
             (SELECT count(*)::int FROM commitment_revisions) AS revs`;
    return r ?? {};
  };

  it('property: record is idempotent per activation; another activation is another record', async () => {
    const e = await event(db.sql, 'Alice: see you at the venue at eight', 'sim:idem:1');
    const arbItem = fc.oneof(
      fc.record({ type: fc.constant('claim'), kind: fc.constantFrom('fact', 'note', 'risk'), text: fc.string({ minLength: 1, maxLength: 20 }),
        why: fc.constantFrom('she said so', 'read in the thread'), sources: fc.constant([{ event_id: e, quote: 'see you at the venue' }]) }),
      fc.record({ type: fc.constant('task'), state: fc.constantFrom('candidate', 'open'), text: fc.string({ minLength: 1, maxLength: 20 }),
        why: fc.constant('heard in the thread'), sources: fc.constant([{ event_id: e }]) }),
    );
    await fc.assert(fc.asyncProperty(fc.array(arbItem, { minLength: 1, maxLength: 4 }), async (items) => {
      const ref = await uuid();
      const a = ok(await recordCall(db.sql, deps, await activation('main', ref), { items }));
      expect(a.deduped).toBe(false);
      const after = await counts();
      // The same call again in the same turn, and in the re-run of the turn (a new session, the same trigger).
      const again = ok(await recordCall(db.sql, deps, await activation('main', ref), { items }));
      expect(again).toEqual({ ...a, deduped: true });
      expect(await counts()).toEqual(after);
      // Another activation (the next turn) is another record.
      const next = ok(await recordCall(db.sql, deps, await activation('main', await uuid()), { items }));
      expect(next.record_id).not.toBe(a.record_id);
      expect((await counts())['calls']).toBe((after['calls'] ?? 0) + 1);
    }), { numRuns: 15 });
  });

  it('records an episode and a candidate on it, revises and keeps, refuses what it must; sbrain why shows it', async () => {
    const bob = await event(db.sql, 'coming to your desk', 'sim:slack:bob');
    const own = await event(db.sql, "we got invited to an event tonight, I'll ask Bob to get you in if you want", 'sim:tg:alice', 'owner');
    const s = await activation('main', await uuid());
    const r = ok(await recordCall(db.sql, deps, s, { items: [
      { type: 'claim', ref: 'office', kind: 'episode', mode: 'happened', precision: 'part_of_day', text: 'At the office with Bob this afternoon',
        valid_from: '2026-12-10T13:52:00+01:00', valid_to: '2026-12-10T18:00:00+01:00', why: 'Bob wrote that he was coming to the desk.',
        sources: [{ event_id: bob, quote: 'coming to your desk' }] },
      { type: 'task', ref: 'ask', state: 'candidate', text: 'Ask Bob to get Alice into the event', due_text: 'tonight',
        why: 'Said in passing while next to Bob; likely settled out loud.', sources: [{ event_id: own, quote: "I'll ask Bob to get you in" }],
        basis: [{ kind: 'ref', id: 'office' }] },
    ] }));
    const [ep, task] = r.items;
    expect(ep).toMatchObject({ type: 'claim', kind: 'claim', ref: 'office' });
    expect(task).toMatchObject({ type: 'task', kind: 'task', ref: 'ask', due: 'resolved' });
    const [c] = await db.sql<{ kind: string; status: string; attrs: Record<string, unknown>; upper: Date }[]>`
      SELECT kind, status, attrs, upper(valid) AS upper FROM claims WHERE id = ${ep?.id ?? ''}`;
    expect(c).toMatchObject({ kind: 'episode', status: 'inferred', attrs: { mode: 'happened', precision: 'part_of_day',
      why: 'Bob wrote that he was coming to the desk.' } });
    expect(c?.upper.toISOString()).toBe('2026-12-10T17:00:00.000Z');
    const [k] = await db.sql<{ status: string; belief: string; rev: number; due_at: Date; thread_key: string; source_event: string }[]>`
      SELECT status, belief, rev, due_at, thread_key, source_event::text FROM commitments WHERE id = ${task?.id ?? ''}`;
    expect(k).toMatchObject({ status: 'candidate', belief: 'inferred', rev: 1, thread_key: 'sim:tg:alice', source_event: own });
    expect(k?.due_at.toISOString()).toBe('2026-12-10T20:00:00.000Z'); // "tonight": 21:00 owner-local (deadline.ts)
    expect(await db.sql`SELECT on_kind, on_id, role FROM derived_from WHERE item_kind = 'task' AND item_id = ${task?.id ?? ''} ORDER BY role`)
      .toEqual([{ on_kind: 'claim', on_id: ep?.id, role: 'basis' }, { on_kind: 'event', on_id: own, role: 'source' }]);

    // Later evidence: the owner was not at the office. The episode is retracted; the candidate turns suspect at once.
    const s2 = await activation('main', await uuid());
    const rv = ok(await recordCall(db.sql, deps, s2, { items: [
      { type: 'revise', item: { kind: 'claim', id: ep?.id ?? '' }, retract: true, why: 'Bob was writing from home.' }] }));
    expect(rv.items[0]).toMatchObject({ type: 'revise', kind: 'claim', id: ep?.id, suspects: 1 });
    const cause = rv.items[0]?.cause ?? '';
    expect(await openSuspects(cause)).toEqual([task?.id]);
    expect((await pendingRechecks(db.sql)).filter((q) => q.cause === cause).map((q) => q.home)).toEqual(['conv:sim:tg:alice']);
    const [st] = await db.sql<{ status: string; current: boolean }[]>`SELECT status, upper_inf(recorded) AS current FROM claims WHERE id = ${ep?.id ?? ''}`;
    expect(st).toEqual({ status: 'retracted', current: false });

    const lines: string[] = [];
    const io = { out: (l: string) => void lines.push(l), err: (l: string) => void lines.push(l) };
    expect(await runWhy([task?.id ?? ''], db.sql, io)).toBe(0);
    expect(lines.join('\n')).toMatch(/^task .* · candidate · rev 1 · me · inferred/);
    expect(lines.join('\n')).toContain(`SUSPECT since`);
    expect(lines.join('\n')).toContain(`claim ${ep?.id ?? ''}`);
    lines.length = 0;
    expect(await runWhy([ep?.id ?? ''], db.sql, io)).toBe(0);
    expect(lines.join('\n')).toMatch(/retracted by main · cause .*: Bob was writing from home\./);
    expect(lines.join('\n')).toMatch(new RegExp(`dependents:\\n  task ${task?.id ?? ''} \\(basis\\)`));
    expect(await runWhy(['00000000-0000-7000-8000-000000000000'], db.sql, io)).toBe(1);

    // The recheck: still a candidate, on a new basis; the flag clears. Then the evening settles it: done, rev 2.
    const s3 = await activation('main', await uuid());
    expect(ok(await recordCall(db.sql, deps, s3, { items: [{ type: 'keep', item: { kind: 'task', id: task?.id ?? '' }, cause,
      why: 'Still heard, still not judged.' }] })).items[0]).toMatchObject({ type: 'keep', cut: 0 });
    expect(await openSuspects(cause)).toEqual([]);
    const second = ok(await recordCall(db.sql, deps, s3, { items: [{ type: 'revise', item: { kind: 'task', id: task?.id ?? '' },
      state: 'done', why: 'Alice answered "great, see you there".' }] }));
    expect(second.items[0]).toMatchObject({ kind: 'task', id: task?.id, suspects: 0 });
    expect(await db.sql`SELECT rev, status, actor FROM commitment_revisions WHERE commitment_id = ${task?.id ?? ''} ORDER BY rev`)
      .toEqual([{ rev: 1, status: 'candidate', actor: 'agent:main' }, { rev: 2, status: 'done', actor: 'agent:main' }]);

    // Refusals, each leaving nothing behind.
    const before = await counts();
    const refuse = async (items: unknown[], error: RegExp): Promise<void> => {
      const x = await recordCall(db.sql, deps, s3, { items });
      expect(x, JSON.stringify(items)).toMatchObject({ ok: false, error: expect.stringMatching(error) });
    };
    await refuse([{ type: 'claim', kind: 'fact', text: 'x', why: 'y', status: 'observed', sources: [{ event_id: bob }] }], /^item 0: .*quote/);
    await refuse([{ type: 'claim', kind: 'fact', text: 'x', why: 'y', sources: [{ event_id: bob, quote: 'not in it' }] }], /quote not found/);
    await refuse([{ type: 'claim', kind: 'identity_link', text: 'x', why: 'y', people: [await uuid()] }], /exactly two/);
    await refuse([{ type: 'claim', kind: 'episode', text: 'x', why: 'y' }], /mode and valid_from/);
    await refuse([{ type: 'claim', kind: 'note', text: 'fine', why: 'y' },
      { type: 'task', state: 'open', text: 'x', why: 'y', basis: [{ kind: 'ref', id: 'nope' }] }], /^item 1: basis ref/);
    await refuse([{ type: 'task', state: 'open', text: 'x', why: 'y', basis: [{ kind: 'claim', id: await uuid() }] }], /not found/);
    await refuse([{ type: 'keep', item: { kind: 'task', id: task?.id ?? '' }, cause, why: 'y' }], /not suspect/);
    await refuse([{ type: 'task', state: 'maybe', text: 'x', why: 'y' }], /^invalid_arguments/);
    const conf = ok(await recordCall(db.sql, deps, s3, { items: [{ type: 'claim', kind: 'fact', text: 'Alice is invited', why: 'y' }] }));
    await confirmClaims(db.sql, deps, { claimIds: [conf.items[0]?.id ?? ''], bulk: false, channel: 'cli' });
    const after = await counts();
    await refuse([{ type: 'revise', item: { kind: 'claim', id: conf.items[0]?.id ?? '' }, text: 'Alice is not invited', why: 'y' }],
      /owner confirmed/);
    expect(await counts()).toEqual(after);
    expect(after['claims']).toBe((before['claims'] ?? 0) + 1);
  });

  it('a revision keeps the old support it does not replace; the owner\'s correction marks what rests on the claim', async () => {
    const e = await event(db.sql, 'The venue moved to the riverside hall', 'sim:tg:venue');
    const s = await activation('main', await uuid());
    const r = ok(await recordCall(db.sql, deps, s, { items: [
      { type: 'claim', ref: 'venue', kind: 'fact', text: 'The event is at the riverside hall', status: 'observed', why: 'Stated outright.',
        sources: [{ event_id: e, quote: 'moved to the riverside hall' }] },
      { type: 'task', ref: 'go', state: 'open', text: 'Get to the riverside hall by eight', why: 'The owner is going.',
        basis: [{ kind: 'ref', id: 'venue' }] }] }));
    const [venue, go] = r.items;
    // An agent revision without new sources keeps the old ones (and the observed status stays honest: a new text is inferred).
    const rv = ok(await recordCall(db.sql, deps, s, { items: [{ type: 'revise', item: { kind: 'claim', id: venue?.id ?? '' },
      text: 'The event is at the riverside hall, second floor', why: 'A later message added the floor.' }] }));
    const v2 = rv.items[0]?.id ?? '';
    expect(v2).not.toBe(venue?.id);
    expect(await db.sql`SELECT on_kind, on_id, role FROM derived_from WHERE item_kind = 'claim' AND item_id = ${v2}`)
      .toEqual([{ on_kind: 'event', on_id: e, role: 'source' }]);
    expect((await db.sql<{ status: string }[]>`SELECT status FROM claims WHERE id = ${v2}`)[0]?.status).toBe('inferred');
    expect(await openSuspects(rv.items[0]?.cause ?? '')).toEqual([go?.id]);
    // The owner corrects the new version: the task (its basis named the first version) is suspect under the owner's act.
    const k = await correctClaim(db.sql, deps, { claimId: v2, text: 'The event is at the old venue after all', channel: 'cli' });
    if (!k.ok) throw new Error(k.error);
    expect(await openSuspects(k.actionId)).toEqual([go?.id]);
    expect(await db.sql`SELECT on_kind, role FROM derived_from WHERE item_kind = 'claim' AND item_id = ${k.claimId}`)
      .toEqual([{ on_kind: 'owner_act', role: 'source' }]);
  });
});
