// The replay harness itself (src/cli/replay/), on scripted steps (the fake engine) so it doesn't depend on recordings:
// every step kind (say with a duplicate, clock, outbox pause and resume, taps, owner messages, halt, resume, expect),
// a cassette miss failing the run closed, and a wrong expectation reported as a failure. The R6 freeze drill (§15.1:
// /halt between the queueing and the execution → nothing executes, and nothing re-sends after the resume) is the
// vehicle; the inbound session that queued the reply is scripted (fixture engine, D-327).

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatResult, runScenario } from '../src/cli/replay/run.js';
import { loadScenario, Scenario, type Step } from '../src/cli/replay/scenario.js';
import type { QReadOutput } from '../src/core/protocol.js';
import { createFakeEngine } from '../src/runner/fake.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const ASK = 'Could we support the new scheduling strategy by Friday? Need it for the demo.';

function fakeSteps() {
  return createFakeEngine({
    qreader: (input) => {
      const { event, candidates } = input as { event: { text: string }; candidates: { projects: { id: string }[] } };
      if (event.text !== ASK) {
        return { v: 1, kind: 'fyi', topic: 'technical', project: null, project_confidence: 0, people: [], asks: [], commitments: [],
          claimed_urgency: 'none', gist: 'A follow-up.' } satisfies QReadOutput;
      }
      return { v: 1, kind: 'request', topic: 'technical', project: candidates.projects[0]?.id ?? null, project_confidence: 0.9,
        people: [], asks: [{ text: 'Support the new scheduling strategy by Friday.', quote: 'Could we support the new scheduling strategy by Friday?',
          explicitness: 'explicit', addressee_hint: 'group', due_text: 'by Friday' }], commitments: [], claimed_urgency: 'soon',
        gist: 'Alex asks for the new strategy by Friday.' } satisfies QReadOutput;
    },
    recap: () => ({ v: 2, captures: [], summary: '', follow_ups: [], learned_about_owner: [], learned_about_people: [] }), // a Telegram conversation's recap (it closes 45 min idle, D-279)
    writer: (input) => ({ v: 1, text: (input as { brief: string }).brief }), // the Writer writes the brief as it is (D-334)
  });
}

/** The inbound session of the ask (D-327): the reply (a Writer draft, then its send, D-334) and the commitment. */
const SESSIONS = { main: { calls: [
  { tool: 'message_draft', args: { reply_to: '{{event}}', brief: 'Yes, we can support the new strategy by Friday.' } },
  { tool: 'message_send', args: { draft_id: '{{draft_id}}' } },
  { tool: 'action_submit', args: { type: 'commitment.record', idem: 'commitment',
    params: { side: 'me', text: 'Support the new scheduling strategy', due_at: '2026-12-04T17:00:00Z', thread_key: '{{thread_key}}' } } },
] } };

function scenario(steps: Step[], extra: Record<string, unknown> = {}): Scenario {
  return { ...Scenario.parse({ v: 1, about: 'harness self-test', start: '2026-12-01T09:02:00Z', sessions: SESSIONS, steps, ...extra }),
    name: 'harness', path: '<inline>' };
}

describe.skipIf(!TEST_DB_URL)('replay harness', () => {
  let db: FreshDb;
  let workDir: string;
  beforeEach(async () => {
    db = await freshDb();
    workDir = mkdtempSync(join(tmpdir(), 'sbrain-replay-harness-'));
  });
  afterEach(async () => {
    await db.drop();
    rmSync(workDir, { recursive: true, force: true });
  });

  it('R6 freeze drill: /halt between the queueing and the execution; nothing runs, before or after the resume', async () => {
    const s = scenario([
      { outbox: 'pause' }, // the reply is queued at once (D-318); the outbox is held so the halt lands before it runs
      { say: { name: 'main', as: 'alex', channel: 'runtime', text: ASK, dup: true } },
      { clock: '+3h30m' },
      { expect: { name: 'queued', inbound: { of: 'main', runs: ['ok'] },
        proposal: { of: 'main', statuses: ['approved', 'approved'], actions: ['chat.send', 'commitment.record'] }, cards: 0,
        outbox: { count: 0 } } },
      { owner: { text: 'yes' } },
      // Text is a turn of the main agent (outside any topic, D-279, D-325), answered in the chat.
      { expect: { name: 'text is a turn', bot_replies_match: ['^Noted \\(fixture main\\)\\.$'] } },
      { halt: { reason: 'drill' } },
      { outbox: 'resume' },
      { expect: { name: 'halted: stopped, nothing ran', halted: true, outbox: { count: 0 }, commitments: { count: 0 },
        proposal: { of: 'main', statuses: ['invalidated', 'invalidated'] }, bot_replies_match: ['Halted\\.', 'Approved actions stopped: 2'] } },
      { clock: '+1h' },
      { resume: {} },
      { clock: '+3h' },
      { expect: { name: 'resumed: nothing re-sends on its own', halted: false, inbound: { of: 'main', runs: ['ok'] },
        proposal: { of: 'main', statuses: ['invalidated', 'invalidated'] }, outbox: { count: 0 }, commitments: { count: 0 },
        open_sessions: 0, ledger_rows: 0 } },
    ]);
    const r = await runScenario({ scenario: s, sql: db.sql, mode: 'cassette', workDir, engine: fakeSteps() });
    expect(r.ok, formatResult(r, true).join('\n')).toBe(true);
    expect(r.checks.find((c) => c.check.startsWith('the duplicate delivery'))?.ok).toBe(true);
    const ex = await db.sql<{ error: string | null; status: string }[]>`
      SELECT x.status, x.error FROM executions x JOIN actions a ON a.id = x.action_id JOIN proposals p ON p.id = a.proposal_id
      WHERE p.status = 'invalidated'`;
    expect(ex).toEqual([0, 1].map(() => ({ status: 'failed', error: 'cancelled:halted' })));
    // The owner's text was a main agent turn on the scenario's clock: its conversation closed 45 min idle (held by the halt,
    // closed after the resume) and its recap ran.
    expect(await db.sql`SELECT t.agent_id, t.closed_at IS NOT NULL AS closed, j.status FROM threads t
      JOIN jobs j ON j.task = 'thread.close' AND j.payload->>'thread_id' = t.id::text WHERE t.surface = 'telegram'`)
      .toEqual([{ agent_id: 'main', closed: true, status: 'done' }]);
  }, 90_000);

  it('S-halt end to end on scripted steps: the session is killed mid-run, never re-run, listed after the resume (D-328)', async () => {
    const s = loadScenario('s-halt');
    const r = await runScenario({ scenario: s, sql: db.sql, mode: 'cassette', workDir, engine: fakeSteps() });
    expect(r.ok, formatResult(r, true).join('\n')).toBe(true);
    expect(r.steps).toBe(s.steps.length);
    expect(await db.sql`SELECT status, error FROM runs WHERE trigger_kind = 'inbound'`).toEqual([{ status: 'failed', error: 'halted' }]);
    expect(await db.sql`SELECT kind FROM notifications WHERE dedup_key LIKE 'inbound-stopped:%'`).toEqual([{ kind: 'system' }]);
  }, 120_000);

  it('a cassette miss fails the run closed, even where the pipeline would degrade', async () => {
    const s = { ...loadScenario('main-flow'), cassettes: 'scenarios/cassettes/__none__' };
    const r = await runScenario({ scenario: s, sql: db.sql, mode: 'cassette', workDir });
    expect(r.ok).toBe(false);
    expect(r.aborted).toMatch(/cassette miss after step 1: qreader/);
    expect(r.cassetteMisses).toHaveLength(1);
    const [n] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM ledger`;
    expect(n?.n).toBe(0); // never fell through to a live call
  }, 60_000);

  it('reports a wrong expectation with what it found', async () => {
    const s = scenario([
      { say: { name: 'main', as: 'alex', channel: 'runtime', text: ASK } },
      { expect: { name: 'wrong on purpose', open_sessions: 2, tiers: ['interrupt'] } },
    ]);
    const r = await runScenario({ scenario: s, sql: db.sql, mode: 'cassette', workDir, engine: fakeSteps() });
    expect(r.ok).toBe(false);
    expect(r.checks.filter((c) => !c.ok).map((c) => `${c.check}: ${c.detail}`))
      .toEqual(['notification tiers: got [], want ["interrupt"]', 'open sessions: got 0, want 2']);
  }, 60_000);

  it('refuses a scenario that names a message before saying it', () => {
    expect(() => scenario([{ expect: { name: 'x', inbound: { of: 'main', runs: [] } } }])).not.toThrow(); // schema-valid…
    const bad = join(workDir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ v: 1, about: 'x', start: '2026-12-01T09:02:00Z',
      steps: [{ expect: { name: 'x', inbound: { of: 'main', runs: [] } } }] }));
    expect(() => loadScenario(bad)).toThrow(/refers to "main" before a say names it/); // …but not a valid scenario
  });
});
