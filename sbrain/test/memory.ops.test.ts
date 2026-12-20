// Memory operations (M4, issue #34; MEMORY.md §8.8; ARCHITECTURE.md §13.2 "Export round-trip"; D-210, D-211):
//   • export → import into a fresh database → export again is byte-identical, and the claim graph is the same;
//   • import refuses a non-empty database, and its write path exists only inside the import transaction;
//   • a correction is an owner-origin, confirmed claim superseding the old one; the lineage's correction count goes up;
//     L0 purity holds for a corrected directive.
// Runs only with SBRAIN_TEST_DATABASE_URL.

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { m0Registry } from '../src/gate/actions.js';
import { confirmClaims, correctClaim, l0Directives, proposeClaim, rejectClaims } from '../src/gate/claims.js';
import { openSession, propose, runOutbox, type GateDeps } from '../src/gate/gateway.js';
import { exportMemory, importMemory, parseExport } from '../src/gate/portability.js';
import { runMemory } from '../src/cli/memory.js';
import { BUNDLE_FILE, MEMORY_FILE, runExport, runImport } from '../src/cli/memory-ops.js';
import { ensureKnowledgeRepo } from '../src/harness/knowledge.js';
import { commitPaths } from '../src/orch/knowledge.js';
import type { Sql } from '../src/core/db.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { drafting } from './support/drafts.js';

const deps: GateDeps = {
  registry: m0Registry(),
  timeZone: 'Europe/Paris',
};

async function seedBase(sql: Sql): Promise<{ alex: string; project: string }> {
  await sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES
    ('cos', 'cos', 'step', '{"v":1}', ${'0'.repeat(64)}), ('pl:runtime', 'project_lead', 'agent', '{"v":1}', ${'1'.repeat(64)})`;
  const [p] = await sql<{ id: string }[]>`INSERT INTO entities (kind, name) VALUES ('project', 'runtime') RETURNING id`;
  const [a] = await sql<{ id: string }[]>`INSERT INTO entities (kind, name, attrs) VALUES ('person', 'Alex', '{"role":"eng"}') RETURNING id`;
  await sql`INSERT INTO entity_aliases (entity_id, alias_kind, value) VALUES (${a?.id ?? null}, 'sim_user', 'alex'),
    (${p?.id ?? null}, 'project', 'runtime')`;
  return { alex: a?.id ?? '', project: p?.id ?? '' };
}

async function event(sql: Sql, text: string, origin: 'owner' | 'external' = 'external', author: string | null = null): Promise<string> {
  const [e] = await sql<{ id: string }[]>`
    INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, author_id, text,
                        content_hash, origin)
    VALUES ('sim', 'synthetic', ${origin === 'external' ? 'in' : 'out'}, ${`k:${randomBytes(6).toString('hex')}`}, 1, now(),
            'sim:runtime:1', ${author}, ${text}, '\\x0102', ${origin})
    RETURNING id`;
  if (!e) throw new Error('event insert failed');
  return e.id;
}

async function insert(sql: Sql, actor: string, p: Record<string, unknown>): Promise<string> {
  const [r] = await sql<{ id: string }[]>`SELECT claim_insert(${actor}, ${sql.json(p as never)}) AS id`;
  if (!r) throw new Error('no id');
  return r.id;
}

async function ownerTurn(sql: Sql, text: string): Promise<string> {
  const [t] = await sql<{ id: string }[]>`INSERT INTO threads (agent_id, surface, domain) VALUES ('pl:runtime', 'chat', 'synthetic') RETURNING id`;
  const [m] = await sql<{ id: string }[]>`
    INSERT INTO messages (thread_id, seq, author, text) VALUES (${t?.id ?? null}, 1, 'owner', ${text}) RETURNING id`;
  return m?.id ?? '';
}

/** The claim graph, as one comparable value: every version, its evidence and transitions, L0 and the correction counts. */
async function claimGraph(sql: Sql): Promise<unknown> {
  return sql.begin(async (tx) => {
    await tx`SET LOCAL TimeZone = 'UTC'`;
    const [g] = await tx<{ g: unknown }[]>`
      SELECT jsonb_build_object(
        'claims', (SELECT jsonb_agg(jsonb_build_object('id', id, 'lineage', lineage_id, 'kind', kind, 'status', status,
                     'origin', origin, 'clean', clean_chain, 'supersedes', supersedes, 'text', text, 'valid', valid::text,
                     'recorded', recorded::text, 'attrs', attrs, 'by', confirmed_by_action, 'session', created_session,
                     'author', author, 'subject', subject_id, 'project', project_id, 'created_at', created_at) ORDER BY id) FROM claims),
        'evidence', (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.claim_id, to_jsonb(e)::text) FROM claim_evidence e),
        'transitions', (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM claim_transitions t),
        'l0', (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM l0_directives l),
        'corrections', (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.lineage_id) FROM claim_lineage_corrections c),
        'commitments', (SELECT jsonb_agg(to_jsonb(k) ORDER BY k.id) FROM commitments k),
        'session_agents', (SELECT jsonb_agg(jsonb_build_object('id', s.id, 'agent', s.agent_id, 'origin_channel', s.origin_channel) ORDER BY s.id)
                           FROM sessions s WHERE s.id IN (SELECT created_session FROM claims))) AS g`;
    return g?.g;
  });
}

describe.skipIf(!TEST_DB_URL)('memory operations (live database)', () => {
  let db: FreshDb;
  let base: { alex: string; project: string };

  beforeAll(async () => {
    db = await freshDb();
    base = await seedBase(db.sql);
  });
  afterAll(async () => {
    await db.drop();
  });

  describe('correction (D-211)', () => {
    it('supersedes with a confirmed owner claim, counts corrections, and keeps L0 pure', async () => {
      const m = await ownerTurn(db.sql, 'Always squash-merge into main.');
      const id = await insert(db.sql, 'orch:capture', { author: 'pl:runtime', kind: 'directive', status: 'proposed',
        text: 'Always squash-merge into main', domain: 'synthetic', evidence: [{ message_id: m, quote: 'Always squash-merge into main' }] });
      await confirmClaims(db.sql, deps, { claimIds: [id], bulk: false, channel: 'cli' });
      expect((await l0Directives(db.sql, { domain: 'synthetic' })).map((d) => d.text)).toEqual(['Always squash-merge into main']);

      const r = await correctClaim(db.sql, deps, { claimId: id, text: 'Always rebase-merge into main', channel: 'cli' });
      if (!r.ok) throw new Error(r.error);
      expect(r.corrections).toBe(1);
      const [n] = await db.sql<{ status: string; origin: string; clean_chain: boolean; supersedes: string; lineage_id: string;
        confirmed_by_action: string; attrs: { corrects?: string } }[]>`
        SELECT status, origin, clean_chain, supersedes, lineage_id, confirmed_by_action, attrs FROM claims WHERE id = ${r.claimId}`;
      expect(n).toMatchObject({ status: 'confirmed', origin: 'owner', clean_chain: true, supersedes: id, confirmed_by_action: r.actionId });
      expect(n?.attrs.corrects).toBe(id);
      const [o] = await db.sql<{ status: string; current: boolean; lineage_id: string }[]>`
        SELECT status, upper_inf(recorded) AS current, lineage_id FROM claims WHERE id = ${id}`;
      expect(o).toMatchObject({ status: 'superseded', current: false, lineage_id: n?.lineage_id });
      // L0 shows the corrected text only, at once (a CLI action).
      expect((await l0Directives(db.sql, { domain: 'synthetic' })).map((d) => d.text)).toEqual(['Always rebase-merge into main']);
      // The audit row names the owner action.
      const [a] = await db.sql<{ actor: string }[]>`SELECT actor FROM audit_log WHERE event = 'memory.correct' AND ref = ${r.actionId}`;
      expect(a?.actor).toBe('owner:cli');

      // Through the CLI: the count goes up again; show reports it.
      const lines: string[] = [];
      expect(await runMemory(['correct', r.claimId, 'Always', 'merge', 'with', 'a', 'merge', 'commit'], db.sql, deps, (l) => void lines.push(l))).toBe(0);
      expect(lines.at(-1)).toMatch(/2 corrections on this lineage/);
      const newest = lines.at(-1)?.match(/→ (\S+)/)?.[1] ?? '';
      expect(await runMemory(['show', newest], db.sql, deps, (l) => void lines.push(l))).toBe(0);
      expect(JSON.parse(lines.at(-1) ?? '{}')).toMatchObject({ corrections: 2, text: 'Always merge with a merge commit', status: 'confirmed' });
      expect((await l0Directives(db.sql, { domain: 'synthetic' })).map((d) => d.text)).toEqual(['Always merge with a merge commit']);
    });

    it('an agent claim corrected by the owner is the owner\'s text: clean, but only a directive reaches L0', async () => {
      const s = await openSession(db.sql, deps, { agentId: 'pl:runtime', domain: 'synthetic', originChannel: 'cli' });
      const p = await proposeClaim(db.sql, deps, { sessionId: s.id, draft: { kind: 'fact', text: 'The scheduler is preemptive' } });
      if (!p.ok) throw new Error(p.error);
      const r = await correctClaim(db.sql, deps, { claimId: p.claimId, text: 'The scheduler is cooperative', channel: 'cli' });
      if (!r.ok) throw new Error(r.error);
      const [n] = await db.sql<{ origin: string; clean_chain: boolean; kind: string; ev: number }[]>`
        SELECT origin, clean_chain, kind, (SELECT count(*)::int FROM claim_evidence WHERE claim_id = c.id) AS ev FROM claims c WHERE id = ${r.claimId}`;
      expect(n).toMatchObject({ origin: 'owner', clean_chain: true, kind: 'fact', ev: 0 });
      expect((await l0Directives(db.sql, { domain: 'synthetic' })).map((d) => d.text)).not.toContain('The scheduler is cooperative');
      // The Lead's claim is scoped to its project (D-261), and the corrected version keeps that scope.
      const scopes = await db.sql<{ scope: string | null }[]>`SELECT scope FROM claims WHERE id IN (${p.claimId}, ${r.claimId})`;
      expect(scopes).toEqual([{ scope: 'project:runtime' }, { scope: 'project:runtime' }]);
    });

    it('refuses other actors, non-current claims, empty and unchanged text', async () => {
      const m = await ownerTurn(db.sql, 'We ship on Tuesdays.');
      const id = await insert(db.sql, 'orch:capture', { author: 'pl:runtime', kind: 'decision', status: 'proposed', text: 'We ship on Tuesdays',
        domain: 'synthetic', evidence: [{ message_id: m, quote: 'We ship on Tuesdays' }] });
      for (const actor of ['gate:agent', 'orch:capture', 'orch:dispatch', 'gate:bound', 'owner']) {
        await expect(db.sql`SELECT claim_correct(${actor}, ${id}, 'x', uuidv7(), 'r')`).rejects.toMatchObject({ code: '42501' });
      }
      await expect(db.sql`SELECT claim_correct('gate:owner', ${id}, 'x', NULL, 'r')`).rejects.toMatchObject({ code: '42501' });
      expect(await correctClaim(db.sql, deps, { claimId: id, text: 'We ship on Tuesdays', channel: 'cli' })).toMatchObject({ ok: false });
      expect(await correctClaim(db.sql, deps, { claimId: id, text: '   ', channel: 'cli' })).toMatchObject({ ok: false });
      const r = await correctClaim(db.sql, deps, { claimId: id, text: 'We ship on Wednesdays', channel: 'cli' });
      expect(r.ok).toBe(true);
      expect(await correctClaim(db.sql, deps, { claimId: id, text: 'We ship on Thursdays', channel: 'cli' }))
        .toMatchObject({ ok: false, error: expect.stringMatching(/not current/) });
    });

    it('a commitment row follows the correction of its claim', async () => {
      const own = await event(db.sql, "I'll send Sam the latency numbers tomorrow", 'owner');
      const id = await insert(db.sql, 'orch:dispatch', { author: 'owner', kind: 'commitment', status: 'observed', text: 'send Sam the latency numbers',
        domain: 'synthetic', evidence: [{ event_id: own, quote: 'send Sam the latency numbers' }] });
      await db.sql`INSERT INTO commitments (side, text, dated, domain, source_event, claim_id) VALUES ('me', 'send Sam the latency numbers', false, 'synthetic', ${own}, ${id})`;
      const r = await correctClaim(db.sql, deps, { claimId: id, text: 'send Sam the p99 latency numbers', channel: 'cli' });
      if (!r.ok) throw new Error(r.error);
      const [k] = await db.sql<{ claim_id: string; text: string }[]>`SELECT claim_id, text FROM commitments WHERE source_event = ${own}`;
      expect(k).toEqual({ claim_id: r.claimId, text: 'send Sam the p99 latency numbers' });
    });
  });

  describe('export round-trip (ARCHITECTURE §13.2, D-210)', () => {
    it('export → import into a fresh database → export is byte-identical, with the same claim graph', async () => {
      const sql = db.sql;
      // observed (orch:dispatch), with its S-own commitment row
      const own = await event(sql, "I'll write the RFC for the cache by Friday", 'owner');
      const obs = await insert(sql, 'orch:dispatch', { author: 'owner', kind: 'commitment', status: 'observed', text: 'write the RFC for the cache',
        domain: 'synthetic', project_id: base.project, attrs: { side: 'me', due_at: '2026-12-04T17:00:00Z' },
        evidence: [{ event_id: own, quote: 'write the RFC for the cache' }] });
      await sql`INSERT INTO commitments (side, text, due_at, dated, domain, source_event, claim_id, project_id, followup_at)
                VALUES ('me', 'write the RFC for the cache', '2026-12-04T17:00:00.123456Z', true, 'synthetic', ${own}, ${obs}, ${base.project}, NULL)`;
      // proposed from external evidence (untrusted), then confirmed → owner_confirmed, clean_chain=false, the old one superseded
      const lead = await openSession(sql, deps, { agentId: 'pl:runtime', domain: 'synthetic', originChannel: 'cli' });
      const ext = await event(sql, 'Alex: the cache layer adds 40ms at p99', 'external', base.alex);
      const prop = await proposeClaim(sql, deps, { sessionId: lead.id, draft: { kind: 'fact', text: 'The cache layer adds 40ms at p99',
        confidence: 0.7, evidence: [{ event_id: ext, quote: 'the cache layer adds 40ms at p99' }, { doc_path: 'docs/cache.md' }] } });
      if (!prop.ok) throw new Error(prop.error);
      const conf = await confirmClaims(sql, deps, { claimIds: [prop.claimId], bulk: false, channel: 'telegram' });
      const ownerConfirmed = conf.confirmed[prop.claimId] ?? '';
      expect(ownerConfirmed).not.toBe(prop.claimId);
      // an agent's own supersession, and a still-proposed claim
      const trusted = await openSession(sql, deps, { agentId: 'pl:runtime', domain: 'synthetic', originChannel: 'cli' });
      const a1 = await proposeClaim(sql, deps, { sessionId: trusted.id, draft: { kind: 'risk', text: 'no load test yet', status: 'inferred' } });
      if (!a1.ok) throw new Error(a1.error);
      const a2 = await proposeClaim(sql, deps, { sessionId: trusted.id, draft: { kind: 'risk', text: 'no load test before the demo', supersedes: a1.claimId } });
      if (!a2.ok) throw new Error(a2.error);
      // captures from an owner turn: one confirmed, one rejected, one corrected, one retracted
      const m = await ownerTurn(sql, 'Decided: Redis stays out of v1. Prefer small PRs. Use tabs. Weekly demo on Fridays.');
      const dec = await insert(sql, 'orch:capture', { author: 'pl:runtime', kind: 'decision', status: 'proposed', text: 'Redis stays out of v1',
        domain: 'synthetic', project_id: base.project, evidence: [{ message_id: m, quote: 'Redis stays out of v1' }] });
      const pref = await insert(sql, 'orch:capture', { author: 'pl:runtime', kind: 'preference', status: 'proposed', text: 'Prefer small PRs',
        domain: 'synthetic', evidence: [{ message_id: m, quote: 'Prefer small PRs' }] });
      const tabs = await insert(sql, 'orch:capture', { author: 'pl:runtime', kind: 'preference', status: 'proposed', text: 'Use tabs',
        domain: 'synthetic', subject_id: base.alex, predicate: 'style', object: { indent: 'tabs' }, evidence: [{ message_id: m, quote: 'Use tabs' }] });
      const demo = await insert(sql, 'orch:capture', { author: 'pl:runtime', kind: 'decision', status: 'proposed', text: 'Weekly demo on Fridays',
        domain: 'synthetic', evidence: [{ message_id: m, quote: 'Weekly demo on Fridays' }] });
      await confirmClaims(sql, deps, { claimIds: [dec, demo], bulk: true, channel: 'cli' });
      expect(await rejectClaims(sql, deps, { claimIds: [pref], channel: 'cli' })).toBe(1);
      const corr = await correctClaim(sql, deps, { claimId: tabs, text: 'Use spaces, two of them', channel: 'cli' });
      if (!corr.ok) throw new Error(corr.error);
      await sql`SELECT claim_transition('gate:owner', ${demo}, 'retracted', uuidv7(), 'memory.retract via cli')`;
      // a bound commitment: the send runs at once (D-318), then the owner confirms its claim (an external ask →
      // owner_confirmed, unclean)
      const ask = await event(sql, 'Could we support the new scheduling strategy by Friday?', 'external', base.alex);
      const cos = await openSession(sql, deps, { agentId: 'cos', domain: 'synthetic', originChannel: 'event' });
      await sql`INSERT INTO runs (session_id, agent_id, runtime, trigger_kind, trigger_ref, tree_id, prompt_bundle_sha, context_manifest, status)
                VALUES (${cos.id}, 'cos', 'agent', 'inbound', ${ask}, ${cos.treeId}, ${'0'.repeat(64)}, '{}', 'running')`;
      const pr = await propose(sql, deps, { sessionId: cos.id, what: 'Alex asks', why: 'Direct ask', recommend: 'Reply',
        actions: await drafting(sql, cos.id, [
          { type: 'chat.send', params: { channel: 'runtime', thread_key: 'sim:runtime:1', text: 'Yes, by Friday.' } },
          { type: 'commitment.record', params: { side: 'me', text: 'support scheduling strategy X', due_at: '2026-12-04T17:00:00Z', thread_key: 'sim:runtime:1' } },
        ]) });
      if (!pr.ok) throw new Error(pr.reason);
      await runOutbox(sql, deps);
      const [bound] = await sql<{ claim_id: string }[]>`SELECT claim_id FROM proposal_claims WHERE proposal_id = ${pr.proposalId}`;
      await confirmClaims(sql, deps, { claimIds: [bound?.claim_id ?? ''], bulk: false, channel: 'telegram' });
      const counts = await sql<{ status: string; origin: string; clean_chain: boolean; n: number }[]>`
        SELECT status, origin, clean_chain, count(*)::int AS n FROM claims GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`;
      const has = (status: string, origin: string, clean: boolean) => counts.some((r) => r.status === status && r.origin === origin && r.clean_chain === clean);
      for (const [s, o, cl] of [['observed', 'owner', true], ['proposed', 'agent', true], ['confirmed', 'owner', true],
        ['confirmed', 'owner_confirmed', false], ['superseded', 'untrusted', false], ['rejected', 'owner', true],
        ['retracted', 'owner', true], ['superseded', 'owner', true]] as const) {
        expect(has(s, o, cl), `${s}/${o}/${cl ? 'clean' : 'unclean'}`).toBe(true);
      }

      // A resumable engine session is a cache of this host (D-277): never exported, so the round trip is unchanged.
      // Nor is the lane its transcript lives on (D-287).
      // Nor is a thread's frozen pack (D-338): rebuilt at the imported thread's next turn.
      await sql`UPDATE threads SET engine_session_id = gen_random_uuid(), engine_lane = 'claude-b', pack = 'a frozen pack',
                pack_hash = ${'a'.repeat(64)}, pack_commit = ${'b'.repeat(40)}, pack_items = '{SOUL.md}'`;
      // Export, import into a fresh database, export again.
      const first = await exportMemory(sql);
      const text = `${first.lines.join('\n')}\n`;
      expect(first.counts.claim).toBeGreaterThanOrEqual(14);
      expect(first.counts).toMatchObject({ agent: 2, thread: 3, source: 1, message: 3, entity_alias: 2 });
      expect(text).not.toContain('engine_session_id');
      expect(text).not.toContain('engine_lane');
      expect(text).not.toContain('pack_hash');
      expect(text).not.toContain('a frozen pack');
      expect(first.counts.session).toBeGreaterThanOrEqual(3);
      expect(first.counts.commitment).toBeGreaterThanOrEqual(2);
      const header = JSON.parse(first.lines[0] ?? '{}') as Record<string, unknown>;
      expect(header).toMatchObject({ type: 'header', format: 'sbrain.memory.jsonl', version: 2, domain: null, knowledge: null });
      expect(parseExport(text).rows.get('claim')?.length).toBe(first.counts.claim);

      const fresh = await freshDb();
      try {
        const imp = await importMemory(fresh.sql, text);
        expect(imp.counts.claim).toBe(first.counts.claim);
        expect(imp.counts.source).toBe(0); // `sim` is seeded by the migration; the existing row wins
        const second = await exportMemory(fresh.sql);
        expect(`${second.lines.join('\n')}\n`).toBe(text);
        expect(await claimGraph(fresh.sql)).toEqual(await claimGraph(sql));

        // The imported database behaves: the write guard still refuses direct writes, the flags are off, imported
        // sessions can never authenticate, and a second import is refused.
        await expect(fresh.sql`UPDATE claims SET status = 'confirmed' WHERE id = ${a2.claimId}`).rejects.toMatchObject({ code: '42501' });
        const [f] = await fresh.sql<{ c: string | null; i: string | null }[]>`
          SELECT current_setting('sbrain.claims_fn', true) AS c, current_setting('sbrain.import', true) AS i`;
        expect(f?.c ?? '').not.toBe('on');
        expect(f?.i ?? '').toBe('');
        const [st] = await fresh.sql<{ n: number }[]>`
          SELECT count(*)::int AS n FROM sessions WHERE revoked_at IS NULL OR closed_at IS NULL OR budget_tokens <> 0`;
        expect(st?.n).toBe(0);
        const [ag] = await fresh.sql<{ s: string[] }[]>`SELECT array_agg(DISTINCT status) AS s FROM agents`;
        expect(ag?.s).toEqual(['retired']);
        await expect(importMemory(fresh.sql, text)).rejects.toMatchObject({ code: '55000' });
        // The agents came back retired: nothing runs as them until a deploy defines them.
        await expect(openSession(fresh.sql, deps, { agentId: 'cos', domain: 'synthetic', originChannel: 'event' })).rejects.toThrow(/not active/);
        // The writers work on the imported memory, and the transition sequence continues after the imported ids.
        const m2 = await ownerTurn(fresh.sql, 'Keep the changelog short.');
        const late = await insert(fresh.sql, 'orch:capture', { author: 'pl:runtime', kind: 'preference', status: 'proposed',
          text: 'Keep the changelog short', domain: 'synthetic', evidence: [{ message_id: m2, quote: 'Keep the changelog short' }] });
        const [seq] = await fresh.sql<{ ok: boolean }[]>`
          SELECT (SELECT id FROM claim_transitions WHERE claim_id = ${late}) > (SELECT max(id) FROM claim_transitions WHERE claim_id <> ${late}) AS ok`;
        expect(seq?.ok).toBe(true);
      } finally {
        await fresh.drop();
      }

      // A version 1 export (D-210: no `knowledge` in its header) still imports. An export written before 0014 carries `integrity` on its session and event lines (and nothing else that is
      // gone), before 0017 the agent sessions' runtime `harness`, and before 0030 the scopes `pro` and `perso`: it
      // still imports, and re-exports as today's format (D-256, D-277, D-326).
      expect(text).toContain('"scope":"main"');
      const legacy = text.split('\n').map((l, i) => {
        if (l === '') return l;
        l = l.replaceAll('"scope":"main"', i % 2 === 0 ? '"scope":"pro"' : '"scope":"perso"');
        const row = JSON.parse(l) as Record<string, unknown>;
        if (row['type'] === 'header') {
          const { knowledge: _k, ...v1 } = row;
          return JSON.stringify({ ...v1, version: 1 });
        }
        if (row['type'] === 'agent' && row['runtime'] === 'agent') return JSON.stringify({ ...row, runtime: 'harness' });
        return row['type'] === 'session' || row['type'] === 'event' ? JSON.stringify({ ...row, integrity: 'untrusted' }) : l;
      }).join('\n');
      expect(legacy).toContain('"integrity":"untrusted"');
      expect(legacy).toContain('"runtime":"harness"');
      expect(legacy).toContain('"scope":"pro"');
      expect(legacy).toContain('"version":1');
      expect(legacy).not.toContain('"scope":"main"');
      const older = await freshDb();
      try {
        expect((await importMemory(older.sql, legacy)).counts.claim).toBe(first.counts.claim);
        expect(`${(await exportMemory(older.sql)).lines.join('\n')}\n`).toBe(text);
      } finally {
        await older.drop();
      }
    }, 30_000); // two fresh databases and two full exports: ~3 s alone, past the 5 s default under the full suite's load

    it('a cited message whose file the owner skipped by kind (skipped_kind, D-443) round-trips; raw rows and files stay behind', async () => {
      const sql = db.sql;
      const [raw] = await sql<{ id: string }[]>`
        INSERT INTO raw_inbound (source_id, account, external_id, payload) VALUES ('sim', 'sim', 'skip-kind-1', '{}') RETURNING id`;
      await sql`
        INSERT INTO attachments (raw_id, source_id, ordinal, file_key, name, mime, size, sha256, status, original_link)
        VALUES (${raw?.id ?? null}, 'sim', 0, 'sim:clip-1', 'holiday-clip.mp4', 'video/mp4', 123456789, NULL, 'skipped_kind',
                'https://example.invalid/clip-1')`;
      const [e] = await sql<{ id: string }[]>`
        INSERT INTO events (raw_id, source_id, domain, direction, object_key, object_version, occurred_at, thread_key, text,
                            content_hash, origin)
        VALUES (${raw?.id ?? null}, 'sim', 'synthetic', 'in', 'k:skip-kind-1', 1, now(), 'sim:runtime:1', 'Ada: the clip from the trip',
                '\\x0102', 'external')
        RETURNING id`;
      await insert(sql, 'orch:capture', { author: 'pl:runtime', kind: 'fact', status: 'proposed', text: 'Ada sent a clip from the trip',
        domain: 'synthetic', evidence: [{ event_id: e?.id ?? '', quote: 'the clip from the trip' }] });
      const first = await exportMemory(sql);
      const text = `${first.lines.join('\n')}\n`;
      expect(text).toContain(e?.id ?? 'missing');
      expect(text).not.toContain('holiday-clip.mp4'); // attachments are operational state, like raw rows (D-210)
      expect(text).not.toContain('skipped_kind');
      const fresh = await freshDb();
      try {
        await importMemory(fresh.sql, text);
        expect(`${(await exportMemory(fresh.sql)).lines.join('\n')}\n`).toBe(text);
        expect(await claimGraph(fresh.sql)).toEqual(await claimGraph(sql));
      } finally {
        await fresh.drop();
      }
    });

    it('export --out → import <dir> → export: the knowledge repository and every message round-trip (D-347)', async () => {
      const root = mkdtempSync(join(tmpdir(), 'sbrain-export-'));
      const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
      const lines: string[] = [];
      const io = { out: (l: string) => void lines.push(l), err: (l: string) => void lines.push(l) };
      const fresh = await freshDb();
      const other = await freshDb();
      try {
        const k1 = join(root, 'k1');
        expect(ensureKnowledgeRepo(k1).error).toBeNull();
        mkdirSync(join(k1, 'notes'), { recursive: true });
        writeFileSync(join(k1, 'notes/2026-12-01-thread.md'), '# A thread\n\n## Decided\n\nThe cache stays out of v1.\n');
        const journal = 'journal/2026/2026-12-01.md';
        // The entry's original, its edit, and the conversation's next message, which nothing cites.
        const [lunch] = await db.sql<{ id: string }[]>`INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at,
            thread_key, text, content_hash, origin) VALUES ('sim', 'synthetic', 'in', 'k:lunch', 1, now(), 'sim:runtime:lunch', 'Lunch at noon', '\\x01', 'external'),
            ('sim', 'synthetic', 'in', 'k:lunch', 2, now(), 'sim:runtime:lunch', 'Lunch at one', '\\x02', 'external'),
            ('sim', 'synthetic', 'in', 'k:uncited', 1, now(), 'sim:runtime:lunch', 'Uncited message', '\\x03', 'external') RETURNING id::text`;
        const entry = `# 2026-12-01\n\n## observation through archive\n- Archived lunch · evidence ${lunch!.id}\n`;
        mkdirSync(join(k1, 'journal/2026'), { recursive: true });
        writeFileSync(join(k1, journal), entry);
        expect(await commitPaths(k1, ['notes/2026-12-01-thread.md', journal], 'note and journal')).not.toBeNull();
        // A conversation no claim cites: version 1 left it behind, version 2 carries it whole. Its pack does not travel.
        const [t] = await db.sql<{ id: string }[]>`
          INSERT INTO threads (agent_id, surface, domain, pack, pack_hash, pack_commit, pack_items)
            VALUES ('pl:runtime', 'chat', 'synthetic', 'another frozen pack', ${'c'.repeat(64)}, ${'d'.repeat(40)}, '{SOUL.md}') RETURNING id`;
        await db.sql`INSERT INTO messages (thread_id, seq, author, text) VALUES (${t?.id ?? null}, 1, 'owner', 'How is the cache going?'),
                     (${t?.id ?? null}, 2, 'agent', 'Slowly: the p99 is still 40ms.')`;

        const e1 = join(root, 'e1');
        expect(await runExport(['--out', e1], db.sql, io, { knowledgeDir: k1 })).toBe(0);
        const text1 = readFileSync(join(e1, MEMORY_FILE), 'utf8');
        const h1 = JSON.parse(text1.split('\n', 1)[0] ?? '{}') as { version: number; counts: Record<string, number>;
          knowledge: { head: string; ref: string; bundle_sha256: string } };
        expect(h1.version).toBe(2);
        expect(h1.knowledge.head).toBe(git(k1, 'rev-parse', 'HEAD'));
        expect(h1.knowledge.ref).toBe(git(k1, 'symbolic-ref', 'HEAD'));
        expect(existsSync(join(e1, BUNDLE_FILE))).toBe(true);
        const [all] = await db.sql<{ n: number; t: number }[]>`SELECT (SELECT count(*)::int FROM messages) AS n, (SELECT count(*)::int FROM threads) AS t`;
        expect(h1.counts['message']).toBe(all?.n);
        expect(h1.counts['thread']).toBe(all?.t);
        expect(text1).toContain('Slowly: the p99 is still 40ms.');
        expect(text1).not.toContain('another frozen pack');
        for (const text of ['Lunch at noon', 'Lunch at one']) expect(text1).toContain(text);
        expect(text1).not.toContain('Uncited message');

        // Into an empty instance: no repository at all.
        const k2 = join(root, 'k2');
        expect(await runImport([e1], fresh.sql, io, { knowledgeDir: k2 }), lines.join('\n')).toBe(0);
        expect(git(k2, 'rev-parse', 'HEAD')).toBe(h1.knowledge.head);
        expect(git(k2, 'status', '--porcelain')).toBe('');
        expect(readFileSync(join(k2, 'notes/2026-12-01-thread.md'), 'utf8')).toContain('The cache stays out of v1.');
        expect(readFileSync(join(k2, journal), 'utf8')).toBe(entry);
        expect(await fresh.sql`SELECT heading FROM knowledge_files WHERE path=${journal} AND section=1`)
          .toEqual([{ heading: 'observation through archive' }]);
        // The search index is rebuilt from the restored HEAD; the pack is rebuilt at the thread's next turn.
        const [ix] = await fresh.sql<{ n: number; head: string }[]>`
          SELECT count(*)::int AS n, (SELECT head FROM knowledge_index) AS head FROM knowledge_files WHERE path = 'notes/2026-12-01-thread.md'`;
        expect(ix).toEqual({ n: 2, head: h1.knowledge.head });
        expect(await fresh.sql`SELECT count(*)::int AS n FROM threads WHERE pack IS NOT NULL`).toEqual([{ n: 0 }]);

        // Export again: the same lines and the same HEAD. The bundle's own bytes are git's pack, which need not be
        // byte-stable across repositories, so its sha is the one field that may differ.
        const e2 = join(root, 'e2');
        expect(await runExport(['--out', e2], fresh.sql, io, { knowledgeDir: k2 })).toBe(0);
        const text2 = readFileSync(join(e2, MEMORY_FILE), 'utf8');
        const h2 = JSON.parse(text2.split('\n', 1)[0] ?? '{}') as typeof h1;
        expect({ ...h2, knowledge: { ...h2.knowledge, bundle_sha256: '' } }).toEqual({ ...h1, knowledge: { ...h1.knowledge, bundle_sha256: '' } });
        expect(text2.split('\n').slice(1)).toEqual(text1.split('\n').slice(1));

        // A second import is refused, the repository untouched; so is a bundle that is not the one the header names, and
        // a repository with history of its own.
        expect(await runImport([e1], fresh.sql, io, { knowledgeDir: k2 })).toBe(1);
        expect(lines.at(-1)).toMatch(/import refused: memory import needs an empty database/);
        const k3 = join(root, 'k3');
        expect(ensureKnowledgeRepo(k3).error).toBeNull();
        writeFileSync(join(k3, 'USER.md'), '# The owner\n\nAnother instance.\n');
        expect(await commitPaths(k3, ['USER.md'], 'its own history')).not.toBeNull();
        const own = git(k3, 'rev-parse', 'HEAD');
        expect(await runImport([e1], other.sql, io, { knowledgeDir: k3 })).toBe(1);
        expect(lines.at(-1)).toMatch(/import refused: the knowledge repository .* has history the export does not/);
        expect(git(k3, 'rev-parse', 'HEAD')).toBe(own);
        expect(git(k3, 'for-each-ref', 'refs/sbrain-import/')).toBe('');
        writeFileSync(join(e2, BUNDLE_FILE), 'not a bundle');
        expect(await runImport([e2], other.sql, io, { knowledgeDir: join(root, 'k4') })).toBe(1);
        expect(lines.at(-1)).toMatch(/import refused: .* \(sha256 differs\)/);
        expect(existsSync(join(root, 'k4'))).toBe(false);
        expect(await other.sql`SELECT count(*)::int AS n FROM claims`).toEqual([{ n: 0 }]);
        // A repository at an ancestor of the export's HEAD moves forward, its uncommitted files kept.
        const k5 = join(root, 'k5');
        execFileSync('git', ['clone', '-q', k1, k5]);
        git(k5, 'reset', '-q', '--hard', 'HEAD~1');
        writeFileSync(join(k5, 'scratch.md'), 'not committed yet\n');
        expect(await runImport([e1], other.sql, io, { knowledgeDir: k5 }), lines.join('\n')).toBe(0);
        expect(git(k5, 'rev-parse', 'HEAD')).toBe(h1.knowledge.head);
        expect(git(k5, 'status', '--porcelain')).toBe('?? scratch.md');
        expect(existsSync(join(k5, 'notes/2026-12-01-thread.md'))).toBe(true);
      } finally {
        await fresh.drop();
        await other.drop();
        rmSync(root, { recursive: true, force: true });
      }
    }, 30_000);

    it('a domain export keeps whole lineages of that domain only', async () => {
      const r = await exportMemory(db.sql, { domain: 'nope' });
      expect(r.counts).toMatchObject({ claim: 0, claim_evidence: 0, claim_transition: 0, event: 0, session: 0 });
      expect(r.counts.entity).toBeGreaterThan(0); // the directory is domain-less (D-113)
    });

    it('import refuses a non-empty database, and its row path outside an import transaction', async () => {
      await expect(db.sql`SELECT memory_import_open()`).rejects.toMatchObject({ code: '55000' });
      await expect(db.sql`SELECT memory_import_rows('claim', '[]'::jsonb)`).rejects.toMatchObject({ code: '42501' });
      await expect(db.sql`SELECT memory_import_close()`).rejects.toMatchObject({ code: '42501' });
      const empty = await freshDb();
      try {
        // Opened in one transaction, the path is closed in the next one.
        await empty.sql.begin(async (tx) => { await tx`SELECT memory_import_open()`; });
        await expect(empty.sql`SELECT memory_import_rows('claim', '[]'::jsonb)`).rejects.toMatchObject({ code: '42501' });
        await expect(importMemory(empty.sql, '{"type":"header","format":"other","version":1,"counts":{}}\n')).rejects.toThrow(/header/);
        await expect(importMemory(empty.sql, '{"counts":{"claim":1},"domain":null,"format":"sbrain.memory.jsonl","type":"header","version":1}\n'))
          .rejects.toThrow(/header says 1 claim rows/);
      } finally {
        await empty.drop();
      }
    });
  });
});
