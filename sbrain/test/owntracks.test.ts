// The location source (D-385, D-386): OwnTracks payloads of every `_type` normalized, dedup keys stable across a retried
// post, the listener's auth, halt and failure answers over a real HTTP round trip on an ephemeral port, stays and moves
// collapsed from a day of fixes, and, on a live database, the store, the pipeline (stored, routed `location`, never
// Q-read) and `sbrain location`. Every coordinate and name here is made up.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runLocation } from '../src/cli/location.js';
import { runSource } from '../src/cli/source.js';
import type { Logger } from '../src/core/log.js';
import { OwnTracksNoSourceError, storeOwnTracks, type OwnTracksPost } from '../src/conn/owntracks/ingest.js';
import { normalizeOwnTracks } from '../src/conn/owntracks/normalize.js';
import { locationFix, ownTracksExternalId, regionDefs, regionTransition, type LocationFix } from '../src/conn/owntracks/raw.js';
import { basicAuthOk, messagesOf, OWNTRACKS_PATH, owntracksListenFromEnv, startOwnTracks } from '../src/conn/owntracks/server.js';
import { m0Registry } from '../src/gate/actions.js';
import type { GateDeps } from '../src/gate/gateway.js';
import { drainJobs } from '../src/orch/jobs.js';
import { collapseLocation, distanceM, locationText, MAX_ACC_M, type Stay } from '../src/orch/location.js';
import { pipelineHandlers } from '../src/orch/start.js';
import type { OrchDeps } from '../src/orch/support.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const quiet: Logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const T0 = Date.UTC(2026, 11, 10, 7, 0) / 1000; // 2026-12-10 08:00 in Paris
const HOME = { lat: 48.85, lon: 2.35 };
const OFFICE = { lat: 48.87, lon: 2.33 };

const location = (tst: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  _type: 'location', tst, lat: HOME.lat, lon: HOME.lon, acc: 12, alt: 40, vac: 3, vel: 0, batt: 81, bs: 1, conn: 'w',
  SSID: 'Net', BSSID: 'aa:bb', inregions: ['Home'], t: 'v', m: 1, tid: 'me', topic: 'owntracks/me/phone',
  created_at: tst + 1, ...over });
const raw = (message: Record<string, unknown>, account = 'me/phone'): Record<string, unknown> => ({ v: 1, account, user: 'me',
  device: 'phone', received_at: '2026-12-10T12:00:00.000Z', message });

describe('OwnTracks payloads', () => {
  it('normalizes a location: the fix time, the fields in the document, one line of text, never triaged', () => {
    const n = normalizeOwnTracks(raw(location(T0)));
    expect(n).toMatchObject({ kind: 'message', objectKey: `owntracks:me/phone:location:${T0}`, objectVersion: 1,
      occurredAt: new Date(T0 * 1000).toISOString(), direction: 'internal', threadKey: 'owntracks:me/phone', author: null,
      conversation: { key: 'owntracks:me/phone', type: 'location' }, noTriage: 'location' });
    expect(n.document).toMatchObject({ type: 'location', lat: HOME.lat, lon: HOME.lon, acc: 12, alt: 40, vel: 0, batt: 81,
      battery_state: 'unplugged', conn: 'wifi', ssid: 'Net', bssid: 'aa:bb', regions: ['Home'], trigger: 'v', monitoring: 1,
      tid: 'me', account: 'me/phone' });
    expect(n.text).toBe('Location · 48.85000, 2.35000 ±12 m · in Home · wifi Net · battery 81%');
  });

  it('normalizes transitions, waypoints, status, lwt, other types and a body that is not JSON', () => {
    const tr = normalizeOwnTracks(raw({ _type: 'transition', tst: T0, wtst: T0 - 9999, event: 'leave', desc: 'Home', rid: 'r1',
      lat: HOME.lat, lon: HOME.lon, acc: 30, t: 'c', tid: 'me' }));
    expect(tr.text).toBe('Left Home · 48.85000, 2.35000 ±30 m');
    expect(tr.document).toMatchObject({ type: 'transition', event: 'leave', regions: ['Home'] });
    expect(tr.objectKey).toBe(`owntracks:me/phone:transition:${T0}:leave:r1`);
    const wp = normalizeOwnTracks(raw({ _type: 'waypoint', tst: T0, desc: 'Office', lat: OFFICE.lat, lon: OFFICE.lon, rad: 150 }));
    expect(wp.text).toBe('Region Office defined · 48.87000, 2.33000 · radius 150 m');
    const wps = normalizeOwnTracks(raw({ _type: 'waypoints', waypoints: [{ _type: 'waypoint', desc: 'Home', lat: 1, lon: 2, rad: 50, tst: 1 },
      { _type: 'waypoint', desc: 'Office', lat: 3, lon: 4, rad: 60, tst: 2 }] }));
    expect(wps.text).toBe('Regions on the phone: Home, Office');
    expect(wps.occurredAt).toBe('2026-12-10T12:00:00.000Z'); // no tst: when it arrived
    expect(normalizeOwnTracks(raw({ _type: 'status', iOS: { version: '18' } })).text).toBe('OwnTracks status');
    expect(normalizeOwnTracks(raw({ _type: 'lwt', tst: T0 })).text).toBe('OwnTracks: the phone lost its connection');
    expect(normalizeOwnTracks(raw({ _type: 'steps', tst: T0, steps: 4000 })).document.type).toBe('steps');
    expect(normalizeOwnTracks(raw({ _type: 'unparsed', text: 'oops' })).text).toBe('OwnTracks: a body that is not JSON');
    expect(normalizeOwnTracks(raw({ foo: 1 })).document.type).toBe('unknown');
  });

  it('keys a retried message the same, whatever its created_at, and different messages apart', () => {
    expect(ownTracksExternalId(location(T0))).toBe(ownTracksExternalId(location(T0, { created_at: T0 + 60 })));
    expect(ownTracksExternalId(location(T0))).not.toBe(ownTracksExternalId(location(T0 + 1)));
    const status = { _type: 'status', iOS: { version: '18' }, created_at: 1 };
    expect(ownTracksExternalId(status)).toBe(ownTracksExternalId({ ...status, created_at: 2 }));
    expect(ownTracksExternalId(status)).not.toBe(ownTracksExternalId({ ...status, iOS: { version: '19' } }));
    expect(ownTracksExternalId({ _type: 'transition', tst: T0, event: 'enter', desc: 'Home' }))
      .not.toBe(ownTracksExternalId({ _type: 'transition', tst: T0, event: 'leave', desc: 'Home' }));
  });

  it('reads fixes, regions and transitions back from stored payloads', () => {
    expect(locationFix(raw(location(T0)))).toEqual({ at: new Date(T0 * 1000), lat: HOME.lat, lon: HOME.lon, acc: 12, regions: ['Home'], ssid: 'Net' });
    expect(locationFix(raw({ _type: 'location', tst: T0 }))).toBeNull();
    expect(locationFix(raw({ _type: 'lwt', tst: T0 }))).toBeNull();
    expect(regionDefs(raw({ _type: 'waypoints', waypoints: [{ desc: 'Home', lat: 1, lon: 2, rad: 50, tst: 3 }, { lat: 1 }] })))
      .toEqual([{ name: 'Home', lat: 1, lon: 2, rad: 50, at: 3 }]);
    expect(regionTransition(raw({ _type: 'transition', tst: T0, event: 'enter', desc: 'Home' })))
      .toEqual({ at: new Date(T0 * 1000), event: 'enter', region: 'Home' });
  });

  it('splits a body into messages; reads the listen address and Basic credentials', () => {
    expect(messagesOf('')).toEqual([]);
    expect(messagesOf('{"_type":"lwt","tst":1}')).toEqual([{ _type: 'lwt', tst: 1 }]);
    expect(messagesOf('[{"_type":"lwt","tst":1},{"_type":"lwt","tst":2}]')).toHaveLength(2);
    expect(messagesOf('not json')).toEqual([{ _type: 'unparsed', text: 'not json' }]);
    expect(messagesOf('42')).toEqual([{ _type: 'unparsed', text: '42' }]);
    expect(owntracksListenFromEnv({})).toBeNull();
    expect(owntracksListenFromEnv({ SBRAIN_OWNTRACKS_LISTEN: '' })).toBeNull();
    expect(owntracksListenFromEnv({ SBRAIN_OWNTRACKS_LISTEN: '100.64.0.1:8795' })).toEqual({ host: '100.64.0.1', port: 8795 });
    expect(owntracksListenFromEnv({ SBRAIN_OWNTRACKS_LISTEN: '[fd7a::1]:8795' })).toEqual({ host: 'fd7a::1', port: 8795 });
    expect(() => owntracksListenFromEnv({ SBRAIN_OWNTRACKS_LISTEN: '8795' })).toThrow(/host/);
    expect(() => owntracksListenFromEnv({ SBRAIN_OWNTRACKS_LISTEN: 'h:99999' })).toThrow();
    const basic = (s: string): string => `Basic ${Buffer.from(s).toString('base64')}`;
    expect(basicAuthOk(basic('me:secret'), 'secret')).toBe(true);
    expect(basicAuthOk(basic('anyone:secret'), 'secret')).toBe(true);
    expect(basicAuthOk(basic('me:wrong'), 'secret')).toBe(false);
    expect(basicAuthOk(basic('me:'), '')).toBe(false);
    expect(basicAuthOk(undefined, 'secret')).toBe(false);
    expect(basicAuthOk('Bearer secret', 'secret')).toBe(false);
  });
});

describe('the OwnTracks listener (HTTP round trip)', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sbrain-owntracks-'));
  const sentinel = join(tmp, 'HALT');
  const posts: OwnTracksPost[] = [];
  let fail: Error | null = null;
  const listener = startOwnTracks({ host: '127.0.0.1', port: 0, password: 'secret', haltSentinel: sentinel, log: quiet,
    store: async (p) => {
      if (fail) throw fail;
      posts.push(p);
      return { source: 'location', stored: p.messages.length, duplicates: 0 };
    } });
  let base = '';
  beforeAll(async () => {
    base = `http://127.0.0.1:${await listener.listening}`;
  });
  afterAll(async () => {
    await listener.stop();
    rmSync(tmp, { recursive: true, force: true });
  });
  beforeEach(() => {
    posts.length = 0;
    fail = null;
    rmSync(sentinel, { force: true });
  });
  const auth = (pw: string): string => `Basic ${Buffer.from(`me:${pw}`).toString('base64')}`;
  const post = (body: string, headers: Record<string, string> = {}, path = OWNTRACKS_PATH): Promise<Response> =>
    fetch(`${base}${path}`, { method: 'POST', body, headers: { 'content-type': 'application/json', authorization: auth('secret'), ...headers } });

  it('stores a post and answers 200 with an empty JSON array; user and device from the query, the headers or the topic', async () => {
    const r = await post(JSON.stringify(location(T0)), { 'x-limit-u': 'me', 'x-limit-d': 'phone' });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('application/json');
    expect(await r.json()).toEqual([]);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ user: 'me', device: 'phone', messages: [location(T0)] });
    await post(JSON.stringify({ _type: 'lwt', tst: T0 }), { 'x-limit-u': 'me', 'x-limit-d': 'phone' }, `${OWNTRACKS_PATH}?u=other&d=ipad`);
    expect(posts[1]).toMatchObject({ user: 'other', device: 'ipad' });
    await post(JSON.stringify(location(T0)));
    expect(posts[2]).toMatchObject({ user: 'me', device: 'phone' }); // the topic owntracks/me/phone
    await post(JSON.stringify({ _type: 'lwt', tst: T0 }));
    expect(posts[3]).toMatchObject({ user: 'me', device: null }); // the Basic user, no device
  });

  it('refuses a post without the password, and answers nothing else', async () => {
    const none = await fetch(`${base}${OWNTRACKS_PATH}`, { method: 'POST', body: JSON.stringify(location(T0)) });
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toMatch(/^Basic/);
    expect((await post(JSON.stringify(location(T0)), { authorization: auth('wrong') })).status).toBe(401);
    expect((await post('{}', {}, '/other')).status).toBe(404);
    expect((await fetch(`${base}${OWNTRACKS_PATH}`, { headers: { authorization: auth('secret') } })).status).toBe(405);
    expect(posts).toHaveLength(0);
  });

  it('answers 503 under the halt, at once and without storing, and 200 again after it', async () => {
    writeFileSync(sentinel, 'halt');
    const t = Date.now();
    const r = await post(JSON.stringify(location(T0)));
    expect(r.status).toBe(503);
    expect(Date.now() - t).toBeLessThan(1000);
    expect(posts).toHaveLength(0);
    rmSync(sentinel);
    expect((await post(JSON.stringify(location(T0)))).status).toBe(200);
    expect(posts).toHaveLength(1);
  });

  it('answers 503 when the store fails or no source takes the post, so the phone posts again', async () => {
    fail = new Error('database down');
    expect((await post(JSON.stringify(location(T0)))).status).toBe(503);
    fail = new OwnTracksNoSourceError('no active owntracks source');
    const r = await post(JSON.stringify(location(T0)));
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ error: 'no active owntracks source' });
  });

  it('answers an empty body with [] and stores nothing', async () => {
    expect(await (await post('')).json()).toEqual([]);
    expect(posts).toHaveLength(0);
  });
});

describe('stays and moves', () => {
  const at = (h: number, m = 0): Date => new Date(Date.UTC(2026, 11, 10, h - 1, m)); // Paris (UTC+1) wall time
  const fix = (d: Date, p: { lat: number; lon: number }, over: Partial<LocationFix> = {}): LocationFix =>
    ({ at: d, lat: p.lat, lon: p.lon, acc: 10, regions: [], ssid: null, ...over });
  const day = { from: at(0), to: at(24) };
  const lunch = { lat: OFFICE.lat + 0.006, lon: OFFICE.lon }; // ~670 m north of the office
  const road = (k: number): { lat: number; lon: number } => ({ lat: HOME.lat + (OFFICE.lat - HOME.lat) * k, lon: HOME.lon + (OFFICE.lon - HOME.lon) * k });
  const fixes: LocationFix[] = [
    fix(new Date(at(0).getTime() - 2 * 3600_000), HOME, { regions: ['Home'], ssid: 'Net' }), // the evening before
    fix(at(7, 10), { lat: HOME.lat + 0.0005, lon: HOME.lon }, { regions: ['Home'], ssid: 'Net' }), // jitter at home
    fix(at(8, 35), road(0.3)), fix(at(8, 42), road(0.6)), fix(at(8, 50), road(0.9)),
    fix(at(8, 55), OFFICE), fix(at(10), OFFICE, { acc: 5000 }), fix(at(11), { lat: OFFICE.lat + 0.0003, lon: OFFICE.lon }),
    fix(at(12, 30), lunch), fix(at(13, 30), OFFICE),
    fix(at(18, 52), road(0.5)), fix(at(19), HOME, { regions: ['Home'] }),
  ];
  const regions = [{ name: 'Office', lat: OFFICE.lat, lon: OFFICE.lon, rad: 150, at: 1 }, { name: 'Office', lat: 0, lon: 0, rad: 1, at: 0 }];
  const transitions = [{ at: at(8, 34), event: 'leave' as const, region: 'Home' }, { at: at(1), event: 'enter' as const, region: 'Gym' }];

  it('collapses a day into stays and moves, names stays, leaves imprecise fixes out', () => {
    const d = collapseLocation({ fixes, transitions: transitions.slice(0, 1), regions, ...day, now: at(25) });
    const short = d.segments.map((s) => [s.kind, s.from.toISOString().slice(11, 16), s.to.toISOString().slice(11, 16),
      s.kind === 'stay' ? s.place : s.km]);
    expect(short).toEqual([
      ['stay', '23:00', '07:35', 'Home'],
      ['move', '07:35', '07:55', expect.any(Number)],
      ['stay', '07:55', '11:30', 'Office'],
      ['stay', '11:30', '12:30', null],
      ['stay', '12:30', '17:52', 'Office'],
      ['move', '17:52', '18:00', expect.any(Number)],
      ['stay', '18:00', '23:00', 'Home'],
    ]);
    const km = distanceM(HOME, OFFICE) / 1000;
    const first = d.segments[1];
    expect(first?.kind === 'move' && Math.abs(first.km - km) < 0.3).toBe(true);
    expect(d.imprecise).toBe(1);
    expect((d.segments[0] as Stay).fixes).toBe(1); // the evening-before fix is not counted in the day
    expect((d.segments[0] as Stay).ssid).toBe('Net');
    const text = locationText(d, { timeZone: 'Europe/Paris', to: day.to, now: at(25) });
    expect(text[0]).toMatch(/^00:00–08:35 {2}stay {2}Home · 48\.85\d+, 2\.35\d+ ±10 m · 1 fix · wifi Net · last fix 07:10$/);
    expect(text[1]).toMatch(/^08:34 +left Home$/);
    expect(text[2]).toMatch(/^08:35–08:55 {2}move {2}[\d.]+ km · 3 fixes$/);
    expect(text.at(-1)).toBe(`(1 fix less precise than ${MAX_ACC_M} m left out)`);
  });

  it('ends today at now, and says when there is nothing', () => {
    const d = collapseLocation({ fixes, regions, ...day, now: at(12) });
    expect(d.segments.at(-1)).toMatchObject({ kind: 'stay', place: 'Office' });
    expect(d.segments.at(-1)?.to).toEqual(at(12));
    expect(locationText(d, { timeZone: 'Europe/Paris', to: day.to, now: at(12) }).at(-2)).toMatch(/^08:55–now/);
    expect(locationText(collapseLocation({ fixes: [], ...day, now: at(12) }), { timeZone: 'UTC', to: day.to, now: at(12) }))
      .toEqual(['no location fixes']);
    // A move still under way at the end is a move to the end.
    const moving = collapseLocation({ fixes: [fix(at(9), HOME), fix(at(9, 5), road(0.5))], ...day, now: at(9, 8) });
    expect(moving.segments.map((s) => s.kind)).toEqual(['move']);
  });
});

describe.skipIf(!TEST_DB_URL)('the location source (live database)', () => {
  let db: FreshDb;
  const tmp = mkdtempSync(join(tmpdir(), 'sbrain-owntracks-db-'));
  const sentinel = join(tmp, 'HALT');
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'Europe/Paris', now: () => new Date(T0 * 1000) };
  let deps: OrchDeps;
  const out: string[] = [];
  const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(l) };

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
    deps = { sql: db.sql, gate, now: () => new Date(T0 * 1000), knowledgeDir: join(tmp, 'k'), dataDir: join(tmp, 'd'), steps: {} as never };
  });
  afterAll(async () => {
    await db.drop();
    rmSync(tmp, { recursive: true, force: true });
  });
  const pipeline = async (): Promise<void> => {
    const all = pipelineHandlers(deps);
    if (!all.normalize || !all.route) throw new Error('no pipeline handlers');
    await drainJobs(db.sql, { handlers: { normalize: all.normalize, route: all.route }, backoffMs: () => 0 });
  };

  it('registers the source, stores each message once over HTTP, routes it `location`, and shows the day', async () => {
    // No source yet: the post is refused (503), nothing lost on the phone.
    await expect(storeOwnTracks(db.sql, { user: 'me', device: 'phone', messages: [location(T0)], receivedAt: new Date() }))
      .rejects.toBeInstanceOf(OwnTracksNoSourceError);
    expect(await runSource(['add', 'location', '--connector', 'owntracks', '--account', 'me', '--domain', 'personal'], db.sql, io)).toBe(64);
    expect(await runSource(['add', 'location', '--connector', 'owntracks', '--account', 'me/phone', '--domain', 'personal'], db.sql, io)).toBe(0);
    expect(out.at(-1)).toContain('sbrain location today');

    const listener = startOwnTracks({ host: '127.0.0.1', port: 0, password: 'secret', haltSentinel: sentinel, log: quiet, sql: db.sql });
    try {
      const url = `http://127.0.0.1:${await listener.listening}${OWNTRACKS_PATH}`;
      const send = (m: unknown): Promise<Response> => fetch(url, { method: 'POST', body: JSON.stringify(m),
        headers: { authorization: `Basic ${Buffer.from('me:secret').toString('base64')}`, 'x-limit-u': 'me', 'x-limit-d': 'phone' } });
      const msgs = [
        location(T0 - 3600), // 07:00 at home
        { _type: 'transition', tst: T0 + 60, event: 'leave', desc: 'Home', lat: HOME.lat, lon: HOME.lon, acc: 20, t: 'c' },
        location(T0 + 300, { lat: OFFICE.lat, lon: OFFICE.lon, inregions: [], SSID: undefined }),
        { _type: 'waypoint', tst: 1, desc: 'Office', lat: OFFICE.lat, lon: OFFICE.lon, rad: 200 },
        { _type: 'status', iOS: { version: '18' } },
      ];
      for (const m of msgs) expect((await send(m)).status).toBe(200);
      // The phone lost the answer and posts the first fix again, with a later created_at: stored once.
      expect(await (await send(location(T0 - 3600, { created_at: T0 }))).json()).toEqual([]);
      // Under the halt: refused, not stored.
      writeFileSync(sentinel, 'halt');
      expect((await send(location(T0 + 900))).status).toBe(503);
      rmSync(sentinel);
    } finally {
      await listener.stop();
    }
    const rows = await db.sql<{ external_id: string }[]>`SELECT external_id FROM raw_inbound WHERE source_id = 'location' ORDER BY external_id`;
    expect(rows.map((r) => r.external_id.replace(/:[0-9a-f]{16}$/, ':<hash>')).sort()).toEqual([
      `location:${T0 - 3600}`, `location:${T0 + 300}`, `status:-:<hash>`, `transition:${T0 + 60}:leave:Home`, 'waypoint:1:<hash>']);
    const [cursor] = await db.sql`SELECT 1 FROM source_cursors WHERE source_id = 'location' AND cursor_key = '_last_push'`;
    expect(cursor).toBeDefined();

    await pipeline();
    const events = await db.sql<{ next: string; direction: string; origin: string; text: string }[]>`
      SELECT s.result->>'next' AS next, e.direction, e.origin, e.text FROM events e
      JOIN event_stages s ON s.event_id = e.id AND s.stage = 'route' WHERE e.source_id = 'location' ORDER BY e.occurred_at`;
    expect(events).toHaveLength(5);
    expect(new Set(events.map((e) => e.next))).toEqual(new Set(['location']));
    expect(new Set(events.map((e) => `${e.direction}/${e.origin}`))).toEqual(new Set(['internal/owner']));
    const [queued] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM jobs WHERE task IN ('qread', 'absorb')`;
    expect(queued?.n).toBe(0);
    const [doc] = await db.sql<{ lat: number }[]>`
      SELECT (s.result->'document'->>'lat')::float AS lat FROM events e JOIN event_stages s ON s.event_id = e.id AND s.stage = 'normalize'
      WHERE e.source_id = 'location' AND e.occurred_at = ${new Date((T0 + 300) * 1000)}`;
    expect(doc?.lat).toBe(OFFICE.lat);

    out.length = 0;
    expect(await runLocation(['2026-12-10'], { sql: db.sql, timeZone: 'Europe/Paris', now: () => new Date((T0 + 3 * 3600) * 1000), io })).toBe(0);
    expect(out[0]).toMatch(/^jeudi 10 décembre 2026 \(Europe\/Paris\)$/);
    expect(out.slice(1)).toEqual([
      expect.stringMatching(/^ {2}07:00–08:05 {2}stay {2}Home · /),
      expect.stringMatching(/^ {2}08:01 +left Home$/),
      expect.stringMatching(/^ {2}08:05–now {4}stay {2}Office · 48\.87000, 2\.33000 ±12 m · 1 fix · last fix 08:05$/),
    ]);
    expect(await runLocation(['tomorrow'], { sql: db.sql, timeZone: 'UTC', now: () => new Date(), io })).toBe(64);
    out.length = 0;
    expect(await runLocation(['2026-12-10', '--days', '2'], { sql: db.sql, timeZone: 'Europe/Paris', now: () => new Date((T0 + 3 * 3600) * 1000), io })).toBe(0);
    expect(out[0]).toMatch(/^mercredi 9 décembre/);
    expect(out[1]).toBe('  no location fixes');
  });
});
