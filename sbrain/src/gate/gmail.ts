// The Gmail executors (ROADMAP §16 step 5; ACTIONS §9.3, §9.6; D-367): `gmail.message.reply` (in the thread of the email
// answered, to everyone on it but the owner), `gmail.message.send` (a new email) and `gmail.thread.modify` (labels:
// archive = remove INBOX, mark read = remove UNREAD, star, any label), as the owner, through the sign-in of the
// account the params name (`sbrain google login <label>`).
//
// The two message types are messages to a person: proposed only by `message_send` (gate/drafts.ts) with the Writer's
// draft, and execute refuses, before any call, a text that does not hash to the draft's (D-334).
//
// Idempotency. The email carries the idem key twice: its Message-ID (`<sbrain.<key hex>@<the account's domain>>`) and
// an `X-Sbrain-Idem: <key hex>` header. One attempt, never retried: a 4xx (other than 408) proves Gmail sent nothing
// (→ failed); a dead or unreachable sign-in is not sent either (no request was made); a timeout or a 5xx may have
// sent (→ unknown). Reconcile then looks the email up, never sending:
//   1. the capture stream: an email the connector already stored with this X-Sbrain-Idem header;
//   2. Gmail: a search for the Message-ID (`rfc822msgid:`), then the Sent folder from just before the attempt, each
//      email's X-Sbrain-Idem header compared [UNVERIFIED: that Gmail keeps a client Message-ID; the header is the
//      fallback];
//   3. absent from a fully listed Sent window: `not_sent` once the attempt is older than the settling window, else
//      `unknown` (looked up again on the next sweep).
//
// The own-echo contract (ARCHITECTURE §7.7): external_ref is the connector's object key `gmail:<label>:<message id>`; the
// echo carries the X-Sbrain-Idem header, which normalize reads as sbrain's own (conn/google/gmail.ts `ownEcho`); a
// reply's recipients name its thread key, the echo's conversation; `params.text` is the body sent.

import { z } from 'zod';
import type { Db } from '../core/db.js';
import { GoogleApiError, GoogleTokenUnavailableError, type GoogleAccount } from '../conn/google/api.js';
import { gmailObjectKey, gmailThreadKey, IDEM_HEADER } from '../conn/google/gmail.js';
import { buildEmail, rawOf } from '../conn/google/mime.js';
import { GoogleAuthExpiredError } from '../conn/google/oauth.js';
import { assertWriterDraft, extractUrls, HaltedNotSentError, NotSentError, type ActionSpec, type ExecuteCtx,
  type ReconcileVerdict } from './registry.js';

// ─────────────────────────────── params ───────────────────────────────

export const GoogleAccountLabel = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
export const EmailAddress = z.string().max(320).regex(/^[^\s@<>,;:"]+@[^\s@<>,;:"]+\.[^\s@<>,;:"]+$/).transform((s) => s.toLowerCase());
const Body = z.string().min(1).refine((t) => t.trim().length > 0, 'blank');
const Subject = z.string().max(998);
const DraftId = z.uuid();
const GmailId = z.string().regex(/^[0-9a-zA-Z_-]{1,64}$/);

export const GmailMessageReplyParams = z.strictObject({
  account: GoogleAccountLabel,
  thread_id: GmailId,
  to: z.array(EmailAddress).min(1),
  cc: z.array(EmailAddress),
  subject: Subject,
  /** The Message-ID of the email answered, and its References chain (threading in every client). */
  in_reply_to: z.string().max(998).nullable(),
  references: z.string().max(20_000).nullable(),
  text: Body,
  draft_id: DraftId,
});
export type GmailMessageReplyParams = z.infer<typeof GmailMessageReplyParams>;

export const GmailMessageSendParams = z.strictObject({
  account: GoogleAccountLabel,
  to: z.array(EmailAddress).min(1),
  cc: z.array(EmailAddress),
  subject: Subject.min(1),
  text: Body,
  draft_id: DraftId,
});
export type GmailMessageSendParams = z.infer<typeof GmailMessageSendParams>;

const LabelRef = z.string().min(1).max(225);
export const GmailThreadModifyParams = z.strictObject({
  account: GoogleAccountLabel,
  thread_id: GmailId,
  /** Label ids or names to add and to remove (system labels: INBOX, UNREAD, STARRED, IMPORTANT). */
  add: z.array(LabelRef),
  remove: z.array(LabelRef),
}).refine((p) => p.add.length + p.remove.length > 0, 'nothing to change');
export type GmailThreadModifyParams = z.infer<typeof GmailThreadModifyParams>;

// ─────────────────────────────── conversation keys ───────────────────────────────

/**
 * A new email's conversation key (message_draft's `conversation`): `gmail:<label>:to:<address>[,<address>…]`, with an
 * optional `:cc:<address>[,…]`. Null when the key is not one.
 */
export function parseNewEmailKey(key: string): { account: string; to: string[]; cc: string[] } | null {
  const m = /^gmail:([a-z][a-z0-9-]{0,31}):to:([^:]+)(?::cc:([^:]+))?$/.exec(key);
  if (!m) return null;
  const list = (s: string | undefined): string[] | null => {
    if (s === undefined) return [];
    const out: string[] = [];
    for (const a of s.split(',')) {
      const e = EmailAddress.safeParse(a.trim());
      if (!e.success) return null;
      out.push(e.data);
    }
    return out;
  };
  const to = list(m[2]), cc = list(m[3]);
  return m[1] && to && to.length > 0 && cc ? { account: m[1], to, cc } : null;
}

export function newEmailKey(account: string, to: readonly string[], cc: readonly string[]): string {
  return `gmail:${account}:to:${to.join(',')}${cc.length > 0 ? `:cc:${cc.join(',')}` : ''}`;
}

// ─────────────────────────────── helpers ───────────────────────────────

export interface GoogleExecutorConfig {
  /** The account of a sign-in label (throws when it has none or its sign-in is dead). */
  account(label: string): Promise<GoogleAccount>;
  /** How many pages of the Sent folder (500 each) reconcile lists before giving up with `unknown`. */
  reconcilePages?: number;
}

/** The Message-ID of the email an idem key sends. */
export function gmailMessageId(idemKey: Buffer, accountEmail: string): string {
  const domain = accountEmail.split('@')[1] || 'sbrain.invalid';
  return `<sbrain.${idemKey.toString('hex').slice(0, 40)}@${domain}>`;
}

/** How long after an attempt an email absent from Sent counts as not sent. */
export const GMAIL_SETTLE_MS = 2 * 60_000;
const LOOKBACK_MS = 10 * 60_000;
const ACCOUNT_TIMEOUT_MS = 30_000;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  })]).finally(() => clearTimeout(timer));
}

async function accountOf(cfg: GoogleExecutorConfig | null, label: string): Promise<GoogleAccount> {
  if (!cfg) throw new NotSentError('google_not_configured');
  try {
    return await withTimeout(cfg.account(label), ACCOUNT_TIMEOUT_MS);
  } catch {
    throw new NotSentError('google_auth_failed'); // nothing was sent: no request was made
  }
}

/** A Google write's failure: provably nothing done → NotSentError (failed); maybe done → a plain error (unknown). */
export function classifyGoogle(err: unknown, what: string): Error {
  if (err instanceof GoogleApiError && err.notSent) return new NotSentError(`${what}: ${err.status} ${err.reason}`);
  if (err instanceof GoogleAuthExpiredError || err instanceof GoogleTokenUnavailableError) return new NotSentError(`${what}: google_auth_failed`);
  return new Error(`${what}: the write may have happened`, { cause: err });
}

function quoteBlock(text: string): string {
  return text.split(/\r\n|\r|\n/).map((l) => `> ${l}`).join('\n');
}

/** Synthetic content never reaches a real mailbox (test hygiene, like Slack's, D-267). */
function unavailable(_p: unknown, _d: unknown, ctx: { domain: string }): string | null {
  return ctx.domain === 'synthetic' ? 'no_executor_for_domain' : null;
}

/** Step 1: an email the connector stored with this send's header. */
async function captured(sql: Db, label: string, idemHex: string): Promise<string | null> {
  const [hit] = await sql<{ id: string }[]>`
    SELECT r.payload #>> '{message,id}' AS id FROM raw_inbound r JOIN sources s ON s.id = r.source_id
    WHERE s.connector = 'gmail' AND r.account = ${label}
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(r.payload #> '{message,payload,headers}', '[]'::jsonb)) h
                  WHERE lower(h->>'name') = ${IDEM_HEADER.toLowerCase()} AND h->>'value' = ${idemHex})
    LIMIT 1`;
  return hit?.id ?? null;
}

async function reconcileEmail(cfg: GoogleExecutorConfig | null, label: string,
  ctx: { sql: Db; idemKey: Buffer; startedAt: Date | null; now: Date }): Promise<ReconcileVerdict> {
  const idemHex = ctx.idemKey.toString('hex');
  const seen = await captured(ctx.sql, label, idemHex);
  if (seen !== null) return { status: 'sent', externalRef: gmailObjectKey(label, seen) };
  if (!cfg) return { status: 'unknown' };
  const acct = await withTimeout(cfg.account(label), ACCOUNT_TIMEOUT_MS); // throws → unknown
  const ours = async (id: string): Promise<boolean> => {
    const h = await acct.gmail.messageHeaders(id, [IDEM_HEADER, 'Message-ID']);
    return h !== null && h.headers[IDEM_HEADER.toLowerCase()] === idemHex;
  };
  const msgId = gmailMessageId(ctx.idemKey, acct.email);
  const byId = await acct.gmail.listMessageIds(null, `rfc822msgid:${msgId.slice(1, -1)} in:anywhere`);
  for (const id of byId.ids) if (await ours(id)) return { status: 'sent', externalRef: gmailObjectKey(label, id) };
  const startMs = ctx.startedAt?.getTime() ?? ctx.now.getTime() - 86_400_000;
  const after = Math.floor((Math.min(startMs, Date.now()) - LOOKBACK_MS) / 1000);
  let page: string | null = null;
  for (let n = 0; n < (cfg.reconcilePages ?? 5); n++) {
    const r = await acct.gmail.listMessageIds(page, `in:sent after:${after}`);
    for (const id of r.ids) if (await ours(id)) return { status: 'sent', externalRef: gmailObjectKey(label, id) };
    page = r.next;
    if (page === null) {
      const settled = ctx.startedAt !== null && ctx.now.getTime() - ctx.startedAt.getTime() >= GMAIL_SETTLE_MS;
      return settled ? { status: 'not_sent' } : { status: 'unknown' };
    }
  }
  return { status: 'unknown' }; // more Sent mail in the window than we list: no verdict
}

interface Email {
  account: string;
  threadId: string | null;
  to: string[];
  cc: string[];
  subject: string;
  inReplyTo: string | null;
  references: string | null;
  text: string;
  draftId: string;
}

async function sendEmail(cfg: GoogleExecutorConfig | null, e: Email, { sql, idemKey, halted }: ExecuteCtx) {
  await assertWriterDraft(sql, e.draftId, e.text); // the Writer's text, as it wrote it (D-334)
  const acct = await accountOf(cfg, e.account);
  if (await halted?.()) throw new HaltedNotSentError(); // a halt that landed while the sign-in was read (D-268)
  const raw = rawOf(buildEmail({ to: e.to, cc: e.cc, subject: e.subject, text: e.text, messageId: gmailMessageId(idemKey, acct.email),
    inReplyTo: e.inReplyTo, references: e.references, headers: { [IDEM_HEADER]: idemKey.toString('hex') } }));
  let sent: { id: string; threadId: string };
  try {
    sent = await acct.gmail.send(raw, e.threadId);
  } catch (err) {
    throw classifyGoogle(err, 'gmail send');
  }
  // Never the text: forget clears executions.result, and the email lives on in the mailboxes.
  return { externalRef: gmailObjectKey(e.account, sent.id), result: { message_id: sent.id, thread_id: sent.threadId } };
}

function derived(conversation: string, to: readonly string[], cc: readonly string[], text: string) {
  return { recipients: [conversation, ...to.map((a) => `email:${a}`), ...cc.map((a) => `email:${a}`)], urls: extractUrls(text),
    mentions: [] };
}

// ─────────────────────────────── actions ───────────────────────────────

export function gmailMessageReply(cfg: GoogleExecutorConfig | null): ActionSpec<GmailMessageReplyParams> {
  return {
    type: 'gmail.message.reply',
    version: 1,
    schema: GmailMessageReplyParams as unknown as z.ZodType<GmailMessageReplyParams>,
    derive(p) {
      return derived(gmailThreadKey(p.account, p.thread_id), p.to, p.cc, p.text);
    },
    render(p) {
      return [`Reply by email (${p.account}) to ${p.to.join(', ')}${p.cc.length > 0 ? `, cc ${p.cc.join(', ')}` : ''}: ${p.subject}`,
        quoteBlock(p.text)];
    },
    threadKey(p) {
      return gmailThreadKey(p.account, p.thread_id);
    },
    unavailable,
    async execute(p, ctx) {
      return sendEmail(cfg, { account: p.account, threadId: p.thread_id, to: p.to, cc: p.cc, subject: p.subject, inReplyTo: p.in_reply_to,
        references: p.references, text: p.text, draftId: p.draft_id }, ctx);
    },
    async reconcile(p, ctx) {
      return reconcileEmail(cfg, p.account, ctx);
    },
  };
}

export function gmailMessageSend(cfg: GoogleExecutorConfig | null): ActionSpec<GmailMessageSendParams> {
  return {
    type: 'gmail.message.send',
    version: 1,
    schema: GmailMessageSendParams as unknown as z.ZodType<GmailMessageSendParams>,
    derive(p) {
      return derived(newEmailKey(p.account, p.to, p.cc), p.to, p.cc, p.text);
    },
    render(p) {
      return [`Email (${p.account}) to ${p.to.join(', ')}${p.cc.length > 0 ? `, cc ${p.cc.join(', ')}` : ''}: ${p.subject}`,
        quoteBlock(p.text)];
    },
    threadKey(p) {
      return newEmailKey(p.account, p.to, p.cc); // the draft's thread: a new email has no Gmail thread yet
    },
    unavailable,
    async execute(p, ctx) {
      return sendEmail(cfg, { account: p.account, threadId: null, to: p.to, cc: p.cc, subject: p.subject, inReplyTo: null,
        references: null, text: p.text, draftId: p.draft_id }, ctx);
    },
    async reconcile(p, ctx) {
      return reconcileEmail(cfg, p.account, ctx);
    },
  };
}

/** Label ids from ids or names (system labels are their own ids); null when one is unknown. */
async function labelIds(acct: GoogleAccount, refs: readonly string[]): Promise<string[] | null> {
  if (refs.length === 0) return [];
  const all = await acct.gmail.labels();
  const out: string[] = [];
  for (const r of refs) {
    const hit = all.find((l) => l.id === r) ?? all.find((l) => l.name.toLowerCase() === r.toLowerCase());
    if (!hit) return null;
    out.push(hit.id);
  }
  return out;
}

export function gmailThreadModify(cfg: GoogleExecutorConfig | null): ActionSpec<GmailThreadModifyParams> {
  const ref = (p: GmailThreadModifyParams): string => `${gmailThreadKey(p.account, p.thread_id)}:labels:+${p.add.join(',')}-${p.remove.join(',')}`;
  return {
    type: 'gmail.thread.modify',
    version: 1,
    schema: GmailThreadModifyParams as unknown as z.ZodType<GmailThreadModifyParams>,
    derive(p) {
      return { recipients: [gmailThreadKey(p.account, p.thread_id)], urls: [], mentions: [] };
    },
    render(p) {
      return [`Gmail (${p.account}) thread ${p.thread_id}:${p.add.length > 0 ? ` add ${p.add.join(', ')}` : ''}`
        + `${p.remove.length > 0 ? ` remove ${p.remove.join(', ')}` : ''}`];
    },
    unavailable,
    async execute(p, { halted }) {
      const acct = await accountOf(cfg, p.account);
      let add: string[] | null, remove: string[] | null;
      try {
        [add, remove] = [await labelIds(acct, p.add), await labelIds(acct, p.remove)];
      } catch (err) {
        throw classifyGoogle(err, 'gmail labels'); // a read: nothing was changed
      }
      if (add === null || remove === null) throw new NotSentError('gmail: unknown_label');
      if (await halted?.()) throw new HaltedNotSentError();
      try {
        await acct.gmail.modifyThread(p.thread_id, add, remove);
      } catch (err) {
        throw classifyGoogle(err, 'gmail threads.modify');
      }
      return { externalRef: ref(p), result: { thread_id: p.thread_id, add, remove } };
    },
    async reconcile(p, { startedAt, now }) {
      if (!cfg) return { status: 'unknown' };
      const acct = await withTimeout(cfg.account(p.account), ACCOUNT_TIMEOUT_MS);
      const [add, remove] = [await labelIds(acct, p.add), await labelIds(acct, p.remove)];
      const msgs = await acct.gmail.threadLabels(p.thread_id);
      if (add === null || remove === null || msgs === null) return { status: 'not_sent' };
      const done = msgs.length > 0 && msgs.every((ls) => add.every((l) => ls.includes(l)) && remove.every((l) => !ls.includes(l)));
      if (done) return { status: 'sent', externalRef: ref(p) };
      const settled = startedAt !== null && now.getTime() - startedAt.getTime() >= GMAIL_SETTLE_MS;
      return settled ? { status: 'not_sent' } : { status: 'unknown' };
    },
  };
}

export function gmailActions(cfg: GoogleExecutorConfig | null): [ActionSpec<GmailMessageReplyParams>, ActionSpec<GmailMessageSendParams>,
  ActionSpec<GmailThreadModifyParams>] {
  return [gmailMessageReply(cfg), gmailMessageSend(cfg), gmailThreadModify(cfg)];
}
