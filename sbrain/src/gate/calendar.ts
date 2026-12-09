// The Google Calendar executors (ROADMAP §16 step 5; ACTIONS §9.3, §9.6; D-367), as the owner, through the sign-in of
// the account the params name:
//   calendar.event.create   a new event (invitations sent by Google per `send_updates`; `video` adds a Meet link)
//   calendar.event.update   change an event (move it: start and end; title, place, description, the guest list)
//   calendar.event.respond  the owner's answer to an invitation (accepted, declined, tentative)
//
// Idempotency. A create carries its own event id, the idem key's first 20 bytes in base32hex (Calendar accepts a
// client id of a–v and 0–9): a second insert with it is refused (409), so the event exists once; a 409 is that same
// event, already made. An update and an answer set values, so the effect is the same however often it lands; still,
// one attempt each, never retried. A 4xx (other than 408 and the create's 409) proves nothing changed (→ failed); a
// timeout or a 5xx may have (→ unknown). Reconcile reads the event, never writing: created → it exists; updated →
// every field the params set has that value; answered → the owner's answer is the one given. Otherwise `not_sent` once
// the attempt is older than the settling window, else `unknown`.
//
// Not messages to a person (no Writer draft): an invitation's text is the event's. They go through action_submit.

import { z } from 'zod';
import type { CalendarApi, GoogleAccount } from '../conn/google/api.js';
import { GoogleApiError } from '../conn/google/api.js';
import { calendarObjectKey } from '../conn/google/calendar.js';
import { classifyGoogle, EmailAddress, GoogleAccountLabel, type GoogleExecutorConfig } from './gmail.js';
import { HaltedNotSentError, NotSentError, type ActionSpec, type ReconcileVerdict } from './registry.js';

const When = z.union([
  z.string().regex(/^\d{4}-\d{2}-\d{2}$/), // an all-day date
  z.iso.datetime({ offset: true }),
]);
const SendUpdates = z.enum(['all', 'externalOnly', 'none']);
const CalendarId = z.string().min(1).max(1024);
const EventId = z.string().regex(/^[a-zA-Z0-9_@.-]{1,1024}$/);

const bothKinds = (p: { start?: string | null | undefined; end?: string | null | undefined }): boolean =>
  p.start == null || p.end == null || (p.start.length === 10) === (p.end.length === 10);

export const CalendarEventCreateParams = z.strictObject({
  account: GoogleAccountLabel,
  /** `primary` for the account's own calendar, else a calendar id. */
  calendar_id: CalendarId,
  summary: z.string().min(1).max(1024),
  description: z.string().max(8192).nullable(),
  location: z.string().max(1024).nullable(),
  /** `YYYY-MM-DD` for an all-day event (end exclusive), else an ISO time with its offset. */
  start: When,
  end: When,
  /** The zone a recurring or all-day event is written in; null: the calendar's. */
  time_zone: z.string().max(64).nullable(),
  attendees: z.array(EmailAddress),
  video: z.boolean(),
  send_updates: SendUpdates,
}).refine(bothKinds, 'start and end are both dates or both times');
export type CalendarEventCreateParams = z.infer<typeof CalendarEventCreateParams>;

export const CalendarEventUpdateParams = z.strictObject({
  account: GoogleAccountLabel,
  calendar_id: CalendarId,
  event_id: EventId,
  summary: z.string().min(1).max(1024).nullable().default(null),
  description: z.string().max(8192).nullable().default(null),
  location: z.string().max(1024).nullable().default(null),
  start: When.nullable().default(null),
  end: When.nullable().default(null),
  time_zone: z.string().max(64).nullable().default(null),
  /** The whole guest list after the change (people already on it keep their answers). Null (or absent): unchanged. */
  attendees: z.array(EmailAddress).nullable().default(null),
  send_updates: SendUpdates,
}).refine(bothKinds, 'start and end are both dates or both times')
  .refine((p) => (p.start === null) === (p.end === null), 'start and end change together');
export type CalendarEventUpdateParams = z.infer<typeof CalendarEventUpdateParams>;

export const CalendarEventRespondParams = z.strictObject({
  account: GoogleAccountLabel,
  calendar_id: CalendarId,
  event_id: EventId,
  response: z.enum(['accepted', 'declined', 'tentative']),
  comment: z.string().max(1024).nullable(),
  send_updates: SendUpdates,
});
export type CalendarEventRespondParams = z.infer<typeof CalendarEventRespondParams>;

// ─────────────────────────────── helpers ───────────────────────────────

const B32HEX = '0123456789abcdefghijklmnopqrstuv';

/** A Calendar event id from an idem key: its first 20 bytes in base32hex, 32 characters of a–v and 0–9. */
export function calendarEventId(idemKey: Buffer): string {
  const b = idemKey.subarray(0, 20);
  if (b.length < 20) throw new Error('idem key too short');
  let out = '', bits = 0, value = 0;
  for (const byte of b) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32HEX[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out;
}

export const CALENDAR_SETTLE_MS = 2 * 60_000;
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
    throw new NotSentError('google_auth_failed');
  }
}

function when(v: string, tz: string | null | undefined): Record<string, string> {
  return v.length === 10 ? { date: v, ...(tz ? { timeZone: tz } : {}) } : { dateTime: v, ...(tz ? { timeZone: tz } : {}) };
}

/** Whether the event's start or end is `v` (the same instant, or the same date). */
function sameWhen(got: unknown, v: string): boolean {
  const g = got as { date?: unknown; dateTime?: unknown } | undefined;
  if (v.length === 10) return g?.date === v;
  return typeof g?.dateTime === 'string' && Date.parse(g.dateTime) === Date.parse(v);
}

type Attendee = { email?: string; self?: boolean; responseStatus?: string; comment?: string; [k: string]: unknown };
const attendeesOf = (e: Record<string, unknown>): Attendee[] => (Array.isArray(e['attendees']) ? e['attendees'] as Attendee[] : []);

function settledVerdict(startedAt: Date | null, now: Date): ReconcileVerdict {
  return startedAt !== null && now.getTime() - startedAt.getTime() >= CALENDAR_SETTLE_MS ? { status: 'not_sent' } : { status: 'unknown' };
}

function unavailable(_p: unknown, _d: unknown, ctx: { domain: string }): string | null {
  return ctx.domain === 'synthetic' ? 'no_executor_for_domain' : null;
}

async function readEvent(api: CalendarApi, calendarId: string, eventId: string, what: string): Promise<Record<string, unknown>> {
  let e: Record<string, unknown> | null;
  try {
    e = await api.getEvent(calendarId, eventId);
  } catch {
    throw new NotSentError(`${what}: unreadable`); // a read: nothing was changed
  }
  if (e === null) throw new NotSentError(`${what}: no such event`);
  return e;
}

// ─────────────────────────────── actions ───────────────────────────────

export function calendarEventCreate(cfg: GoogleExecutorConfig | null): ActionSpec<CalendarEventCreateParams> {
  return {
    type: 'calendar.event.create',
    version: 1,
    schema: CalendarEventCreateParams as unknown as z.ZodType<CalendarEventCreateParams>,
    derive(p) {
      return { recipients: p.attendees.map((a) => `email:${a}`), urls: [], mentions: [] };
    },
    render(p) {
      return [`Create an event (${p.account}, ${p.calendar_id}): ${p.summary}, ${p.start} → ${p.end}`
        + `${p.attendees.length > 0 ? `, with ${p.attendees.join(', ')}` : ''}${p.video ? ', with a video link' : ''}`];
    },
    unavailable,
    async execute(p, { idemKey, halted }) {
      const acct = await accountOf(cfg, p.account);
      if (await halted?.()) throw new HaltedNotSentError();
      const id = calendarEventId(idemKey);
      const body: Record<string, unknown> = { id, summary: p.summary, start: when(p.start, p.time_zone), end: when(p.end, p.time_zone),
        ...(p.description !== null ? { description: p.description } : {}), ...(p.location !== null ? { location: p.location } : {}),
        ...(p.attendees.length > 0 ? { attendees: p.attendees.map((email) => ({ email })) } : {}),
        ...(p.video ? { conferenceData: { createRequest: { requestId: idemKey.toString('hex').slice(0, 40),
          conferenceSolutionKey: { type: 'hangoutsMeet' } } } } : {}) };
      let created: Record<string, unknown>;
      try {
        created = await acct.calendar.insertEvent(p.calendar_id, body, { sendUpdates: p.send_updates, ...(p.video ? { conferenceDataVersion: '1' } : {}) });
      } catch (err) {
        // 409: an event with this id exists, so this create already happened (the id is this action's alone).
        if (!(err instanceof GoogleApiError && err.status === 409)) throw classifyGoogle(err, 'calendar insert');
        created = { id, htmlLink: null };
      }
      return { externalRef: calendarObjectKey(p.account, p.calendar_id, id),
        result: { event_id: id, link: typeof created['htmlLink'] === 'string' ? created['htmlLink'] : null } };
    },
    async reconcile(p, { idemKey, startedAt, now }) {
      if (!cfg) return { status: 'unknown' };
      const acct = await withTimeout(cfg.account(p.account), ACCOUNT_TIMEOUT_MS);
      const id = calendarEventId(idemKey);
      const e = await acct.calendar.getEvent(p.calendar_id, id);
      return e !== null ? { status: 'sent', externalRef: calendarObjectKey(p.account, p.calendar_id, id) } : settledVerdict(startedAt, now);
    },
  };
}

/** Whether the event shows every change of an update. */
function updated(e: Record<string, unknown>, p: CalendarEventUpdateParams): boolean {
  if (p.summary !== null && e['summary'] !== p.summary) return false;
  if (p.description !== null && (e['description'] ?? '') !== p.description) return false;
  if (p.location !== null && (e['location'] ?? '') !== p.location) return false;
  if (p.start !== null && !sameWhen(e['start'], p.start)) return false;
  if (p.end !== null && !sameWhen(e['end'], p.end)) return false;
  if (p.attendees !== null) {
    const got = new Set(attendeesOf(e).filter((a) => a.self !== true).map((a) => (a.email ?? '').toLowerCase()));
    const want = new Set(p.attendees);
    if (got.size !== want.size || [...want].some((a) => !got.has(a))) return false;
  }
  return true;
}

export function calendarEventUpdate(cfg: GoogleExecutorConfig | null): ActionSpec<CalendarEventUpdateParams> {
  const ref = (p: CalendarEventUpdateParams): string => calendarObjectKey(p.account, p.calendar_id, p.event_id);
  return {
    type: 'calendar.event.update',
    version: 1,
    schema: CalendarEventUpdateParams as unknown as z.ZodType<CalendarEventUpdateParams>,
    derive(p) {
      return { recipients: (p.attendees ?? []).map((a) => `email:${a}`), urls: [], mentions: [] };
    },
    render(p) {
      const what = [p.summary !== null ? `title "${p.summary}"` : null, p.start !== null ? `${p.start} → ${p.end ?? ''}` : null,
        p.location !== null ? `place "${p.location}"` : null, p.description !== null ? 'description' : null,
        p.attendees !== null ? `guests ${p.attendees.join(', ') || '(none)'}` : null].filter((x) => x !== null);
      return [`Change the event ${p.event_id} (${p.account}, ${p.calendar_id}): ${what.join('; ') || 'nothing'}`];
    },
    unavailable,
    async execute(p, { halted }) {
      const acct = await accountOf(cfg, p.account);
      const body: Record<string, unknown> = {};
      if (p.summary !== null) body['summary'] = p.summary;
      if (p.description !== null) body['description'] = p.description;
      if (p.location !== null) body['location'] = p.location;
      if (p.start !== null) body['start'] = when(p.start, p.time_zone);
      if (p.end !== null) body['end'] = when(p.end, p.time_zone);
      if (p.attendees !== null) {
        // The guest list is replaced whole: people already on it keep their answer and their flags.
        const e = await readEvent(acct.calendar, p.calendar_id, p.event_id, 'calendar update');
        const have = attendeesOf(e);
        body['attendees'] = [...have.filter((a) => a.self === true),
          ...p.attendees.map((email) => have.find((a) => (a.email ?? '').toLowerCase() === email) ?? { email })];
      }
      if (await halted?.()) throw new HaltedNotSentError();
      try {
        await acct.calendar.patchEvent(p.calendar_id, p.event_id, body, { sendUpdates: p.send_updates });
      } catch (err) {
        throw classifyGoogle(err, 'calendar patch');
      }
      return { externalRef: ref(p), result: { event_id: p.event_id } };
    },
    async reconcile(p, { startedAt, now }) {
      if (!cfg) return { status: 'unknown' };
      const acct = await withTimeout(cfg.account(p.account), ACCOUNT_TIMEOUT_MS);
      const e = await acct.calendar.getEvent(p.calendar_id, p.event_id);
      if (e === null) return { status: 'not_sent' };
      return updated(e, p) ? { status: 'sent', externalRef: ref(p) } : settledVerdict(startedAt, now);
    },
  };
}

export function calendarEventRespond(cfg: GoogleExecutorConfig | null): ActionSpec<CalendarEventRespondParams> {
  const ref = (p: CalendarEventRespondParams): string => `${calendarObjectKey(p.account, p.calendar_id, p.event_id)}:response:${p.response}`;
  return {
    type: 'calendar.event.respond',
    version: 1,
    schema: CalendarEventRespondParams,
    derive() {
      return { recipients: [], urls: [], mentions: [] };
    },
    render(p) {
      return [`Answer the invitation ${p.event_id} (${p.account}): ${p.response}${p.comment ? ` ("${p.comment}")` : ''}`];
    },
    unavailable,
    async execute(p, { halted }) {
      const acct = await accountOf(cfg, p.account);
      const e = await readEvent(acct.calendar, p.calendar_id, p.event_id, 'calendar respond');
      const attendees = attendeesOf(e);
      if (!attendees.some((a) => a.self === true)) throw new NotSentError('calendar respond: the owner is not invited');
      const next = attendees.map((a) => (a.self === true
        ? { ...a, responseStatus: p.response, ...(p.comment !== null ? { comment: p.comment } : {}) } : a));
      if (await halted?.()) throw new HaltedNotSentError();
      try {
        await acct.calendar.patchEvent(p.calendar_id, p.event_id, { attendees: next }, { sendUpdates: p.send_updates });
      } catch (err) {
        throw classifyGoogle(err, 'calendar respond');
      }
      return { externalRef: ref(p), result: { event_id: p.event_id, response: p.response } };
    },
    async reconcile(p, { startedAt, now }) {
      if (!cfg) return { status: 'unknown' };
      const acct = await withTimeout(cfg.account(p.account), ACCOUNT_TIMEOUT_MS);
      const e = await acct.calendar.getEvent(p.calendar_id, p.event_id);
      if (e === null) return { status: 'not_sent' };
      const self = attendeesOf(e).find((a) => a.self === true);
      return self?.responseStatus === p.response ? { status: 'sent', externalRef: ref(p) } : settledVerdict(startedAt, now);
    },
  };
}

export function calendarActions(cfg: GoogleExecutorConfig | null): [ActionSpec<CalendarEventCreateParams>,
  ActionSpec<CalendarEventUpdateParams>, ActionSpec<CalendarEventRespondParams>] {
  return [calendarEventCreate(cfg), calendarEventUpdate(cfg), calendarEventRespond(cfg)];
}
