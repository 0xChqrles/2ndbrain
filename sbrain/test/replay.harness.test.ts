// The replay harness itself (src/cli/replay/), on scripted steps (the fake engine) so it doesn't depend on recordings:
// every step kind (say with a duplicate, clock, outbox pause and resume, taps, owner messages, halt, resume, expect),
// a cassette miss failing the run closed, and a wrong expectation reported as a failure. The R6 freeze drill (§15.1:
// /halt between approval and execution → nothing executes, the owner re-approves after the resume) is the vehicle.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatResult, runScenario } from '../src/cli/replay/run.js';
import { loadScenario, Scenario, type Step } from '../src/cli/replay/scenario.js';
import type { CosCaseOutput, QReadOutput } from '../src/core/protocol.js';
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
    cos: () => ({ v: 1, decision: 'propose', what: 'Alex asks for the new scheduling strategy by Friday', why: 'Lead: feasible, about 1d',
      recommend: 'Approve the reply and the commitment',
      content_spec: { v: 1, recipient: 'alex', lang: 'en', register: 'pro', facts: ['feasible', 'about one day of work'],
        commitments: [{ what: 'Support the new scheduling strategy', due_text: 'by Friday', use_ask_deadline: true }],
        plain_draft: 'Yes, we can support it by Friday.' }, issue: null } satisfies CosCaseOutput),
    writer: () => ({ v: 1, text: 'Yes, we can support the new strategy by Friday.' }),
    recap: () => ({ v: 1, captures: [] }), // a Telegram conversation's recap (it closes 45 min idle, D-279)
  });
}

const LEAD = { reply: { answer: 'Feasible, about a day.', verdict: 'feasible', confidence: 0.8, est_effort: '1d', risks: [], blockers: [],
  citations: [{ id: 'scheduler/strategy.ts:1-46', kind: 'code' }], assumptions: [], needs_owner: null, touched_components: [] } };

function scenario(steps: Step[], extra: Record<string, unknown> = {}): Scenario {
  return { ...Scenario.parse({ v: 1, about: 'harness self-test', start: '2026-12-01T09:02:00Z', lead: LEAD, steps, ...extra }),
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

  it('R6 freeze drill: /halt between the approval and the execution; nothing runs until the owner restarts and re-approves', async () => {
    const s = scenario([
      { setting: { key: 'ask_actions', value: ['*'] } }, // the asked path: a card, then an approval (D-258)
      { say: { name: 'main', as: 'alex', channel: 'runtime', text: ASK, dup: true } },
      { clock: '+3h30m' }, // the 13:30 Paris window (§15.1 step 9)
      { expect: { name: 'card', case: { of: 'main', state: 'proposed', consult_status: 'answered', deadline: '2026-12-04T17:00:00Z' },
        proposal: { of: 'main', status: 'pending', actions: ['chat.send', 'commitment.record'] }, tiers: ['decide'], cards: 1 } },
      { owner: { text: 'yes', reply_to_case: 'main' } },
      // Text is a turn of the CoS (outside any topic, D-279), answered in the chat; it approves nothing.
      { expect: { name: 'text approves nothing', approvals: 0, bot_replies_match: ['^Noted \\(fixture cos\\)\\.$'] } },
      { outbox: 'pause' },
      { tap: { case: 'main', button: 'approve', answer: '^Approved' } },
      { halt: { reason: 'drill' } },
      { outbox: 'resume' },
      { expect: { name: 'halted: stopped, nothing ran', halted: true, outbox: { count: 0 }, commitments: { count: 0 },
        proposal: { of: 'main', statuses: ['invalidated'] }, bot_replies_match: ['Halted\\.', 'Approved actions stopped: 1'] } },
      { clock: '+1h' },
      { expect: { name: 'still nothing while halted', case: { of: 'main', state: 'halted', revision: 0 }, cards: 1, outbox: { count: 0 } } },
      { resume: {} },
      { expect: { name: 'resumed: the case waits, paused (G6, D-198)', halted: false, case: { of: 'main', state: 'paused', revision: 0 },
        messages_match: ['1 case paused by the halt'], outbox: { count: 0 } } },
      { paused_card: { case: 'main', button: 'restart', answer: '^Restarted' } },
      { clock: '+3h' }, // the restarted card waits for the 17:30 window
      { expect: { name: 'restarted: a fresh card', case: { of: 'main', state: 'proposed', revision: 1 }, cards: 2 } },
      { tap: { case: 'main', button: 'approve', answer: '^Approved' } },
      { expect: { name: 'done once', case: { of: 'main', state: 'done' }, proposal: { of: 'main', statuses: ['invalidated', 'approved'] },
        outbox: { count: 1, match: ['by Friday'] }, commitments: { count: 1, due: ['2026-12-04T17:00:00Z'], side: 'me' },
        card_edits_match: ['Approved in Telegram'], open_sessions: 0, audit_valid: true, ledger_rows: 0 } },
    ]);
    const r = await runScenario({ scenario: s, sql: db.sql, mode: 'cassette', workDir, engine: fakeSteps() });
    expect(r.ok, formatResult(r, true).join('\n')).toBe(true);
    expect(r.checks.find((c) => c.check.startsWith('the duplicate delivery'))?.ok).toBe(true);
    expect(Object.keys(r.cases)).toEqual(['main']);
    // The owner's text was a CoS turn on the scenario's clock: its conversation closed 45 min idle (held by the halt,
    // closed after the resume) and its recap ran.
    expect(await db.sql`SELECT t.agent_id, t.closed_at IS NOT NULL AS closed, j.status FROM threads t
      JOIN jobs j ON j.task = 'thread.close' AND j.payload->>'thread_id' = t.id::text WHERE t.surface = 'telegram'`)
      .toEqual([{ agent_id: 'cos', closed: true, status: 'done' }]);
  }, 90_000);

  it('G6: a halt cancels an auto-queued reply; it never runs after the resume, only the owner\'s restart sends (D-258)', async () => {
    const s = scenario([
      { outbox: 'pause' },
      { say: { name: 'main', as: 'alex', channel: 'runtime', text: ASK } },
      { expect: { name: 'queued without a card', proposal: { of: 'main', statuses: ['approved'] }, cards: 0, approvals: 0,
        outbox: { count: 0 } } },
      { halt: { reason: 'drill' } },
      { outbox: 'resume' },
      { expect: { name: 'halted: cancelled, nothing ran', halted: true, outbox: { count: 0 }, commitments: { count: 0 },
        proposal: { of: 'main', statuses: ['invalidated'] }, bot_replies_match: ['Approved actions stopped: 1'] } },
      { resume: {} },
      { clock: '+1h' },
      { expect: { name: 'resumed: paused, still nothing sent', case: { of: 'main', state: 'paused', revision: 0 }, outbox: { count: 0 } } },
      { paused_card: { case: 'main', button: 'restart', answer: '^Restarted' } },
      { clock: '+1m' },
      { expect: { name: 'restarted: sent once', case: { of: 'main', state: 'done', revision: 1 },
        proposal: { of: 'main', statuses: ['invalidated', 'approved'] }, approvals: 0, outbox: { count: 1 },
        commitments: { count: 1 }, open_sessions: 0, audit_valid: true } },
    ]);
    const r = await runScenario({ scenario: s, sql: db.sql, mode: 'cassette', workDir, engine: fakeSteps() });
    expect(r.ok, formatResult(r, true).join('\n')).toBe(true);
    const ex = await db.sql<{ error: string | null; status: string }[]>`
      SELECT x.status, x.error FROM executions x JOIN actions a ON a.id = x.action_id JOIN proposals p ON p.id = a.proposal_id
      WHERE p.status = 'invalidated'`;
    expect(ex).toEqual([0, 1].map(() => ({ status: 'failed', error: 'cancelled:halted' })));
  }, 90_000);

  it('S-halt end to end on scripted steps: halted mid-consult, resumed paused, restarted from the card, done once', async () => {
    // fixtures/scenarios/s-halt.json itself, with the fake steps standing in for the revision-1 CoS and Writer its
    // cassettes don't hold yet (issue #31): every check of the scenario must pass.
    const s = loadScenario('s-halt');
    const r = await runScenario({ scenario: s, sql: db.sql, mode: 'cassette', workDir, engine: fakeSteps() });
    expect(r.ok, formatResult(r, true).join('\n')).toBe(true);
    expect(r.steps).toBe(s.steps.length);
    const t = await db.sql<{ from_state: string; to_state: string; by: string }[]>`
      SELECT from_state, to_state, by FROM case_transitions ORDER BY id`;
    expect(t.map((x) => `${x.from_state}>${x.to_state}:${x.by}`)).toEqual(expect.arrayContaining([
      'awaiting_consult>halted:orch:halt', 'halted>paused:orch:resume', 'paused>awaiting_consult:owner:telegram']));
    const consults = await db.sql<{ status: string }[]>`
      SELECT status FROM agent_messages WHERE kind = 'consult.request' ORDER BY created_at`;
    expect(consults.map((c) => c.status)).toEqual(['cancelled', 'answered']);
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
      { expect: { name: 'wrong on purpose', cases: 2, tiers: ['interrupt'] } },
    ]);
    const r = await runScenario({ scenario: s, sql: db.sql, mode: 'cassette', workDir, engine: fakeSteps() });
    expect(r.ok).toBe(false);
    expect(r.checks.filter((c) => !c.ok).map((c) => `${c.check}: ${c.detail}`))
      .toEqual(['cases: got 1, want 2', 'notification tiers: got ["decide"], want ["interrupt"]']);
  }, 60_000);

  it('refuses a scenario that names a message before saying it', () => {
    expect(() => scenario([{ tap: { case: 'main', button: 'approve' } }])).not.toThrow(); // schema-valid…
    const bad = join(workDir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ v: 1, about: 'x', start: '2026-12-01T09:02:00Z', lead: null,
      steps: [{ tap: { case: 'main', button: 'approve' } }] }));
    expect(() => loadScenario(bad)).toThrow(/refers to "main" before a say names it/); // …but not a valid scenario
  });
});
