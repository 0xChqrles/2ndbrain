// The recall inspector (issue #103, src/cockpit/web/knowledge/inspector.ts): for fixed inputs it returns exactly what
// the agents' turnRecall returns (a fresh session, a selected thread, a replayed recorded turn), it names why a hit was
// left out (the frozen pack, an earlier recall, the conversation itself, the other blocks of the turn) through
// recall.ts's explain sink, it compares the same question across two revisions of the index and against the rebuild
// candidate, an expected-but-missing item gets only what the retrieval path can tell, and an inspection writes
// nothing: the database rows, the index, the repository and the candidate are the same before and after, and no
// temporary table is left. Runs only with SBRAIN_TEST_DATABASE_URL, on the synthetic fixture.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { KnowledgeRequest } from '../src/cockpit/web/knowledge/context.js';
import { inspectRecall, routes, type InspectInput } from '../src/cockpit/web/knowledge/inspector.js';
import { esc } from '../src/cockpit/web/html.js';
import { recallExplain, turnRecall } from '../src/orch/recall.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { buildKnowledgeFixture, FIXTURE_NOW, FIXTURE_ZONE, type ReleaseFixture } from './support/knowledge-fixture.js';

const QUESTION = 'When does the Aurora release ship, June or July?';
const FOLLOW_UP = 'Who agreed on July, and is Lina still on the QA plan?';
const BASE: InspectInput = { q: '', thread: null, replay: null, agent: null, rev: null, compare: null, expect: null, zone: FIXTURE_ZONE };

/** The reasons an expected item may be given: only what the retrieval path supplies. */
const ALLOWED_REASONS = [
  'in the block of this turn', "already in the thread's frozen pack", 'already recalled on an earlier turn of this thread',
  'not in the index at this revision', 'the retrieval path gives no reason', 'no record with this id in this instance',
  'the record is erased: memory_search never returns erased records',
];

describe.skipIf(!TEST_DB_URL)('the recall inspector', () => {
  let db: FreshDb;
  let f: ReleaseFixture;
  beforeAll(async () => {
    db = await freshDb();
    f = await buildKnowledgeFixture(db.sql, { variant: 'release' });
  }, 60_000);
  afterAll(async () => {
    f?.cleanup();
    await db?.drop();
  });

  const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  const inspect = (i: Partial<InspectInput>) => inspectRecall(f.deps(), { ...BASE, ...i });
  const get = async (params: Record<string, string>) => {
    const url = new URL('http://cockpit.test/knowledge/recall');
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const req: KnowledgeRequest = { method: 'GET', path: url.pathname, url, body: null, csrf: 'csrf', deviceId: 'device',
      timeZone: FIXTURE_ZONE, notice: null };
    const r = await routes(f.deps(), req);
    if (r === null || r.kind !== 'page') throw new Error('no page');
    return r;
  };

  /** Everything an inspection could touch, by value. */
  async function snapshot(): Promise<string> {
    const s = db.sql;
    const rows = {
      messages: await s`SELECT id::text, thread_id::text, seq, author, text, run_id::text, at FROM messages ORDER BY id`,
      runs: await s`SELECT id::text, status, trigger_ref::text, context_manifest, ended_at FROM runs ORDER BY id`,
      jobs: await s`SELECT * FROM jobs ORDER BY id`,
      threads: await s`SELECT id::text, agent_id, domain, pack, pack_hash, pack_commit, pack_items, closed_at FROM threads ORDER BY id`,
      claims: await s`SELECT id::text, lineage_id::text, status, use_count, recorded::text, text FROM claims ORDER BY id`,
      files: await s`SELECT path, section, heading, md5(text) AS text, entity_id, scope, commit, changed_at FROM knowledge_files
                     ORDER BY path COLLATE "C", section`,
      index: await s`SELECT head, at FROM knowledge_index`,
      events: await s`SELECT id::text, erased_at, md5(coalesce(text, '')) AS text FROM events ORDER BY id`,
      audit: await s`SELECT count(*)::int AS n FROM audit_log`,
      temp: await s`SELECT count(*)::int AS n FROM pg_class WHERE relpersistence = 't'`,
    };
    const repo = {
      head: git(f.dir, 'rev-parse', 'HEAD'), status: git(f.dir, 'status', '--porcelain'),
      worktrees: git(f.dir, 'worktree', 'list', '--porcelain'), refs: git(f.dir, 'for-each-ref'),
      candidate: git(f.candidate.wt, 'rev-parse', 'HEAD'), candidateStatus: git(f.candidate.wt, 'status', '--porcelain'),
      statusJson: readFileSync(f.candidate.statusPath, 'utf8'),
    };
    return JSON.stringify({ rows, repo });
  }

  it("returns turnRecall's ids and block for a fresh session", async () => {
    const x = await inspect({ q: QUESTION });
    const direct = await turnRecall(db.sql, { threadId: randomUUID(), messageId: randomUUID(), agentId: 'main', domain: 'synthetic',
      text: QUESTION, pack: [], clock: { now: FIXTURE_NOW, zone: FIXTURE_ZONE } });
    expect(x.domain).toBe('synthetic');
    expect(x.pack).toEqual({ state: 'fresh', items: [] });
    expect(x.now).toEqual(FIXTURE_NOW);
    expect(x.main?.recall.ids).toEqual(direct.ids);
    expect(x.main?.recall.block).toBe(direct.block);
    expect(x.main?.recall.freshBlock).toBe(direct.freshBlock);
    expect(direct.ids.length).toBeGreaterThan(0);
    // The hits shown are the block's, in order; the page shows the block byte for byte (escaped) and labels it a simulation.
    expect(x.main?.explain.hits.map((h) => h.id)).toEqual(direct.ids.filter((id) => !/^(?:today|active|profile|pair|pair-preview|near|state):/.test(id)));
    const page = await get({ q: QUESTION });
    expect(page.status ?? 200).toBe(200);
    expect(page.body).toContain(`<pre class="k-ri-block">${esc(direct.block)}</pre>`);
    expect(page.body).toContain('simulation');
    expect(page.body).toContain('(estimate)');
    expect(page.body).not.toMatch(/\sstyle=|<script/i);
  });

  it("returns turnRecall's ids and block for a selected thread, from its frozen pack and earlier recalls", async () => {
    const x = await inspect({ q: FOLLOW_UP, thread: f.thread.id });
    const direct = await turnRecall(db.sql, { threadId: f.thread.id, messageId: randomUUID(), agentId: 'main', domain: 'synthetic',
      text: FOLLOW_UP, pack: f.thread.packItems, clock: { now: FIXTURE_NOW, zone: FIXTURE_ZONE } });
    expect(x.pack).toEqual({ state: 'frozen', items: f.thread.packItems });
    expect([...x.earlier].sort()).toEqual([...f.thread.recalledIds].sort());
    expect(x.main?.recall.ids).toEqual(direct.ids);
    expect(x.main?.recall.block).toBe(direct.block);
    // The recorded turn is listed with what its run stored.
    expect(x.recorded.map((r) => [r.runId, r.messageId, r.recalled])).toEqual([[f.thread.runId, f.thread.messageIds[0], f.thread.recalledIds]]);
    const page = await get({ q: FOLLOW_UP, thread: f.thread.id });
    expect(page.body).toContain(`<pre class="k-ri-block">${esc(direct.block)}</pre>`);
    expect(page.body).toContain('Recorded turns');
  });

  it('replays a recorded turn and finds exactly the ids its run recorded', async () => {
    const x = await inspect({ thread: f.thread.id, replay: f.thread.messageIds[0]! });
    expect(x.text).toBe(QUESTION);
    expect(x.now).toEqual(new Date('2026-12-10T08:00:00Z'));
    expect(x.earlier).toEqual([]); // the replayed run itself is left out, as a re-run after a crash
    expect(x.main?.recall.ids).toEqual(f.thread.recalledIds);
    expect(x.replayed?.runId).toBe(f.thread.runId);
    const page = await get({ thread: f.thread.id, replay: f.thread.messageIds[0]! });
    expect(page.body).toContain('The simulation returns exactly the ids the run recorded.');
  });

  it('names why each left-out hit was skipped: the frozen pack, an earlier recall, the conversation itself', async () => {
    const x = await inspect({ q: QUESTION, thread: f.thread.id });
    const skipped = x.main?.explain.skipped ?? [];
    const reasons = new Map(skipped.map((s) => [s.hit.id, s.reason]));
    // Recalled on the recorded turn: not again.
    const earlierHits = skipped.filter((s) => s.reason === 'recalled-earlier').map((s) => s.hit.id);
    expect(earlierHits.length).toBeGreaterThan(0);
    for (const id of earlierHits) expect(f.thread.recalledIds).toContain(id);
    // The thread's own turns.
    expect(reasons.get(f.thread.messageIds[0]!)).toBe('own-thread');
    for (const s of skipped.filter((k) => k.reason === 'own-thread')) {
      expect(s.hit.type).toBe('message');
      expect(s.hit.thread_key).toBe(f.thread.id);
    }
    // The frozen pack: the matched item is one of the thread's pack items.
    const inPack = skipped.filter((s) => s.reason === 'pack');
    expect(inPack.length).toBeGreaterThan(0);
    for (const s of inPack) expect(f.thread.packItems).toContain(s.item);
    // An event of today's block is named as such, not as a pack item.
    expect(reasons.get(f.events.today)).toBe('today');
    // None of the skipped is shown, and the explain sink did not change the result.
    for (const s of skipped) expect(x.main?.recall.ids).not.toContain(s.hit.id);
    const plain = await turnRecall(db.sql, { threadId: f.thread.id, messageId: randomUUID(), agentId: 'main', domain: 'synthetic',
      text: QUESTION, pack: f.thread.packItems, clock: { now: FIXTURE_NOW, zone: FIXTURE_ZONE } });
    expect(x.main?.recall).toEqual(plain);
    const page = await get({ q: QUESTION, thread: f.thread.id });
    expect(page.body).toContain(esc("already in the thread's frozen pack"));
    expect(page.body).toContain('already recalled on an earlier turn of this thread');
    expect(page.body).toContain('a turn of this same conversation');
  });

  it('an explain sink never changes what turnRecall returns', async () => {
    for (const thread of [randomUUID(), f.thread.id]) {
      const input = { threadId: thread, messageId: randomUUID(), agentId: 'main', domain: 'synthetic', text: FOLLOW_UP,
        pack: thread === f.thread.id ? f.thread.packItems : [], clock: { now: FIXTURE_NOW, zone: FIXTURE_ZONE } };
      const explain = recallExplain();
      expect(await turnRecall(db.sql, { ...input, explain })).toEqual(await turnRecall(db.sql, input));
      // Without a clock (a Lead's path, recallFor alone) too.
      const { clock: _c, ...noClock } = input;
      expect(await turnRecall(db.sql, { ...noClock, explain: recallExplain() })).toEqual(await turnRecall(db.sql, noClock));
    }
  });

  it('compares the same question across two revisions and shows the difference', async () => {
    const q = 'July release agreed';
    const x = await inspect({ q, rev: f.commits.first, compare: f.commits.second });
    expect(x.main?.index).toMatchObject({ commit: f.commits.first, candidate: false });
    expect(x.other?.index).toMatchObject({ commit: f.commits.second, candidate: false });
    // The note recording July exists only from the second commit.
    const a = x.main?.recall.ids ?? [];
    const b = x.other?.recall.ids ?? [];
    expect(a.some((id) => id.startsWith(f.notePath + '#'))).toBe(false);
    expect(b.some((id) => id.startsWith(f.notePath + '#'))).toBe(true);
    // Each side equals turnRecall against that revision's index (the rebuild comparison's own temporary table).
    const live = await inspect({ q, rev: f.commits.second });
    expect(live.main?.recall.ids).toEqual(b);
    const page = await get({ q, rev: f.commits.first, compare: f.commits.second });
    expect(page.body).toContain(`Compared with revision ${f.commits.second.slice(0, 10)}`);
    expect(page.body).toContain(esc(`Only in revision ${f.commits.second.slice(0, 10)}`));
    expect(page.body).toContain(esc(f.notePath));
    // Without a revision the live index is read: the same as a direct call.
    const now = await inspect({ q, compare: 'live' });
    expect(now.main?.recall.ids).toEqual(now.other?.recall.ids);
  });

  it('reads the unpublished rebuild candidate', async () => {
    const q = 'Alex Martin vendor contact';
    const x = await inspect({ q, compare: 'candidate' });
    expect(x.other?.index).toMatchObject({ commit: f.candidate.head, candidate: true });
    expect(x.other?.index.label).toContain('rebuild candidate (not published)');
    const live = x.main?.recall.ids ?? [];
    const cand = x.other?.recall.ids ?? [];
    expect(live.some((id) => id.startsWith('topics/vendor.md#'))).toBe(false);
    expect(cand.some((id) => id.startsWith('topics/vendor.md#'))).toBe(true);
    // The candidate retitled the profile "Alex Martin": the name in the question now names it.
    expect(cand.some((id) => id.startsWith(`profile:${f.profiles.renamed}:`))).toBe(true);
    expect(live.some((id) => id.startsWith(`profile:${f.profiles.renamed}:`))).toBe(false);
    const page = await get({ q, rev: 'candidate' });
    expect(page.body).toContain('rebuild candidate (not published)');
  });

  it('says only what the retrieval path tells about an expected item that is missing', async () => {
    const q = 'July release agreed';
    const reasonOf = async (i: Partial<InspectInput>) => {
      const r = (await inspect({ q, ...i })).main?.expect;
      expect(r).toBeTruthy();
      expect(ALLOWED_REASONS.some((a) => r!.reason === a) || r!.reason.startsWith('skipped: ')).toBe(true);
      return r!;
    };
    expect(await reasonOf({ rev: f.commits.first, expect: f.notePath })).toMatchObject({ state: 'absent', reason: 'not in the index at this revision' });
    expect(await reasonOf({ expect: f.notePath })).toMatchObject({ state: 'recalled' });
    expect(await reasonOf({ expect: f.events.erased })).toMatchObject({ state: 'absent',
      reason: 'the record is erased: memory_search never returns erased records' });
    expect(await reasonOf({ expect: f.events.forgotten })).toMatchObject({ reason: 'no record with this id in this instance' });
    expect(await reasonOf({ expect: f.unavailableId })).toMatchObject({ reason: 'no record with this id in this instance' });
    // In the index but not retrieved for this question: no reason is invented.
    expect(await reasonOf({ expect: f.events.namesake })).toMatchObject({ state: 'absent', reason: 'the retrieval path gives no reason' });
    expect(await reasonOf({ expect: 'people/noa-keller.md#9' })).toMatchObject({ reason: 'not in the index at this revision' });
    // Skipped hits carry the explain sink's reason; the conversation's own items are "already present".
    expect(await reasonOf({ q: QUESTION, thread: f.thread.id, expect: f.thread.messageIds[0]! }))
      .toMatchObject({ state: 'skipped', reason: 'skipped: a turn of this same conversation' });
    expect(await reasonOf({ q: QUESTION, thread: f.thread.id, expect: f.notePath }))
      .toMatchObject({ state: 'present', reason: 'already recalled on an earlier turn of this thread' });
    expect(await reasonOf({ q: QUESTION, thread: f.thread.id, expect: 'SOUL.md' }))
      .toMatchObject({ state: 'present', reason: "already in the thread's frozen pack" });
    const page = await get({ q, rev: f.commits.first, expect: f.notePath });
    expect(page.body).toContain('Flag as missing');
    expect(page.body).toContain(esc(`/knowledge/feedback/new?kind=missing&q=July+release+agreed&target=${encodeURIComponent(f.notePath)}&rev=${f.commits.first}`));
  });

  it('explains bad input without running anything', async () => {
    expect((await get({ q: QUESTION, rev: 'no-such-rev' })).status).toBe(400);
    expect((await get({ q: QUESTION, thread: randomUUID() })).status).toBe(400);
    const empty = await get({});
    expect(empty.body).toContain('Ask a question to inspect');
  });

  it('writes nothing: rows, use counts, index, repository and candidate are unchanged, no temporary table is left', async () => {
    const before = await snapshot();
    await inspect({ q: QUESTION });
    await inspect({ q: FOLLOW_UP, thread: f.thread.id, expect: f.notePath });
    await inspect({ thread: f.thread.id, replay: f.thread.messageIds[0]! });
    await inspect({ q: 'July release agreed', rev: f.commits.first, compare: f.commits.second, expect: f.notePath });
    await inspect({ q: 'Alex Martin vendor contact', rev: 'candidate', compare: 'live' });
    await inspect({ q: QUESTION, at: '2026-11-01', expect: f.notePath });
    await get({ q: QUESTION, thread: f.thread.id, rev: f.commits.second, compare: 'candidate', expect: f.events.erased });
    await get({ q: QUESTION, rev: 'no-such-rev' });
    expect(await snapshot()).toBe(before);
    // The comparison's temporary table never outlives the inspection.
    const [t] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_class WHERE relname = 'knowledge_files' AND relpersistence = 't'`;
    expect(t?.n).toBe(0);
  });

  it('shows the situation behind a turn, and at an earlier moment without what came later', async () => {
    const now = await inspect({ q: QUESTION });
    const records = now.main!.explain.turn!.situation.exchanges.flatMap((x) => x.records);
    expect(records.length).toBeGreaterThan(1);
    const days = records.map((r) => r.at.getTime()).sort((a, b) => a - b);
    const cut = new Date((days[0]! + days.at(-1)!) / 2);
    const late = records.find((r) => r.at > cut && r.type === 'event')!;
    const then = await inspect({ q: QUESTION, at: cut.toISOString(), expect: late.id });
    expect(then.main!.dated!.at).toEqual(cut);
    const dated = then.main!.dated!.exchanges.flatMap((x) => x.records);
    expect(dated.length).toBeGreaterThan(0);
    expect(dated.every((r) => r.at <= cut)).toBe(true);
    // The turn itself is the same: only the dated view goes back.
    expect(then.main!.recall.ids).toEqual(now.main!.recall.ids);
    const page = await get({ q: QUESTION, at: cut.toISOString() });
    for (const part of ['The situation at the moment asked', 'The situation behind this turn', 'Source coverage']) expect(page.body).toContain(part);
    await expect(inspect({ q: QUESTION, at: 'last week' })).rejects.toThrow('not a day');
  });
});
