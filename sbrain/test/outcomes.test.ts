// What the owner is told about actions that ran without them (src/orch/outcomes.ts; INTERFACE §11 v2; D-258): the
// `done` body, in the owner's words, for a bundle that went out, one that may have, and one that did not.

import { describe, expect, it } from 'vitest';
import { doneBody } from '../src/orch/outcomes.js';

const send = (status: string, error: string | null = null) =>
  ({ type: 'chat.send', params: { channel: 'runtime', thread_key: 'sim:runtime:1', text: 'Yes, by Friday.' }, status, error });
const record = (status: string, error: string | null = null) =>
  ({ type: 'commitment.record', params: { text: 'Support the new strategy', side: 'me' }, status, error });
const P = { what: 'Reply to Alex: support the new strategy by Fri 4 Dec', sender: 'Alex' };

describe('doneBody', () => {
  it('a bundle that went out: what was said first, the rest as the recommend line', () => {
    expect(doneBody(P, [send('succeeded'), record('succeeded')])).toEqual({
      what: 'Replied to Alex in #runtime: "Yes, by Friday."', why: P.what,
      recommend: 'Recorded the commitment "Support the new strategy"' });
    expect(doneBody({ ...P, sender: null }, [send('succeeded')])).toEqual({ what: 'Replied in #runtime: "Yes, by Friday."', why: P.what });
  });

  it('an ambiguous send says it is being checked, never re-sent', () => {
    expect(doneBody(P, [send('unknown', 'timeout'), record('cancelled')])).toEqual({
      what: 'Not sure it went out: Replied to Alex in #runtime: "Yes, by Friday."',
      why: 'The send failed ambiguously; it is being checked, never re-sent blindly.',
      recommend: 'Check the thread before replying yourself.' });
  });

  it('a send reconciliation found not sent says nothing went out and who decides (G5)', () => {
    expect(doneBody(P, [send('failed', 'reconcile:not_sent'), record('failed', 'bundle_aborted')])).toEqual({
      what: 'Not sent: Replied to Alex in #runtime: "Yes, by Friday."', why: 'Reason: reconcile:not_sent',
      recommend: 'Nothing went out; the CoS decides whether to try again.' });
    expect(doneBody(P, [send('failed', 'provider:403')]).recommend).toBe('Nothing went out.');
  });

  it('a partly done bundle says what went out first, then what did not and why; never "Nothing went out" (D-259)', () => {
    const issue = (status: string, error: string | null = null) =>
      ({ type: 'github.issue.create', params: { repo: 'o/r', title: 'T' }, status, error });
    const b = doneBody(P, [send('succeeded'), issue('failed', 'executor_error'), record('cancelled', null)]);
    expect(b).toEqual({ what: 'Replied to Alex in #runtime: "Yes, by Friday."',
      why: 'Not done: Filed an issue on o/r: "T"; Recorded the commitment "Support the new strategy"',
      recommend: 'Reason: executor_error; the rest will not run on its own.' });
    expect(JSON.stringify(b)).not.toMatch(/Nothing went out/);
    // a halt, or a newer message, that stopped the bundle after its reply went out
    expect(doneBody(P, [send('succeeded'), record('cancelled', 'cancelled:halted')])).toMatchObject({
      what: 'Replied to Alex in #runtime: "Yes, by Friday."', recommend: 'Stopped by the halt; the rest will not run on its own.' });
    expect(doneBody(P, [send('succeeded'), record('invalidated', 'invalidated:newer_inbound')]).recommend)
      .toBe('Stopped: a newer message came in; the rest will not run on its own.');
    // an ambiguous later member still names what went out
    expect(doneBody(P, [send('succeeded'), issue('unknown', 'ambiguous_failure')]).recommend)
      .toBe('Check the thread; went out: Replied to Alex in #runtime: "Yes, by Friday."');
  });

  it('every field fits one card line', () => {
    const long = { type: 'chat.send', params: { channel: 'runtime', text: 'x '.repeat(400) }, status: 'succeeded', error: null };
    const b = doneBody({ what: 'w '.repeat(200), sender: 'Alex' }, [long, long]);
    for (const v of Object.values(b)) {
      expect(v.length).toBeLessThanOrEqual(90);
      expect(v).not.toMatch(/\n/);
    }
  });
});
