// What the Google Calendar connector stores and how orch reads it (ARCHITECTURE §7.1–§7.3; D-366).
//
// The raw row is one version of one event (an instance: recurring events are expanded, `singleEvents=true`) exactly as
// events.list returned it, wrapped with the sign-in's label, the account's address and the calendar it is on. Pure
// readers of the row:
//
//   normalizeCalendar  an `events` row: object key `gcal:<label>:<calendar>:<event id>`, version its `updated` second
//                      (a cancellation is the delete version); occurred_at the event's START (its time, not its edit's:
//                      what came before the source's activation is absorbed, the rest is the agenda); thread the
//                      series (`recurringEventId`) or the event; conversation the calendar (type `calendar`); author the
//                      organizer; text a plain rendering (title, when, where, who, the owner's answer, the description).
//                      `no_triage: calendar`: never Q-read (an invitation that asks something arrives by email too).
//   calendarItem       the agenda's view of a version (orch/calendar.ts): start and end, all-day, title, the people and
//                      their answers, the owner's answer, the video link.

import { z } from 'zod';
import { sha256 } from '../../core/hash.js';
import { DELETE_VERSION } from '../slack/normalize.js';
import { htmlToText } from './gmail.js';

const When = z.looseObject({ date: z.string().optional(), dateTime: z.string().optional(), timeZone: z.string().optional() });
const Person = z.looseObject({ email: z.string().optional(), displayName: z.string().optional(), self: z.boolean().optional(),
  responseStatus: z.string().optional(), organizer: z.boolean().optional(), resource: z.boolean().optional(),
  optional: z.boolean().optional() });

export const CalendarEvent = z.looseObject({
  id: z.string().min(1),
  status: z.string().optional(),
  htmlLink: z.string().optional(),
  updated: z.string().optional(),
  summary: z.string().optional(),
  description: z.string().optional(),
  location: z.string().optional(),
  organizer: Person.optional(),
  start: When.optional(),
  end: When.optional(),
  originalStartTime: When.optional(),
  recurringEventId: z.string().optional(),
  iCalUID: z.string().optional(),
  attendees: z.array(Person).optional(),
  hangoutLink: z.string().optional(),
  conferenceData: z.looseObject({ entryPoints: z.array(z.looseObject({ entryPointType: z.string().optional(), uri: z.string().optional() })).optional() }).optional(),
  eventType: z.string().optional(),
});
export type CalendarEvent = z.infer<typeof CalendarEvent>;

export const RawCalendar = z.strictObject({
  v: z.literal(1),
  label: z.string().min(1),
  owner: z.string().min(3),
  calendar: z.strictObject({ id: z.string().min(1), summary: z.string().nullable(), time_zone: z.string().nullable(), primary: z.boolean() }),
  event: CalendarEvent,
});
export type RawCalendar = z.infer<typeof RawCalendar>;

/** raw_inbound.external_id: one per version of an event (`updated` changes on every change, a cancellation included). */
export function calendarExternalId(raw: Pick<RawCalendar, 'calendar' | 'event'>): string {
  return `${raw.calendar.id}:${raw.event.id}:${raw.event.updated ?? ''}`;
}

export function calendarConversationKey(label: string, calendarId: string): string {
  return `gcal:${label}:${calendarId}`;
}
export function calendarObjectKey(label: string, calendarId: string, eventId: string): string {
  return `gcal:${label}:${calendarId}:${eventId}`;
}

// ─────────────────────────────── time ───────────────────────────────

/** The offset of `tz` from UTC at `at`, in ms (Intl; an unknown zone is UTC). */
function offsetMs(at: number, tz: string): number {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(at));
  } catch {
    return 0;
  }
  const n = (t: string): number => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return Date.UTC(n('year'), n('month') - 1, n('day'), n('hour') % 24, n('minute'), n('second')) - Math.floor(at / 1000) * 1000;
}

/** Midnight of a `YYYY-MM-DD` day in `tz`. */
export function zonedMidnight(day: string, tz: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  const guess = Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1);
  const first = guess - offsetMs(guess, tz);
  return new Date(guess - offsetMs(first, tz));
}

function at(w: z.infer<typeof When> | undefined, tz: string): { at: Date; allDay: boolean; date: string | null } | null {
  if (!w) return null;
  if (w.dateTime) {
    const d = new Date(w.dateTime);
    return Number.isNaN(d.getTime()) ? null : { at: d, allDay: false, date: null };
  }
  if (w.date && /^\d{4}-\d{2}-\d{2}$/.test(w.date)) return { at: zonedMidnight(w.date, w.timeZone ?? tz), allDay: true, date: w.date };
  return null;
}

function local(d: Date, tz: string): string {
  try {
    return new Intl.DateTimeFormat('sv-SE', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
      minute: '2-digit', hourCycle: 'h23' }).format(d);
  } catch {
    return d.toISOString().slice(0, 16).replace('T', ' ');
  }
}

// ─────────────────────────────── the agenda's view ───────────────────────────────

export interface CalendarItem {
  objectKey: string;
  calendar: string;
  calendarTitle: string | null;
  eventId: string;
  /** The meeting across calendars (iCalUID and its start): the same invitation on two of the owner's calendars. */
  uid: string;
  cancelled: boolean;
  start: Date;
  end: Date;
  allDay: boolean;
  timeZone: string;
  title: string;
  location: string | null;
  organizer: { name: string | null; email: string | null; self: boolean };
  /** The other people invited (rooms left out), with their answers. */
  attendees: { name: string | null; email: string | null; response: string | null }[];
  /** The owner's own answer: null when the owner is not on the guest list (their own event, or a calendar they read). */
  selfResponse: string | null;
  video: string | null;
  eventType: string;
  link: string | null;
  description: string | null;
}

export function calendarItem(input: unknown): CalendarItem {
  const raw = RawCalendar.parse(input);
  const e = raw.event;
  const tz = e.start?.timeZone ?? raw.calendar.time_zone ?? 'UTC';
  const s = at(e.start, tz) ?? at(e.originalStartTime, tz);
  const start = s?.at ?? new Date(e.updated ?? 0);
  const en = at(e.end, tz);
  const end = en?.at ?? new Date(start.getTime() + (s?.allDay ? 86_400_000 : 0));
  const self = (e.attendees ?? []).find((a) => a.self === true);
  const video = e.hangoutLink ?? e.conferenceData?.entryPoints?.find((p) => p.entryPointType === 'video')?.uri ?? null;
  return {
    objectKey: calendarObjectKey(raw.label, raw.calendar.id, e.id),
    calendar: raw.calendar.id,
    calendarTitle: raw.calendar.summary,
    eventId: e.id,
    uid: `${e.iCalUID ?? e.recurringEventId ?? e.id}@${start.toISOString()}`,
    cancelled: e.status === 'cancelled',
    start, end, allDay: s?.allDay ?? false, timeZone: tz,
    title: e.summary?.trim() || '(sans titre)',
    location: e.location?.trim() || null,
    organizer: { name: e.organizer?.displayName ?? null, email: e.organizer?.email?.toLowerCase() ?? null, self: e.organizer?.self === true },
    attendees: (e.attendees ?? []).filter((a) => a.self !== true && a.resource !== true)
      .map((a) => ({ name: a.displayName ?? null, email: a.email?.toLowerCase() ?? null, response: a.responseStatus ?? null })),
    selfResponse: self?.responseStatus ?? null,
    video,
    eventType: e.eventType ?? 'default',
    link: e.htmlLink ?? null,
    description: e.description ? htmlToText(e.description).trim() || null : null,
  };
}

// ─────────────────────────────── normalize ───────────────────────────────

export interface NormalizedCalendar {
  kind: 'message' | 'delete';
  objectKey: string;
  objectVersion: number;
  occurredAt: string;
  direction: 'in' | 'out';
  threadKey: string;
  conversation: { key: string; type: 'calendar'; title: string | null };
  author: { kind: 'email'; id: string } | null;
  authorName: string | null;
  text: string | null;
  contentHash: string;
  permalink: string | null;
  mentionsOwner: false;
  noTriage: 'calendar';
}

const who = (p: { name: string | null; email: string | null }): string =>
  p.name && p.email ? `${p.name} <${p.email}>` : p.name ?? p.email ?? '?';

/** The event as text (see the header): what memory_search and the absorb pass read. */
export function calendarText(i: CalendarItem): string {
  const when = i.allDay
    ? `${local(i.start, i.timeZone).slice(0, 10)} (all day)`
    : `${local(i.start, i.timeZone)}–${local(i.end, i.timeZone).slice(local(i.start, i.timeZone).slice(0, 10) === local(i.end, i.timeZone).slice(0, 10) ? 11 : 0)} (${i.timeZone})`;
  return [
    i.title,
    `When: ${when}`,
    ...(i.location ? [`Where: ${i.location}`] : []),
    ...(i.organizer.email || i.organizer.name ? [`Organizer: ${i.organizer.self ? 'the owner' : who(i.organizer)}`] : []),
    ...(i.attendees.length > 0 ? [`With: ${i.attendees.map((a) => `${who(a)}${a.response ? ` (${a.response})` : ''}`).join(', ')}`] : []),
    ...(i.selfResponse ? [`The owner's answer: ${i.selfResponse}`] : []),
    ...(i.video ? [`Video: ${i.video}`] : []),
    ...(i.description ? ['', i.description] : []),
  ].join('\n');
}

export function normalizeCalendar(input: unknown): NormalizedCalendar {
  const raw = RawCalendar.parse(input);
  const i = calendarItem(raw);
  const e = raw.event;
  const updated = e.updated ? Math.floor(new Date(e.updated).getTime() / 1000) : 1;
  const version = i.cancelled ? DELETE_VERSION : Math.min(Math.max(1, Number.isFinite(updated) ? updated : 1), DELETE_VERSION - 1);
  const text = i.cancelled ? null : calendarText(i);
  const own = i.organizer.self || (i.organizer.email !== null && i.organizer.email === raw.owner.toLowerCase());
  return {
    kind: i.cancelled ? 'delete' : 'message',
    objectKey: i.objectKey,
    objectVersion: version,
    occurredAt: i.start.toISOString(),
    direction: own ? 'out' : 'in',
    threadKey: `${calendarConversationKey(raw.label, raw.calendar.id)}:${e.recurringEventId ?? e.id}`,
    conversation: { key: calendarConversationKey(raw.label, raw.calendar.id), type: 'calendar', title: raw.calendar.summary },
    author: i.organizer.email ? { kind: 'email', id: i.organizer.email } : null,
    authorName: i.organizer.name,
    text,
    contentHash: sha256(text ?? '').toString('hex'),
    permalink: i.link,
    mentionsOwner: false,
    noTriage: 'calendar',
  };
}
