// The flow the crash harness (test/crash.test.ts) drives, shared by the test and the `sbrain serve` child it starts
// (test/support/crash-child.ts): the replay harness's `main-flow` scenario (fixtures/scenarios/main-flow.json). Its
// message, start time and Q-read cassette (stable ids, D-152), then one inbound session of the main agent (D-327) on
// the fixture engine: a reply (message_draft, then message_send: chat.send, the two-phase executor path; D-334), a
// commitment (commitment.record, the transactional one) and a note to the owner, through the real MCP endpoint, and a
// knowledge file written, which orch commits (knowledge.commit, D-342). Next to it, an owner conversation with the main
// agent closes (thread.close): its recap (a script) has nothing to capture, and its note is written and committed
// (note, D-343). Each inbound session leaves a note too (D-344). An open owner conversation whose context is past the
// rollover ratio takes one more owner turn: it rolls over to a part note and a fresh session (D-345). Once all that is
// done, a message from before the sim source's activation is absorbed (D-349: a scripted absorb session writes a topic
// file and reports a commitment and an ask), then the knowledge curator merges the notes into MEMORY.md (a script
// writing it) and moves the watermark (D-346). The
// Q-read never leaves the cassette: a miss fails closed. The follow-up's Q-read, which the scenario never recorded,
// falls back to a script, and so does the Writer, which writes the brief as it is (the flow's texts are known).

import { readFileSync } from 'node:fs';
import { cassetteDirOf } from '../../src/cli/replay/run.js';
import { loadScenario } from '../../src/cli/replay/scenario.js';
import type { QReadOutput, SessionNote } from '../../src/core/protocol.js';
import type { AgentScript } from '../../src/harness/fixture.js';
import { createCassetteEngine } from '../../src/runner/cassette.js';
import { StepError, type StepEngine } from '../../src/runner/engine.js';
import { createFakeEngine } from '../../src/runner/fake.js';

export const SCENARIO = loadScenario('main-flow');
const first = SCENARIO.steps[0];
if (!first || !('say' in first)) throw new Error('main-flow: the first step must be the say');

export const TEXT = first.say.text;
export const T = new Date(SCENARIO.start);
export const OWNER = 4242;
/** A follow-up ask in the thread once the first session's actions ran: a second session on the thread (D-327). */
export const FOLLOW_UP = 'Actually, could it also cover the weighted strategy?';
export const REPLY = 'Hi Alex, yes, the new scheduling strategy is feasible by Friday.';
export const FOLLOW_UP_REPLY = 'The weighted strategy is a separate piece of work; I will come back to you on it.';
export const COMMITMENT = 'Support the new scheduling strategy by Friday';
/** The knowledge file the first session writes (relative to its cwd, the knowledge root): one per-turn commit (D-342). */
export const NOTE_PATH = 'topics/scheduling.md';
export const NOTE_TEXT = '# Scheduling\n\n## Now\n\n- Alex asked for the new scheduling strategy; promised by Friday.\n';

/** The knowledge curator's run (D-346): MEMORY.md as its scripted session leaves it, merged once. */
export const CURATOR_MEMORY = '# Memory\n\nThe index of this repository.\n\n## Now\n\n- Scheduler: the new strategy promised to Alex by Friday.\n\n## Dormant\n';

/** History (D-349): Alex's message from the day before the sim source's activation (T), absorbed once, never Q-read. */
export const HISTORY_TEXT = 'Last week you asked for the old benchmark numbers: I will dig them out next week.';
export const HISTORY_AT = new Date(T.getTime() - 86_400_000);
export const HISTORY_PATH = 'topics/benchmarks.md';
export const HISTORY_FILE = '# Benchmarks\n\n- Alex keeps the old benchmark numbers; promised to dig them out.\n';
export const HISTORY_COMMITMENT = 'Dig out the old benchmark numbers';
export const HISTORY_ASK = 'Confirm which benchmark numbers are wanted';

/** The owner conversation closed in every scenario: its note is committed once (D-343). */
export const OWNER_TURNS: readonly ['owner' | 'agent', string][] = [
  ['owner', 'What is on for the scheduler this week?'],
  ['agent', 'Alex asked about the new strategy; nothing else is open.'],
];
export const NOTE_SUMMARY = 'The owner asked what is open on the scheduler this week.';

/**
 * An open owner conversation with the main agent whose last turn filled 70% of the context window (a ledger row): the
 * owner's next message rolls it over (D-345): the recap step folds these two turns into a part note, and the turn runs
 * on a fresh session (the fixture's reply).
 */
export const ROLLING_TURNS: readonly ['owner' | 'agent', string][] = [
  ['owner', 'Walk me through the scheduler backlog.'],
  ['agent', 'Three items: the new strategy, the weighted one, and the retry bug.'],
];
export const ROLLING_ASK = 'Which one first?';
export const ROLLING_REPLY = 'The new strategy first.';

const script = createFakeEngine({
  writer: (input) => ({ v: 1, text: (input as { brief: string }).brief }),
  recap: () => ({ v: 2, captures: [], summary: NOTE_SUMMARY, follow_ups: [], learned_about_owner: [], learned_about_people: [] }),
  qreader: () => ({ v: 1, kind: 'request', topic: 'technical', project: null, project_confidence: 0, people: [],
    asks: [{ text: 'Cover the weighted strategy too', quote: 'could it also cover the weighted strategy?', explicitness: 'explicit',
      addressee_hint: 'group', due_text: null }],
    commitments: [], claimed_urgency: 'none', gist: 'A follow-up ask in the thread.' }) satisfies QReadOutput,
});

/** The step engine: the scenario's Q-read cassette; the follow-up's Q-read (never recorded) from the script. */
export function crashStepEngine(): StepEngine {
  const replay = createCassetteEngine({ dir: cassetteDirOf(SCENARIO), mode: 'replay', stableIds: true });
  return {
    name: 'crash-flow',
    async run(spec, auth) {
      if (spec.agent === 'writer' || spec.agent === 'recap') return script.run(spec, auth);
      try {
        return await replay.run(spec, auth);
      } catch (err) {
        const i = spec.input as { event?: { text?: string } };
        if (err instanceof StepError && err.code === 'cassette_miss' && spec.agent === 'qreader' && i.event?.text !== TEXT) {
          return script.run(spec, auth);
        }
        throw err;
      }
    },
  };
}

/** An inbound session's last message: its note (D-344), which orch commits under notes/. */
export const sessionNote = (report: string): SessionNote => ({ report, summary: `Inbound: ${report}`, follow_ups: [],
  learned_about_owner: [], learned_about_people: [] });

/** The seed an inbound session's prompt carries (orch/inbound.ts inboundPrompt): its JSON block. */
function seedOf(prompt: string): { item: { event: string; text: string | null; thread_key: string } } {
  const m = /```json\n([\s\S]*?)\n```/.exec(prompt);
  if (!m?.[1]) throw new Error('no seed in the inbound prompt');
  return JSON.parse(m[1]) as ReturnType<typeof seedOf>;
}

/**
 * The inbound sessions' script, and the curator's (a whole MEMORY.md). The first message's session replies (a Writer draft, then its send), records the
 * commitment and tells the owner; the
 * follow-up's session answers it and tells the owner. A re-run after a crash makes the same calls: the gate keys them
 * on the activation, so nothing happens twice (D-277).
 */
export function crashAgentScript(): (ctx: { purpose: string; prompt: string }) => Promise<AgentScript | null> {
  return async ({ purpose, prompt }) => {
    if (purpose === 'curator') return { text: 'MEMORY.md: the scheduler under Now.', calls: [], edits: [{ path: 'MEMORY.md', text: CURATOR_MEMORY }] };
    if (purpose === 'absorb') {
      // The history message's event id, from the transcript the prompt names.
      const transcript = readFileSync(/ in (\S+transcript\.md)/.exec(prompt)?.[1] ?? '', 'utf8');
      const event = /· event ([0-9a-f-]{36})$/m.exec(transcript)?.[1] ?? '';
      return { text: { report: `${HISTORY_PATH}: the benchmarks.`, commitments: [{ event, side: 'them', text: HISTORY_COMMITMENT, due_text: null }],
        observations: [{ topic: 'benchmarks', text: HISTORY_FILE, evidence: [event] }], asks: [{ event, text: HISTORY_ASK }] }, calls: [], edits: [{ path: HISTORY_PATH, text: HISTORY_FILE }] };
    }
    if (purpose !== 'inbound') return null;
    const seed = seedOf(prompt);
    const thread = seed.item.thread_key;
    const reply = (brief: string) => [
      { name: 'message_draft', arguments: { reply_to: seed.item.event, brief } },
      { name: 'message_send', arguments: { draft_id: '{{draft_id}}' } },
    ];
    if (seed.item.text === FOLLOW_UP) {
      return { text: sessionNote('Answered the follow-up.'), calls: [
        ...reply(FOLLOW_UP_REPLY),
        { name: 'notify_owner', arguments: { text: 'Told Alex the weighted strategy is separate work.' } },
      ] };
    }
    return { text: sessionNote('Replied, recorded the commitment, told the owner.'), edits: [{ path: NOTE_PATH, text: NOTE_TEXT }], calls: [
      ...reply(REPLY),
      { name: 'action_submit', arguments: { type: 'commitment.record', idem: 'commitment',
        params: { side: 'me', text: COMMITMENT, due_at: '2026-12-04T17:00:00Z', thread_key: thread } } },
      { name: 'notify_owner', arguments: { text: `Replied to Alex in #runtime: "${REPLY}"` } },
    ] };
  };
}
