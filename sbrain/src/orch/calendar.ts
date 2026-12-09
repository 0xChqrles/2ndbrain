// The owner's agenda (D-366): the meetings of a span, read from the calendar events the Google Calendar connector stored
// (conn/google/calendar.ts). Deterministic SQL and code, no model. The daily brief's "Aujourd'hui" section and
// `sbrain calendar` (which the agents run from their shell to prepare a day) read it.
//
// An event is the latest version of its object (a cancellation is the highest version and drops it). Listed: what
// overlaps the span and is not cancelled, declined by the owner, or a working-location marker; the same meeting on two
// of the owner's calendars (one iCalUID, one start) once.

import type { Db } from '../core/db.js';
import { calendarItem, type CalendarItem } from '../conn/google/calendar.js';
import { addDays, localParts, zonedTime } from './deadline.js';

export interface AgendaItem extends CalendarItem {
  source: string;
}

/** Calendar events that overlap [from, to), oldest first. */
export async function agenda(sql: Db, from: Date, to: Date): Promise<AgendaItem[]> {
  const rows = await sql<{ source_id: string; payload: unknown }[]>`
    WITH cand AS (
      SELECT DISTINCT e.source_id, e.object_key FROM events e JOIN sources s ON s.id = e.source_id
      WHERE s.connector = 'google_calendar' AND e.erased_at IS NULL
        AND e.occurred_at >= ${new Date(from.getTime() - 14 * 86_400_000)} AND e.occurred_at < ${to})
    SELECT DISTINCT ON (e.source_id, e.object_key) e.source_id, r.payload
    FROM events e JOIN cand c ON c.source_id = e.source_id AND c.object_key = e.object_key JOIN raw_inbound r ON r.id = e.raw_id
    WHERE e.erased_at IS NULL
    ORDER BY e.source_id, e.object_key, e.object_version DESC, e.id DESC`;
  const seen = new Set<string>();
  const out: AgendaItem[] = [];
  for (const r of rows) {
    let i: CalendarItem;
    try {
      i = calendarItem(r.payload);
    } catch {
      continue;
    }
    if (i.cancelled || i.selfResponse === 'declined' || i.eventType === 'workingLocation') continue;
    if (!(i.start.getTime() < to.getTime() && Math.max(i.end.getTime(), i.start.getTime() + 1) > from.getTime())) continue;
    if (seen.has(i.uid)) continue;
    seen.add(i.uid);
    out.push({ ...i, source: r.source_id });
  }
  return out.sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.start.getTime() - b.start.getTime() || a.title.localeCompare(b.title));
}

/** [start, end) of the owner-local day `at` falls on, `plusDays` later. */
export function localDay(at: Date, timeZone: string, plusDays = 0): { from: Date; to: Date } {
  const l = localParts(at, timeZone);
  const day = addDays({ y: l.y, m: l.m, d: l.d }, plusDays);
  return { from: zonedTime(day, 0, 0, timeZone), to: zonedTime(addDays(day, 1), 0, 0, timeZone) };
}

/** Who else is in it, by first name or address, for one line: up to three, then "+k". */
export function withWhom(i: CalendarItem, max = 3): string | null {
  const people = [...(i.organizer.self || i.organizer.email === null ? [] : [i.organizer]), ...i.attendees]
    .filter((p, n, all) => all.findIndex((q) => q.email === p.email) === n)
    .map((p) => p.name?.trim() || (p.email ?? '').split('@')[0] || '?');
  if (people.length === 0) return null;
  return people.length <= max ? people.join(', ') : `${people.slice(0, max).join(', ')} +${people.length - max}`;
}

const hm = (d: Date, tz: string): string =>
  new Intl.DateTimeFormat('fr-FR', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);

/** One agenda line in French (the brief's format, D-358): `10:00–11:00 · Titre — avec Alice, Bob`. */
export function agendaLineFr(i: CalendarItem, tz: string, clip: (s: string) => string = (s) => s): string {
  const when = i.allDay ? 'Toute la journée' : `${hm(i.start, tz)}–${hm(i.end, tz)}`;
  const who = withWhom(i);
  const pending = i.selfResponse === 'needsAction' ? ' (pas encore répondu)' : i.selfResponse === 'tentative' ? ' (peut-être)' : '';
  return `${when} · ${clip(i.title)}${who ? ` — avec ${who}` : ''}${pending}`;
}

/** `sbrain calendar`'s plain text: one line per meeting, with where, the video link and the event ids an action needs. */
export function agendaText(items: readonly AgendaItem[], tz: string): string[] {
  if (items.length === 0) return ['nothing on the calendar'];
  return items.flatMap((i) => [
    `${agendaLineFr(i, tz)}`,
    `    ${[i.location ? `où : ${i.location}` : null, i.video ? `visio : ${i.video}` : null,
      `source ${i.source}, calendar ${i.calendar}, event ${i.eventId}`].filter((x) => x !== null).join(' · ')}`,
  ]);
}
