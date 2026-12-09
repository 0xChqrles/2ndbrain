// Gmail and Google Calendar over plain `fetch` (no googleapis dependency; D-364): the few calls the connectors and the
// executors make, behind small interfaces the tests fake. Reads retry a 429 or a 5xx a few times (they change nothing);
// writes are one attempt: the executor decides what a failure means (gate/gmail.ts, gate/calendar.ts).
// Errors carry the HTTP status and Google's reason, never a response body (it can quote content).

import type { FetchLike, GoogleAuth } from './oauth.js';

export const GMAIL_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
export const CALENDAR_BASE = 'https://www.googleapis.com/calendar/v3';

/** A Google API error. `notSent`: the request provably changed nothing (a 4xx other than 408), for a write. */
export class GoogleApiError extends Error {
  override name = 'GoogleApiError';
  readonly status: number;
  readonly reason: string;
  readonly api: string;
  constructor(status: number, reason: string, api: string) {
    super(`${api}: ${status} ${reason}`);
    this.status = status;
    this.reason = reason;
    this.api = api;
  }
  get notSent(): boolean {
    return this.status >= 400 && this.status < 500 && this.status !== 408;
  }
}

/** No access token could be minted (the token endpoint failed): the request was never made. */
export class GoogleTokenUnavailableError extends Error {
  override name = 'GoogleTokenUnavailableError';
  constructor(cause: unknown) {
    super('google: no access token', { cause });
  }
}

export interface GoogleHttp {
  /** One call; `retry`: a read, retried on 429/5xx/network errors (3 more tries, backing off). */
  call(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, o?: { query?: Record<string, string | string[] | undefined>;
    body?: unknown; retry?: boolean; api?: string }): Promise<unknown>;
}

export function googleHttp(auth: Pick<GoogleAuth, 'accessToken' | 'invalidate'>, o: { fetcher?: FetchLike; timeoutMs?: number;
  sleep?: (ms: number) => Promise<void> } = {}): GoogleHttp {
  const fetcher = o.fetcher ?? (fetch as unknown as FetchLike);
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timeoutMs = o.timeoutMs ?? 30_000;
  return {
    async call(method, url, c = {}) {
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(c.query ?? {})) {
        if (v === undefined) continue;
        for (const x of Array.isArray(v) ? v : [v]) q.append(k, x);
      }
      const full = q.size > 0 ? `${url}?${q.toString()}` : url;
      const api = c.api ?? `${method} ${new URL(url).pathname.split('/').slice(0, 5).join('/')}`;
      for (let attempt = 0; ; attempt++) {
        const last = !c.retry || attempt >= 3;
        let status: number;
        let text: string;
        let token: string;
        try {
          token = await auth.accessToken();
        } catch (err) {
          if (err instanceof Error && err.name === 'GoogleAuthExpiredError') throw err;
          if (last) throw new GoogleTokenUnavailableError(err);
          await sleep(1000 * 2 ** attempt);
          continue;
        }
        try {
          const headers: Record<string, string> = { authorization: `Bearer ${token}` };
          if (c.body !== undefined) headers['content-type'] = 'application/json';
          const res = await fetcher(full, { method, headers, ...(c.body !== undefined ? { body: JSON.stringify(c.body) } : {}),
            signal: AbortSignal.timeout(timeoutMs) });
          status = res.status;
          text = await res.text();
        } catch (err) {
          if (last) throw err;
          await sleep(1000 * 2 ** attempt);
          continue;
        }
        if (status >= 200 && status < 300) return text === '' ? {} : JSON.parse(text) as unknown;
        if (status === 401) auth.invalidate(); // a token revoked early: the next call mints another
        if (!last && (status === 429 || status >= 500 || status === 401)) {
          await sleep(1000 * 2 ** attempt);
          continue;
        }
        throw new GoogleApiError(status, reasonOf(text), api);
      }
    },
  };
}

function reasonOf(text: string): string {
  try {
    const j = JSON.parse(text) as { error?: { errors?: { reason?: unknown }[]; status?: unknown } | string };
    if (typeof j.error === 'string') return j.error;
    const r = j.error?.errors?.[0]?.reason ?? j.error?.status;
    if (typeof r === 'string' && /^[\w.-]{1,60}$/.test(r)) return r;
  } catch { /* not JSON */ }
  return 'error';
}

// ─────────────────────────────── Gmail ───────────────────────────────

export interface GmailHistoryPage {
  /** Messages added since the start id, with the labels the history record gives (spam and trash are skipped early). */
  added: { id: string; labelIds: string[] }[];
  historyId: string;
  next: string | null;
}

export interface GmailApi {
  profile(): Promise<{ emailAddress: string; historyId: string }>;
  /** One page of message ids, newest first (spam and trash excluded); `q` a Gmail search. */
  listMessageIds(pageToken: string | null, q?: string): Promise<{ ids: string[]; next: string | null }>;
  /** The message in `full` format; null when it is gone (404). */
  getMessage(id: string): Promise<unknown>;
  /** The message's headers (format metadata); null when it is gone. */
  messageHeaders(id: string, names: readonly string[]): Promise<{ id: string; threadId: string; headers: Record<string, string> } | null>;
  /** users.history.list; 'expired' when the start id is too old (404): a full sweep then. */
  listHistory(startHistoryId: string, pageToken: string | null): Promise<GmailHistoryPage | 'expired'>;
  send(raw: string, threadId: string | null): Promise<{ id: string; threadId: string }>;
  modifyThread(threadId: string, add: readonly string[], remove: readonly string[]): Promise<void>;
  /** The label ids of each message of the thread; null when it is gone. */
  threadLabels(threadId: string): Promise<string[][] | null>;
  labels(): Promise<{ id: string; name: string }[]>;
}

const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

export function gmailApi(http: GoogleHttp): GmailApi {
  const get = (path: string, query?: Record<string, string | string[] | undefined>): Promise<unknown> =>
    http.call('GET', `${GMAIL_BASE}${path}`, { ...(query ? { query } : {}), retry: true, api: `gmail GET ${path.split('/')[1] ?? ''}` });
  const orNull = async <T>(p: Promise<T>): Promise<T | null> => p.catch((err: unknown) => {
    if (err instanceof GoogleApiError && err.status === 404) return null;
    throw err;
  });
  return {
    async profile() {
      const p = await get('/profile') as { emailAddress?: unknown; historyId?: unknown };
      return { emailAddress: String(p.emailAddress ?? ''), historyId: String(p.historyId ?? '') };
    },
    async listMessageIds(pageToken, q) {
      const r = await get('/messages', { maxResults: '500', includeSpamTrash: 'false', pageToken: pageToken ?? undefined, q }) as
        { messages?: { id?: unknown }[]; nextPageToken?: unknown };
      return { ids: (r.messages ?? []).map((m) => String(m.id)), next: typeof r.nextPageToken === 'string' ? r.nextPageToken : null };
    },
    async getMessage(id) {
      return orNull(get(`/messages/${encodeURIComponent(id)}`, { format: 'full' }));
    },
    async messageHeaders(id, names) {
      const m = await orNull(get(`/messages/${encodeURIComponent(id)}`, { format: 'metadata', metadataHeaders: [...names] })) as
        { id?: unknown; threadId?: unknown; payload?: { headers?: { name?: unknown; value?: unknown }[] } } | null;
      if (m === null) return null;
      const headers: Record<string, string> = {};
      for (const h of m.payload?.headers ?? []) if (typeof h.name === 'string' && typeof h.value === 'string') headers[h.name.toLowerCase()] = h.value;
      return { id: String(m.id), threadId: String(m.threadId), headers };
    },
    async listHistory(startHistoryId, pageToken) {
      let r: { history?: { messagesAdded?: { message?: { id?: unknown; labelIds?: unknown } }[] }[]; historyId?: unknown;
        nextPageToken?: unknown };
      try {
        r = await get('/history', { startHistoryId, historyTypes: 'messageAdded', maxResults: '500', pageToken: pageToken ?? undefined }) as typeof r;
      } catch (err) {
        if (err instanceof GoogleApiError && err.status === 404) return 'expired';
        throw err;
      }
      const added = (r.history ?? []).flatMap((h) => (h.messagesAdded ?? []).map((a) => ({ id: String(a.message?.id ?? ''),
        labelIds: strs(a.message?.labelIds) }))).filter((a) => a.id !== '');
      return { added, historyId: String(r.historyId ?? startHistoryId), next: typeof r.nextPageToken === 'string' ? r.nextPageToken : null };
    },
    async send(raw, threadId) {
      const r = await http.call('POST', `${GMAIL_BASE}/messages/send`, { body: { raw, ...(threadId ? { threadId } : {}) }, api: 'gmail send' }) as
        { id?: unknown; threadId?: unknown };
      if (typeof r.id !== 'string') throw new Error('gmail send: no message id in the answer');
      return { id: r.id, threadId: String(r.threadId ?? '') };
    },
    async modifyThread(threadId, add, remove) {
      await http.call('POST', `${GMAIL_BASE}/threads/${encodeURIComponent(threadId)}/modify`,
        { body: { addLabelIds: [...add], removeLabelIds: [...remove] }, api: 'gmail threads.modify' });
    },
    async threadLabels(threadId) {
      const t = await orNull(get(`/threads/${encodeURIComponent(threadId)}`, { format: 'minimal' })) as { messages?: { labelIds?: unknown }[] } | null;
      return t === null ? null : (t.messages ?? []).map((m) => strs(m.labelIds));
    },
    async labels() {
      const r = await get('/labels') as { labels?: { id?: unknown; name?: unknown }[] };
      return (r.labels ?? []).map((l) => ({ id: String(l.id), name: String(l.name) }));
    },
  };
}

// ─────────────────────────────── Calendar ───────────────────────────────

export interface CalendarEntry {
  id: string;
  summary: string | null;
  primary: boolean;
  accessRole: string;
  timeZone: string | null;
}

export interface CalendarEventsPage {
  items: unknown[];
  next: string | null;
  /** On the last page of a listing that can be followed incrementally (Google decides). */
  syncToken: string | null;
}

export interface CalendarApi {
  calendars(): Promise<CalendarEntry[]>;
  /** events.list; 'gone' when the sync token expired (410): a full sync then. */
  events(calendarId: string, query: Record<string, string>, pageToken: string | null): Promise<CalendarEventsPage | 'gone'>;
  getEvent(calendarId: string, eventId: string): Promise<Record<string, unknown> | null>;
  insertEvent(calendarId: string, body: Record<string, unknown>, query: Record<string, string>): Promise<Record<string, unknown>>;
  patchEvent(calendarId: string, eventId: string, body: Record<string, unknown>, query: Record<string, string>): Promise<Record<string, unknown>>;
}

export function calendarApi(http: GoogleHttp): CalendarApi {
  const cal = (id: string): string => `${CALENDAR_BASE}/calendars/${encodeURIComponent(id)}`;
  return {
    async calendars() {
      const out: CalendarEntry[] = [];
      for (let page: string | null = null, first = true; first || page !== null; first = false) {
        const r = await http.call('GET', `${CALENDAR_BASE}/users/me/calendarList`, { query: { maxResults: '250', pageToken: page ?? undefined },
          retry: true, api: 'calendar calendarList' }) as { items?: Record<string, unknown>[]; nextPageToken?: unknown };
        for (const c of r.items ?? []) {
          out.push({ id: String(c['id']), summary: typeof c['summaryOverride'] === 'string' ? c['summaryOverride']
            : typeof c['summary'] === 'string' ? c['summary'] : null, primary: c['primary'] === true,
          accessRole: String(c['accessRole'] ?? 'reader'), timeZone: typeof c['timeZone'] === 'string' ? c['timeZone'] : null });
        }
        page = typeof r.nextPageToken === 'string' ? r.nextPageToken : null;
      }
      return out;
    },
    async events(calendarId, query, pageToken) {
      try {
        const r = await http.call('GET', `${cal(calendarId)}/events`, { query: { maxResults: '2500', ...query, pageToken: pageToken ?? undefined },
          retry: true, api: 'calendar events.list' }) as { items?: unknown[]; nextPageToken?: unknown; nextSyncToken?: unknown };
        return { items: r.items ?? [], next: typeof r.nextPageToken === 'string' ? r.nextPageToken : null,
          syncToken: typeof r.nextSyncToken === 'string' ? r.nextSyncToken : null };
      } catch (err) {
        if (err instanceof GoogleApiError && err.status === 410) return 'gone';
        throw err;
      }
    },
    async getEvent(calendarId, eventId) {
      try {
        return await http.call('GET', `${cal(calendarId)}/events/${encodeURIComponent(eventId)}`, { retry: true, api: 'calendar events.get' }) as
          Record<string, unknown>;
      } catch (err) {
        if (err instanceof GoogleApiError && (err.status === 404 || err.status === 410)) return null;
        throw err;
      }
    },
    async insertEvent(calendarId, body, query) {
      return await http.call('POST', `${cal(calendarId)}/events`, { body, query, api: 'calendar events.insert' }) as Record<string, unknown>;
    },
    async patchEvent(calendarId, eventId, body, query) {
      return await http.call('PATCH', `${cal(calendarId)}/events/${encodeURIComponent(eventId)}`, { body, query, api: 'calendar events.patch' }) as
        Record<string, unknown>;
    },
  };
}

export interface GoogleAccount {
  label: string;
  email: string;
  gmail: GmailApi;
  calendar: CalendarApi;
}
