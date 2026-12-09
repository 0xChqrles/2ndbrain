// The Google Calendar connector (ROADMAP §16 step 5; ARCHITECTURE §7.1, §7.2; D-366). It only reads: raw_inbound and
// its own source_cursors. Writes are the gate's (gate/calendar.ts).
//
// Every calendar on the account's list (calendarList: the owner's, the shared ones, the subscribed ones), each with
// its own cursor:
//   full sync     events.list with recurring events expanded (`singleEvents=true`), cancelled ones included, from the
//                 read scope's `since` (an ISO date; default: the calendar's whole history) up to HORIZON_DAYS ahead
//                 (an endless series is expanded that far, not forever). Each instance version is one raw row.
//   incremental   with the `sync:<calendar>` token Google gave at the end of the last listing, every `pollMs` (60 s):
//                 only what changed. A token Google expired (410) is dropped and the calendar listed in full again.
//                 When Google gives no token for a bounded listing, the `updated:<calendar>` mark is used instead
//                 (`updatedMin`, the same bounds).
//   window        the next WINDOW_DAYS listed in full every `windowMs` (6 h) and at start: the agenda never depends
//                 on how a token treats a series' far instances (stored rows dedup on their version).
// A calendar that left the list is no longer read; its rows stay.

import type { Db, Sql } from '../../core/db.js';
import type { Logger } from '../../core/log.js';
import { abortableSleep, googleErrName, loadGoogleSource, stampAuth, withAuthStamp, type GoogleSource } from './account.js';
import type { CalendarApi, CalendarEntry } from './api.js';
import { CalendarEvent, calendarExternalId, RawCalendar } from './calendar.js';

export const HORIZON_DAYS = 400;
export const WINDOW_DAYS = 35;
const DAY = 86_400_000;

export interface CalendarConnectorDeps {
  sql: Sql;
  sourceId: string;
  account: { label: string; email: string; calendar: CalendarApi };
  log: Logger;
  signal: AbortSignal;
  now?: () => Date;
  pollMs?: number;
  windowMs?: number;
}

export async function storeCalendarEvent(sql: Db, src: GoogleSource, cal: CalendarEntry, event: unknown): Promise<boolean> {
  const e = CalendarEvent.safeParse(event);
  if (!e.success) return false;
  const raw = RawCalendar.parse({ v: 1, label: src.label, owner: src.email,
    calendar: { id: cal.id, summary: cal.summary, time_zone: cal.timeZone, primary: cal.primary }, event: e.data });
  const rows = await sql`
    INSERT INTO raw_inbound (source_id, account, external_id, payload)
    VALUES (${src.id}, ${src.label}, ${calendarExternalId(raw)}, ${sql.json(raw as never)})
    ON CONFLICT (source_id, account, external_id) DO NOTHING RETURNING id`;
  return rows.length > 0;
}

async function cursor(sql: Db, source: string, key: string): Promise<string | null> {
  const [r] = await sql<{ value: string }[]>`SELECT value FROM source_cursors WHERE source_id = ${source} AND cursor_key = ${key}`;
  return r?.value ?? null;
}

async function setCursor(sql: Db, source: string, key: string, value: string | null): Promise<void> {
  if (value === null) {
    await sql`DELETE FROM source_cursors WHERE source_id = ${source} AND cursor_key = ${key}`;
    return;
  }
  await sql`
    INSERT INTO source_cursors (source_id, cursor_key, value, updated_at) VALUES (${source}, ${key}, ${value}, now())
    ON CONFLICT (source_id, cursor_key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
}

/** Lists every page of a query and stores its items; then, in the same transaction, sets the cursors given. */
async function listAndStore(sql: Sql, src: GoogleSource, api: CalendarApi, cal: CalendarEntry, query: Record<string, string>,
  after: (syncToken: string | null) => Record<string, string | null>): Promise<{ stored: number } | 'gone'> {
  const items: unknown[] = [];
  let token: string | null = null;
  for (let page: string | null = null, first = true; first || page !== null; first = false) {
    const r = await api.events(cal.id, query, page);
    if (r === 'gone') return 'gone';
    items.push(...r.items);
    page = r.next;
    token = r.syncToken ?? token;
  }
  return sql.begin(async (tx) => {
    let stored = 0;
    for (const it of items) if (await storeCalendarEvent(tx, src, cal, it)) stored++;
    for (const [k, v] of Object.entries(after(token))) await setCursor(tx, src.id, k, v);
    return { stored };
  });
}

function bounds(src: GoogleSource, now: Date): Record<string, string> {
  const since = typeof src.readScope['since'] === 'string' && !Number.isNaN(Date.parse(src.readScope['since']))
    ? new Date(src.readScope['since']).toISOString() : null;
  return { ...(since ? { timeMin: since } : {}), timeMax: new Date(now.getTime() + HORIZON_DAYS * DAY).toISOString() };
}

/** One calendar: the incremental pass when it has a cursor, else a full listing. */
export async function syncCalendar(sql: Sql, src: GoogleSource, api: CalendarApi, cal: CalendarEntry, now: Date): Promise<{ stored: number }> {
  const syncKey = `sync:${cal.id}`, updKey = `updated:${cal.id}`;
  const base = { singleEvents: 'true', showDeleted: 'true' };
  const token = await cursor(sql, src.id, syncKey);
  const mark = await cursor(sql, src.id, updKey);
  const started = now.toISOString();
  if (token !== null) {
    const r = await listAndStore(sql, src, api, cal, { ...base, syncToken: token }, (t) => ({ [syncKey]: t ?? token }));
    if (r !== 'gone') return r;
    await setCursor(sql, src.id, syncKey, null);
  } else if (mark !== null) {
    const r = await listAndStore(sql, src, api, cal, { ...base, ...bounds(src, now),
      updatedMin: new Date(Date.parse(mark) - 60_000).toISOString() }, () => ({ [updKey]: started }));
    if (r !== 'gone') return r;
  }
  const full = await listAndStore(sql, src, api, cal, { ...base, ...bounds(src, now) },
    (t) => (t !== null ? { [syncKey]: t, [updKey]: null } : { [syncKey]: null, [updKey]: started }));
  return full === 'gone' ? { stored: 0 } : full;
}

/** The next WINDOW_DAYS of one calendar, listed in full (see the header). */
export async function refreshWindow(sql: Sql, src: GoogleSource, api: CalendarApi, cal: CalendarEntry, now: Date): Promise<{ stored: number }> {
  const r = await listAndStore(sql, src, api, cal, { singleEvents: 'true', showDeleted: 'true',
    timeMin: new Date(now.getTime() - DAY).toISOString(), timeMax: new Date(now.getTime() + WINDOW_DAYS * DAY).toISOString() }, () => ({}));
  return r === 'gone' ? { stored: 0 } : r;
}

export async function runCalendarConnector(deps: CalendarConnectorDeps): Promise<void> {
  const { sql, signal, log } = deps;
  const api = deps.account.calendar;
  const now = deps.now ?? (() => new Date());
  const src = await loadGoogleSource(sql, deps.sourceId, 'google_calendar', deps.account);
  const auth = <T>(f: () => Promise<T>): Promise<T> => withAuthStamp(sql, src.id, f);
  await auth(() => api.calendars());
  await stampAuth(sql, src.id, 'ok');
  log.info('calendar connector starting', { source: src.id });
  let lastWindow = -Infinity;
  while (!signal.aborted) {
    try {
      const cals = await auth(() => api.calendars());
      const windowDue = Date.now() - lastWindow >= (deps.windowMs ?? 6 * 3_600_000);
      let stored = 0, failed = 0;
      for (const cal of cals) {
        if (signal.aborted) break;
        try {
          stored += (await auth(() => syncCalendar(sql, src, api, cal, now()))).stored;
          if (windowDue) stored += (await auth(() => refreshWindow(sql, src, api, cal, now()))).stored;
        } catch (err) {
          if (err instanceof Error && err.name === 'GoogleAuthExpiredError') throw err;
          failed++; // one calendar never blocks the others; it is read again next time
          log.warn('calendar sync failed', { error: googleErrName(err) });
        }
      }
      if (windowDue && failed === 0) lastWindow = Date.now();
      if (stored > 0) log.info('calendar sync', { calendars: cals.length, stored });
    } catch (err) {
      if (err instanceof Error && err.name === 'GoogleAuthExpiredError') throw err;
      log.warn('calendar list failed', { error: googleErrName(err) });
    }
    await abortableSleep(deps.pollMs ?? 60_000, signal);
  }
}
