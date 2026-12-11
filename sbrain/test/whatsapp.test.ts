// The WhatsApp connector (D-368, D-369): the sidecar's line contract, normalization, the dedup key, idempotent
// ingestion, routing (history absorbed, the owner's own messages out), the connector loop around a fake sidecar
// (handoff and acks, state and phone cursors, the account check, halt), the status line and alert 2. Made-up data
// only (test/fixtures/whatsapp/records.json); WhatsApp is never called: the real sidecar has its own Go tests.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { killAll, liveCount } from '../src/core/children.js';
import type { Logger } from '../src/core/log.js';
import { EXIT, runOnce, runWhatsAppConnector, whatsappBin, type WhatsAppConnectorDeps } from '../src/conn/whatsapp/connector.js';
import { runWhatsApp } from '../src/cli/whatsapp.js';
import { healthProblem, phoneProblem, whatsappHealth, type WhatsAppHealth } from '../src/conn/whatsapp/health.js';
import { loadWhatsAppSource, parseLine, PHONE_CURSOR, readState, storeRecords, writeState } from '../src/conn/whatsapp/ingest.js';
import { normalizeWhatsApp, textOf, WHATSAPP_DELETE_VERSION } from '../src/conn/whatsapp/normalize.js';
import { externalId, RawWhatsApp } from '../src/conn/whatsapp/raw.js';
import { m0Registry } from '../src/gate/actions.js';
import type { GateDeps } from '../src/gate/gateway.js';
import { replyTarget } from '../src/gate/drafts.js';
import { addSource } from '../src/gate/sources.js';
import { evaluateAlerts } from '../src/ops/alerts.js';
import { statusLines } from '../src/ops/status.js';
import { drainJobs } from '../src/orch/jobs.js';
import { normalizeRaw } from '../src/orch/stages.js';
import { pipelineHandlers } from '../src/orch/start.js';
import type { OrchDeps } from '../src/orch/support.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const FIX = fileURLToPath(new URL('./fixtures/whatsapp/records.json', import.meta.url));
const FAKE = fileURLToPath(new URL('./support/whatsapp-sidecar-fake.mjs', import.meta.url));
const records = JSON.parse(readFileSync(FIX, 'utf8')) as Record<string, Record<string, unknown>>;
const rec = (name: string): Record<string, unknown> => structuredClone(records[name] ?? {});
const raw = (name: string): RawWhatsApp => {
  const { t: _t, ...rest } = rec(name);
  return RawWhatsApp.parse(rest);
};
const OWNER = '15550100001';
const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };

describe('normalizeWhatsApp', () => {
  it('a direct message in: one thread per chat, the address book name, no permalink', () => {
    expect(normalizeWhatsApp(raw('direct-in'))).toEqual({
      kind: 'message', objectKey: 'whatsapp:15550100002@s.whatsapp.net:3EB0A1B2C3D4E5F60001', objectVersion: 1,
      occurredAt: '2026-12-01T09:00:00.000Z', direction: 'in', threadKey: 'whatsapp:15550100002@s.whatsapp.net',
      conversation: { key: 'whatsapp:15550100002@s.whatsapp.net', type: 'user', title: 'Alice Example' },
      author: { kind: 'whatsapp_user', id: '15550100002@s.whatsapp.net' }, authorName: 'Alice Example',
      text: 'can you send me the deck by friday?', contentHash: expect.stringMatching(/^[0-9a-f]{64}$/), permalink: null,
      mentionsOwner: false, forwarded: null, badges: [],
    });
  });

  it("the owner's own message (from the phone) is out, with no author name", () => {
    expect(normalizeWhatsApp(raw('direct-out'))).toMatchObject({ direction: 'out', authorName: null,
      author: { kind: 'whatsapp_user', id: `${OWNER}@s.whatsapp.net` }, threadKey: 'whatsapp:15550100002@s.whatsapp.net' });
  });

  it('a group mention that replies to the owner; a forwarded document badged; a LID sender kept as is', () => {
    expect(normalizeWhatsApp(raw('group-mention-reply'))).toMatchObject({ mentionsOwner: true, direction: 'in',
      conversation: { key: 'whatsapp:120363000000000001@g.us', type: 'group', title: 'Runtime core' }, authorName: 'Bob B.' });
    expect(normalizeWhatsApp(raw('forwarded-doc'))).toMatchObject({ badges: ['forwarded', 'attachment'],
      forwarded: { fromName: null, date: '2026-12-01T09:06:40.000Z' }, text: '[document: q4-plan.pdf] the plan, fyi',
      author: { id: '900000000000007@lid' } });
  });

  it('a file without caption reads as a bracketed line; a sticker alone says nothing', () => {
    expect(normalizeWhatsApp(raw('voice-note'))).toMatchObject({ text: '[voice note 0:42]', badges: ['attachment'] });
    expect(normalizeWhatsApp(raw('sticker'))).toMatchObject({ text: '' });
    expect(textOf({ text: 'look', media: { type: 'image' } })).toBe('[image] look');
  });

  it('an edit is a new version of the same object; a revoke deletes it; a reaction is nothing someone said', () => {
    const orig = normalizeWhatsApp(raw('direct-in'));
    const edit = normalizeWhatsApp(raw('edit'));
    expect(edit).toMatchObject({ kind: 'edit', objectKey: orig?.objectKey, objectVersion: 1796115660,
      occurredAt: '2026-12-01T09:01:00.000Z', text: 'can you send me the deck by thursday?' });
    expect(normalizeWhatsApp(raw('revoke'))).toMatchObject({ kind: 'delete', text: null, objectVersion: WHATSAPP_DELETE_VERSION,
      objectKey: 'whatsapp:15550100002@s.whatsapp.net:3EB0A1B2C3D4E5F60003' });
    expect(normalizeWhatsApp(raw('reaction'))).toBeNull();
    expect(normalizeRaw('whatsapp', raw('reaction'))).toBeNull();
    expect(normalizeRaw('whatsapp', raw('direct-in'))).toMatchObject({ authorName: 'Alice Example', badges: [] });
  });

  it('refuses what is not a stored row', () => {
    expect(() => normalizeWhatsApp({ ...raw('direct-in'), v: 2 })).toThrow();
    expect(() => normalizeWhatsApp({ ...raw('edit'), target: undefined })).toThrow();
    expect(() => normalizeWhatsApp({ ...raw('direct-in'), chat: { jid: 'status@broadcast; drop', kind: 'user' } })).toThrow();
  });
});

describe('the dedup key and the line contract', () => {
  it('is the chat JID and the message id, per version', () => {
    expect(externalId(raw('direct-in'))).toBe('15550100002@s.whatsapp.net:3EB0A1B2C3D4E5F60001');
    expect(externalId(raw('edit'))).toBe('15550100002@s.whatsapp.net:3EB0A1B2C3D4E5F60001:e1796115660');
    expect(externalId(raw('revoke'))).toBe('15550100002@s.whatsapp.net:3EB0A1B2C3D4E5F60003:d');
    const fromHistory: RawWhatsApp = { ...raw('direct-in'), via: 'history' };
    expect(externalId(fromHistory)).toBe(externalId(raw('direct-in')));
  });

  it('parses the sidecar lines; anything else is null', () => {
    expect(parseLine('{"t":"flush","seq":3}')).toEqual({ t: 'flush', seq: 3 });
    expect(parseLine('{"t":"state","state":"logged_out","detail":"401"}')).toMatchObject({ state: 'logged_out' });
    expect(parseLine('{"t":"me","jid":"15550100001@s.whatsapp.net","number":"15550100001"}')).toMatchObject({ t: 'me' });
    expect(parseLine(JSON.stringify(rec('direct-in')))).toMatchObject({ t: 'msg', id: '3EB0A1B2C3D4E5F60001' });
    expect(parseLine('{"t":"state","state":"dancing"}')).toBeNull();
    expect(parseLine('not json')).toBeNull();
    expect(parseLine('{"t":"flush","seq":0}')).toBeNull();
  });
});

describe('alert 2 conditions (pure)', () => {
  const now = new Date('2026-12-20T12:00:00Z');
  const base: WhatsAppHealth = { id: 'wa', status: 'active', state: 'connected', detail: null, since: new Date('2026-12-20T11:00:00Z'),
    expireAt: null, phoneSeen: new Date('2026-12-19T12:00:00Z') };
  it('unlinked, logged out, banned, outdated, replaced, long offline; a short drop is quiet', () => {
    expect(healthProblem(base, now)).toBeNull();
    expect(healthProblem({ ...base, state: 'logged_out' }, now)?.key).toBe('whatsapp:wa:unlinked');
    expect(healthProblem({ ...base, state: 'unpaired' }, now)?.recommend).toContain('sbrain whatsapp login');
    expect(healthProblem({ ...base, state: 'temp_ban', expireAt: new Date('2026-12-20T14:00:00Z') }, now)?.what).toContain('2026-12-20T14:00Z');
    expect(healthProblem({ ...base, state: 'outdated' }, now)?.key).toBe('whatsapp:wa:outdated');
    expect(healthProblem({ ...base, state: 'replaced' }, now)?.key).toBe('whatsapp:wa:replaced');
    expect(healthProblem({ ...base, state: 'disconnected', since: new Date('2026-12-20T11:55:00Z') }, now)).toBeNull();
    expect(healthProblem({ ...base, state: 'disconnected', since: new Date('2026-12-20T11:30:00Z') }, now)?.what)
      .toBe('WhatsApp wa offline for 30 min');
    expect(healthProblem({ ...base, status: 'paused', state: 'logged_out' }, now)).toBeNull();
  });
  it('the phone unseen for 10 days, while linked', () => {
    expect(phoneProblem(base, now)).toBeNull();
    expect(phoneProblem({ ...base, phoneSeen: new Date('2026-12-10T11:00:00Z') }, now)?.what).toBe('WhatsApp: your phone was last seen 10 days ago');
    expect(phoneProblem({ ...base, state: 'logged_out', phoneSeen: new Date('2026-12-01T00:00:00Z') }, now)).toBeNull();
  });
});

describe.skipIf(!TEST_DB_URL)('the WhatsApp connector (live database)', () => {
  let db: FreshDb;
  const tmp = mkdtempSync(join(tmpdir(), 'sbrain-wa-'));
  const ACT = new Date('2026-11-15T00:00:00Z');
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'UTC', now: () => new Date('2026-12-01T10:00:00Z') };
  const fakeBin = join(tmp, 'sbrain-whatsapp');
  const sentinel = join(tmp, 'halt', 'HALT');
  let logFile = '';
  let n = 0;

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
    const r = await addSource(db.sql, { id: 'wa', connector: 'whatsapp', accountRef: OWNER, domain: 'personal', defaultScope: null,
      activatedAt: ACT }, 'owner:test');
    expect(r).toMatchObject({ ok: true, created: true });
    writeFileSync(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
    chmodSync(fakeBin, 0o755);
  });
  afterAll(async () => {
    await db.drop();
    rmSync(tmp, { recursive: true, force: true });
  });
  beforeEach(() => {
    n += 1;
    logFile = join(tmp, `log${n}`);
    writeFileSync(logFile, '');
  });

  const deps = (signal: AbortSignal, env: Record<string, string>): WhatsAppConnectorDeps => ({ sql: db.sql, sourceId: 'wa', log: silent,
    signal, bin: fakeBin, storeFile: join(tmp, 'whatsapp.db'), haltSentinel: sentinel,
    env: { FAKE_LOG: logFile, ...env }, delays: { unlinked: 50, crashMin: 50, crashMax: 100, halted: 50, busy: 50 } });
  const logLines = (): string[] => readFileSync(logFile, 'utf8').split('\n').filter((l) => l !== '');
  const until = async (cond: () => Promise<boolean> | boolean, ms = 5_000): Promise<void> => {
    const end = Date.now() + ms;
    while (!(await cond())) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const rawCount = async (): Promise<number> => (await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM raw_inbound WHERE source_id = 'wa'`)[0]?.n ?? 0;

  it('stores a batch idempotently: a second delivery, live or from history, adds nothing; a bad record is skipped', async () => {
    const src = await loadWhatsAppSource(db.sql, 'wa');
    expect(src).toEqual({ id: 'wa', account: OWNER });
    const batch = [rec('direct-in'), rec('direct-out'), rec('reaction'), { ...rec('direct-in'), id: '' }, { ...rec('voice-note'), owner: '15550100009' }];
    expect(await storeRecords(db.sql, src, batch)).toEqual({ stored: 3, duplicates: 0, skipped: 2 });
    expect(await storeRecords(db.sql, src, batch)).toEqual({ stored: 0, duplicates: 3, skipped: 2 });
    expect(await storeRecords(db.sql, src, [{ ...rec('direct-in'), via: 'history' }])).toEqual({ stored: 0, duplicates: 1, skipped: 0 });
    const rows = await db.sql<{ external_id: string; payload: Record<string, unknown> }[]>`
      SELECT external_id, payload FROM raw_inbound WHERE source_id = 'wa' ORDER BY id`;
    expect(rows.map((r) => r.external_id)).toEqual(['15550100002@s.whatsapp.net:3EB0A1B2C3D4E5F60001',
      '15550100002@s.whatsapp.net:3A9F00000000000000000001', '15550100002@s.whatsapp.net:3EB0A1B2C3D4E5F6009B']);
    expect(rows[0]?.payload).not.toHaveProperty('t');
  });

  it('routes like Telegram: history absorbed, the owner read for commitments, a sender named; no reply target', async () => {
    const src = await loadWhatsAppSource(db.sql, 'wa');
    await storeRecords(db.sql, src, [rec('history-old'), rec('group-mention-reply'), rec('edit'), rec('sticker')]);
    const od: OrchDeps = { sql: db.sql, gate, now: gate.now ?? (() => new Date()), steps: {} as never };
    const h = pipelineHandlers(od);
    await drainJobs(db.sql, { handlers: { normalize: h.normalize!, route: h.route! }, backoffMs: () => 0 });
    const routes = await db.sql<{ ext: string; next: string; origin: string; direction: string }[]>`
      SELECT r.external_id AS ext, s.result->>'next' AS next, e.origin, e.direction FROM events e
      JOIN raw_inbound r ON r.id = e.raw_id JOIN event_stages s ON s.event_id = e.id AND s.stage = 'route'
      WHERE e.source_id = 'wa' ORDER BY r.id`;
    expect(Object.fromEntries(routes.map((r) => [r.ext.split(':').slice(1).join(':'), [r.next, r.origin, r.direction]]))).toEqual({
      '3EB0A1B2C3D4E5F60001': ['qread', 'external', 'in'],
      '3A9F00000000000000000001': ['qread', 'owner', 'out'],
      '3EB0A1B2C3D4E5F60010': ['absorb', 'external', 'in'],
      '3EB0A1B2C3D4E5F60002': ['qread', 'external', 'in'],
      '3EB0A1B2C3D4E5F60001:e1796115660': ['edited', 'external', 'in'],
      '3EB0A1B2C3D4E5F60005': ['empty', 'external', 'in'],
    });
    const [bob] = await db.sql<{ name: string; status: string }[]>`
      SELECT e.name, e.status FROM entity_aliases a JOIN entities e ON e.id = a.entity_id
      WHERE a.alias_kind = 'whatsapp_user' AND a.value = '15550100003@s.whatsapp.net'`;
    expect(bob).toEqual({ name: 'Bob B.', status: 'unverified' });
    const [owner] = await db.sql<{ owner: string | null }[]>`
      SELECT e.attrs->>'owner' AS owner FROM entity_aliases a JOIN entities e ON e.id = a.entity_id
      WHERE a.alias_kind = 'whatsapp_user' AND a.value = ${`${OWNER}@s.whatsapp.net`}`;
    expect(owner?.owner).toBe('true');
    expect(await db.sql`SELECT 1 FROM jobs WHERE task = 'absorb' AND payload->>'conversation' = 'whatsapp:15550100004@s.whatsapp.net'`).toHaveLength(1);
    // Read-only (D-368): no reply target, so an inbound session can only tell the owner.
    const [ev] = await db.sql<{ id: string }[]>`SELECT e.id FROM events e JOIN raw_inbound r ON r.id = e.raw_id
      WHERE r.external_id = '120363000000000001@g.us:3EB0A1B2C3D4E5F60002'`;
    expect(await replyTarget(db.sql, ev?.id ?? '')).toBeNull();
  });

  it('runs the sidecar: hands batches over, acks each after the commit, records state and the phone, logs nothing it does not know', async () => {
    const stop = new AbortController();
    const batches = [[rec('voice-note'), rec('forwarded-doc')], [rec('revoke')]];
    const before = await rawCount();
    const run = runWhatsAppConnector(deps(stop.signal, { FAKE_BATCHES: JSON.stringify(batches) }));
    await until(async () => logLines().includes('ack 2'));
    expect(logLines()).toEqual(['start', 'ack 1', 'ack 2']);
    expect(await rawCount()).toBe(before + 3);
    await until(async () => (await db.sql`SELECT 1 FROM source_cursors WHERE source_id = 'wa' AND cursor_key = ${PHONE_CURSOR}`).length === 1);
    expect(await readState(db.sql, 'wa')).toMatchObject({ state: 'connected' });
    stop.abort();
    await run;
    expect(await db.sql`SELECT value FROM source_cursors WHERE source_id = 'wa' AND cursor_key = ${PHONE_CURSOR}`).toEqual([{ value: '1796112000' }]);
  });

  it('a halt kills the sidecar within a second and starts none until it clears', async () => {
    const stop = new AbortController();
    const run = runWhatsAppConnector(deps(stop.signal, {}));
    await until(() => logLines().length === 1);
    const t0 = Date.now();
    mkdirSync(join(tmp, 'halt'), { recursive: true });
    writeFileSync(sentinel, 'halt');
    expect(killAll()).toBeGreaterThanOrEqual(1); // what serve's halt watcher does on the sentinel
    await until(() => liveCount() === 0, 1_000);
    expect(Date.now() - t0).toBeLessThan(1_000);
    await new Promise((r) => setTimeout(r, 400));
    expect(logLines()).toEqual(['start']); // no new child while halted
    rmSync(sentinel);
    await until(() => logLines().length === 2);
    stop.abort();
    await run;
  });

  it('a logged-out device: state logged_out, looked at again later; status and alert 2 say to log in', async () => {
    const stop = new AbortController();
    const run = runWhatsAppConnector(deps(stop.signal, { FAKE_MODE: 'unlinked' }));
    await until(() => logLines().length >= 2); // ended, and tried again after the (shortened) minute
    stop.abort();
    await run;
    expect(await readState(db.sql, 'wa')).toMatchObject({ state: 'logged_out', detail: 'logged out from another device' });
    const alerts = await evaluateAlerts(db.sql, new Date());
    expect(alerts.filter((a) => a.key.startsWith('whatsapp:'))).toEqual([{ alert: 2, key: 'whatsapp:wa:unlinked',
      what: 'WhatsApp wa is not linked (logged out)', why: 'its messages are not read',
      recommend: 'sudo sbrain whatsapp login on the VPS, then scan the code' }]);
    expect((await statusLines(db.sql, new Date())).find((l) => l.startsWith('whatsapp'))).toMatch(
      /^whatsapp {3}wa: logged_out since \d+ s ago; phone seen .* \(WhatsApp wa is not linked \(logged out\): sudo sbrain whatsapp login/);
    expect((await whatsappHealth(db.sql))[0]).toMatchObject({ id: 'wa', state: 'logged_out', phoneSeen: new Date(1796112000 * 1000) });
  });

  it('a temporary ban is recorded with its end and waited out', async () => {
    const stop = new AbortController();
    const run = runWhatsAppConnector(deps(stop.signal, { FAKE_MODE: 'banned' }));
    await until(async () => (await readState(db.sql, 'wa'))?.state === 'temp_ban');
    await new Promise((r) => setTimeout(r, 200));
    expect(logLines()).toEqual(['start']); // the ban's hour, not the crash backoff
    stop.abort();
    await run;
    expect((await readState(db.sql, 'wa'))?.expire_at).toMatch(/^\d{4}-/);
  });

  it('refuses a device linked to another number than the source', async () => {
    const stop = new AbortController();
    await expect(runWhatsAppConnector(deps(stop.signal, { FAKE_NUMBER: '15550100009' }))).rejects.toThrow(/another number/);
    expect(await readState(db.sql, 'wa')).toMatchObject({ state: 'wrong_account' });
    await writeState(db.sql, 'wa', { state: 'connected' });
  });
});

// The real sidecar, when it is built (deploy.sh, or `go build -o bin/sbrain-whatsapp .` in sbrain/sidecars/whatsapp):
// the CLI contract between the two sides, on an empty device store. Never connects (nothing is linked).
describe.skipIf(!existsSync(whatsappBin()))('the built sidecar (no network)', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sbrain-wa-bin-'));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it('status on an empty store says not linked; the store file is created 0600', async () => {
    const out: string[] = [];
    const code = await runWhatsApp(['status'], { out: (l) => out.push(l), err: (l) => out.push(l) },
      { bin: whatsappBin(), storeFile: join(tmp, 'secrets', 'whatsapp.db') });
    expect(code).toBe(0);
    expect(out).toEqual(['device store: not linked (sbrain whatsapp login)']);
    const { statSync } = await import('node:fs');
    expect(statSync(join(tmp, 'secrets', 'whatsapp.db')).mode & 0o777).toBe(0o600);
    expect(statSync(join(tmp, 'secrets')).mode & 0o777).toBe(0o700);
  });

  it('run on an unlinked store reports unpaired and exits 3 without connecting', async () => {
    const states: string[] = [];
    const sql = { begin: () => { throw new Error('no db'); } } as never;
    const fakeSql = Object.assign((strings: TemplateStringsArray) => { states.push(strings.join('?')); return Promise.resolve([]); }, sql);
    const end = await runOnce({ sql: fakeSql as never, sourceId: 'wa', log: silent, signal: new AbortController().signal, bin: whatsappBin(),
      storeFile: join(tmp, 'secrets', 'whatsapp.db'), haltSentinel: join(tmp, 'HALT') }, { id: 'wa', account: OWNER });
    expect(end).toEqual({ code: EXIT.unlinked, signal: null });
    expect(states.some((q) => q.includes('source_cursors'))).toBe(true);
  });
});
