// The own-echo contract (ARCHITECTURE.md §7.7; D-262, D-264, D-266). Every action that posts a message on a channel
// a connector reads back must let the route stage recognise the provider's echo of that message as sbrain's own
// (origin owner_approved), never as the owner's text:
//   • derive().recipients names the normalizer's conversation key (the bounded wait while a send runs);
//   • execute() and reconcile() return external_ref = the normalizer's object key of the posted message (the match);
//   • params.text is the posted text (the match when the execution ends `unknown` with no ref).
// Each registered action type must be classified below. A message send that echoes needs an ECHOING case, which
// runs its executor against a mocked provider and normalizes the echo the connector would store: the Slack and
// Telegram send executors add theirs when they land (plan commits 10 and 12).

import { describe, expect, it } from 'vitest';
import type { JsonObject } from '../src/core/hash.js';
import { gateRegistry } from '../src/gate/actions.js';
import type { ActionSpec, ExecuteResult, ReconcileVerdict } from '../src/gate/registry.js';
import { normalizeRaw } from '../src/orch/stages.js';

interface EchoCase {
  params: JsonObject;
  domain: string;
  /** Runs the executor and its reconcile on a mocked provider; returns them and the raw row of the echo. */
  send(spec: ActionSpec, params: JsonObject): Promise<{ executed: ExecuteResult; reconciled: ReconcileVerdict;
    echo: { connector: string; payload: unknown } }>;
}

/** Message sends whose message comes back through a connector. */
const ECHOING: Record<string, EchoCase> = {};

/** Message sends with no echo, and why. */
const NO_ECHO: Record<string, string> = {
  'chat.send': 'the sim executor writes sim_outbox, which no connector reads back',
};

/** Action types that post no chat message. */
const NOT_A_MESSAGE: Record<string, string> = {
  'commitment.record': 'an internal record (transactional)',
  'github.issue.create': 'an issue on GitHub, which no connector reads',
};

describe('the own-echo contract (D-266)', () => {
  it('every registered action type is classified: echoing send, send without echo, or no message', () => {
    for (const type of gateRegistry().types()) {
      const classes = [type in ECHOING, type in NO_ECHO, type in NOT_A_MESSAGE].filter(Boolean);
      expect(classes, `${type}: add it to ECHOING (with a mocked provider), NO_ECHO or NOT_A_MESSAGE`).toHaveLength(1);
    }
  });

  for (const [type, c] of Object.entries(ECHOING)) {
    it(`${type}: recipients name the echo's conversation; external_ref is its object key; params.text its text`, async () => {
      const spec = gateRegistry().get(type);
      expect(spec, type).toBeDefined();
      const params = spec!.schema.parse(c.params);
      const { executed, reconciled, echo } = await c.send(spec!, params);
      const n = normalizeRaw(echo.connector, echo.payload);
      expect(n?.direction).toBe('out');
      expect(spec!.derive(params, { domain: c.domain }).recipients).toContain(n?.conversation.key);
      expect(executed.externalRef).toBe(n?.objectKey);
      expect(reconciled).toEqual({ status: 'sent', externalRef: n?.objectKey });
      expect(String(params['text']).trim()).toBe(n?.text?.trim());
    });
  }
});
