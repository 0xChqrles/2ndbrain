// The flow the crash harness (test/crash.test.ts) drives, shared by the test and the `sbrain serve` child it starts
// (test/support/crash-child.ts): the replay harness's `main-flow` scenario (fixtures/scenarios/main-flow.json). Its
// message, start time and scripted Lead reply, and its step cassettes (stable ids, D-152): Q-read, the CoS (a reply
// plus commitment.record, so both executor paths, two-phase and transactional, are crossed) and the Writer. The main
// flow never leaves the cassettes: a miss fails closed. Only the steps a crash or a follow-up adds, which the scenario
// never recorded (the follow-up's Q-read, the CoS and Writer of a recheck at revision ≥ 1), fall back to a script.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cassetteDirOf } from '../../src/cli/replay/run.js';
import { FIXTURES_DIR, loadScenario } from '../../src/cli/replay/scenario.js';
import type { CosCaseOutput, QReadOutput } from '../../src/core/protocol.js';
import { createCassetteEngine } from '../../src/runner/cassette.js';
import { StepError, type StepEngine } from '../../src/runner/engine.js';
import { createFakeEngine } from '../../src/runner/fake.js';

export const SCENARIO = loadScenario('main-flow');
const first = SCENARIO.steps[0];
if (!first || !('say' in first)) throw new Error('main-flow: the first step must be the say');

export const TEXT = first.say.text;
export const T = new Date(SCENARIO.start);
export const LEAD_REPLY = (() => {
  if (SCENARIO.lead === null) throw new Error('main-flow scripts no Lead reply');
  if ('reply' in SCENARIO.lead) return SCENARIO.lead.reply;
  const doc = JSON.parse(readFileSync(join(FIXTURES_DIR, SCENARIO.lead.reply_file), 'utf8')) as Record<string, unknown>;
  return (doc['leadReply'] ?? doc) as Record<string, unknown>;
})();
export const OWNER = 4242;
/** S-stale: Alex writes again while the first reply is drafted (the Writer holds for it in the follow-up flow). */
export const FOLLOW_UP = 'Actually, could it also cover the weighted strategy?';

const script = createFakeEngine({
  qreader: () => ({ v: 1, kind: 'fyi', topic: 'technical', project: null, project_confidence: 0, people: [], asks: [], commitments: [],
    claimed_urgency: 'none', gist: 'A follow-up in the thread.' }) satisfies QReadOutput,
  cos: () => ({ v: 1, decision: 'propose', what: 'Reply to Alex about the scheduling strategy',
    why: 'The earlier card died before anything was sent', recommend: 'Approve the reply and record the commitment',
    content_spec: { v: 1, recipient: 'alex', lang: 'en', register: 'pro', facts: ['feasible', 'weighted is a second strategy'],
      commitments: [{ what: 'Support the new scheduling strategy', due_text: null, use_ask_deadline: true }],
      plain_draft: 'Yes for the new strategy by Friday; the weighted one is a separate piece of work.' },
    issue: null }) satisfies CosCaseOutput,
  writer: () => ({ v: 1, text: 'Yes for the new strategy by Friday. The weighted one is a separate piece of work.' }),
});

/** Whether a step is one the scenario never recorded: the follow-up's Q-read, or a recheck's CoS or Writer. */
function unrecorded(agent: string, input: unknown): boolean {
  const i = input as { event?: { text?: string }; recheck?: unknown; revision?: number };
  if (agent === 'qreader') return i.event?.text !== TEXT;
  if (agent === 'cos') return i.recheck !== null && i.recheck !== undefined;
  if (agent === 'writer') return (i.revision ?? 0) > 0;
  return false;
}

/**
 * `holdWriter` (the S-stale follow-up flow): the Writer of the first draft waits for it, so the follow-up message is
 * stored after the CoS decided and before the reply is proposed: the proposal is stale at birth and the case rechecks
 * (D-259), deterministically, whatever the outbox's pace (no approval cards to wait on, D-318).
 */
export function crashStepEngine(opts: { holdWriter?: () => Promise<void> } = {}): StepEngine {
  const replay = createCassetteEngine({ dir: cassetteDirOf(SCENARIO), mode: 'replay', stableIds: true });
  return {
    name: 'crash-flow',
    async run(spec, auth) {
      if (spec.agent === 'writer' && opts.holdWriter) await opts.holdWriter();
      try {
        return await replay.run(spec, auth);
      } catch (err) {
        if (err instanceof StepError && err.code === 'cassette_miss' && unrecorded(spec.agent, spec.input)) return script.run(spec, auth);
        throw err;
      }
    },
  };
}
