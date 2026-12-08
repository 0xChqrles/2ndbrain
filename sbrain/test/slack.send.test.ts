// The Slack send executors (plan commit 10, H1/H2; ACTIONS §9.3, §9.6; D-267): params, the idem mapping, the reply
// target, execute's clean failures, reconcile (marker, capture stream, text fallback, settling window, page cap), and,
// through the real gateway on a live database, exactly-once under ambiguous failures and simulated crashes, halt and
// a missing token. A scripted Slack (test/support/slack-api-mock.ts) stands in; Slack is never called.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { normalizeSlack } from '../src/conn/slack/normalize.js';
import { RawSlack } from '../src/conn/slack/raw.js';
import { gateRegistry } from '../src/gate/actions.js';
import { openSession, propose, recoverAtBoot, reconcileStuck, runOutbox, type GateDeps } from '../src/gate/gateway.js';
import { NotSentError, type ActionSpec, type ReconcileCtx } from '../src/gate/registry.js';
import { clientMsgId, SLACK_SETTLE_MS, slackActions, slackComparable, slackEscape, slackMetadata, slackReplyTarget, slackUnescape,
  SlackMessageReplyParams, SlackMessageSendParams, SlackReactionAddParams } from '../src/gate/slack.js';
import { sha256, type JsonObject } from '../src/core/hash.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { DRAFT_ID, draftSql, withDraft } from './support/drafts.js';
import { FakeSlackSend, OWNER, TEAM } from './support/slack-api-mock.js';

const CONV = `slack:${TEAM}:C0RUNTIME1`;
const DM = `slack:${TEAM}:D0ALEX0001`;
const THREAD = '1796115600.000100';
const IDEM = Buffer.from('00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff', 'hex');
const noRows = (async () => []) as never; // a capture stream with nothing stored

function specs(fake: FakeSlackSend | null) {
  const [send, reply, react] = slackActions(fake ? { client: fake } : null);
  return { send, reply, react };
}
const ctx = (over: Partial<ReconcileCtx> = {}): ReconcileCtx => ({ sql: noRows, idemKey: IDEM, domain: 'work',
  startedAt: new Date(Date.now() - 10 * 60_000), now: new Date(), ...over });

describe('Slack action params and the idem mapping', () => {
  it('names a conversation by the connector key, or (send only) people to open a DM with; blank text and bad ids are refused', () => {
    const d = { draft_id: DRAFT_ID };
    expect(SlackMessageReplyParams.safeParse({ conversation: CONV, thread_ts: THREAD, text: 'ok', ...d }).success).toBe(true);
    expect(SlackMessageReplyParams.safeParse({ conversation: DM, thread_ts: null, text: 'ok', ...d }).success).toBe(true);
    expect(SlackMessageSendParams.safeParse({ conversation: 'slack:T0SYNTH01:U0ALEX001', text: 'hi', ...d }).success).toBe(true); // a DM (D-318)
    expect(SlackMessageSendParams.safeParse({ conversation: 'slack:T0SYNTH01:U0ALEX001,W0SAM0001', text: 'hi', ...d }).success).toBe(true);
    expect(SlackMessageReplyParams.safeParse({ conversation: 'slack:T0SYNTH01:U0ALEX001', thread_ts: null, text: 'hi', ...d }).success).toBe(false);
    expect(SlackMessageSendParams.safeParse({ conversation: 'C0RUNTIME1', text: 'hi', ...d }).success).toBe(false);
    expect(SlackMessageSendParams.safeParse({ conversation: CONV, text: '  \n ', ...d }).success).toBe(false);
    // Slack's own limit (40 000), nothing below it (D-319)
    expect(SlackMessageSendParams.safeParse({ conversation: CONV, text: 'x'.repeat(40_000), ...d }).success).toBe(true);
    expect(SlackMessageSendParams.safeParse({ conversation: CONV, text: 'x'.repeat(40_001), ...d }).success).toBe(false);
    expect(SlackMessageSendParams.safeParse({ conversation: CONV, text: 'hi', extra: 1, ...d }).success).toBe(false);
    // A message to a person names its Writer draft (D-334).
    expect(SlackMessageSendParams.safeParse({ conversation: CONV, text: 'hi' }).success).toBe(false);
    expect(SlackMessageReplyParams.safeParse({ conversation: CONV, thread_ts: THREAD, text: 'ok' }).success).toBe(false);
    expect(SlackReactionAddParams.safeParse({ conversation: CONV, message_ts: THREAD, emoji: 'thumbsup::skin-tone-3' }).success).toBe(true);
    expect(SlackReactionAddParams.safeParse({ conversation: CONV, message_ts: THREAD, emoji: ':thumbsup:' }).success).toBe(false);
  });

  it('client_msg_id is a stable UUID v4 of the idem key; the metadata marker carries the key', () => {
    const id = clientMsgId(IDEM);
    expect(id).toBe(clientMsgId(Buffer.from(IDEM)));
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(id).toBe('00112233-4455-4677-8899-aabbccddeeff');
    expect(clientMsgId(Buffer.alloc(32, 0xff))).not.toBe(id);
    expect(slackMetadata(IDEM)).toEqual({ event_type: 'sbrain_action', event_payload: { idem: IDEM.toString('hex') } });
  });

  it('escapes plain text for mrkdwn and back', () => {
    expect(slackEscape('a < b & c > d')).toBe('a &lt; b &amp; c &gt; d');
    expect(slackUnescape(slackEscape('<@U1> & &amp; > x'))).toBe('<@U1> & &amp; > x');
  });

  it('a reply goes in the thread of a channel ask, at the top level of an unthreaded DM (inverse of the thread key)', () => {
    const fixture = (name: string) => {
      const ev = (JSON.parse(readFileSync(new URL(`./fixtures/slack/${name}.json`, import.meta.url), 'utf8')) as
        { payload: { event: Record<string, unknown>; event_id: string } }).payload;
      return normalizeSlack(RawSlack.parse({ v: 1, via: 'events', team_id: TEAM, owner_user_id: OWNER, team_url: 'https://synthetic-example.slack.com/',
        channel: ev.event['channel'], channel_type: ev.event['channel_type'], event_id: ev.event_id, message: ev.event }))!;
    };
    for (const [name, want] of [['channel-message', THREAD], ['thread-reply', THREAD], ['owner-dm', null]] as const) {
      const n = fixture(name);
      expect(slackReplyTarget(n.conversation.key, n.threadKey), name).toEqual({ thread_ts: want });
    }
    expect(slackReplyTarget(DM, `${DM}:${THREAD}`)).toEqual({ thread_ts: THREAD }); // a threaded DM ask: in its thread
    expect(slackReplyTarget(CONV, `${DM}:${THREAD}`)).toBeNull();
    expect(slackReplyTarget(CONV, `${CONV}:nope`)).toBeNull();
  });
});

describe('Slack execute', () => {
  const params: SlackMessageReplyParams = { conversation: CONV, thread_ts: THREAD, text: 'Shipped &amp; tested.', draft_id: DRAFT_ID };
  /** The executor's draft lookup finds the Writer's text: the params' text unescaped (D-334). */
  const drafted = draftSql('Shipped & tested.');

  it('posts once with the markers and returns the connector object key; the result never holds the text', async () => {
    const fake = new FakeSlackSend();
    const r = await specs(fake).reply.execute(params, { sql: drafted, idemKey: IDEM, domain: 'work' });
    expect(fake.messages).toEqual([expect.objectContaining({ channel: 'C0RUNTIME1', thread_ts: THREAD, text: params.text,
      client_msg_id: clientMsgId(IDEM), metadata: slackMetadata(IDEM) })]);
    const ts = fake.messages[0]?.ts ?? '';
    expect(r).toEqual({ externalRef: `${CONV}:${ts}`, result: { channel: 'C0RUNTIME1', ts, thread_ts: THREAD } });
    expect(JSON.stringify(r.result)).not.toContain('Shipped');
  });

  it('refuses a text that is not the Writer\'s draft, or no draft, before any Slack call (D-334)', async () => {
    const fake = new FakeSlackSend();
    await expect(specs(fake).reply.execute(params, { sql: draftSql('Shipped and tested.'), idemKey: IDEM, domain: 'work' }))
      .rejects.toThrow(new NotSentError('not_a_writer_draft'));
    await expect(specs(fake).reply.execute(params, { sql: noRows, idemKey: IDEM, domain: 'work' }))
      .rejects.toThrow(new NotSentError('not_a_writer_draft'));
    expect(fake.authCalls + fake.posts).toBe(0);
  });

  it('fails cleanly, posting nothing: no token, the wrong workspace, auth.test down, a refusal', async () => {
    const run = (s: ActionSpec<SlackMessageReplyParams>) => s.execute(params, { sql: drafted, idemKey: IDEM, domain: 'work' });
    await expect(run(specs(null).reply)).rejects.toThrow(new NotSentError('slack_not_configured'));
    const other = new FakeSlackSend();
    other.team = 'T0OTHER01';
    await expect(run(specs(other).reply)).rejects.toThrow(new NotSentError('slack_wrong_workspace'));
    const down = new FakeSlackSend();
    down.readsFail = true;
    await expect(run(specs(down).reply)).rejects.toThrow(new NotSentError('slack_auth_failed'));
    const refused = new FakeSlackSend();
    refused.mode = 'rejected';
    await expect(run(specs(refused).reply)).rejects.toBeInstanceOf(NotSentError);
    for (const f of [other, down, refused]) expect(f.posts).toBe(0);
    // Ambiguous: a plain error (→ unknown), whether or not Slack posted.
    const lost = new FakeSlackSend();
    lost.mode = 'posted_then_error';
    const err = await run(specs(lost).reply).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(NotSentError);
  });

  it('asks auth.test once per process', async () => {
    const fake = new FakeSlackSend();
    const { reply, send } = specs(fake);
    await reply.execute(params, { sql: drafted, idemKey: IDEM, domain: 'work' });
    await send.execute({ conversation: CONV, text: 'two', draft_id: DRAFT_ID }, { sql: draftSql('two'), idemKey: Buffer.alloc(32, 1), domain: 'work' });
    expect(fake.authCalls).toBe(1);
  });

  it('is unavailable in the synthetic world; derive names the conversation key', () => {
    const { reply } = specs(new FakeSlackSend());
    const d = reply.derive(params, { domain: 'work' });
    expect(d.recipients).toEqual([CONV]);
    expect(reply.unavailable?.(params, d, { domain: 'synthetic' })).toBe('no_executor_for_domain');
    expect(reply.unavailable?.(params, d, { domain: 'work' })).toBeNull();
    expect(reply.render(params, d, { timeZone: 'UTC' })).toEqual([`Reply in Slack ${CONV} (in thread):`, '> Shipped &amp; tested.']);
  });

  it('reaction.add: already reacted is success; its ref names the message and the emoji', async () => {
    const fake = new FakeSlackSend();
    const m = fake.add({ channel: 'C0RUNTIME1', text: 'ship it?', user: 'U0ALEX001' });
    const p = { conversation: CONV, message_ts: m.ts, emoji: 'eyes' };
    const { react } = specs(fake);
    expect(await react.execute(p, { sql: noRows, idemKey: IDEM, domain: 'work' }))
      .toEqual({ externalRef: `${CONV}:${m.ts}:reaction:eyes`, result: { channel: 'C0RUNTIME1', ts: m.ts, emoji: 'eyes' } });
    await react.execute(p, { sql: noRows, idemKey: IDEM, domain: 'work' });
    expect(fake.posts).toBe(1);
  });
});

describe('Slack reconcile: a lookup, never a post', () => {
  const p = { conversation: CONV, thread_ts: THREAD, text: 'Shipped &amp; tested.', draft_id: DRAFT_ID };

  it('finds the message by its metadata marker, or by client_msg_id alone', async () => {
    const fake = new FakeSlackSend();
    fake.add({ channel: 'C0RUNTIME1', thread_ts: THREAD, text: 'unrelated', user: 'U0ALEX001' });
    const m = fake.add({ channel: 'C0RUNTIME1', thread_ts: THREAD, text: 'edited since', metadata: slackMetadata(IDEM) });
    expect(await specs(fake).reply.reconcile!(p, ctx())).toEqual({ status: 'sent', externalRef: `${CONV}:${m.ts}` });
    const f2 = new FakeSlackSend();
    const m2 = f2.add({ channel: 'C0RUNTIME1', thread_ts: THREAD, text: 'x', client_msg_id: clientMsgId(IDEM) });
    expect(await specs(f2).reply.reconcile!(p, ctx())).toEqual({ status: 'sent', externalRef: `${CONV}:${m2.ts}` });
    expect(fake.writes + f2.writes).toBe(0);
  });

  it('falls back to the owner\'s exact text when Slack keeps no marker, never to another send\'s message', async () => {
    const fake = new FakeSlackSend();
    fake.dropMarkers = true;
    fake.add({ channel: 'C0RUNTIME1', thread_ts: THREAD, text: p.text, user: 'U0ALEX001' }); // someone else's twin
    const mine = fake.add({ channel: 'C0RUNTIME1', thread_ts: THREAD, text: ` ${p.text}\n` });
    expect(await specs(fake).reply.reconcile!(p, ctx())).toEqual({ status: 'sent', externalRef: `${CONV}:${mine.ts}` });
    const f2 = new FakeSlackSend();
    f2.add({ channel: 'C0RUNTIME1', thread_ts: THREAD, text: p.text, metadata: slackMetadata(Buffer.alloc(32, 9)) }); // another send
    expect(await specs(f2).reply.reconcile!(p, ctx())).toEqual({ status: 'not_sent' });
  });

  it('a twin another execution recorded is that send\'s; two twins left are no verdict (D-268)', async () => {
    const fake = new FakeSlackSend();
    fake.dropMarkers = true;
    const theirs = fake.add({ channel: 'C0RUNTIME1', thread_ts: THREAD, text: p.text }); // another case's identical reply
    // The other send succeeded with this message as its external_ref: ours is absent (settled → not_sent), never theirs.
    const recorded = (async (strings: TemplateStringsArray) =>
      (strings.join('?').includes('executions') ? [{ external_ref: `${CONV}:${theirs.ts}` }] : [])) as never;
    expect(await specs(fake).reply.reconcile!(p, ctx({ sql: recorded }))).toEqual({ status: 'not_sent' });
    const mine = fake.add({ channel: 'C0RUNTIME1', thread_ts: THREAD, text: p.text });
    expect(await specs(fake).reply.reconcile!(p, ctx({ sql: recorded }))).toEqual({ status: 'sent', externalRef: `${CONV}:${mine.ts}` });
    // Neither recorded: two candidates that can't be told apart.
    expect(await specs(fake).reply.reconcile!(p, ctx())).toEqual({ status: 'unknown' });
    expect(fake.writes).toBe(0);
  });

  it('the text twin survives Slack wrapping a bare URL as link markup (D-268)', async () => {
    const fake = new FakeSlackSend();
    fake.dropMarkers = true;
    fake.rewriteLinks = true;
    const q = { conversation: CONV, thread_ts: THREAD, text: 'The fix: https://example.com/pr/12 (merged).', draft_id: DRAFT_ID };
    const posted = await fake.postMessage({ channel: 'C0RUNTIME1', text: q.text, threadTs: THREAD, clientMsgId: clientMsgId(IDEM),
      metadata: slackMetadata(IDEM) });
    expect(fake.messages.at(-1)?.text).toBe('The fix: <https://example.com/pr/12> (merged).');
    expect(await specs(fake).reply.reconcile!(q, ctx())).toEqual({ status: 'sent', externalRef: `${CONV}:${posted.ts}` });
    expect(slackComparable('see <https://a.example/x|a.example> and <mailto:a@b.example|a@b.example> <@U0ALEX001>'))
      .toBe('see https://a.example/x and mailto:a@b.example <@U0ALEX001>');
  });

  it('absent: not_sent once the settling window passed, unknown before it (a post in flight at a crash)', async () => {
    const fake = new FakeSlackSend();
    const now = new Date();
    expect(await specs(fake).reply.reconcile!(p, ctx({ startedAt: new Date(now.getTime() - SLACK_SETTLE_MS), now }))).toEqual({ status: 'not_sent' });
    expect(await specs(fake).reply.reconcile!(p, ctx({ startedAt: new Date(now.getTime() - SLACK_SETTLE_MS + 1), now }))).toEqual({ status: 'unknown' });
    expect(await specs(fake).reply.reconcile!(p, ctx({ startedAt: null, now }))).toEqual({ status: 'unknown' });
    expect(fake.writes).toBe(0);
  });

  it('a window too long to list, a read error, no token or another workspace: no verdict', async () => {
    const fake = new FakeSlackSend();
    fake.pageSize = 2;
    for (let i = 0; i < 12; i++) fake.add({ channel: 'C0RUNTIME1', text: `noise ${i}`, user: 'U0ALEX001' });
    const top = { conversation: CONV, text: 'not there', draft_id: DRAFT_ID };
    expect(await specs(fake).send.reconcile!(top, ctx())).toEqual({ status: 'unknown' }); // 5 pages of 2 < 12
    fake.pageSize = 200;
    expect(await specs(fake).send.reconcile!(top, ctx())).toEqual({ status: 'not_sent' });
    fake.readsFail = true;
    await expect(specs(fake).send.reconcile!(top, ctx())).rejects.toThrow(); // the gateway turns a throw into unknown
    expect(await specs(null).send.reconcile!(top, ctx())).toEqual({ status: 'unknown' });
    const other = new FakeSlackSend();
    other.team = 'T0OTHER01';
    expect(await specs(other).send.reconcile!(top, ctx())).toEqual({ status: 'unknown' });
    expect(fake.writes + other.writes).toBe(0);
  });

  it('the capture stream answers first: an echo already stored with the marker', async () => {
    const fake = new FakeSlackSend();
    fake.readsFail = true; // Slack can't be asked; the stored echo is enough
    const queries: string[] = [];
    const sql = (async (strings: TemplateStringsArray) => {
      queries.push(strings.join('?'));
      return [{ object_key: `${CONV}:1796116001.000001` }];
    }) as never;
    expect(await specs(fake).reply.reconcile!(p, ctx({ sql }))).toEqual({ status: 'sent', externalRef: `${CONV}:1796116001.000001` });
    expect(queries[0]).toMatch(/raw_inbound/);
  });

  it('reaction.add: the owner among the emoji\'s users → sent; absent and settled → not_sent', async () => {
    const fake = new FakeSlackSend();
    const m = fake.add({ channel: 'C0RUNTIME1', text: 'ship it?', user: 'U0ALEX001' });
    const r = { conversation: CONV, message_ts: m.ts, emoji: 'eyes' };
    const { react } = specs(fake);
    expect(await react.reconcile!(r, ctx())).toEqual({ status: 'not_sent' });
    expect(await react.reconcile!(r, ctx({ startedAt: new Date() }))).toEqual({ status: 'unknown' });
    await fake.addReaction('C0RUNTIME1', m.ts, 'eyes');
    expect(await react.reconcile!(r, ctx())).toEqual({ status: 'sent', externalRef: `${CONV}:${m.ts}:reaction:eyes` });
    await expect(react.reconcile!({ ...r, message_ts: '1700000000.000001' }, ctx())).rejects.toThrow();
  });
});

// ─────────────────────────────── through the gateway ───────────────────────────────

describe.skipIf(!TEST_DB_URL)('Slack sends through the gateway (live database)', () => {
  let db: FreshDb;
  let fake: FakeSlackSend;
  let now = new Date('2026-12-01T09:00:00Z');
  let dir: string;
  let deps: GateDeps;
  let n = 0;

  beforeAll(async () => {
    db = await freshDb();
    dir = mkdtempSync(join(tmpdir(), 'sbrain-slack-send-'));
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('cos', 'cos', 'step', '{}', ${'0'.repeat(64)})`;
  });
  afterAll(async () => {
    rmSync(dir, { recursive: true, force: true });
    await db.drop();
  });
  beforeEach(() => {
    fake = new FakeSlackSend();
    now = new Date('2026-12-01T09:00:00Z');
    deps = { registry: gateRegistry({ slack: { client: fake } }), timeZone: 'UTC', now: () => now, haltSentinel: join(dir, 'halt') };
  });

  /** A queued reply (D-241: executes by default), unique per call so its idem key is too. */
  async function queued(params: JsonObject = {}, d: GateDeps = deps) {
    const s = await openSession(db.sql, d, { agentId: 'cos', domain: 'work', originChannel: 'event' });
    n++;
    const p = await propose(db.sql, d, { sessionId: s.id, what: 'Answer Alex', why: 'He asked', recommend: 'Reply',
      idem: `slack-${n}`, actions: [await withDraft(db.sql, s.id, { type: 'slack.message.reply',
        params: { conversation: CONV, thread_ts: THREAD, text: `Reply ${n}.`, ...params } })] });
    if (!p.ok) throw new Error(`propose failed: ${p.reason}`);
    expect(p.status).toBe('approved');
    return p.actionIds[0] ?? '';
  }
  const exec = async (actionId: string) => (await db.sql<{ status: string; external_ref: string | null; error: string | null;
    idem_key: Buffer; result: JsonObject | null }[]>`
    SELECT status, external_ref, error, idem_key, result FROM executions WHERE action_id = ${actionId}`)[0];
  /** A crash after the claim: the row is `executing`, as phase 1 left it, and phase 2 never finished. */
  const crashAfterClaim = async (actionId: string) => {
    await db.sql`UPDATE executions SET status = 'executing', started_at = ${now} WHERE action_id = ${actionId}`;
    await db.sql`UPDATE actions SET status = 'executing' WHERE id = ${actionId}`;
  };

  it('a queued reply posts once; its external_ref is the echo\'s object key and its result holds no text', async () => {
    const id = await queued();
    const out = await runOutbox(db.sql, deps);
    const ts = fake.messages[0]?.ts ?? '';
    expect(out).toEqual([{ actionId: id, status: 'succeeded', externalRef: `${CONV}:${ts}` }]);
    expect(await exec(id)).toMatchObject({ status: 'succeeded', external_ref: `${CONV}:${ts}`, result: { channel: 'C0RUNTIME1', ts, thread_ts: THREAD } });
    expect(fake.messages[0]).toMatchObject({ client_msg_id: clientMsgId((await exec(id))!.idem_key), thread_ts: THREAD });
    expect(await runOutbox(db.sql, deps)).toEqual([]);
    expect(fake.posts).toBe(1);
    // What was posted is the Writer's draft: its text, unescaped, hashes to the draft's text_hash (D-334).
    const [d] = await db.sql<{ text_hash: Buffer }[]>`
      SELECT d.text_hash FROM message_drafts d JOIN actions a ON a.params->>'draft_id' = d.id::text WHERE a.id = ${id}`;
    expect(sha256(slackUnescape(fake.messages[0]?.text ?? ''))).toEqual(d?.text_hash);
  });

  it('a text that is not its draft\'s, or a draft that is gone, is refused and nothing is posted (D-334)', async () => {
    const s = await openSession(db.sql, deps, { agentId: 'cos', domain: 'work', originChannel: 'event' });
    const other = await withDraft(db.sql, s.id, { type: 'slack.message.reply', params: { conversation: CONV, thread_ts: THREAD, text: 'The draft.' } });
    const p = await propose(db.sql, deps, { sessionId: s.id, what: 'w', why: 'y', recommend: 'r', idem: 'edited',
      actions: [{ type: 'slack.message.reply', params: { ...other.params, text: 'The draft, edited.' } }] });
    if (!p.ok) throw new Error(p.reason);
    expect(await runOutbox(db.sql, deps)).toEqual([{ actionId: p.actionIds[0], status: 'failed', reason: 'not_sent' }]);
    expect(fake.posts + fake.authCalls).toBe(0);
  });

  it('two outbox runs at once post once', async () => {
    const id = await queued();
    await Promise.all([runOutbox(db.sql, deps), runOutbox(db.sql, deps), runOutbox(db.sql, deps)]);
    expect((await exec(id))?.status).toBe('succeeded');
    expect(fake.posts).toBe(1);
  });

  it('posted, then the reply was lost → unknown → reconcile finds it → succeeded, never re-posted', async () => {
    fake.mode = 'posted_then_error';
    const id = await queued();
    expect((await runOutbox(db.sql, deps)).map((o) => o.status)).toEqual(['unknown']);
    expect(await runOutbox(db.sql, deps)).toEqual([]);
    fake.mode = 'ok';
    fake.readsFail = true; // Slack still down for the lookup: stays unknown, nothing rewritten
    expect(await reconcileStuck(db.sql, deps)).toEqual([]);
    fake.readsFail = false;
    const [r] = await reconcileStuck(db.sql, deps);
    expect(r).toEqual({ actionId: id, status: 'succeeded', externalRef: `${CONV}:${fake.messages[0]?.ts}` });
    expect(fake.posts).toBe(1);
    expect(fake.writes).toBe(1);
  });

  it('ambiguous with nothing posted → unknown while settling → failed once settled; never re-posted', async () => {
    fake.mode = 'error_before_post';
    const id = await queued();
    expect((await runOutbox(db.sql, deps)).map((o) => o.status)).toEqual(['unknown']);
    expect(await reconcileStuck(db.sql, deps)).toEqual([]); // under the settling window: no verdict yet
    now = new Date(now.getTime() + SLACK_SETTLE_MS);
    expect(await reconcileStuck(db.sql, deps)).toEqual([{ actionId: id, status: 'failed', reason: 'reconcile:not_sent' }]);
    expect(fake.posts).toBe(0);
    expect(fake.writes).toBe(1);
  });

  it('a provable refusal fails at once; a missing token fails cleanly; the synthetic world is refused at propose', async () => {
    fake.mode = 'rejected';
    const id = await queued();
    expect(await runOutbox(db.sql, deps)).toEqual([{ actionId: id, status: 'failed', reason: 'not_sent' }]);
    const bare: GateDeps = { ...deps, registry: gateRegistry() };
    const id2 = await queued({}, bare);
    expect(await runOutbox(db.sql, bare)).toEqual([{ actionId: id2, status: 'failed', reason: 'not_sent' }]);
    const s = await openSession(db.sql, deps, { agentId: 'cos', domain: 'synthetic', originChannel: 'event' });
    expect(await propose(db.sql, deps, { sessionId: s.id, what: 'w', why: 'y', recommend: 'r',
      actions: [{ type: 'slack.message.send', params: { conversation: CONV, text: 'hi', draft_id: DRAFT_ID } }] }))
      .toMatchObject({ ok: false, denied: [{ seq: 0, reason: 'no_executor_for_domain' }] });
    expect(fake.posts).toBe(0);
  });

  it('crash after the claim (nothing posted): boot recovery waits out the settling window, then fails it', async () => {
    const id = await queued();
    await crashAfterClaim(id);
    const boot = await recoverAtBoot(db.sql, deps);
    expect(boot.reconciled).toEqual([{ actionId: id, status: 'unknown', reason: 'reconcile:unknown' }]);
    now = new Date(now.getTime() + SLACK_SETTLE_MS + 1);
    expect(await reconcileStuck(db.sql, deps)).toEqual([{ actionId: id, status: 'failed', reason: 'reconcile:not_sent' }]);
    expect(await runOutbox(db.sql, deps)).toEqual([]);
    expect(fake.posts).toBe(0);
  });

  it('crash after the post (the outcome never recorded): boot recovery finds the message → succeeded, never re-posted', async () => {
    const id = await queued();
    await crashAfterClaim(id);
    const idem = (await exec(id))!.idem_key;
    const posted = await fake.postMessage({ channel: 'C0RUNTIME1', text: 'Reply.', threadTs: THREAD, clientMsgId: clientMsgId(idem),
      metadata: slackMetadata(idem) });
    const boot = await recoverAtBoot(db.sql, deps);
    expect(boot.reconciled).toEqual([{ actionId: id, status: 'succeeded', externalRef: `${CONV}:${posted.ts}` }]);
    expect(await runOutbox(db.sql, deps)).toEqual([]);
    expect(fake.posts).toBe(1);
  });

  it('crash after the post, the echo already stored: the capture stream settles it even with Slack unreachable', async () => {
    await db.sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by)
                 VALUES ('slack-send', 'slack', ${`${TEAM}/${OWNER}`}, 'work', ARRAY['in'], 'active', 'owner') ON CONFLICT (id) DO NOTHING`;
    const id = await queued();
    await crashAfterClaim(id);
    const idem = (await exec(id))!.idem_key;
    await fake.postMessage({ channel: 'C0RUNTIME1', text: 'Reply.', threadTs: THREAD, clientMsgId: clientMsgId(idem), metadata: slackMetadata(idem) });
    const posted = fake.messages[fake.messages.length - 1]!;
    const payload = fake.echo(posted);
    const ev = normalizeSlack(payload)!;
    const [raw] = await db.sql<{ id: string }[]>`
      INSERT INTO raw_inbound (source_id, account, external_id, payload)
      VALUES ('slack-send', ${`${TEAM}/${OWNER}`}, ${`C0RUNTIME1:${posted.ts}`}, ${db.sql.json(payload as JsonObject)}) RETURNING id`;
    await db.sql`
      INSERT INTO events (raw_id, source_id, domain, direction, object_key, object_version, occurred_at, thread_key, text,
                          content_hash, origin, permalink)
      VALUES (${raw!.id}, 'slack-send', 'work', 'out', ${ev.objectKey}, 1, ${ev.occurredAt}, ${ev.threadKey}, ${ev.text},
              ${Buffer.from(ev.contentHash, 'hex')}, 'owner', ${ev.permalink})`;
    fake.readsFail = true;
    const boot = await recoverAtBoot(db.sql, deps);
    expect(boot.reconciled).toEqual([{ actionId: id, status: 'succeeded', externalRef: ev.objectKey }]);
    expect(fake.posts).toBe(1);
  });

  it('halted: nothing posts; the queued reply is not run after the halt', async () => {
    const id = await queued();
    writeFileSync(join(dir, 'halt'), '');
    try {
      expect(await runOutbox(db.sql, deps)).toEqual([{ actionId: id, status: 'skipped', reason: 'halted' }]);
    } finally {
      rmSync(join(dir, 'halt'));
    }
    expect(fake.posts).toBe(0);
    // Out of the way of the next tests (a real halt cancels it, G6: covered by gate.test.ts).
    await db.sql`UPDATE executions SET status = 'failed', error = 'test', finished_at = now() WHERE action_id = ${id}`;
  });

  it('a halt landing after the claim, during auth.test: nothing posts, the reply fails as the halt\'s cancellation (D-268, D-284)', async () => {
    const id = await queued();
    fake.onAuth = () => writeFileSync(join(dir, 'halt'), '');
    try {
      expect(await runOutbox(db.sql, deps)).toEqual([{ actionId: id, status: 'failed', reason: 'cancelled:halted' }]);
    } finally {
      rmSync(join(dir, 'halt'));
    }
    expect(fake.authCalls).toBe(1);
    expect(fake.writes).toBe(0);
  });

  it('the stuck sweep never settles a post still in flight in this process (D-268)', async () => {
    const id = await queued();
    let release = (): void => {};
    fake.hold = new Promise<void>((r) => { release = r; });
    const run = runOutbox(db.sql, deps);
    for (let i = 0; i < 400 && fake.writes === 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect(fake.writes).toBe(1);
    now = new Date(now.getTime() + 10 * 60_000); // past the 5-minute cutoff and the settling window (or a sim clock jump)
    expect(await reconcileStuck(db.sql, deps)).toEqual([]);
    expect((await exec(id))?.status).toBe('executing');
    release();
    const [out] = await run;
    expect(out).toEqual({ actionId: id, status: 'succeeded', externalRef: `${CONV}:${fake.messages[0]?.ts}` });
    expect(await exec(id)).toMatchObject({ status: 'succeeded', external_ref: `${CONV}:${fake.messages[0]?.ts}` });
    expect(fake.posts).toBe(1);
  });

  it('a send to people opens (or reuses) their DM and posts there once; reconcile finds it by the same DM (D-318)', async () => {
    const s = await openSession(db.sql, deps, { agentId: 'cos', domain: 'work', originChannel: 'event' });
    const to = `slack:${TEAM}:U0ALEX001`;
    const p = await propose(db.sql, deps, { sessionId: s.id, what: 'Write to Alex', why: 'y', recommend: 'r', idem: 'dm-alex',
      actions: [await withDraft(db.sql, s.id, { type: 'slack.message.send', params: { conversation: to, text: 'Hi Alex, a quick one.' } })] });
    if (!p.ok) throw new Error(p.reason);
    const [out] = await runOutbox(db.sql, deps);
    const dm = fake.dms.get('U0ALEX001') ?? '';
    expect(dm).toMatch(/^D/);
    expect(out).toEqual({ actionId: p.actionIds[0], status: 'succeeded', externalRef: `slack:${TEAM}:${dm}:${fake.messages.at(-1)?.ts}` });
    expect(fake.messages.at(-1)).toMatchObject({ channel: dm, text: 'Hi Alex, a quick one.' });
    // Reconcile of a send to people looks in the DM conversations.open returns (it posts nothing).
    const v = await specs(fake).send.reconcile!({ conversation: to, text: 'Hi Alex, a quick one.', draft_id: DRAFT_ID },
      ctx({ sql: db.sql, idemKey: (await exec(p.actionIds[0] ?? ''))?.idem_key ?? IDEM }));
    expect(v).toEqual({ status: 'sent', externalRef: `slack:${TEAM}:${dm}:${fake.messages.at(-1)?.ts}` });
    // conversations.open refused (no such user): nothing was posted, a clean failure.
    fake.openFails = true;
    const posts = fake.posts;
    await expect(specs(fake).send.execute({ conversation: `slack:${TEAM}:U0NOBODY1`, text: 'hi', draft_id: DRAFT_ID },
      { sql: draftSql('hi'), idemKey: IDEM, domain: 'work' }))
      .rejects.toBeInstanceOf(NotSentError);
    expect(fake.posts).toBe(posts);
    fake.openFails = false;
  });
});
