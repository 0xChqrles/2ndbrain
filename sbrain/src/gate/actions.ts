// The action types: `chat.send` with the sim executor and `commitment.record` (M0, issue #6),
// `github.issue.create` (M1, issue #19, in github.ts), and the Slack hands `slack.message.send`,
// `slack.message.reply` and `slack.reaction.add` (step 2, plan commit 10, in slack.ts), and the Telegram account's
// `telegram.message.send` (plan commit 12, in telegram.ts), and the Google hands of step 5 (D-367): `gmail.message.reply`,
// `gmail.message.send`, `gmail.thread.modify` (gmail.ts) and `calendar.event.create|update|respond` (calendar.ts).

import { z } from 'zod';
import { boundClaim } from './claims.js';
import { crashPoint } from '../core/crash.js';
import { githubIssueCreate, type GitHubExecutorConfig } from './github.js';
import { slackActions, type SlackExecutorConfig } from './slack.js';
import { telegramMessageSend, type TelegramExecutorConfig } from './telegram.js';
import { gmailActions, type GoogleExecutorConfig } from './gmail.js';
import { calendarActions } from './calendar.js';
import { assertWriterDraft, extractMentions, extractUrls, NotSentError, Registry, type ActionSpec } from './registry.js';

const ChannelName = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,79}$/);
const ThreadKey = z.string().min(1).max(200);

export const ChatSendParams = z.strictObject({
  channel: ChannelName,
  thread_key: ThreadKey.nullable(),
  text: z.string().min(1),
  /** The Writer draft the text comes from (message_send, D-334). */
  draft_id: z.uuid(),
});
export type ChatSendParams = z.infer<typeof ChatSendParams>;

export const chatSend: ActionSpec<ChatSendParams> = {
  type: 'chat.send',
  version: 1,
  schema: ChatSendParams,
  derive(p) {
    return {
      recipients: [`chat:${p.channel}`],
      urls: extractUrls(p.text),
      mentions: extractMentions(p.text),
    };
  },
  render(p) {
    return [`Send to #${p.channel}${p.thread_key === null ? '' : ' (in thread)'}:`, quoteBlock(p.text)];
  },
  threadKey(p) {
    return p.thread_key; // the sim thread's key, as its events carry it (D-327)
  },
  unavailable(_p, _d, ctx) {
    // Only the sim executor: a real-domain send has nowhere to go and must not be queued.
    return ctx.domain === 'synthetic' ? null : 'no_executor_for_domain';
  },
  // Not `transactional`, although the sim writes a local row: it stands in for a real channel send, so it runs the
  // two-phase path (claim, send, record; `unknown` + reconcile) that the Slack and Telegram executors will (#17).
  async execute(p, { sql, idemKey, domain }) {
    if (domain !== 'synthetic') throw new NotSentError('no executor for domain');
    await assertWriterDraft(sql, p.draft_id, p.text); // a message to a person is the Writer's draft (D-334)
    const [row] = await sql<{ id: string }[]>`
      WITH ins AS (
        INSERT INTO sim_outbox (idem_key, channel, thread_key, text)
        VALUES (${idemKey}, ${p.channel}, ${p.thread_key}, ${p.text})
        ON CONFLICT (idem_key) DO NOTHING RETURNING id)
      SELECT id FROM ins UNION ALL SELECT id FROM sim_outbox WHERE idem_key = ${idemKey} LIMIT 1`;
    if (!row) throw new Error('sim_outbox insert returned nothing');
    return { externalRef: `sim:${row.id}`, result: { channel: p.channel } };
  },
  async reconcile(_p, { sql, idemKey }) {
    const [row] = await sql<{ id: string }[]>`SELECT id FROM sim_outbox WHERE idem_key = ${idemKey}`;
    return row ? { status: 'sent', externalRef: `sim:${row.id}` } : { status: 'not_sent' };
  },
};

export const CommitmentRecordParams = z.strictObject({
  side: z.enum(['me', 'them']),
  text: z.string().min(1),
  due_at: z.iso.datetime({ offset: true }).nullable(), // resolved by deadline.ts, never by a model
  thread_key: ThreadKey.nullable(),
});
export type CommitmentRecordParams = z.infer<typeof CommitmentRecordParams>;

export const commitmentRecord: ActionSpec<CommitmentRecordParams> = {
  type: 'commitment.record',
  version: 1,
  schema: CommitmentRecordParams,
  derive() {
    return { recipients: [], urls: [], mentions: [] };
  },
  threadKey(p) {
    return p.thread_key; // a newer message on the thread stops it with the reply it goes with (D-327)
  },
  render(p, _d, ctx) {
    const who = p.side === 'me' ? 'you owe' : 'owed to you';
    const due = p.due_at === null ? 'no date' : `due ${formatDate(p.due_at, ctx.timeZone)}`;
    return [`Record commitment (${who}, ${due}):`, quoteBlock(p.text)];
  },
  // An internal record: it commits with the outbox claim, so a crash can't record it without the execution (#17).
  transactional: true,
  async execute(p, { sql, idemKey, domain, actionId }) {
    // The bound claim (D-58) stays `proposed`: no approval confirms it (D-318).
    const claimId = actionId === undefined ? null : await boundClaim(sql, actionId);
    const [row] = await sql<{ id: string }[]>`
      WITH ins AS (
        INSERT INTO commitments (side, text, due_at, dated, thread_key, domain, idem_key, claim_id, project_id, scope)
        VALUES (${p.side}, ${p.text}, ${p.due_at}, ${p.due_at !== null}, ${p.thread_key}, ${domain}, ${idemKey}, ${claimId},
                (SELECT project_id FROM claims WHERE id = ${claimId}), (SELECT scope FROM claims WHERE id = ${claimId}))
        ON CONFLICT (idem_key) DO NOTHING RETURNING id)
      SELECT id FROM ins UNION ALL SELECT id FROM commitments WHERE idem_key = ${idemKey} LIMIT 1`;
    if (!row) throw new Error('commitments insert returned nothing');
    crashPoint('gate.commitment.after_insert'); // inside the claim transaction: rolled back with it
    return { externalRef: `commitment:${row.id}`, result: null };
  },
};

/** The messages to people: they carry a Writer draft and only `message_send` proposes them (ACTIONS §9.3; D-334). */
export const DRAFT_SEND_TYPES: ReadonlySet<string> = new Set(['chat.send', 'slack.message.send', 'slack.message.reply',
  'telegram.message.send', 'gmail.message.send', 'gmail.message.reply']);

export function m0Registry(): Registry {
  return new Registry().register(chatSend).register(commitmentRecord);
}

export interface GateExecutors {
  github?: GitHubExecutorConfig | null;
  /** The owner's Slack user token client. Without it the Slack types are still registered (every process's registry
   * agrees on the types and on evaluation), and a send fails cleanly at execution (`slack_not_configured`). */
  slack?: SlackExecutorConfig | null;
  /** The owner's Telegram account (the process's shared mtcute client, serve only). Without it the type is still
   * registered, and a send fails cleanly at execution (`telegram_not_configured`); reconcile reads the capture stream. */
  telegram?: TelegramExecutorConfig | null;
  /** The Google sign-ins (`sbrain google login <label>`, D-364). Without them the Gmail and Calendar types are still
   * registered, and run fails cleanly (`google_not_configured`, or `google_auth_failed` for a label with no sign-in). */
  google?: GoogleExecutorConfig | null;
}

/**
 * The gate's registry: M0 plus `github.issue.create` (every real domain, D-318; synthetic only on its test repo) and the
 * Slack hands (D-267) and the Telegram account's send (D-271). Every process builds it; the ones that run the outbox
 * (serve, `sbrain orch`) pass the executors they read from their credentials (`loadGateExecutors`).
 */
export function gateRegistry(opts: GateExecutors = {}): Registry {
  const [send, reply, react] = slackActions(opts.slack ?? null);
  const [mreply, msend, mmodify] = gmailActions(opts.google ?? null);
  const [ccreate, cupdate, crespond] = calendarActions(opts.google ?? null);
  return m0Registry().register(githubIssueCreate(opts.github ?? null)).register(send).register(reply).register(react)
    .register(telegramMessageSend(opts.telegram ?? null))
    .register(mreply).register(msend).register(mmodify).register(ccreate).register(cupdate).register(crespond);
}

/** Free text is shown in full, every line prefixed, so it can't pass for card structure. */
function quoteBlock(text: string): string {
  return text
    .split(/\r\n|\r|\n/)
    .map((l) => `> ${l}`)
    .join('\n');
}

function formatDate(iso: string, timeZone: string): string {
  const d = new Date(iso);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(d);
  return `${parts} (${timeZone})`;
}
