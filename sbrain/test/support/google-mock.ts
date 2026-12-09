// Scripted Gmail and Google Calendar accounts for the connector and executor tests (D-364 to D-367). Made-up people and
// addresses only (example.com / example.org). FakeGmail parses the raw RFC 5322 text the executor sends back into the
// message resource Gmail would store, so the echo the connector reads is the email that was built.

import { GoogleApiError, type CalendarApi, type CalendarEntry, type GmailApi } from '../../src/conn/google/api.js';
import type { GmailMessage } from '../../src/conn/google/gmail.js';

export const OWNER = 'owner@example.com';

const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64url');

/** A Gmail message resource (format full) with a plain-text body, and an HTML alternative when given. */
export function gmailMessage(o: { id: string; threadId?: string; labels?: string[]; at: Date; from: string; to: string; cc?: string;
  subject: string; text: string; html?: string; messageId?: string; extra?: Record<string, string>; attachment?: string }): GmailMessage {
  const headers = [
    { name: 'From', value: o.from }, { name: 'To', value: o.to }, ...(o.cc ? [{ name: 'Cc', value: o.cc }] : []),
    { name: 'Subject', value: o.subject }, { name: 'Message-ID', value: o.messageId ?? `<${o.id}@mail.example.org>` },
    ...Object.entries(o.extra ?? {}).map(([name, value]) => ({ name, value })),
  ];
  const plain = { mimeType: 'text/plain', filename: '', headers: [{ name: 'Content-Type', value: 'text/plain; charset="UTF-8"' }],
    body: { data: b64(o.text), size: o.text.length } };
  const parts = [plain, ...(o.html ? [{ mimeType: 'text/html', filename: '', headers: [{ name: 'Content-Type', value: 'text/html; charset=UTF-8' }],
    body: { data: b64(o.html), size: o.html.length } }] : [])];
  const alt = { mimeType: 'multipart/alternative', filename: '', body: { size: 0 }, parts };
  const payload = o.attachment
    ? { mimeType: 'multipart/mixed', filename: '', headers, body: { size: 0 }, parts: [alt,
      { mimeType: 'application/pdf', filename: o.attachment, body: { attachmentId: 'att1', size: 1234 } }] }
    : { ...alt, headers };
  return { id: o.id, threadId: o.threadId ?? o.id, labelIds: o.labels ?? ['INBOX'], internalDate: String(o.at.getTime()),
    snippet: o.text.slice(0, 40), payload } as GmailMessage;
}

/** Parses the executor's raw email (our own MIME: headers, blank line, base64 body). */
export function parseRaw(raw: string): { headers: { name: string; value: string }[]; text: string } {
  const email = Buffer.from(raw, 'base64url').toString('utf8');
  const [head = '', ...rest] = email.split('\r\n\r\n');
  const headers: { name: string; value: string }[] = [];
  for (const line of head.split('\r\n')) {
    if (/^\s/.test(line) && headers.length > 0) {
      headers[headers.length - 1]!.value += line.trim();
      continue;
    }
    const i = line.indexOf(':');
    headers.push({ name: line.slice(0, i), value: line.slice(i + 1).trim() });
  }
  return { headers, text: Buffer.from(rest.join('\r\n\r\n').replace(/\r\n/g, ''), 'base64').toString('utf8') };
}

export class FakeGmail implements GmailApi {
  messages: GmailMessage[] = [];
  history: { id: number; added: string[] }[] = [];
  historyId = 1000;
  expired = false;
  pageSize = 2;
  /** The next send fails with this (an error object), once. */
  failNextSend: Error | null = null;
  /** When true, a send reaches Gmail but the answer is lost (a timeout). */
  loseAnswer = false;
  sends: { raw: string; threadId: string | null }[] = [];
  labelSet = [{ id: 'INBOX', name: 'INBOX' }, { id: 'UNREAD', name: 'UNREAD' }, { id: 'STARRED', name: 'STARRED' },
    { id: 'Label_7', name: 'Clients' }];
  calls: string[] = [];
  now = (): Date => new Date('2026-12-09T10:00:00Z');
  readonly email: string;
  constructor(email = OWNER) {
    this.email = email;
  }

  add(m: GmailMessage): void {
    this.messages.push(m);
    this.history.push({ id: ++this.historyId, added: [m.id] });
  }

  async profile() {
    return { emailAddress: this.email, historyId: String(this.historyId) };
  }
  async listMessageIds(pageToken: string | null, q?: string) {
    this.calls.push(`list:${q ?? ''}`);
    let ms = this.messages.filter((m) => !(m.labelIds ?? []).some((l) => l === 'SPAM' || l === 'TRASH'));
    const id = q && /rfc822msgid:(\S+)/.exec(q)?.[1];
    if (id) ms = ms.filter((m) => (m.payload.headers ?? []).some((h) => h.name.toLowerCase() === 'message-id' && h.value === `<${id}>`));
    else if (q?.includes('in:sent')) {
      const after = Number(/after:(\d+)/.exec(q)?.[1] ?? 0) * 1000;
      ms = ms.filter((m) => (m.labelIds ?? []).includes('SENT') && Number(m.internalDate) >= after);
    }
    const ids = [...ms].reverse().map((m) => m.id); // newest first
    const start = Number(pageToken ?? 0);
    const page = ids.slice(start, start + this.pageSize);
    return { ids: page, next: start + this.pageSize < ids.length ? String(start + this.pageSize) : null };
  }
  async getMessage(id: string) {
    this.calls.push(`get:${id}`);
    return this.messages.find((m) => m.id === id) ?? null;
  }
  async messageHeaders(id: string, names: readonly string[]) {
    const m = this.messages.find((x) => x.id === id);
    if (!m) return null;
    const want = new Set(names.map((n) => n.toLowerCase()));
    const headers: Record<string, string> = {};
    for (const h of m.payload.headers ?? []) if (want.has(h.name.toLowerCase())) headers[h.name.toLowerCase()] = h.value;
    return { id, threadId: m.threadId, headers };
  }
  async listHistory(start: string, pageToken: string | null) {
    if (this.expired) return 'expired' as const;
    const recs = this.history.filter((h) => h.id > Number(start));
    const from = Number(pageToken ?? 0);
    const page = recs.slice(from, from + this.pageSize);
    const added = page.flatMap((h) => h.added.map((id) => ({ id, labelIds: this.messages.find((m) => m.id === id)?.labelIds ?? [] })));
    return { added, historyId: String(this.historyId), next: from + this.pageSize < recs.length ? String(from + this.pageSize) : null };
  }
  async send(raw: string, threadId: string | null) {
    this.sends.push({ raw, threadId });
    if (this.failNextSend) {
      const e = this.failNextSend;
      this.failNextSend = null;
      throw e;
    }
    const { headers, text } = parseRaw(raw);
    const id = `s${this.messages.length + 1}`;
    const m: GmailMessage = { id, threadId: threadId ?? `t${id}`, labelIds: ['SENT'], internalDate: String(this.now().getTime()),
      payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: this.email }, ...headers], body: { data: b64(text) } } } as GmailMessage;
    this.add(m);
    if (this.loseAnswer) throw new Error('socket hang up');
    return { id, threadId: m.threadId };
  }
  async modifyThread(threadId: string, add: readonly string[], remove: readonly string[]) {
    for (const m of this.messages.filter((x) => x.threadId === threadId)) {
      m.labelIds = [...new Set([...(m.labelIds ?? []).filter((l) => !remove.includes(l)), ...add])];
    }
  }
  async threadLabels(threadId: string) {
    const ms = this.messages.filter((m) => m.threadId === threadId);
    return ms.length === 0 ? null : ms.map((m) => [...(m.labelIds ?? [])]);
  }
  async labels() {
    return this.labelSet;
  }
}

export class FakeCalendar implements CalendarApi {
  cals: CalendarEntry[] = [{ id: OWNER, summary: OWNER, primary: true, accessRole: 'owner', timeZone: 'Europe/Paris' }];
  store = new Map<string, Record<string, unknown>[]>();
  /** Each change bumps the counter; a sync token is the counter when it was issued. */
  seq = 0;
  changed = new Map<string, number>();
  giveSyncToken = true;
  goneTokens = new Set<string>();
  queries: Record<string, string>[] = [];
  failNext: Error | null = null;

  put(calendarId: string, e: Record<string, unknown>): void {
    const list = this.store.get(calendarId) ?? [];
    const i = list.findIndex((x) => x['id'] === e['id']);
    const next = { ...e, updated: new Date(Date.UTC(2026, 11, 1, 0, 0, ++this.seq)).toISOString() };
    if (i >= 0) list[i] = next;
    else list.push(next);
    this.store.set(calendarId, list);
    this.changed.set(`${calendarId}\u0000${String(e['id'])}`, this.seq);
  }

  async calendars() {
    return this.cals;
  }
  async events(calendarId: string, query: Record<string, string>, pageToken: string | null) {
    this.queries.push({ ...query, ...(pageToken ? { pageToken } : {}) });
    const all = this.store.get(calendarId) ?? [];
    let items = all;
    if (query['syncToken']) {
      if (this.goneTokens.has(query['syncToken'])) return 'gone' as const;
      const since = Number(query['syncToken']);
      items = all.filter((e) => (this.changed.get(`${calendarId}\u0000${String(e['id'])}`) ?? 0) > since);
    } else if (query['updatedMin']) {
      items = all.filter((e) => String(e['updated']) >= query['updatedMin']!);
    }
    return { items, next: null, syncToken: this.giveSyncToken ? String(this.seq) : null };
  }
  async getEvent(calendarId: string, eventId: string) {
    return (this.store.get(calendarId) ?? []).find((e) => e['id'] === eventId) ?? null;
  }
  async insertEvent(calendarId: string, body: Record<string, unknown>, _query: Record<string, string>) {
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = null;
      throw e;
    }
    if ((this.store.get(calendarId) ?? []).some((e) => e['id'] === body['id'])) throw new GoogleApiError(409, 'duplicate', 'calendar events.insert');
    this.put(calendarId, { ...body, status: 'confirmed', organizer: { email: OWNER, self: true }, htmlLink: 'https://calendar.example.org/e' });
    return (await this.getEvent(calendarId, String(body['id'])))!;
  }
  async patchEvent(calendarId: string, eventId: string, body: Record<string, unknown>, _query: Record<string, string>) {
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = null;
      throw e;
    }
    const e = await this.getEvent(calendarId, eventId);
    if (!e) throw new GoogleApiError(404, 'notFound', 'calendar events.patch');
    this.put(calendarId, { ...e, ...body });
    return (await this.getEvent(calendarId, eventId))!;
  }
}
