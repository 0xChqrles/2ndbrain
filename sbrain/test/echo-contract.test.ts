// The own-echo contract (ARCHITECTURE.md §7.7; D-262, D-264, D-266). Every action that posts a message on a channel
// a connector reads back must let the route stage recognise the provider's echo of that message as sbrain's own
// (origin owner_approved), never as the owner's text:
//   • derive().recipients names the normalizer's conversation key (the bounded wait while a send runs);
//   • execute() and reconcile() return external_ref = the normalizer's object key of the posted message (the match);
//   • params.text is the posted text (the match when the execution ends `unknown` with no ref).
// Each registered action type must be classified below. A message send that echoes needs an ECHOING case, which
// runs its executor against a mocked provider and normalizes the echo the connector would store: the Slack send
// executors are here (plan commit 10, D-267), the Telegram account's (plan commit 12, D-271), and Gmail's (D-367): a new
// email starts a thread no one knows before it is sent, so its echo is recognised by the X-Sbrain-Idem header it carries
// (`marked`), not by its conversation.

import { describe, expect, it } from 'vitest';
import type { JsonObject } from '../src/core/hash.js';
import { gateRegistry } from '../src/gate/actions.js';
import type { ActionSpec, ExecuteResult, ReconcileVerdict, Registry } from '../src/gate/registry.js';
import { slackUnescape } from '../src/gate/slack.js';
import { normalizeRaw } from '../src/orch/stages.js';
import { DRAFT_ID, draftSql } from './support/drafts.js';
import { FakeSlackSend } from './support/slack-api-mock.js';
import { FakeTelegramSend } from './support/telegram-send-mock.js';
import { FakeGmail, OWNER } from './support/google-mock.js';

interface EchoCase {
  params: JsonObject;
  domain: string;
  /** The registry with this case's executor wired to its mocked provider (default: gateRegistry()). */
  registry?: () => Registry;
  /** The echo is recognised by the marker it carries (normalize's ownEcho), its conversation being unknown before the send. */
  marked?: boolean;
  /** Runs the executor and its reconcile on a mocked provider; returns them and the raw row of the echo. */
  send(spec: ActionSpec, params: JsonObject): Promise<{ executed: ExecuteResult; reconciled: ReconcileVerdict;
    echo: { connector: string; payload: unknown } }>;
}

/** A Slack send against the scripted workspace: execute, then reconcile (found by its marker), then the echo row. */
function slackCase(params: JsonObject, channelType: 'channel' | 'im'): EchoCase {
  const fake = new FakeSlackSend();
  return {
    params, domain: 'work',
    registry: () => gateRegistry({ slack: { client: fake } }),
    async send(spec, p) {
      const idemKey = Buffer.alloc(32, 7);
      const sql = (async () => []) as never; // the capture-stream lookup finds nothing stored yet
      // The executor finds the Writer draft the text comes from (D-334).
      const executed = await spec.execute(p, { sql: draftSql(slackUnescape(String(p['text']))), idemKey, domain: 'work' });
      const reconciled = await spec.reconcile!(p, { sql, idemKey, domain: 'work', startedAt: new Date(), now: new Date() });
      const posted = fake.messages[fake.messages.length - 1]!;
      return { executed, reconciled, echo: { connector: 'slack', payload: fake.echo(posted, channelType) } };
    },
  };
}

/** A Telegram send against the scripted account: execute, then reconcile (found in the chat's history), then the echo row. */
function telegramCase(params: JsonObject, kind: 'user' | 'supergroup'): EchoCase {
  const fake = new FakeTelegramSend();
  return {
    params, domain: 'personal',
    registry: () => gateRegistry({ telegram: { account: async () => fake } }),
    async send(spec, p) {
      const idemKey = Buffer.alloc(32, 9);
      const sql = (async () => []) as never; // the capture stream finds nothing stored yet, and no other send claims it
      const executed = await spec.execute(p, { sql: draftSql(String(p['text'])), idemKey, domain: 'personal' });
      const reconciled = await spec.reconcile!(p, { sql, idemKey, domain: 'personal', startedAt: new Date(), now: new Date() });
      const posted = fake.messages[fake.messages.length - 1]!;
      return { executed, reconciled, echo: { connector: 'telegram_user', payload: fake.echo(posted, kind, kind === 'user' ? null : 'Runtime') } };
    },
  };
}

/** A Gmail send against the scripted mailbox: execute, then reconcile (found in Sent by its header), then the echo row. */
function gmailCase(params: JsonObject, marked = false): EchoCase {
  const fake = new FakeGmail();
  return {
    params, domain: 'personal', marked,
    registry: () => gateRegistry({ google: { account: async (label) => ({ label, email: OWNER, gmail: fake, calendar: undefined as never }) } }),
    async send(spec, p) {
      const idemKey = Buffer.alloc(32, 5);
      const sql = (async () => []) as never; // the capture stream finds nothing stored yet
      const executed = await spec.execute(p, { sql: draftSql(String(p['text'])), idemKey, domain: 'personal' });
      const reconciled = await spec.reconcile!(p, { sql, idemKey, domain: 'personal', startedAt: fake.now(), now: fake.now() });
      const posted = fake.messages[fake.messages.length - 1]!;
      return { executed, reconciled, echo: { connector: 'gmail', payload: { v: 1, label: String(p['account']), owner: OWNER, message: posted } } };
    },
  };
}

/** Message sends whose message comes back through a connector. */
const ECHOING: Record<string, EchoCase> = {
  'slack.message.reply': slackCase({ conversation: 'slack:T0SYNTH01:C0RUNTIME1', thread_ts: '1796115600.000100',
    text: 'On it: the fix &amp; its test ship today.', draft_id: DRAFT_ID }, 'channel'),
  'slack.message.send': slackCase({ conversation: 'slack:T0SYNTH01:D0OWNERDM1', text: 'Sent from sbrain.', draft_id: DRAFT_ID }, 'im'),
  'telegram.message.send': telegramCase({ conversation: 'telegram:-1001700000001', topic_id: 7, reply_to_msg_id: 42,
    text: 'On it: the fix ships today.', draft_id: DRAFT_ID }, 'supergroup'),
  'gmail.message.reply': gmailCase({ account: 'perso', thread_id: 'th1', to: ['alice@example.org'], cc: [], subject: 'Re: Budget',
    in_reply_to: '<m1@mail.example.org>', references: null, text: 'Here are the numbers.\n\nOwner', draft_id: DRAFT_ID }),
  'gmail.message.send': gmailCase({ account: 'perso', to: ['carol@example.org'], cc: ['dan@example.org'], subject: 'Lunch',
    text: 'Lunch on Friday?', draft_id: DRAFT_ID }, true),
};

/** Message sends with no echo, and why. */
const NO_ECHO: Record<string, string> = {
  'chat.send': 'the sim executor writes sim_outbox, which no connector reads back',
};

/** Action types that post no chat message. */
const NOT_A_MESSAGE: Record<string, string> = {
  'commitment.record': 'an internal record (transactional)',
  'github.issue.create': 'an issue on GitHub, which no connector reads',
  'slack.reaction.add': 'a reaction, not a message (the connector stores no reaction events)',
  'gmail.thread.modify': 'labels on a thread, not a message',
  'calendar.event.create': 'a calendar event (its invitation is Google\'s), never triaged (D-366)',
  'calendar.event.update': 'a calendar event change, never triaged',
  'calendar.event.respond': 'an answer to an invitation, never triaged',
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
      const spec = (c.registry?.() ?? gateRegistry()).get(type);
      expect(spec, type).toBeDefined();
      const params = spec!.schema.parse(c.params);
      const { executed, reconciled, echo } = await c.send(spec!, params);
      const n = normalizeRaw(echo.connector, echo.payload);
      expect(n?.direction).toBe('out');
      if (c.marked) expect(n?.ownEcho).toBe(true);
      else expect(spec!.derive(params, { domain: c.domain }).recipients).toContain(n?.conversation.key);
      expect(executed.externalRef).toBe(n?.objectKey);
      expect(reconciled).toEqual({ status: 'sent', externalRef: n?.objectKey });
      expect(String(params['text']).trim()).toBe(n?.text?.trim());
    });
  }
});
