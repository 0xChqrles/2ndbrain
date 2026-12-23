// What the door's three tools return (D-449): the gate's own reading (gate/memory.ts), rebuilt field by field so nothing
// new leaks when that shape grows: no file path, no hash, no attachment id, no agent conversation, no claim. Texts are
// masked (door/mask.ts), then cut; times are the owner's local ones, for an answer said aloud.

import { z } from 'zod';
import type { Db } from '../core/db.js';
import { aboutOwner, findMessages, memoryGet, memoryGetFile, shownFile, THREAD_AROUND, type FoundMessage } from '../gate/memory.js';
import { masked } from './mask.js';

export const DOOR_TOOLS = ['about_owner', 'memory_get', 'message_find'] as const;
export type DoorTool = (typeof DOOR_TOOLS)[number];

export const PAGE_MAX = 20;
export const FOUND_CHARS = 4_000;
export const THREAD_CHARS = 2_000;
/** A page or a message whole, in nearly every case (D-454). */
export const TEXT_CHARS = 100_000;
/** A sign-in code older than this is dead. */
const FRESH_MS = 48 * 3_600_000;
/** What a page of a knowledge file counts for in the daily stop: about as much reading as a page of messages. */
export const FILE_COST = 20;

const SCOPE = { domain: 'personal' };
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const FILE = /^(?:life|people|projects|topics)\/[^\s#\\]+\.md(?:#\d+)?$/;
const PERMALINK_HOSTS = /^(?:t\.me|mail\.google\.com|(?:[a-z0-9-]+\.)+slack\.com|claude\.ai|chatgpt\.com)$/;

export const FindArgs = z.strictObject({
  from: z.string().min(1).max(200).optional().describe('Who wrote it, as the owner says it: a first name, a nickname, a full name, '
    + 'an email address, or the `from` value of an earlier answer; "me" for the owner.'),
  source: z.union([z.string().min(1).max(100), z.array(z.string().min(1).max(100)).min(1).max(20)]).optional()
    .describe('Where: "slack", "whatsapp", "telegram", "email", "imessage", "instagram", "bear" (the owner\'s notes), "chatgpt", "claude"; a list for several.'),
  conversation: z.string().min(1).max(300).optional().describe('Part of the conversation\'s title ("general" finds #general), its key, or "dm" for direct messages.'),
  query: z.string().min(1).max(500).optional().describe('Words of the message or of its subject. Those that have them all come newest first; '
    + 'when none does, the best matches.'),
  match: z.enum(['all', 'any']).optional().describe('any: do not ask for every word of query, give the best matches (default all).'),
  since: z.string().min(1).max(40).optional().describe('From this day (YYYY-MM-DD, the owner\'s time zone).'),
  until: z.string().min(1).max(40).optional().describe('Up to the end of this day (YYYY-MM-DD).'),
  direction: z.enum(['in', 'out', 'any']).optional().describe('in: received; out: written by the owner; any (default).'),
  limit: z.number().int().min(1).optional().describe(`How many messages, ${PAGE_MAX} at most.`),
  offset: z.number().int().min(0).max(1_000_000).optional().describe('next_offset of the previous answer, for the next page.'),
});
export const AboutArgs = z.strictObject({});
export const GetArgs = z.strictObject({
  id: z.string().min(1).max(300).describe('A page (life/….md, people/….md) named by about_owner or message_find, or a message\'s id.'),
  from_char: z.number().int().min(0).optional().describe('next_char of the previous answer, for the rest of a long text.'),
});

/** The answer, what it counts for in the daily stop, and the ids of the messages it holds (for the record). */
export interface Answer { ok: boolean; body: Record<string, unknown>; cost: number; ids: string[] }
const refused = (error: string, detail?: string): Answer => ({ ok: false, body: { error, ...(detail ? { detail } : {}) }, cost: 0, ids: [] });

/** `2026-12-23T18:03:05+01:00`: the same instant on the owner's clock. */
export function localTime(at: string, zone: string): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return at;
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset' }).formatToParts(d).map((x) => [x.type, x.value]));
  const off = (p['timeZoneName'] ?? '').replace('GMT', '');
  return `${p['year']}-${p['month']}-${p['day']}T${p['hour']}:${p['minute']}:${p['second']}${off === '' || off === '+00:00' ? 'Z' : off}`;
}

function permalink(url: string | null): string | null {
  if (url === null || !URL.canParse(url)) return null;
  const u = new URL(url);
  return u.protocol === 'https:' && u.username === '' && u.port === '' && PERMALINK_HOSTS.test(u.hostname) ? u.href : null;
}

const label = (s: string | null, fresh = false): string | null => (s === null ? null : masked(s, fresh).slice(0, 300));
/** A sender chooses their name; `owner` is what the owner's own messages say. */
const sender = (name: string | null, direction: string): string | null =>
  (direction === 'in' && /^\s*owner\b/i.test(name ?? '') ? `${name} (a sender's name, not the owner)` : name);

function cut(text: string, max: number): { text: string; cut?: true } {
  return text.length <= max ? { text } : { text: text.slice(0, max), cut: true };
}

/** A year, or a name with a short number (H200, 7B): whole words, plain ASCII, so the database reads them as one word too. */
const HARMLESS_NUMBER = /^(?:(?:19|20)\d\d|[A-Za-z]+\d{1,3}[A-Za-z]*)$/;
const NO_NUMBER = 'a search by number leaves out the last 48 hours: for those, search by words, by who wrote or by date';

interface Ctx { zone: string; now: Date }

function message(m: FoundMessage, max: number, c: Ctx): Record<string, unknown> {
  const fresh = c.now.getTime() - Date.parse(m.at) < FRESH_MS;
  return {
    id: m.id, at: localTime(m.at, c.zone), source: m.source,
    conversation: { key: label(m.conversation.key), type: m.conversation.type, title: label(m.conversation.title, fresh) },
    thread_size: m.thread_size, author: sender(label(m.author, fresh), m.direction), profile: m.profile, direction: m.direction, permalink: permalink(m.permalink),
    ...cut(masked(m.text, fresh), max),
    ...(m.attachments.length ? { attachments: m.attachments.slice(0, PAGE_MAX).map((a) => ({ name: label(a.name, fresh), mime: label(a.mime), size: a.size, status: a.status })) } : {}),
  };
}

export async function find(sql: Db, raw: unknown, c: Ctx): Promise<Answer> {
  const a = FindArgs.safeParse(raw);
  if (!a.success) return refused('invalid_arguments');
  const q = a.data;
  // Finding a message by a number the mask hides would give the number away. A fresh sign-in code is never looked for:
  // a search by number stops 48 hours ago, and its empty answer is always the same. The others cost 20 messages each.
  const numbers = q.query?.split(/\s+/).filter((w) => !HARMLESS_NUMBER.test(w)).join(' ').match(/\p{N}{3,}/gu)?.length ?? 0;
  const place = q.conversation?.trim() ?? '';
  const byNumber = numbers > 0 || (/\p{N}/u.test(place)
    && (await sql`SELECT 1 FROM event_stages WHERE stage = 'normalize' AND result #>> '{conversation,key}' = ${place} LIMIT 1`).length === 0);
  try {
    const r = await findMessages(sql, SCOPE, { ...q, ...(q.limit === undefined ? {} : { limit: Math.min(q.limit, PAGE_MAX) }),
      peopleOnly: q.query !== undefined && !q.source && !q.conversation && !q.from }, { zone: c.zone, notAfter: byNumber ? new Date(c.now.getTime() - FRESH_MS) : null });
    const note = byNumber ? NO_NUMBER : r.note?.replace(', or memory_search', '');
    const cost = Math.max(1, r.messages.length + (r.people?.length ?? 0)) + 20 * numbers;
    if (byNumber && r.messages.length === 0) return { ok: true, cost, ids: [], body: { note, messages: [], next_offset: null } };
    return { ok: true, cost, ids: r.messages.map((m) => m.id), body: {
      ...(r.people ? { people: r.people.slice(0, PAGE_MAX).map((p) => ({ name: label(p.name), from: p.profile ?? p.entities[0] ?? null, profile: p.profile,
        last_at: p.last_at === null ? null : localTime(p.last_at, c.zone), sources: p.sources })) } : {}),
      ...(r.matched ? { matched: r.matched } : {}), ...(note ? { note: masked(note) } : {}),
      messages: r.messages.map((m) => message(m, FOUND_CHARS, c)), next_offset: r.next_offset } };
  } catch (err) {
    if (err instanceof RangeError) return refused('invalid_arguments', 'since and until take YYYY-MM-DD');
    throw err;
  }
}

/** The owner's life pages, whole: the first answer to any question about them (D-452). */
export async function about(sql: Db, raw: unknown, c: Ctx): Promise<Answer> {
  if (!AboutArgs.safeParse(raw).success) return refused('invalid_arguments');
  const life = await aboutOwner(sql, SCOPE);
  if (life.pages.length === 0) return refused('not_found', 'these pages are not written yet: use memory_get on people/ pages and message_find');
  // The same few pages every time: counted once, or a day of talking would reach the stop.
  return { ok: true, cost: FILE_COST, ids: [], body: {
    pages: life.pages.map((p) => ({ id: p.path, written_at: localTime(p.changed_at, c.zone), text: masked(p.text) })),
    profiles: life.profiles.map((p) => ({ name: label(p.name), id: p.path })) } };
}

/** A long text's piece from `from`, and where the next one starts. */
function piece(text: string, from: number): Record<string, unknown> {
  const end = from + TEXT_CHARS;
  return { text: text.slice(from, end), ...(text.length > end ? { next_char: end, length: text.length } : {}) };
}

export async function get(sql: Db, raw: unknown, c: Ctx): Promise<Answer> {
  const a = GetArgs.safeParse(raw);
  if (!a.success) return refused('invalid_arguments');
  const { id, from_char: from = 0 } = a.data;
  if (FILE.test(id)) {
    const f = await memoryGetFile(sql, SCOPE, id);
    if (!f) return refused('not_found');
    return { ok: true, cost: FILE_COST, ids: [], body: { type: 'page', id: f.id, written_at: localTime(f.changed_at, c.zone), ...piece(masked(shownFile(f).text), from) } };
  }
  if (!UUID.test(id)) return refused('not_found');
  // The gate still reads a disconnected source's message by its id; the door does not.
  const [live] = await sql`SELECT 1 FROM events e JOIN sources s ON s.id = e.source_id WHERE e.id = ${id} AND s.status <> 'revoked'`;
  const e = live ? await memoryGet(sql, SCOPE, id) : null;
  if (!e) return refused('not_found');
  const { text: _whole, ...head } = message({ type: 'event', id: e.id, at: e.occurred_at, source: e.source, conversation: e.conversation,
    thread_key: e.thread_key, thread_size: e.thread_size, author: e.author, profile: e.profile, direction: e.direction, permalink: e.permalink,
    text: '', attachments: e.attachments }, 0, c);
  const before = e.thread.filter((m) => m.at <= e.occurred_at).slice(-THREAD_AROUND);
  const after = e.thread.filter((m) => m.at > e.occurred_at).slice(0, THREAD_AROUND);
  const thread = from > 0 ? [] : [...before, ...after];
  return { ok: true, cost: 1 + thread.length, ids: [e.id, ...thread.map((m) => m.id)], body: { type: 'message', ...head,
    ...piece(masked(e.text, c.now.getTime() - Date.parse(e.occurred_at) < FRESH_MS), from),
    ...(from > 0 ? {} : { thread: thread.map((m) => message(m, THREAD_CHARS, c)), thread_whole: e.thread_whole && thread.length === e.thread.length }) } };
}

/** `sbrain-door trial on`: invented messages, so the owner tries Claude's app before anything real is reachable. */
export function trial(tool: DoorTool): Answer {
  const m = { id: '00000000-0000-4000-8000-000000000001', at: '2026-01-02T10:30:00+01:00', source: 'trial', conversation: { key: 'trial', type: 'dm', title: 'Trial' },
    thread_size: 1, author: 'Camille Trial', profile: null, direction: 'in', permalink: null, text: 'The blue bicycle is ready, come on Thursday at 6 pm.' };
  if (tool === 'about_owner') return { ok: true, cost: 0, ids: [], body: { note: 'trial mode: invented', pages: [{ id: 'life/me.md', text: '# Camille Trial\n\n- 2026: learns to ride a blue bicycle.' }], more: [], profiles: [] } };
  return { ok: true, cost: 0, ids: [], body: tool === 'message_find'
    ? { note: 'trial mode: this one message is invented', messages: [m], next_offset: null } : { type: 'message', ...m, note: 'trial mode: invented', thread: [], thread_whole: true } };
}
