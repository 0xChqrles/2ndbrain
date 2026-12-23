// `sbrain forget` (M4, issue #34; MEMORY.md §8.8 "As built (M4)"; D-212, D-213). Zero-tolerance (AGENTS.md: the §8.9
// "erased resurrection" eval, scoped to the database): a marker planted in a message, carried by the real pipeline
// into every store it reaches (Q-read, the inbound session's run, its proposals and send, the bound commitment and its
// claim, its note to the owner, the brief; D-327), is found in NO text, jsonb, array or tsvector
// column of ANY table once the message is forgotten. Also: queued, unexecuted replies die instead of executing, and forget claim / person / source each leave no
// trace of their target.
// Runs only with SBRAIN_TEST_DATABASE_URL.

import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { formatResult, runScenario } from '../src/cli/replay/run.js';
import { Scenario, type Step } from '../src/cli/replay/scenario.js';
import { runForget } from '../src/cli/memory-ops.js';
import type { Sql } from '../src/core/db.js';
import { filePath } from '../src/core/attachments.js';
import type { QReadOutput } from '../src/core/protocol.js';
import { gateRegistry, m0Registry } from '../src/gate/actions.js';
import { confirmClaims, correctClaim, l0Directives, proposeClaim } from '../src/gate/claims.js';
import { forget } from '../src/gate/forget.js';
import { openSession, runOutbox, type GateDeps } from '../src/gate/gateway.js';
import { ensureKnowledgeRepo } from '../src/harness/knowledge.js';
import { heartbeatTick } from '../src/orch/heartbeat.js';
import { commitPaths, knowledgeCommitStage, type KnowledgeCommit } from '../src/orch/knowledge.js';
import { createFakeEngine } from '../src/runner/fake.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

/** Lower-case letters and digits: it survives the `simple` tsvector unchanged, so the scan sees it there too. */
const MARK = 'zqxforgetmark';
const ASK = `Could we support the ${MARK} scheduling strategy by Friday? Need it for the demo.`;
const ASK_QUOTE = `Could we support the ${MARK} scheduling strategy by Friday?`;
const ASK2 = `Can you also review the ${MARK}pending rollout plan by Friday? Thanks.`;
const ASK2_QUOTE = `Can you also review the ${MARK}pending rollout plan by Friday?`;
const ASK3 = `Could we ship the ${MARK}approved patch by Friday? It blocks the demo.`;
const ASK3_QUOTE = `Could we ship the ${MARK}approved patch by Friday?`;

const deps: GateDeps = { registry: m0Registry(), timeZone: 'Europe/Paris' };

function fakeSteps() {
  const quoteOf = (t: string): string | null => (t === ASK ? ASK_QUOTE : t === ASK2 ? ASK2_QUOTE : t === ASK3 ? ASK3_QUOTE : null);
  return createFakeEngine({
    qreader: (input) => {
      const { event, candidates } = input as { event: { text: string }; candidates: { projects: { id: string }[] } };
      const quote = quoteOf(event.text);
      if (quote === null) {
        return { v: 1, kind: 'fyi', topic: 'technical', project: null, project_confidence: 0, people: [], asks: [], commitments: [],
          claimed_urgency: 'none', gist: 'A follow-up.' } satisfies QReadOutput;
      }
      return { v: 1, kind: 'request', topic: 'technical', project: candidates.projects[0]?.id ?? null, project_confidence: 0.9,
        people: [], asks: [{ text: `Alex asks: ${quote}`, quote, explicitness: 'explicit', addressee_hint: 'group', due_text: 'by Friday' }],
        commitments: [], claimed_urgency: 'soon', gist: `Alex asks about the ${MARK} work by Friday.` } satisfies QReadOutput;
    },
    writer: (input) => ({ v: 1, text: (input as { brief: string }).brief }), // the Writer writes the brief as it is (D-334)
  });
}

/** The scripted inbound sessions (fixture engine, D-327): each replies with the marker; the first also commits and tells the owner. */
const reply = (text: string, what: string) => [
  { tool: 'message_draft', args: { reply_to: '{{event}}', brief: text } },
  { tool: 'message_send', args: { draft_id: '{{draft_id}}', what } }];
const SESSIONS = {
  main: { text: "Replied, recorded the commitment, told the owner.", calls: [
    ...reply(`Yes, we can deliver the ${MARK} work by Friday.`, `Reply to Alex about the ${MARK} work`),
    { tool: 'action_submit', args: { type: 'commitment.record', idem: 'commitment',
      params: { side: 'me', text: `Deliver the ${MARK} work`, due_at: '2026-12-04T17:00:00Z', thread_key: '{{thread_key}}' } } },
    { tool: 'notify_owner', args: { text: `Replied to Alex: the ${MARK} work by Friday.` } }] },
  pending: { calls: reply(`I will review the ${MARK}pending plan by Friday.`, `Reply about the ${MARK}pending plan`) },
  approved: { calls: reply(`We can ship the ${MARK}approved patch by Friday.`, `Reply about the ${MARK}approved patch`) },
};

function scenario(steps: Step[]): Scenario {
  return { ...Scenario.parse({ v: 1, about: 'forget self-test', start: '2026-12-01T09:02:00Z', sessions: SESSIONS, steps }),
    name: 'forget', path: '<inline>' };
}

/** Every text, jsonb, json, array and tsvector column of every table, and where `needle` appears. bytea (hashes) is not text. */
async function scan(sql: Sql, needle: string): Promise<string[]> {
  const cols = await sql<{ t: string; c: string }[]>`
    SELECT c.table_name AS t, c.column_name AS c FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
    WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
      AND (c.data_type IN ('text', 'jsonb', 'json', 'ARRAY', 'character varying', 'character') OR c.udt_name = 'tsvector')
    ORDER BY 1, 2`;
  expect(cols.length).toBeGreaterThan(100); // the scan really covers the schema
  const hits: string[] = [];
  for (const { t, c } of cols) {
    const [r] = await sql.unsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM "${t}" WHERE strpos(lower("${c}"::text), $1) > 0`, [needle]);
    if ((r?.n ?? 0) > 0) hits.push(`${t}.${c} (${r?.n})`);
  }
  return hits;
}

describe.skipIf(!TEST_DB_URL)('forget (live database)', () => {
  let db: FreshDb;
  let workDir: string;

  beforeAll(async () => {
    db = await freshDb();
    workDir = mkdtempSync(join(tmpdir(), 'sbrain-forget-'));
    const r = await runScenario({ scenario: scenario([
      // every reply runs at once (D-318); the outbox is held for the last two, so the forget meets queued, unexecuted
      // replies
      { say: { name: 'main', as: 'alex', channel: 'runtime', text: ASK } },
      { clock: '+3h30m' },
      { expect: { name: 'sent', inbound: { of: 'main', runs: ['ok'] }, outbox: { count: 1, match: [MARK] }, commitments: { count: 1 } } },
      { clock: '+18h59m' },
      { brief: {} },
      { expect: { name: 'brief', brief: { match: [`À faire de ton côté \\(1\\)\\n• .*${MARK}`] } } },
      { outbox: 'pause' },
      { say: { name: 'pending', as: 'alex', channel: 'runtime', text: ASK2 } },
      { say: { name: 'approved', as: 'alex', channel: 'runtime', text: ASK3 } },
      { expect: { name: 'two queued replies', proposal: [{ of: 'pending', status: 'approved' }, { of: 'approved', status: 'approved' }],
        outbox: { count: 1 } } },
    ]), sql: db.sql, mode: 'cassette', workDir, engine: fakeSteps() });
    expect(r.ok, formatResult(r, true).join('\n')).toBe(true);
  }, 120_000);

  afterAll(async () => {
    await db.drop();
    rmSync(workDir, { recursive: true, force: true });
  });

  async function eventOf(text: string): Promise<string> {
    const [e] = await db.sql<{ id: string }[]>`SELECT id FROM events WHERE text = ${text}`;
    if (!e) throw new Error('event not found');
    return e.id;
  }
  /** The proposals an event's inbound session made (D-327). */
  const proposalsOf = (eventId: string) => db.sql<{ id: string; status: string }[]>`
    SELECT p.id, p.status FROM proposals p JOIN runs r ON r.session_id = p.session_id
    WHERE r.trigger_kind = 'inbound' AND r.trigger_ref = ${eventId} ORDER BY p.created_at`;

  it('the pipeline carried the marker everywhere it goes (the test would be vacuous otherwise)', async () => {
    const hits = (await scan(db.sql, MARK)).map((h) => h.replace(/ \(\d+\)$/, ''));
    for (const store of ['events.text', 'events.tsv', 'raw_inbound.payload', 'event_stages.result', 'proposals.what', 'proposals.card_text',
      'actions.params', 'sim_outbox.text', 'commitments.text', 'claims.text', 'claims.tsv', 'runs.output', 'notifications.body',
      'briefs.card_text']) {
      expect(hits, store).toContain(store);
    }
    expect(hits.some((h) => h.startsWith('audit_log.'))).toBe(false); // the audit log never held content
  });

  it('queued, unexecuted replies die when their message is forgotten; nothing executes', async () => {
    const queued = [await eventOf(ASK2), await eventOf(ASK3)];
    const [before] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM sim_outbox`;

    for (const ev of queued) {
      // Without --confirm: a plan, nothing changes.
      const lines: string[] = [];
      const io = { out: (l: string) => void lines.push(l), err: (l: string) => void lines.push(l) };
      expect(await runForget(['event', ev], db.sql, deps, io)).toBe(64);
      expect(lines.join('\n')).toMatch(/would erase: 1 event\(s\), 1 raw row\(s\).*1 proposal\(s\), 1 still live/s);
      const [still] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM events WHERE id = ${ev}`;
      expect(still?.n).toBe(1);
      const props = await proposalsOf(ev);
      expect(await runForget(['event', ev, '--confirm'], db.sql, deps, io)).toBe(0);
      expect(lines.at(-1)).toMatch(/^forgotten \(action [0-9a-f-]{36}\): 1 event\(s\).*\(1 invalidated\)/);
      const [p] = await db.sql<{ status: string }[]>`SELECT status FROM proposals WHERE id = ${props[0]?.id ?? null}`;
      expect(p?.status).toBe('invalidated');
    }
    await runOutbox(db.sql, deps);
    const [after] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM sim_outbox`;
    expect(after?.n).toBe(before?.n);
  });

  it('forgetting the executed message leaves the marker in no column of any table', async () => {
    const ev = await eventOf(ASK);
    const mainProposals = (await proposalsOf(ev)).map((p) => p.id);
    expect(mainProposals).toHaveLength(2);
    // The step-2 tables that copy memory text (D-284 (5)): a heartbeat digest (the overdue bound commitment) and a
    // mission whose brief quotes it.
    const tick = await heartbeatTick({ sql: db.sql, gate: deps, now: () => new Date('2026-12-07T10:00:00Z') });
    expect(tick.status).toBe('woke');
    // Its cross-vendor review quotes it too (missions.review, plan M4), and its session left events and a run whose
    // output shows no fragment (migration 0023, D-308); another mission's events stay unless one shows a fragment.
    const [ms] = await db.sql<{ id: string }[]>`INSERT INTO missions (owner_agent, created_by_agent, brief, idem_key, review)
                 VALUES ('main', 'main', ${db.sql.json({ v: 1, brief: `Follow up: deliver the ${MARK} work`, repo: null, title: null })}, 'forget-test',
                         ${db.sql.json({ v: 1, verdict: 'changes', notes: `The ${MARK} change lacks a test.` })}) RETURNING id::text`;
    const [other] = await db.sql<{ id: string }[]>`INSERT INTO missions (owner_agent, created_by_agent, brief, idem_key)
                 VALUES ('main', 'main', ${db.sql.json({ v: 1, brief: 'Tidy the README.', repo: null, title: null })}, 'forget-test-other') RETURNING id::text`;
    const missionRun = async (missionId: string, output: string, agent = 'main'): Promise<string> => {
      const [r] = await db.sql<{ id: string }[]>`
        INSERT INTO runs (agent_id, runtime, trigger_kind, trigger_ref, tree_id, prompt_bundle_sha, context_manifest, status, output)
        VALUES (${agent}, 'agent', 'mission', ${missionId}, ${missionId}, 'x', '{}', 'ok', ${db.sql.json({ text: output, engine_session_id: null })})
        RETURNING id::text`;
      await db.sql`INSERT INTO mission_events (run_id, seq, mission_id, kind, item_type, tool, at) VALUES
        (${r?.id ?? ''}, 1, ${missionId}, 'tool_call', 'tool_use', 'Bash', now()), (${r?.id ?? ''}, 2, ${missionId}, 'finished', NULL, NULL, now())`;
      return r?.id ?? '';
    };
    const ourRun = await missionRun(ms?.id ?? '', 'Shipped it; the branch is mission/x.');
    // the cross-vendor reviewer's run is (reviewer, mission, <id>) (D-309): wiped with its mission's, its events too
    const reviewRun = await missionRun(ms?.id ?? '', 'The guard in strategy.ts is inverted.', 'reviewer');
    const otherRun = await missionRun(other?.id ?? '', 'README tidied.');
    // An event of the other mission whose tool name holds a forgotten text, in mixed case: it alone goes (the fragment
    // match, lower-cased over the metadata columns), the mission and its other events stay.
    await db.sql`INSERT INTO mission_events (run_id, seq, mission_id, kind, item_type, tool, at)
      VALUES (${otherRun}, 3, ${other?.id ?? ''}, 'tool_call', 'mcpToolCall', ${`mcp__Deliver the ${MARK.toUpperCase()} work__x`}, now())`;
    // Quick answers (D-428): one run each, trigger `quick` and a fresh ref; the message answered is in the manifest. The
    // answer to the forgotten message loses its text and question though neither shows the marker; others lose theirs
    // when the question or the text copies it; an answer to another message that copies nothing stays.
    const quickRun = async (eventId: string | null, question: string, text: string, steps: string[] = ['Reading docs/plan.md']): Promise<string> => {
      const [r] = await db.sql<{ id: string }[]>`
        INSERT INTO runs (agent_id, runtime, trigger_kind, trigger_ref, tree_id, prompt_bundle_sha, context_manifest, status, output)
        VALUES ('main', 'step', 'quick', uuidv7(), uuidv7(), 'x',
                ${db.sql.json({ event_id: eventId, question, recalled: [], seen_at: null, steps })}, 'ok', ${db.sql.json({ text })})
        RETURNING id::text`;
      return r?.id ?? '';
    };
    const otherEvent = '00000000-0000-7000-8000-00000000a5a5'; // another message's id: not in the forget's scope
    const quickOf = await quickRun(ev, 'Write my reply to this message, as I would send it.', 'Friday works for us.');
    const quickAsked = await quickRun(null, `What do I say to "${ASK}"?`, 'Say yes, Friday.');
    const quickQuoted = await quickRun(null, 'What did Alex ask?', `Alex asked: ${ASK_QUOTE}`);
    const quickOther = await quickRun(otherEvent, 'Is the README done?', 'Yes, tidied.');
    // Its tool steps (D-438) say what was looked for: one whose steps alone copy the marker loses them, and only them.
    const quickStep = await quickRun(otherEvent, 'Which strategy is it?', 'The new one.', [`Searching the memory: ${ASK_QUOTE}`, 'Reading README.md']);
    const before = (await scan(db.sql, MARK)).map((h) => h.replace(/ \(\d+\)$/, ''));
    expect(before).toEqual(expect.arrayContaining(['heartbeats.digest', 'missions.brief', 'missions.review']));
    const r = await forget(db.sql, deps, { kind: 'event', target: ev, channel: 'cli' });
    if (!r.ok) throw new Error(r.error);
    expect(r.invalidated).toBe(0); // executed: its approval and hashes stay
    expect(r.counts).toMatchObject({ events: 1, raw: 1, proposals: 2, commitments: 1, heartbeats: 1, missions: 1,
      mission_events: 5, quick_answers: 3 });
    expect(await db.sql`SELECT id::text, output->>'text' AS text, context_manifest->>'question' AS question, context_manifest->>'event_id' AS event
      FROM runs WHERE id IN (${quickOf}, ${quickAsked}, ${quickQuoted}, ${quickOther}) ORDER BY id`).toEqual([
      { id: quickOf, text: null, question: '[forgotten]', event: ev },
      { id: quickAsked, text: null, question: '[forgotten]', event: null },
      { id: quickQuoted, text: null, question: '[forgotten]', event: null },
      { id: quickOther, text: 'Yes, tidied.', question: 'Is the README done?', event: otherEvent }]);
    expect(await db.sql`SELECT id::text, context_manifest->'steps' AS steps, output->>'text' AS text FROM runs
      WHERE id IN (${quickOf}, ${quickAsked}, ${quickQuoted}, ${quickOther}, ${quickStep}) ORDER BY id`).toEqual([
      { id: quickOf, steps: [], text: null }, { id: quickAsked, steps: [], text: null }, { id: quickQuoted, steps: [], text: null },
      { id: quickOther, steps: ['Reading docs/plan.md'], text: 'Yes, tidied.' }, { id: quickStep, steps: [], text: 'The new one.' }]);
    // The redacted mission's events are gone and its run's output wiped; the other mission keeps its two clean ones.
    expect(await db.sql`SELECT mission_id::text, count(*)::int AS n FROM mission_events GROUP BY 1`).toEqual([{ mission_id: other?.id, n: 2 }]);
    expect((await db.sql`SELECT seq FROM mission_events WHERE run_id = ${otherRun} ORDER BY seq`).map((e) => e['seq'])).toEqual([1, 2]);
    expect(await db.sql`SELECT id::text, output IS NULL AS wiped FROM runs WHERE id IN (${ourRun}, ${reviewRun}, ${otherRun}) ORDER BY id`)
      .toEqual([{ id: ourRun, wiped: true }, { id: reviewRun, wiped: true }, { id: otherRun, wiped: false }]
        .sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)));
    const [red] = await db.sql<{ review: Record<string, unknown> }[]>`SELECT review FROM missions WHERE id = ${ms?.id ?? ''}`;
    expect(red?.review).toMatchObject({ v: 1, verdict: 'changes' }); // jsonb_forget keeps the verdict, wipes the notes
    expect(r.counts.claims_retracted).toBeGreaterThanOrEqual(1); // the bound commitment's lineage
    expect(r.counts.agent_notifications).toBeGreaterThanOrEqual(1); // the session's note to the owner (its session, D-327)
    expect(r.counts.telegram_residue).toBeGreaterThanOrEqual(1); // that note was delivered: recorded, not deleted
    expect(await scan(db.sql, MARK)).toEqual([]);
    // What stays is ids, hashes and statuses: the executed send, a retracted claim lineage.
    const [ap] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM executions x JOIN actions a ON a.id = x.action_id
      WHERE a.proposal_id = ANY(${mainProposals}::uuid[]) AND a.type = 'chat.send' AND x.status = 'succeeded'`;
    expect(ap?.n).toBe(1);
    const heads = await db.sql<{ status: string }[]>`
      SELECT DISTINCT ON (lineage_id) status FROM claims WHERE text = '[forgotten]' ORDER BY lineage_id, lower(recorded) DESC`;
    expect(heads.length).toBeGreaterThan(0);
    expect(heads.every((h) => h.status === 'retracted')).toBe(true);
    const ks = await db.sql<{ status: string; text: string }[]>`SELECT status, text FROM commitments`;
    expect(ks).toEqual([{ status: 'dropped', text: '[forgotten]' }]);
    const [{ n } = { n: -1 }] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM audit_log WHERE event = 'memory.forget'`;
    expect(n).toBe(3);
    // Forgetting it again: nothing left to find.
    expect(await forget(db.sql, deps, { kind: 'event', target: ev, channel: 'cli' })).toEqual({ ok: false, error: 'event not found' });
  });

  it('forget claim wipes every version of the lineage (corrections included) and keeps L0 pure', async () => {
    const m = `${MARK}claim`;
    const [t] = await db.sql<{ id: string }[]>`INSERT INTO threads (agent_id, surface, domain) VALUES ('pl:runtime', 'chat', 'synthetic') RETURNING id`;
    const [msg] = await db.sql<{ id: string }[]>`
      INSERT INTO messages (thread_id, seq, author, text) VALUES (${t?.id ?? null}, 1, 'owner', ${`Never deploy ${m} on Fridays.`}) RETURNING id`;
    const [c] = await db.sql<{ id: string }[]>`
      SELECT claim_insert('orch:capture', ${db.sql.json({ author: 'pl:runtime', kind: 'directive', status: 'proposed',
        text: `Never deploy ${m} on Fridays`, domain: 'synthetic', evidence: [{ message_id: msg?.id ?? '', quote: `Never deploy ${m} on Fridays` }] })}) AS id`;
    await confirmClaims(db.sql, deps, { claimIds: [c?.id ?? ''], bulk: false, channel: 'cli' });
    const k = await correctClaim(db.sql, deps, { claimId: c?.id ?? '', text: `Never deploy ${m} on Fridays or weekends`, channel: 'cli' });
    if (!k.ok) throw new Error(k.error);
    expect((await l0Directives(db.sql, { domain: 'synthetic' })).map((d) => d.text)).toEqual([`Never deploy ${m} on Fridays or weekends`]);
    const r = await forget(db.sql, deps, { kind: 'claim', target: c?.id ?? '', channel: 'cli' });
    if (!r.ok) throw new Error(r.error);
    expect(r.counts).toMatchObject({ claims_retracted: 1, claim_versions_wiped: 2, events: 0 });
    // The owner's own words in the thread are not the belief: they stay (forget the conversation's source for that).
    expect(await scan(db.sql, m)).toEqual(['messages.text (1)', 'messages.tsv (1)']);
    expect(await l0Directives(db.sql, { domain: 'synthetic' })).toEqual([]);
    const [h] = await db.sql<{ status: string; corrections: number }[]>`
      SELECT c.status, l.corrections FROM claims c JOIN claim_lineage_corrections l USING (lineage_id) WHERE c.id = ${k.claimId}`;
    expect(h).toEqual({ status: 'retracted', corrections: 1 });
  });

  it('forget person: their messages, the claims about them, what they are owed, their name and aliases', async () => {
    const m = `${MARK}person`;
    const [p] = await db.sql<{ id: string }[]>`INSERT INTO entities (kind, name, attrs) VALUES ('person', ${`Zed ${m}`}, ${db.sql.json({ note: m })}) RETURNING id`;
    await db.sql`INSERT INTO entity_aliases (entity_id, alias_kind, value) VALUES (${p?.id ?? null}, 'sim_user', ${m})`;
    const [e] = await db.sql<{ id: string }[]>`
      INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, author_id, text, content_hash, origin)
      VALUES ('sim', 'synthetic', 'in', ${`sim:zed:${m}`}, 1, now(), 'sim:zed:1', ${p?.id ?? null}, ${`hello from ${m}`}, '\\x00', 'external') RETURNING id`;
    const s = await openSession(db.sql, deps,
      { agentId: 'pl:runtime', domain: 'synthetic', originChannel: 'cli' });
    const about = await proposeClaim(db.sql, deps, { sessionId: s.id, draft: { kind: 'fact', text: `Zed ${m} owns the cache` } });
    if (!about.ok) throw new Error(about.error);
    await db.sql`INSERT INTO commitments (side, counterparty_id, text, dated, domain, counterparty_text) VALUES ('them', ${p?.id ?? null}, ${`${m} sends the logs`}, false, 'synthetic', ${`Zed ${m}`})`;
    // A claim about the person, through the subject column.
    const [sub] = await db.sql<{ id: string }[]>`
      SELECT claim_insert('gate:agent', ${db.sql.json({ session_id: s.id, author: 'pl:runtime', kind: 'fact', status: 'proposed',
        text: `${m} prefers async reviews`, domain: 'synthetic', subject_id: p?.id ?? '', evidence: [{ event_id: e?.id ?? '', quote: `hello from ${m}` }] })}) AS id`;
    void sub;
    // The claim through the person's own event is retracted with it; the one without evidence is only about them by
    // text, which forget person does not search (D-212): retract it explicitly as a claim.
    const r = await forget(db.sql, deps, { kind: 'person', target: p?.id ?? '', channel: 'cli' });
    if (!r.ok) throw new Error(r.error);
    expect(r.counts.events).toBe(1);
    expect((await forget(db.sql, deps, { kind: 'claim', target: about.claimId, channel: 'cli' })).ok).toBe(true);
    expect(await scan(db.sql, m)).toEqual([]);
    const [ent] = await db.sql<{ name: string; status: string; aliases: number }[]>`
      SELECT name, status, (SELECT count(*)::int FROM entity_aliases WHERE entity_id = e.id) AS aliases FROM entities e WHERE id = ${p?.id ?? ''}`;
    expect(ent).toEqual({ name: '[forgotten]', status: 'archived', aliases: 0 });
  });

  it('forget source: every raw row (read or not), its events, its files; the source is revoked', async () => {
    const m = `${MARK}source`;
    const dataDir = join(workDir, 'data');
    mkdirSync(join(dataDir, 'files'), { recursive: true });
    await db.sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by)
                 VALUES ('zsrc', 'sim', 'zsrc', 'synthetic', ARRAY['in'], 'active', 'owner')`;
    const [raw1, raw2] = await db.sql<{ id: string }[]>`
      INSERT INTO raw_inbound (source_id, account, external_id, payload) VALUES
        ('zsrc', 'zsrc', 'a', ${db.sql.json({ text: `first ${m}` })}), ('zsrc', 'zsrc', 'b', ${db.sql.json({ text: `second ${m}` })})
      RETURNING id`;
    const sha = 'ab'.repeat(32);
    writeFileSync(filePath(dataDir, sha), `file ${m}`);
    await db.sql`INSERT INTO attachments (raw_id, source_id, ordinal, file_key, name, sha256, status)
                 VALUES (${raw1?.id ?? null}, 'zsrc', 0, 'F1', ${`${m}.txt`}, ${sha}, 'stored')`;
    await db.sql`
      INSERT INTO events (raw_id, source_id, domain, direction, object_key, object_version, occurred_at, text, content_hash, origin)
      VALUES (${raw1?.id ?? null}, 'zsrc', 'synthetic', 'in', 'zsrc:a', 1, now(), ${`first ${m}`}, '\\x00', 'external')`;
    void raw2;
    const lines: string[] = [];
    const io = { out: (l: string) => void lines.push(l), err: (l: string) => void lines.push(l) };
    expect(await runForget(['source', 'zsrc', '--confirm'], db.sql, { registry: gateRegistry(), timeZone: 'UTC' }, io, { dataDir })).toBe(0);
    expect(lines.at(-1)).toMatch(/1 event\(s\), 2 raw row\(s\), 1 file\(s\)/);
    expect(existsSync(filePath(dataDir, sha))).toBe(false);
    expect(await scan(db.sql, m)).toEqual([]);
    const [src] = await db.sql<{ status: string }[]>`SELECT status FROM sources WHERE id = 'zsrc'`;
    expect(src?.status).toBe('revoked');
    // The normalize jobs the raw rows enqueued are gone too.
    const [j] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM jobs WHERE payload->>'raw_id' IN (${raw1?.id ?? ''}, ${raw2?.id ?? ''})`;
    expect(j?.n).toBe(0);
  });

  it('forget reaches the notes at HEAD and the drafts that copy the message (D-347)', async () => {
    const m = `${MARK}note`;
    const said = `The ${m} figures are due on Monday, keep it quiet.`;
    const k = join(workDir, 'knowledge');
    expect(ensureKnowledgeRepo(k).error).toBeNull();
    const note = 'notes/2026/12/01-thread.md';
    mkdirSync(join(k, 'notes/2026/12'), { recursive: true });
    writeFileSync(join(k, note), `# A thread\n\n- Zoe said:   ${said.toUpperCase()}\n- The demo moved to Thursday.\n`);
    expect(await commitPaths(k, [note], 'a note')).not.toBeNull();
    const [e] = await db.sql<{ id: string }[]>`
      INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, text, content_hash, origin)
      VALUES ('sim', 'synthetic', 'in', ${`sim:note:${m}`}, 1, now(), 'sim:note:1', ${said}, '\\x00', 'external') RETURNING id`;
    // A draft in another conversation that quotes it (the 0035 trigger only knows the event's own thread), and one that does not.
    const s = await openSession(db.sql, deps, { agentId: 'pl:runtime', domain: 'synthetic', originChannel: 'cli' });
    const draft = (slot: string, brief: string) => db.sql`
      INSERT INTO message_drafts (id, session_id, agent_id, activation, slot, version, conversation, thread_key, brief, text, text_hash)
      VALUES (gen_random_uuid(), ${s.id}, 'pl:runtime', 'a', ${slot}, 1, 'sim:other', 'sim:other:1', ${brief}, 'Noted.',
              ${createHash('sha256').update('Noted.').digest()})`;
    await draft('quotes', `Tell Sam: ${said}`);
    await draft('clean', 'Tell Sam the demo moved.');

    const lines: string[] = [];
    const io = { out: (l: string) => void lines.push(l), err: (l: string) => void lines.push(l) };
    expect(await runForget(['event', e?.id ?? '', '--confirm'], db.sql, deps, io, { knowledgeDir: k })).toBe(0);
    expect(lines.at(-1)).toMatch(/1 draft\(s\); 1 note\(s\) redacted/);
    expect(await db.sql`SELECT slot FROM message_drafts WHERE session_id = ${s.id}`).toEqual([{ slot: 'clean' }]);
    // The working tree is redacted in the forget's transaction; the commit goes through the queue.
    expect(readFileSync(join(k, note), 'utf8')).toBe('# A thread\n\n[forgotten]\n- The demo moved to Thursday.\n');
    const jobs = await db.sql<{ payload: KnowledgeCommit }[]>`SELECT payload FROM jobs WHERE task = 'knowledge.commit' AND status = 'queued'`;
    expect(jobs.map((j) => j.payload)).toEqual([{ paths: [note], message: 'forget: notes redacted' }]);
    await knowledgeCommitStage({ sql: db.sql, knowledgeDir: k }, jobs[0]?.payload ?? { paths: [], message: '' });
    const atHead = execFileSync('git', ['-C', k, 'show', `HEAD:${note}`], { encoding: 'utf8' });
    expect(atHead).toBe('# A thread\n\n[forgotten]\n- The demo moved to Thursday.\n');
    expect(execFileSync('git', ['-C', k, 'status', '--porcelain'], { encoding: 'utf8' })).toBe('');
    // Nothing kept the text: not the audit row, not the job, not the search index rebuilt from HEAD.
    expect(await scan(db.sql, m)).toEqual([]);
    const [ix] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM knowledge_files WHERE path = ${note}`;
    expect(ix?.n).toBeGreaterThan(0);
  });

  it('forget reaches the standing pages: profiles, topics, USER.md and all of MEMORY.md (D-450)', async () => {
    const m = `${MARK}page`;
    const k = mkdtempSync(join(tmpdir(), 'forget-pages-'));
    expect(ensureKnowledgeRepo(k).error).toBeNull();
    const [e] = await db.sql<{ id: string }[]>`
      INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, text, content_hash, origin)
      VALUES ('sim', 'synthetic', 'in', ${`sim:page:${m}`}, 1, now(), 'sim:page:1', ${`The ${m} results came back this morning.`}, '\\x00', 'external') RETURNING id`;
    const id = e!.id;
    const others = Array.from({ length: 8 }, () => randomUUID());
    const page = [`# Zoe`, `- Works at the bakery. · evidence ${others[0]}`, `- Had tests done. · evidence ${id}`, `- Told by two. · evidence ${others[0]} ${id} · state {"a":1}`,
      `- A friend for years. · evidence ${[...others, id].join(' ')} · closes ${others[1]}`, `- "The ${m} RESULTS  came back this morning."`,
      `- Wrong: ${id} is not about Zoe`, `- Moved house. · evidence ${others[2]} · closes ${id}`, 'The end.'].join('\n');
    mkdirSync(join(k, 'people'), { recursive: true });
    mkdirSync(join(k, 'topics'), { recursive: true });
    for (const f of ['people/zoe.md', 'topics/health.md', 'USER.md', 'MEMORY.md']) writeFileSync(join(k, f), page);
    writeFileSync(join(k, 'SOUL.md'), page);
    await commitPaths(k, ['people/zoe.md', 'topics/health.md', 'USER.md', 'MEMORY.md', 'SOUL.md'], 'pages');
    const lines: string[] = [];
    const io = { out: (l: string) => void lines.push(l), err: (l: string) => void lines.push(l) };
    expect(await runForget(['event', id, '--confirm'], db.sql, deps, io, { knowledgeDir: k })).toBe(0);
    const left = [`# Zoe`, `- Works at the bakery. · evidence ${others[0]}`, '[forgotten]', '[forgotten]', `- A friend for years. · evidence ${others.join(' ')} · closes ${others[1]}`,
      '[forgotten]', '[forgotten]', `- Moved house. · evidence ${others[2]}`, 'The end.'].join('\n');
    for (const f of ['people/zoe.md', 'topics/health.md', 'USER.md', 'MEMORY.md']) expect(readFileSync(join(k, f), 'utf8'), f).toBe(left);
    expect(readFileSync(join(k, 'SOUL.md'), 'utf8')).toBe(page);
    expect(lines.join('\n')).toMatch(/4 line\(s\) rest on other messages too.*people\/zoe\.md:5/);
    rmSync(k, { recursive: true, force: true });
  });

  it('refuses agents\' and other actors\' calls, and unknown targets', async () => {
    for (const actor of ['gate:agent', 'orch:dispatch', 'owner']) {
      await expect(db.sql`SELECT memory_forget(${actor}, 'claim', '00000000-0000-7000-8000-000000000000', uuidv7())`).rejects.toBeTruthy();
    }
    await expect(db.sql`SELECT memory_forget('gate:owner', 'source', 'sim', NULL)`).rejects.toMatchObject({ code: '42501' });
    expect(await forget(db.sql, deps, { kind: 'claim', target: '00000000-0000-7000-8000-000000000000', channel: 'cli' }))
      .toEqual({ ok: false, error: 'claim not found' });
    expect(await forget(db.sql, deps, { kind: 'event', target: 'nope', channel: 'cli' })).toMatchObject({ ok: false });
  });
});
