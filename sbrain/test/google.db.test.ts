// Gmail and Google Calendar on a live database (ROADMAP §16 step 5; D-364 to D-367): the connectors store what the
// scripted accounts hold, orch routes it (triaged, absorbed, stored only, own echo), a Writer draft answers an email
// in its thread, the agenda and the dead sign-in alert. Made-up people and addresses only. Runs only with
// SBRAIN_TEST_DATABASE_URL.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { syncCalendar } from '../src/conn/google/calendar-connector.js';
import { GoogleApiError as MailError } from '../src/conn/google/api.js';
import { mailboxReader, importMailbox, runGmailConnector, syncHistory } from '../src/conn/google/gmail-connector.js';
import { GoogleAuthExpiredError } from '../src/conn/google/oauth.js';
import type { GoogleSource } from '../src/conn/google/account.js';
import { createLogger } from '../src/core/log.js';
import { gateRegistry } from '../src/gate/actions.js';
import { draftMessage, replyTarget, sendTarget } from '../src/gate/drafts.js';
import { openSession, type GateDeps } from '../src/gate/gateway.js';
import { addSource } from '../src/gate/sources.js';
import { evaluateAlerts } from '../src/ops/alerts.js';
import { agenda, localDay } from '../src/orch/calendar.js';
import { replayRecords, extractionPages } from '../src/orch/rebuild-history.js';
import { selectMail } from '../src/orch/rebuild-mail.js';
import { normalizeStage, routeStage } from '../src/orch/stages.js';
import type { OrchDeps } from '../src/orch/support.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { FakeCalendar, FakeGmail, gmailMessage, OWNER } from './support/google-mock.js';

const ACTIVATED = new Date('2026-12-05T00:00:00Z');
const T = new Date('2026-12-09T08:00:00Z');
const log = createLogger('test');

describe.skipIf(!TEST_DB_URL)('Gmail and Calendar through the pipeline (live database)', () => {
  let db: FreshDb;
  const gate: GateDeps = { registry: gateRegistry(), timeZone: 'Europe/Paris', now: () => T };
  let deps: OrchDeps;
  const mail: GoogleSource = { id: 'perso-mail', label: 'perso', email: OWNER, readScope: {} };
  const cal: GoogleSource = { id: 'perso-cal', label: 'perso', email: OWNER, readScope: {} };

  beforeAll(async () => {
    db = await freshDb();
    await seedWorld(db.sql, await loadWorld(DEFAULT_WORLD_DIR));
    deps = { sql: db.sql, gate, now: () => T, steps: undefined as never };
    for (const [id, connector] of [['perso-mail', 'gmail'], ['perso-cal', 'google_calendar']] as const) {
      const r = await addSource(db.sql, { id, connector, accountRef: 'perso', domain: 'personal', defaultScope: null, activatedAt: ACTIVATED }, 'test');
      expect(r.ok).toBe(true);
    }
  });
  afterAll(async () => {
    await db.drop();
  });

  /** Normalizes and routes every raw row of a source not routed yet; returns external id → route `next`. */
  async function route(source: string): Promise<Record<string, string>> {
    const raws = await db.sql<{ id: string; external_id: string }[]>`
      SELECT r.id::text, r.external_id FROM raw_inbound r WHERE r.source_id = ${source}
        AND NOT EXISTS (SELECT 1 FROM events e WHERE e.raw_id = r.id) ORDER BY r.id`;
    const out: Record<string, string> = {};
    for (const r of raws) {
      const eventId = await normalizeStage(deps, r.id);
      out[r.external_id] = eventId === null ? 'none' : (await routeStage(deps, eventId)).next;
    }
    return out;
  }

  it('imports the mailbox: history absorbed, a new ask Q-read, promotions stored only, spam and drafts skipped, own sends echoed', async () => {
    const g = new FakeGmail();
    const day = (d: number, h = 9) => new Date(Date.UTC(2026, 11, d, h));
    g.add(gmailMessage({ id: 'old1', threadId: 'tA', at: day(1), from: 'Alice Martin <alice@example.org>', to: OWNER, subject: 'Avant',
      text: 'Can you review the deck?' }));
    g.add(gmailMessage({ id: 'new1', threadId: 'tB', at: day(8), from: 'Bob <bob@example.org>', to: OWNER, cc: 'carol@example.org',
      subject: 'Facture', text: 'Could you send the invoice today?' }));
    g.add(gmailMessage({ id: 'promo1', at: day(8), from: 'shop@example.org', to: OWNER, subject: 'Soldes', text: 'Sale',
      labels: ['INBOX', 'CATEGORY_PROMOTIONS'] }));
    g.add(gmailMessage({ id: 'spam1', at: day(8), from: 'x@example.org', to: OWNER, subject: 'Win', text: 'Win', labels: ['SPAM'] }));
    g.add(gmailMessage({ id: 'draft1', at: day(8), from: OWNER, to: 'bob@example.org', subject: 'Draft', text: 'wip', labels: ['DRAFT'] }));
    g.add(gmailMessage({ id: 'echo1', threadId: 'tB', at: day(8, 10), from: OWNER, to: 'bob@example.org', subject: 'Re: Facture',
      text: 'Sent by sbrain.', labels: ['SENT'], extra: { 'X-Sbrain-Idem': 'cd'.repeat(32) } }));
    const r = await importMailbox(db.sql, mail, g);
    expect(r).toEqual({ listed: 5, stored: 4 }); // spam is never listed; the draft is listed and skipped
    expect(await importMailbox(db.sql, mail, g)).toEqual({ listed: 5, stored: 0 }); // a second run fetches nothing new
    expect(g.calls.filter((c) => c === 'get:new1')).toHaveLength(1);
    expect(await route('perso-mail')).toEqual({ old1: 'absorb', new1: 'qread', promo1: 'promotions', echo1: 'own_echo' });
    const [e] = await db.sql<{ thread_key: string; text: string; scope: string }[]>`
      SELECT thread_key, text, scope FROM events WHERE object_key = 'gmail:perso:new1'`;
    expect(e).toEqual({ thread_key: 'gmail:perso:tB', text: 'Could you send the invoice today?', scope: 'main' });
    const [job] = await db.sql<{ payload: { conversation: string } }[]>`SELECT payload FROM jobs WHERE task = 'absorb'`;
    expect(job?.payload.conversation).toBe('gmail:perso'); // the mailbox, not one session per thread
  });

  it('incremental: the history from the cursor, stored with the cursor in one transaction; an expired cursor asks for an import', async () => {
    const g = new FakeGmail();
    await db.sql`INSERT INTO source_cursors (source_id, cursor_key, value) VALUES ('perso-mail', 'history', ${String(g.historyId)})
                 ON CONFLICT (source_id, cursor_key) DO UPDATE SET value = EXCLUDED.value`;
    g.add(gmailMessage({ id: 'inc1', threadId: 'tC', at: new Date(T.getTime() - 60_000), from: 'dan@example.org', to: OWNER,
      subject: 'Lunch', text: 'Lunch Friday?' }));
    g.add(gmailMessage({ id: 'inc2', threadId: 'tC', at: T, from: 'dan@example.org', to: OWNER, subject: 'Re: Lunch', text: 'Or Monday',
      labels: ['TRASH'] }));
    expect(await syncHistory(db.sql, mail, g)).toEqual({ stored: 1 });
    const [c] = await db.sql<{ value: string }[]>`SELECT value FROM source_cursors WHERE source_id = 'perso-mail' AND cursor_key = 'history'`;
    expect(c?.value).toBe(String(g.historyId));
    expect(await syncHistory(db.sql, mail, g)).toEqual({ stored: 0 });
    g.expired = true;
    expect(await syncHistory(db.sql, mail, g)).toBe('expired');
  });

  it('a reply to an email goes to its thread, to everyone but the owner; a new email needs its subject', async () => {
    const [e] = await db.sql<{ id: string }[]>`SELECT id::text FROM events WHERE object_key = 'gmail:perso:new1'`;
    const t = await replyTarget(db.sql, e!.id);
    expect(t).toEqual({ type: 'gmail.message.reply', params: { account: 'perso', thread_id: 'tB', to: ['bob@example.org'],
      cc: ['carol@example.org'], subject: 'Re: Facture', in_reply_to: '<new1@mail.example.org>', references: '<new1@mail.example.org>' } });
    expect(await sendTarget(db.sql, { reply_to: null, conversation: 'gmail:perso:to:dan@example.org', subject: 'Hello' }))
      .toEqual({ type: 'gmail.message.send', params: { account: 'perso', to: ['dan@example.org'], cc: [], subject: 'Hello' } });
    expect(await sendTarget(db.sql, { reply_to: null, conversation: 'gmail:perso:to:dan@example.org', subject: null })).toBeNull();

    const s = await openSession(db.sql, gate, { agentId: 'main', domain: 'personal', originChannel: 'event' });
    const writer = async () => ({ ok: true as const, text: 'Bonjour Dan,\n\nVendredi me va.\n\nOwner', runId: null });
    const session = { id: s.id, agentId: 'main', domain: 'personal' };
    expect(await draftMessage(db.sql, writer, session, { brief: 'yes', conversation: 'gmail:perso:to:Dan@example.org' }))
      .toEqual({ ok: false, error: 'subject_required' });
    expect(await draftMessage(db.sql, writer, session, { brief: 'yes', reply_to: e!.id, subject: 'x' }))
      .toEqual({ ok: false, error: 'subject_not_allowed' });
    const d = await draftMessage(db.sql, writer, session, { brief: 'yes', conversation: 'gmail:perso:to:Dan@example.org', subject: 'Déjeuner' });
    expect(d).toMatchObject({ ok: true, conversation: 'gmail:perso:to:dan@example.org' });
    const [row] = await db.sql<{ subject: string }[]>`SELECT subject FROM message_drafts WHERE id = ${(d as { draft_id: string }).draft_id}`;
    expect(row?.subject).toBe('Déjeuner');
  });

  it('calendar: a full listing then the sync token; past events absorbed, the rest stored for the agenda', async () => {
    const c = new FakeCalendar();
    const ev = (id: string, start: string, end: string, extra: Record<string, unknown> = {}) => ({ id, status: 'confirmed', summary: id,
      start: { dateTime: start }, end: { dateTime: end }, organizer: { email: 'alice@example.org', displayName: 'Alice Martin' },
      attendees: [{ email: OWNER, self: true, responseStatus: 'accepted' }, { email: 'alice@example.org', displayName: 'Alice Martin' }], ...extra });
    c.put(OWNER, ev('past', '2026-12-01T10:00:00+01:00', '2026-12-01T11:00:00+01:00'));
    c.put(OWNER, ev('standup', '2026-12-09T10:00:00+01:00', '2026-12-09T10:15:00+01:00'));
    c.put(OWNER, ev('declined', '2026-12-09T12:00:00+01:00', '2026-12-09T13:00:00+01:00',
      { attendees: [{ email: OWNER, self: true, responseStatus: 'declined' }] }));
    c.put(OWNER, ev('later', '2026-12-09T16:00:00+01:00', '2026-12-09T17:00:00+01:00'));
    const second = { id: 'team@example.org', summary: 'Team', primary: false, accessRole: 'reader', timeZone: 'Europe/Paris' };
    c.cals.push(second);
    c.store.set(second.id, [{ ...ev('standup', '2026-12-09T10:00:00+01:00', '2026-12-09T10:15:00+01:00'), id: 'standup-copy',
      iCalUID: 'standup@google.com', updated: '2026-12-01T00:00:00Z' }]);
    c.store.get(OWNER)!.find((x) => x['id'] === 'standup')!['iCalUID'] = 'standup@google.com';

    expect(await syncCalendar(db.sql, cal, c, c.cals[0]!, T)).toEqual({ stored: 4 });
    expect(c.queries[0]).toMatchObject({ singleEvents: 'true', showDeleted: 'true' });
    expect(c.queries[0]!['timeMax']).toBeDefined();
    expect(await syncCalendar(db.sql, cal, c, second, T)).toEqual({ stored: 1 });
    expect(await route('perso-cal')).toMatchObject({ [`${OWNER}:past:${c.store.get(OWNER)![0]!['updated']}`]: 'absorb' });
    const nexts = await db.sql<{ next: string; n: number }[]>`
      SELECT s.result->>'next' AS next, count(*)::int AS n FROM event_stages s JOIN events e ON e.id = s.event_id
      WHERE s.stage = 'route' AND e.source_id = 'perso-cal' GROUP BY 1 ORDER BY 1`;
    expect(nexts).toEqual([{ next: 'absorb', n: 1 }, { next: 'calendar', n: 4 }]);

    // The meeting moves: only it comes back on the token, and the agenda shows its new time.
    c.put(OWNER, { ...c.store.get(OWNER)!.find((x) => x['id'] === 'later')!, start: { dateTime: '2026-12-09T17:00:00+01:00' },
      end: { dateTime: '2026-12-09T18:00:00+01:00' } });
    expect(await syncCalendar(db.sql, cal, c, c.cals[0]!, T)).toEqual({ stored: 1 });
    expect(c.queries[c.queries.length - 1]!['syncToken']).toBeDefined();
    await route('perso-cal');
    const day = localDay(T, 'Europe/Paris');
    const items = await agenda(db.sql, day.from, day.to);
    expect(items.map((i) => `${i.title}@${i.start.toISOString()}`)).toEqual(['standup@2026-12-09T09:00:00.000Z', 'later@2026-12-09T16:00:00.000Z']);

    // Cancelled: the delete version drops it.
    c.put(OWNER, { id: 'later', status: 'cancelled', originalStartTime: { dateTime: '2026-12-09T17:00:00+01:00' } });
    await syncCalendar(db.sql, cal, c, c.cals[0]!, T);
    await route('perso-cal');
    expect((await agenda(db.sql, day.from, day.to)).map((i) => i.title)).toEqual(['standup']);

    // An expired token: listed in full again. No token from Google: the updatedMin mark.
    c.goneTokens.add(String(c.seq));
    const before = c.queries.length;
    await syncCalendar(db.sql, cal, c, c.cals[0]!, T);
    expect(c.queries.slice(before).map((q) => (q['syncToken'] ? 'token' : 'full'))).toEqual(['token', 'full']);
    c.giveSyncToken = false;
    await db.sql`DELETE FROM source_cursors WHERE source_id = 'perso-cal'`;
    await syncCalendar(db.sql, cal, c, c.cals[0]!, T);
    await syncCalendar(db.sql, cal, c, c.cals[0]!, T);
    expect(c.queries[c.queries.length - 1]!['updatedMin']).toBeDefined();
  });

  it('filters only the offline memory view and preserves conversations, bookings and search originals', async () => {
    const g = new FakeGmail();
    const at = new Date('2026-12-01T09:00:00Z');
    const examples = [
      ['digest', 'Weekly highlights', 'CATEGORY_UPDATES'],
      ['appointment', 'Votre rendez-vous du lundi', 'CATEGORY_UPDATES'],
      ['verify', 'Code de vérification', 'INBOX'],
      ['record', 'Booking confirmation', 'CATEGORY_UPDATES'],
      ['pinned', 'Remember this', 'STARRED'],
      ['human', 'Tuesday dinner?', 'INBOX'],
      ['service', 'An update on your request', 'CATEGORY_UPDATES'],
      ['answer', 'Re: An update on your request', 'SENT'],
    ] as const;
    for (const [id, subject, label] of examples) {
      const sender = id === 'answer' ? OWNER : id === 'pinned' ? 'no-reply@example.org' : 'sender@example.org';
      g.add(gmailMessage({ id, at, subject, labels: [label], from: sender, to: id === 'answer' ? 'sender@example.org' : OWNER,
        threadId: id === 'answer' ? 'service' : id, text: 'Fixture ' + id }));
    }
    await importMailbox(db.sql, mail, g);
    await route('perso-mail');
    const rows = await replayRecords(db.sql, false);
    const { records } = selectMail(rows, 'selective');
    const selected = records.map((r) => r.text);
    for (const [id] of examples) expect(selected.includes('Fixture ' + id)).toBe(!['digest', 'verify'].includes(id));
    expect(selectMail(rows, 'correspondence').records.some((r) => r.text === 'Fixture record')).toBe(false);
    expect(selectMail(rows, 'all').records).toBe(rows);
    expect(rows.some((r) => r.text === 'Fixture digest')).toBe(true);
    const pages = extractionPages(records, new Map(), '');
    expect(JSON.stringify(pages.map((p) => p.input))).not.toContain('Fixture verify');
    const foreign = { ...rows.find((r) => r.text === 'Fixture service')!, source: 'other-mail' };
    const chat = { ...foreign, connector: 'telegram_user' };
    const mixed = selectMail([...rows, foreign, chat], 'selective').records;
    expect(mixed).not.toContain(foreign);
    expect(mixed).toContain(chat);
  });

  it('a dead sign-in stops the connector and raises alert 2 until a new login', async () => {
    const g = new FakeGmail();
    g.profile = async () => {
      throw new GoogleAuthExpiredError('invalid_grant');
    };
    await expect(runGmailConnector({ sql: db.sql, sourceId: 'perso-mail', account: { label: 'perso', email: OWNER, gmail: g }, log,
      signal: new AbortController().signal })).rejects.toBeInstanceOf(GoogleAuthExpiredError);
    const alerts = await evaluateAlerts(db.sql, new Date());
    expect(alerts.find((a) => a.key === 'google-auth:perso-mail')).toMatchObject({ alert: 2, recommend: 'sudo sbrain google login perso' });

    const ok = new FakeGmail();
    const stop = new AbortController();
    const run = runGmailConnector({ sql: db.sql, sourceId: 'perso-mail', account: { label: 'perso', email: OWNER, gmail: ok }, log,
      signal: stop.signal, pollMs: 10 });
    await new Promise((r) => setTimeout(r, 100));
    stop.abort();
    await run;
    expect((await evaluateAlerts(db.sql, new Date())).some((a) => a.key === 'google-auth:perso-mail')).toBe(false);
  });
});

it('retries the refused mailbox read after a shared wait and surfaces permission failures', async () => {
  const waits: number[] = [];
  const read = mailboxReader(undefined, async (ms) => { waits.push(ms); });
  let calls = 0;
  expect(await read(async () => {
    if (++calls === 1) throw new MailError(403, 'rateLimitExceeded', 'gmail');
    return 'same message';
  })).toBe('same message');
  await expect(read(async () => { throw new MailError(403, 'insufficientPermissions', 'gmail'); })).rejects.toThrow('insufficientPermissions');
  expect(waits).toEqual([60_000]);
});
