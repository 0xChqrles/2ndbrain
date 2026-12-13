// Gmail and Google Calendar (ROADMAP §16 step 5; D-364 to D-367), without a database: the OAuth helper, the pure
// normalizers, the MIME builder, the executors against scripted accounts, the login command and the brief's section.
// Made-up people and addresses only.

import { request } from 'node:http';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runGoogleCli } from '../src/cli/google.js';
import { GoogleApiError } from '../src/conn/google/api.js';
import { calendarItem, normalizeCalendar, zonedMidnight } from '../src/conn/google/calendar.js';
import { normalizeGmail, parseAddresses, replyAddressing, stripQuoted, htmlToText } from '../src/conn/google/gmail.js';
import { buildEmail, encodeHeader } from '../src/conn/google/mime.js';
import { authRequest, GoogleAuth, GoogleAuthExpiredError, parseClient, parseRedirect, readTokenFile, writeTokenFile,
  type FetchLike } from '../src/conn/google/oauth.js';
import { gateRegistry } from '../src/gate/actions.js';
import { calendarEventId } from '../src/gate/calendar.js';
import { gmailMessageId, parseNewEmailKey } from '../src/gate/gmail.js';
import { HaltedNotSentError, NotSentError } from '../src/gate/registry.js';
import { absorbConversation } from '../src/orch/absorb.js';
import { renderBrief, type BriefContent } from '../src/orch/brief.js';
import { DRAFT_ID, draftSql } from './support/drafts.js';
import { FakeCalendar, FakeGmail, gmailMessage, OWNER, parseRaw } from './support/google-mock.js';

const T = new Date('2026-12-09T09:00:00Z');
const CLIENT = { installed: { client_id: 'cid-123.apps.googleusercontent.com', client_secret: 'secret-xyz', redirect_uris: ['http://localhost'] } };

function fakeFetch(routes: Record<string, (body: string) => { status: number; body: unknown }>): FetchLike & { calls: string[] } {
  const calls: string[] = [];
  const f = (async (url: string, init: { body?: string }) => {
    calls.push(url);
    const key = Object.keys(routes).find((k) => url.startsWith(k));
    const r = key ? routes[key]!(init.body ?? '') : { status: 404, body: {} };
    return { status: r.status, text: async () => JSON.stringify(r.body) };
  }) as unknown as FetchLike & { calls: string[] };
  f.calls = calls;
  return f;
}

// ─────────────────────────────── OAuth ───────────────────────────────

describe('Google sign-in (D-364)', () => {
  it('reads the console JSON of a desktop or web client, or a bare pair', () => {
    expect(parseClient(JSON.stringify(CLIENT))).toEqual({ clientId: 'cid-123.apps.googleusercontent.com', clientSecret: 'secret-xyz' });
    expect(parseClient(JSON.stringify({ web: { client_id: 'w', client_secret: 's' } }))).toEqual({ clientId: 'w', clientSecret: 's' });
    expect(parseClient(JSON.stringify({ client_id: 'b', client_secret: 'c' }))).toEqual({ clientId: 'b', clientSecret: 'c' });
  });

  it('asks for offline access, the consent screen, Gmail and Calendar, with PKCE', () => {
    const r = authRequest(parseClient(JSON.stringify(CLIENT)), 'http://127.0.0.1:8793/', { loginHint: OWNER, random: (n) => Buffer.alloc(n, 1) });
    const u = new URL(r.url);
    expect(u.origin + u.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(u.searchParams.get('access_type')).toBe('offline');
    expect(u.searchParams.get('prompt')).toBe('consent');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('scope')).toContain('https://www.googleapis.com/auth/gmail.modify');
    expect(u.searchParams.get('scope')).toContain('https://www.googleapis.com/auth/calendar');
    expect(u.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:8793/');
    expect(u.searchParams.get('login_hint')).toBe(OWNER);
    expect(u.searchParams.get('state')).toBe(r.state);
  });

  it('requests only read-only Gmail for the offline retrospective', () => {
    const req = authRequest(parseClient(JSON.stringify(CLIENT)), 'http://127.0.0.1:8793/', { mailOnly: true });
    const q = new URL(req.url).searchParams;
    expect(q.get('scope')).toBe('https://www.googleapis.com/auth/gmail.readonly');
    expect(q.get('include_granted_scopes')).toBe('false');
  });

  it('takes the pasted redirect address, its query, or the bare code', () => {
    expect(parseRedirect('http://127.0.0.1:8793/?state=abc&code=4/0Abc-def&scope=x')).toEqual({ code: '4/0Abc-def', state: 'abc' });
    expect(parseRedirect('code=4/0Abc-def&state=s')).toEqual({ code: '4/0Abc-def', state: 's' });
    expect(parseRedirect(' 4/0AbcdefghijKL ')).toEqual({ code: '4/0AbcdefghijKL', state: null });
    expect(parseRedirect('http://127.0.0.1:8793/?error=access_denied')).toEqual({ error: 'access_denied' });
    expect(parseRedirect('nope')).toEqual({ error: 'not_a_code' });
  });

  it('refreshes once per token lifetime; invalid_grant is a dead sign-in', async () => {
    let n = 0;
    const f = fakeFetch({ 'https://oauth2.googleapis.com/token': () => ({ status: 200, body: { access_token: `at${++n}`, expires_in: 3600 } }) });
    let now = 0;
    const a = new GoogleAuth('perso', OWNER, parseClient(JSON.stringify(CLIENT)), 'rt', f, () => now);
    expect(await a.accessToken()).toBe('at1');
    expect(await a.accessToken()).toBe('at1');
    now = 3600_000;
    expect(await a.accessToken()).toBe('at2');
    const dead = new GoogleAuth('perso', OWNER, parseClient(JSON.stringify(CLIENT)), 'rt',
      fakeFetch({ 'https://oauth2.googleapis.com/token': () => ({ status: 400, body: { error: 'invalid_grant' } }) }));
    await expect(dead.accessToken()).rejects.toBeInstanceOf(GoogleAuthExpiredError);
  });

  it('writes the sign-in 0600 and reads it back', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'sbrain-google-')), 'google');
    const path = await writeTokenFile(dir, { v: 1, label: 'perso', email: OWNER, client_id: 'c', refresh_token: 'r', scopes: ['s'], created_at: T.toISOString() });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect((await readTokenFile(dir, 'perso')).email).toBe(OWNER);
  });

  it('`sbrain google login`: the pasted address is exchanged, the scopes checked, the sign-in written', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'sbrain-google-')), 'google');
    const out: string[] = [];
    const f = fakeFetch({
      'https://oauth2.googleapis.com/token': (body) => {
        const p = new URLSearchParams(body);
        expect(p.get('code')).toBe('4/0good-code');
        expect(p.get('code_verifier')).toBeTruthy();
        return { status: 200, body: { access_token: 'at', expires_in: 3600, refresh_token: 'rt-1',
          scope: 'openid https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/calendar' } };
      },
      'https://gmail.googleapis.com/gmail/v1/users/me/profile': () => ({ status: 200, body: { emailAddress: 'Owner@Example.com', historyId: '1' } }),
    });
    const port = 20000 + Math.floor(Math.random() * 20000);
    const code = await runGoogleCli(['login', 'perso', '--port', String(port)], { tokenDir: dir, fetcher: f,
      readCred: async (n) => { if (n === 'google-oauth-client') return JSON.stringify(CLIENT); throw new Error('none'); },
      ask: async () => {
        const url = out.join('\n').match(/https:\/\/accounts\.google\.com\S+/)?.[0] ?? '';
        const state = new URL(url).searchParams.get('state');
        return `http://127.0.0.1:${port}/?state=${state}&code=4/0good-code&scope=x`;
      } }, { out: (l) => out.push(l), err: (l) => out.push(`ERR ${l}`) });
    expect(code, out.join('\n')).toBe(0);
    const file = await readTokenFile(dir, 'perso');
    expect(file).toMatchObject({ email: OWNER, refresh_token: 'rt-1', client_id: CLIENT.installed.client_id });
  });

  it('`sbrain google login`: the browser\'s redirect through a tunnel finishes it by itself; a missing scope saves nothing', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'sbrain-google-')), 'google');
    const out: string[] = [];
    const f = fakeFetch({
      'https://oauth2.googleapis.com/token': () => ({ status: 200, body: { access_token: 'at', expires_in: 3600, refresh_token: 'rt',
        scope: 'https://www.googleapis.com/auth/gmail.modify' } }),
    });
    const port = 20000 + Math.floor(Math.random() * 20000);
    const code = await runGoogleCli(['login', 'work', '--port', String(port)], { tokenDir: dir, fetcher: f,
      readCred: async () => JSON.stringify(CLIENT),
      ask: (_p, signal) => new Promise((_resolve, reject) => {
        const url = out.join('\n').match(/https:\/\/accounts\.google\.com\S+/)?.[0] ?? '';
        const state = new URL(url).searchParams.get('state') ?? '';
        request(`http://127.0.0.1:${port}/?state=${state}&code=4/0tunnel`, (res) => res.resume()).end();
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      }) }, { out: (l) => out.push(l), err: (l) => out.push(`ERR ${l}`) });
    expect(code).toBe(1);
    expect(out.join('\n')).toMatch(/did not grant https:\/\/www.googleapis.com\/auth\/calendar/);
    await expect(readTokenFile(dir, 'work')).rejects.toThrow();
  });
});

// ─────────────────────────────── Gmail: normalize ───────────────────────────────

const ASK = gmailMessage({ id: 'm1', threadId: 'th1', at: T, from: 'Alice Martin <alice@example.org>', to: `Owner <${OWNER}>`,
  cc: 'bob@example.org', subject: 'Budget Q1', attachment: 'budget.pdf',
  text: 'Hi,\r\n\r\nCan you send me the Q1 numbers by Friday?\r\n\r\nAlice\r\n\r\nOn Mon, 7 Dec 2026 at 10:02, Owner <owner@example.com> wrote:\r\n> earlier text\r\n> more' });

describe('normalizeGmail (D-365)', () => {
  it('an email to the owner: a thread, its author, the new text without the quote, the subject as title', () => {
    const n = normalizeGmail({ v: 1, label: 'perso', owner: OWNER, message: ASK });
    expect(n).toMatchObject({ kind: 'message', objectKey: 'gmail:perso:m1', objectVersion: 1, direction: 'in',
      threadKey: 'gmail:perso:th1', conversation: { key: 'gmail:perso:th1', type: 'email', title: 'Budget Q1' },
      author: { kind: 'email', id: 'alice@example.org' }, authorName: 'Alice Martin', mentionsOwner: true,
      badges: ['attachment'], noTriage: null, ownEcho: false, occurredAt: T.toISOString() });
    expect(n.text).toBe('Hi,\n\nCan you send me the Q1 numbers by Friday?\n\nAlice');
  });

  it('a list or Bcc copy is email_list; the owner\'s sent mail is out; promotions are never triaged', () => {
    const list = normalizeGmail({ v: 1, label: 'perso', owner: OWNER, message: gmailMessage({ id: 'm2', at: T, from: 'news@example.org',
      to: 'members@lists.example.org', subject: 'Weekly', text: 'News' }) });
    expect(list.conversation.type).toBe('email_list');
    expect(list.mentionsOwner).toBe(false);
    const promo = normalizeGmail({ v: 1, label: 'perso', owner: OWNER, message: gmailMessage({ id: 'm3', at: T, from: 'shop@example.org',
      to: OWNER, subject: '-50%', text: 'Sale', labels: ['INBOX', 'CATEGORY_PROMOTIONS'] }) });
    expect(promo.noTriage).toBe('promotions');
    const sent = normalizeGmail({ v: 1, label: 'perso', owner: OWNER, message: gmailMessage({ id: 'm4', at: T, from: `Owner <${OWNER}>`,
      to: 'alice@example.org', subject: 'Re: Budget Q1', text: 'Here they are.', labels: ['SENT'], extra: { 'X-Sbrain-Idem': 'ab' } }) });
    expect(sent).toMatchObject({ direction: 'out', ownEcho: true, conversation: { type: 'email' } });
  });

  it('an HTML-only email reads as text; an empty body falls back to the subject', () => {
    const m = gmailMessage({ id: 'm5', at: T, from: 'a@example.org', to: OWNER, subject: 'Hello', text: '' });
    m.payload = { mimeType: 'text/html', headers: m.payload.headers, body: { data: Buffer.from('<p>Hi&nbsp;there</p><br>See <b>you</b><blockquote>old</blockquote>').toString('base64url') } };
    expect(normalizeGmail({ v: 1, label: 'p', owner: OWNER, message: m }).text).toBe('Hi there\n\nSee you');
    const empty = gmailMessage({ id: 'm6', at: T, from: 'a@example.org', to: OWNER, subject: 'Only a subject', text: '' });
    expect(normalizeGmail({ v: 1, label: 'p', owner: OWNER, message: empty }).text).toBe('Only a subject');
  });

  it('cuts French and Outlook reply headers, keeps a forward', () => {
    expect(stripQuoted('Ok pour moi.\n\nLe lun. 7 déc. 2026 à 10:02, Alice <a@example.org> a écrit :\n> avant')).toBe('Ok pour moi.');
    expect(stripQuoted('Done.\n\n-----Original Message-----\nFrom: x')).toBe('Done.');
    expect(stripQuoted('Sure\n\nFrom: Alice <a@example.org>\nSent: Monday\nTo: me\n\nold')).toBe('Sure');
    expect(stripQuoted('FYI\n\n---------- Forwarded message ---------\nFrom: x\n\nthe content')).toContain('the content');
    expect(stripQuoted('Yes\n\nOn Tue, 8 Dec 2026 at 10:02, A Long Name <a@example.org>\nwrote:\n> x')).toBe('Yes');
    expect(htmlToText('<style>p{}</style><ul><li>one</li><li>two</li></ul>')).toBe('• one\n• two\n');
  });

  it('parses address lists with quoted names and encoded words', () => {
    expect(parseAddresses('"Martin, Alice" <Alice@Example.org>, bob@example.org, =?UTF-8?B?w4lsb2RpZQ==?= <e@example.org>')).toEqual([
      { name: 'Martin, Alice', email: 'alice@example.org' }, { name: null, email: 'bob@example.org' }, { name: 'Élodie', email: 'e@example.org' }]);
  });

  it('a reply goes to the sender and everyone else on it, never the owner, in the thread, Re: once', () => {
    const a = replyAddressing({ v: 1, label: 'perso', owner: OWNER, message: ASK });
    expect(a).toEqual({ account: 'perso', thread_id: 'th1', to: ['alice@example.org'], cc: ['bob@example.org'], subject: 'Re: Budget Q1',
      in_reply_to: '<m1@mail.example.org>', references: '<m1@mail.example.org>' });
    const own = replyAddressing({ v: 1, label: 'perso', owner: OWNER, message: gmailMessage({ id: 'm7', at: T, from: OWNER,
      to: 'carol@example.org', subject: 'RE: plan', text: 'x', labels: ['SENT'] }) });
    expect(own).toMatchObject({ to: ['carol@example.org'], cc: [], subject: 'RE: plan' });
  });
});

// ─────────────────────────────── Calendar: normalize ───────────────────────────────

const cal = { id: OWNER, summary: OWNER, time_zone: 'Europe/Paris', primary: true };
const MEETING = { id: 'ev1', status: 'confirmed', updated: '2026-12-01T08:00:00.000Z', summary: 'Point budget',
  start: { dateTime: '2026-12-09T10:00:00+01:00' }, end: { dateTime: '2026-12-09T11:00:00+01:00' }, iCalUID: 'ev1@google.com',
  organizer: { email: 'alice@example.org', displayName: 'Alice Martin' }, location: 'Salle 2', hangoutLink: 'https://meet.example.org/abc',
  attendees: [{ email: OWNER, self: true, responseStatus: 'needsAction' }, { email: 'alice@example.org', displayName: 'Alice Martin',
    responseStatus: 'accepted', organizer: true }, { email: 'room@resource.example.org', resource: true }] };

describe('normalizeCalendar (D-366)', () => {
  it('an event is stored at its start, never triaged, with a readable text', () => {
    const n = normalizeCalendar({ v: 1, label: 'perso', owner: OWNER, calendar: cal, event: MEETING });
    expect(n).toMatchObject({ kind: 'message', objectKey: `gcal:perso:${OWNER}:ev1`, direction: 'in', noTriage: 'calendar',
      occurredAt: '2026-12-09T09:00:00.000Z', conversation: { key: `gcal:perso:${OWNER}`, type: 'calendar' },
      author: { kind: 'email', id: 'alice@example.org' }, threadKey: `gcal:perso:${OWNER}:ev1` });
    expect(n.objectVersion).toBe(Math.floor(Date.parse('2026-12-01T08:00:00Z') / 1000));
    expect(n.text).toContain('When: 2026-12-09 10:00–11:00 (Europe/Paris)');
    expect(n.text).toContain('With: Alice Martin <alice@example.org> (accepted)');
    expect(n.text).toContain("The owner's answer: needsAction");
    const i = calendarItem({ v: 1, label: 'perso', owner: OWNER, calendar: cal, event: MEETING });
    expect(i.attendees).toHaveLength(1); // the room is not a person
    expect(i.video).toBe('https://meet.example.org/abc');
  });

  it('an all-day event starts at midnight in its zone; a cancellation is the delete version', () => {
    expect(zonedMidnight('2026-12-09', 'Europe/Paris').toISOString()).toBe('2026-12-08T23:00:00.000Z');
    expect(zonedMidnight('2026-07-01', 'America/New_York').toISOString()).toBe('2026-07-01T04:00:00.000Z');
    const day = normalizeCalendar({ v: 1, label: 'perso', owner: OWNER, calendar: cal, event: { id: 'd1', summary: 'Off',
      start: { date: '2026-12-09' }, end: { date: '2026-12-10' }, organizer: { email: OWNER, self: true } } });
    expect(day).toMatchObject({ occurredAt: '2026-12-08T23:00:00.000Z', direction: 'out' });
    const gone = normalizeCalendar({ v: 1, label: 'perso', owner: OWNER, calendar: cal, event: { id: 'ev1', status: 'cancelled',
      updated: '2026-12-02T00:00:00Z', originalStartTime: { dateTime: '2026-12-09T10:00:00+01:00' } } });
    expect(gone).toMatchObject({ kind: 'delete', objectVersion: 2_147_483_647, text: null });
  });
});

// ─────────────────────────────── the email the executor builds ───────────────────────────────

describe('outgoing email (D-367)', () => {
  it('UTF-8, base64 body, encoded subject, threading headers; the Message-ID and event id come from the idem key', () => {
    const raw = buildEmail({ to: ['alice@example.org'], cc: [], subject: 'Re: Café à 10h', text: 'Bonjour,\nÇa marche.',
      messageId: '<sbrain.ab@example.com>', inReplyTo: '<m1@mail.example.org>', references: '<m1@mail.example.org>',
      headers: { 'X-Sbrain-Idem': 'ab' } });
    expect(raw).toMatch(/^To: alice@example.org\r\nSubject: =\?UTF-8\?B\?/);
    expect(raw).toContain('In-Reply-To: <m1@mail.example.org>');
    const back = parseRaw(Buffer.from(raw).toString('base64url'));
    expect(back.text).toBe('Bonjour,\r\nÇa marche.');
    expect(encodeHeader('plain')).toBe('plain');
    const key = Buffer.alloc(32, 0xab);
    expect(gmailMessageId(key, OWNER)).toBe(`<sbrain.${'ab'.repeat(20)}@example.com>`);
    expect(calendarEventId(key)).toMatch(/^[0-9a-v]{32}$/);
    expect(calendarEventId(key)).toBe(calendarEventId(Buffer.alloc(32, 0xab)));
  });

  it('a new email\'s conversation key names its people', () => {
    expect(parseNewEmailKey('gmail:perso:to:Alice@Example.org,bob@example.org:cc:carol@example.org'))
      .toEqual({ account: 'perso', to: ['alice@example.org', 'bob@example.org'], cc: ['carol@example.org'] });
    expect(parseNewEmailKey('gmail:perso:th1')).toBeNull();
    expect(parseNewEmailKey('gmail:perso:to:not-an-address')).toBeNull();
  });
});

// ─────────────────────────────── the executors ───────────────────────────────

function gmailRegistry(fake: FakeGmail, calendar = new FakeCalendar()) {
  return gateRegistry({ google: { account: async (label) => {
    if (label !== 'perso') throw new GoogleAuthExpiredError('no sign-in');
    return { label, email: OWNER, gmail: fake, calendar };
  } } });
}
const REPLY = { account: 'perso', thread_id: 'th1', to: ['alice@example.org'], cc: ['bob@example.org'], subject: 'Re: Budget Q1',
  in_reply_to: '<m1@mail.example.org>', references: '<m1@mail.example.org>', text: 'Here are the Q1 numbers.', draft_id: DRAFT_ID };
const ctx = (text: string, o: { halted?: boolean } = {}) => ({ sql: draftSql(text), idemKey: Buffer.alloc(32, 7), domain: 'personal',
  halted: async () => o.halted === true });
const rctx = (startedAt: Date, now: Date) => ({ sql: (async () => []) as never, idemKey: Buffer.alloc(32, 7), domain: 'personal', startedAt, now });

describe('Gmail executors (D-367)', () => {
  it('a reply is sent once in its thread with the key in its headers; reconcile finds it in Sent', async () => {
    const fake = new FakeGmail();
    const spec = gmailRegistry(fake).get('gmail.message.reply')!;
    const p = spec.schema.parse(REPLY);
    const r = await spec.execute(p, ctx(REPLY.text));
    expect(r.externalRef).toMatch(/^gmail:perso:s\d+$/);
    expect(fake.sends).toHaveLength(1);
    expect(fake.sends[0]!.threadId).toBe('th1');
    const { headers } = parseRaw(fake.sends[0]!.raw);
    expect(headers.find((h) => h.name === 'X-Sbrain-Idem')?.value).toBe('07'.repeat(32));
    expect(headers.find((h) => h.name === 'Cc')?.value).toBe('bob@example.org');
    expect(spec.derive(p, { domain: 'personal' }).recipients).toEqual(['gmail:perso:th1', 'email:alice@example.org', 'email:bob@example.org']);
    expect(await spec.reconcile!(p, rctx(fake.now(), fake.now()))).toEqual({ status: 'sent', externalRef: r.externalRef });
  });

  it('refuses a text that is not the draft\'s, and a halt after the sign-in was read; sends nothing', async () => {
    const fake = new FakeGmail();
    const spec = gmailRegistry(fake).get('gmail.message.reply')!;
    const p = spec.schema.parse(REPLY);
    await expect(spec.execute(p, ctx('another text'))).rejects.toBeInstanceOf(NotSentError);
    await expect(spec.execute(p, ctx(REPLY.text, { halted: true }))).rejects.toBeInstanceOf(HaltedNotSentError);
    await expect(spec.execute(spec.schema.parse({ ...REPLY, account: 'work' }), ctx(REPLY.text))).rejects.toThrow(/google_auth_failed/);
    expect(fake.sends).toHaveLength(0);
  });

  it('a 4xx is not sent; a lost answer is unknown, then reconciled sent; nothing found is not_sent only after the settling window', async () => {
    const fake = new FakeGmail();
    const spec = gmailRegistry(fake).get('gmail.message.send')!;
    const p = spec.schema.parse({ account: 'perso', to: ['carol@example.org'], cc: [], subject: 'Hello', text: 'Hi Carol', draft_id: DRAFT_ID });
    fake.failNextSend = new GoogleApiError(400, 'invalidArgument', 'gmail send');
    await expect(spec.execute(p, ctx('Hi Carol'))).rejects.toBeInstanceOf(NotSentError);
    fake.failNextSend = new GoogleApiError(503, 'backendError', 'gmail send');
    const e503 = await spec.execute(p, ctx('Hi Carol')).catch((e: unknown) => e);
    expect(e503).not.toBeInstanceOf(NotSentError); // maybe sent: unknown
    const start = fake.now();
    expect(await spec.reconcile!(p, rctx(start, new Date(start.getTime() + 30_000)))).toEqual({ status: 'unknown' });
    expect(await spec.reconcile!(p, rctx(start, new Date(start.getTime() + 3 * 60_000)))).toEqual({ status: 'not_sent' });
    fake.loseAnswer = true;
    const lost = await spec.execute(p, ctx('Hi Carol')).catch((e: unknown) => e);
    expect(lost).not.toBeInstanceOf(NotSentError);
    const v = await spec.reconcile!(p, rctx(start, new Date(start.getTime() + 3 * 60_000)));
    expect(v).toMatchObject({ status: 'sent' });
  });

  it('archives and labels a thread by label names; reconcile reads the labels', async () => {
    const fake = new FakeGmail();
    fake.add(gmailMessage({ id: 'm1', threadId: 'th1', at: T, from: 'a@example.org', to: OWNER, subject: 's', text: 't', labels: ['INBOX', 'UNREAD'] }));
    const spec = gmailRegistry(fake).get('gmail.thread.modify')!;
    const p = spec.schema.parse({ account: 'perso', thread_id: 'th1', add: ['Clients'], remove: ['INBOX', 'UNREAD'] });
    await spec.execute(p, ctx(''));
    expect(fake.messages[0]!.labelIds).toEqual(['Label_7']);
    expect(await spec.reconcile!(p, rctx(T, T))).toMatchObject({ status: 'sent' });
    await expect(spec.execute(spec.schema.parse({ ...p, add: ['Nope'] }), ctx(''))).rejects.toThrow(/unknown_label/);
  });
});

describe('Calendar executors (D-367)', () => {
  const CREATE = { account: 'perso', calendar_id: 'primary', summary: 'Déjeuner', description: null, location: null,
    start: '2026-12-10T12:30:00+01:00', end: '2026-12-10T13:30:00+01:00', time_zone: null, attendees: ['Alice@example.org'], video: true,
    send_updates: 'all' };

  it('creates under the id from the key; a second insert (409) is the same event; reconcile finds it', async () => {
    const calendar = new FakeCalendar();
    const spec = gmailRegistry(new FakeGmail(), calendar).get('calendar.event.create')!;
    const p = spec.schema.parse(CREATE);
    expect(p['attendees']).toEqual(['alice@example.org']);
    const r = await spec.execute(p, ctx(''));
    const id = calendarEventId(Buffer.alloc(32, 7));
    expect(r.externalRef).toBe(`gcal:perso:primary:${id}`);
    expect((await calendar.getEvent('primary', id))?.['conferenceData']).toBeDefined();
    expect((await spec.execute(p, ctx(''))).externalRef).toBe(r.externalRef);
    expect(calendar.store.get('primary')).toHaveLength(1);
    expect(await spec.reconcile!(p, rctx(T, T))).toEqual({ status: 'sent', externalRef: r.externalRef });
    const other = { ...rctx(T, new Date(T.getTime() + 3 * 60_000)), idemKey: Buffer.alloc(32, 8) };
    expect(await spec.reconcile!(p, other)).toEqual({ status: 'not_sent' });
    expect(() => spec.schema.parse({ ...CREATE, end: '2026-12-11' })).toThrow();
  });

  it('moves an event (the guests keep their answers) and answers an invitation; reconcile checks the values', async () => {
    const calendar = new FakeCalendar();
    calendar.put('primary', { ...MEETING });
    const reg = gmailRegistry(new FakeGmail(), calendar);
    const move = reg.get('calendar.event.update')!;
    const mp = move.schema.parse({ account: 'perso', calendar_id: 'primary', event_id: 'ev1', start: '2026-12-09T14:00:00+01:00',
      end: '2026-12-09T15:00:00+01:00', attendees: ['alice@example.org', 'dan@example.org'], send_updates: 'all' });
    expect(mp['summary']).toBeNull();
    await move.execute(mp, ctx(''));
    const moved = (await calendar.getEvent('primary', 'ev1'))!;
    expect((moved['start'] as { dateTime: string }).dateTime).toBe('2026-12-09T14:00:00+01:00');
    const att = moved['attendees'] as { email: string; responseStatus?: string; self?: boolean }[];
    expect(att.find((a) => a.email === 'alice@example.org')?.responseStatus).toBe('accepted');
    expect(att.some((a) => a.self === true)).toBe(true);
    expect(await move.reconcile!(mp, rctx(T, T))).toMatchObject({ status: 'sent' });

    const answer = reg.get('calendar.event.respond')!;
    const ap = answer.schema.parse({ account: 'perso', calendar_id: 'primary', event_id: 'ev1', response: 'accepted', comment: null, send_updates: 'all' });
    expect(await answer.reconcile!(ap, rctx(T, T))).toEqual({ status: 'unknown' }); // not yet, inside the settling window
    await answer.execute(ap, ctx(''));
    expect(await answer.reconcile!(ap, rctx(T, T))).toMatchObject({ status: 'sent' });
    calendar.failNext = new GoogleApiError(500, 'backendError', 'calendar events.patch');
    const err = await answer.execute(answer.schema.parse({ ...ap, response: 'declined' }), ctx('')).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(NotSentError); // a 5xx may have landed: unknown
  });
});

// ─────────────────────────────── the brief, absorb ───────────────────────────────

describe('the brief\'s "Aujourd\'hui" section (D-366)', () => {
  it('lists today\'s meetings first, in French, one per line', () => {
    const b: BriefContent = { date: '2026-12-09', timeZone: 'Europe/Paris', now: T, since: new Date(T.getTime() - 86_400_000), synthetic: false,
      dueMe: [], newCommitments: [], asks: [], confirmable: [], more: { newCommitments: 0, asks: 0, confirmable: 0 },
      counts: { unrouted: 0, briefed: 0, briefedWhat: [], silent: 0, events: 3, failures: 0, tokens: 0, lastNeeded: null }, lanes: [],
      today: [{ when: 'Toute la journée', title: 'Salon', with: null, answer: null },
        { when: '10:00–11:00', title: 'Point budget', with: 'Alice Martin, Bob +2', answer: 'pending' }] };
    const text = renderBrief(b).text;
    expect(text.split('\n\n')[1]).toBe("📅 Aujourd'hui (2)\n• Toute la journée · Salon\n• 10:00–11:00 · Point budget — avec Alice Martin, Bob +2 (pas encore répondu)");
    expect(renderBrief({ ...b, today: [] }).text).not.toContain("Aujourd'hui");
  });
});

describe('absorb of a mailbox (D-365)', () => {
  it('reads a Gmail thread as its whole mailbox, other keys as themselves', () => {
    expect(absorbConversation('gmail:perso:18c0ffee')).toBe('gmail:perso');
    expect(absorbConversation('slack:T01:C02')).toBe('slack:T01:C02');
    expect(absorbConversation(`gcal:perso:${OWNER}`)).toBe(`gcal:perso:${OWNER}`);
  });
});
