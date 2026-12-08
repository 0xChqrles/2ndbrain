// M3 attention on a live database (issue #27; INTERFACE.md §11.3): the notifier's rows and its due tick (focus stacks,
// respond_by break-through, no per-window or daily interrupt cap (D-322), an agent's interrupt, an owner
// conversation's implicit deep, quiet hours). The real gate and orch. S-async's late consult reply went with the case
// pipeline (D-329).

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { gateRegistry } from '../src/gate/actions.js';
import { closeSession, openSession, type GateDeps } from '../src/gate/gateway.js';
import { setOwnerSetting } from '../src/gate/settings.js';
import { runSettings } from '../src/cli/settings.js';
import { deliverDue, notify, type NotifierDeps } from '../src/orch/notifier.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const T0 = new Date('2026-12-01T09:02:00Z'); // Tue 10:02 Paris
const H = 3_600_000;

describe.skipIf(!TEST_DB_URL)('attention (live database)', () => {
  let db: FreshDb;
  let now = T0;
  const sent: string[] = [];
  const gate: GateDeps = { registry: gateRegistry(), timeZone: 'Europe/Paris', now: () => now };
  let nd: NotifierDeps;
  const kinds = async (ids: string[]) => (await db.sql<{ id: string; kind: string }[]>`
    SELECT id, kind FROM notifications WHERE id = ANY(${ids}::uuid[])`).reduce<Record<string, string>>((m, r) => ({ ...m, [r.id]: r.kind }), {});
  const plain = (key: string, o: Partial<Parameters<typeof notify>[1]> = {}) =>
    notify(nd, { kind: 'system', tier: 'decide', dedupKey: key, body: { what: key }, ...o });
  const person = async (handle: string): Promise<string> => {
    const [r] = await db.sql<{ entity_id: string }[]>`SELECT entity_id FROM entity_aliases WHERE alias_kind = 'person' AND value = ${handle}`;
    return r?.entity_id ?? '';
  };
  const setting = (key: 'mode' | 'interrupt_senders' | 'quiet_hours', value: Parameters<typeof setOwnerSetting>[1]['value']) =>
    setOwnerSetting(db.sql, { key, value, actor: 'owner:test', channel: 'cli' });

  beforeAll(async () => {
    db = await freshDb();
    await seedWorld(db.sql, await loadWorld(DEFAULT_WORLD_DIR));
    nd = { sql: db.sql, now: () => now, timeZone: 'Europe/Paris',
      notifier: { deliver: async (n) => {
        sent.push(n.id);
        await db.sql`UPDATE notifications SET delivered_at = ${now} WHERE id = ${n.id}`;
        return { status: 'sent' };
      } } };
  });
  afterAll(async () => {
    await db.drop();
  });
  beforeEach(async () => {
    now = T0;
    sent.length = 0;
    await db.sql`DELETE FROM notifications WHERE proposal_id IS NULL AND recap_id IS NULL AND claim_id IS NULL`;
    await setting('mode', 'normal');
    await setting('interrupt_senders', []);
  });

  it('/focus: decisions are held to the end of the block and arrive as one stack; respond_by breaks through', async () => {
    await setting('mode', { mode: 'deep', until: new Date(T0.getTime() + 2 * H).toISOString() });
    for (const k of ['a', 'b', 'c']) expect(await plain(`focus-${k}`)).toMatchObject({ delivery: 'held', delivered: false });
    const urgent = await plain('focus-urgent', { respondBy: new Date(T0.getTime() + 1.5 * H) });
    expect(urgent).toMatchObject({ delivery: 'held' });
    // a system alert that is not critical waits too (S-focus: "a mission-style System alert")
    expect(await plain('focus-alert', { tier: 'interrupt' })).toMatchObject({ delivery: 'held', tier: 'decide' });

    now = new Date(T0.getTime() + 30 * 60_000);
    expect(await deliverDue(nd)).toBe(1); // respond_by − 1 h: the urgent one, alone, no stack
    expect(sent).toEqual([urgent!.id]);
    now = new Date(T0.getTime() + H);
    expect(await deliverDue(nd)).toBe(0);

    now = new Date(T0.getTime() + 2 * H + 1000);
    sent.length = 0;
    expect(await deliverDue(nd)).toBe(4);
    const k = await kinds(sent);
    expect(sent.map((id) => k[id])).toEqual(['stack', 'system', 'system', 'system', 'system']);
    const [stack] = await db.sql<{ body: { what: string }; owner_initiated: boolean }[]>`
      SELECT body, owner_initiated FROM notifications WHERE kind = 'stack'`;
    expect(stack).toEqual({ body: { what: '4 items held during focus', why: 'They follow, oldest first.' }, owner_initiated: true });
    expect(await db.sql`SELECT 1 FROM notifications WHERE kind = 'system' AND stack_id IS NOT NULL`).toHaveLength(4);
  });

  it('a focus block extended before it ends keeps holding; /focus off releases at the next tick', async () => {
    await setting('mode', { mode: 'deep', until: new Date(T0.getTime() + H).toISOString() });
    await plain('ext-a');
    await setting('mode', { mode: 'deep', until: new Date(T0.getTime() + 3 * H).toISOString() });
    now = new Date(T0.getTime() + H + 1000);
    expect(await deliverDue(nd)).toBe(0);
    const [row] = await db.sql<{ delivery: string; deliver_at: Date }[]>`SELECT delivery, deliver_at FROM notifications WHERE dedup_key = 'ext-a'`;
    expect(row).toEqual({ delivery: 'held', deliver_at: new Date(T0.getTime() + 3 * H) });
    await setting('mode', 'normal');
    // still held until its stored time comes; the cockpit's /focus off says so, and the next due tick after it delivers
    now = new Date(T0.getTime() + 3 * H + 1000);
    expect(await deliverDue(nd)).toBe(1);
  });

  it('no per-window cap (D-322): every card waits for its window and arrives then; a row collapsed before is released', async () => {
    for (let i = 0; i < 9; i++) await plain(`win-${i}`, { senderId: await person(i % 2 === 0 ? 'alex' : 'bob') });
    // A row the old per-window cap collapsed, left from before D-322.
    await plain('win-old');
    await db.sql`UPDATE notifications SET delivery = 'collapsed' WHERE dedup_key = 'win-old'`;
    const rows = await db.sql<{ delivery: string; n: number }[]>`
      SELECT delivery, count(*)::int AS n FROM notifications WHERE dedup_key LIKE 'win-%' GROUP BY delivery ORDER BY delivery`;
    expect(rows).toEqual([{ delivery: 'collapsed', n: 1 }, { delivery: 'window', n: 9 }]);
    now = new Date('2026-12-01T12:30:05Z');
    expect(await deliverDue(nd)).toBe(10);
    expect(await db.sql`SELECT 1 FROM notifications WHERE kind = 'collapse'`).toHaveLength(0);
    expect(await db.sql`SELECT 1 FROM notifications WHERE dedup_key LIKE 'win-%' AND delivered_at IS NULL`).toHaveLength(0);
  });

  it('interrupts: an interrupt sender with a deadline under 4 h, and an agent\'s own call; no daily cap (D-322)', async () => {
    const alex = await person('alex');
    expect(await plain('int-0', { tier: 'interrupt', senderId: alex, deadline: new Date(T0.getTime() + H) })).toMatchObject({ tier: 'decide' });
    await setting('interrupt_senders', ['alex']);
    for (let i = 1; i <= 5; i++) {
      expect(await plain(`int-${i}`, { tier: 'interrupt', senderId: alex, deadline: new Date(T0.getTime() + H) }))
        .toMatchObject({ tier: 'interrupt', delivery: 'now', delivered: true });
    }
    const [b] = await db.sql<{ badges: string[] }[]>`SELECT badges FROM notifications WHERE dedup_key = 'int-5'`;
    expect(b?.badges).toEqual([]);
    expect(await notify(nd, { kind: 'agent', tier: 'interrupt', dedupKey: 'int-agent', body: { what: 'cos: the deploy is down', text: 'the deploy is down' } }))
      .toMatchObject({ tier: 'interrupt', delivery: 'now', delivered: true });
  });

  it('an owner conversation (an open owner session from the CLI) is an implicit deep for everything else', async () => {
    const s = await openSession(db.sql, gate, { agentId: 'pl:runtime', domain: 'synthetic', originChannel: 'cli', priority: 'owner' });
    const r = await plain('conv-a');
    expect(r).toMatchObject({ delivery: 'held' });
    const [row] = await db.sql<{ reason: string }[]>`SELECT reason FROM notifications WHERE dedup_key = 'conv-a'`;
    expect(row?.reason).toBe('held:deep (conversation)');
    now = new Date(T0.getTime() + 61_000);
    expect(await deliverDue(nd)).toBe(0); // still talking: re-decided, still held
    await closeSession(db.sql, s.id);
    now = new Date(T0.getTime() + 2 * 61_000);
    expect(await deliverDue(nd)).toBe(1);
  });

  it('quiet hours: held until they end; a system-critical alert comes through', async () => {
    now = new Date('2026-12-01T19:30:00Z'); // Tue 20:30 Paris
    expect(await plain('quiet-a')).toMatchObject({ delivery: 'held' });
    const [row] = await db.sql<{ deliver_at: Date; reason: string }[]>`SELECT deliver_at, reason FROM notifications WHERE dedup_key = 'quiet-a'`;
    expect(row).toEqual({ deliver_at: new Date('2026-12-02T07:00:00Z'), reason: 'held:off (quiet_hours)' });
    expect(await plain('quiet-crit', { tier: 'interrupt', systemCritical: true })).toMatchObject({ tier: 'interrupt', delivery: 'now', delivered: true });
  });

  it('sbrain settings: validated, audited; any owner channel sets any attention key (no tighten/loosen split, D-256)', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const run = (...a: string[]) => runSettings(a, db.sql, 'Europe/Paris', (l) => out.push(l), (l) => err.push(l));
    expect(await run('set', 'telegram_allowed_domains', '["work"]')).toBe(64); // a security key is not an attention setting
    expect(await run('set', 'decision_windows', '["9:30"]')).toBe(64);
    expect(err.at(-1)).toMatch(/"HH:MM"/);
    for (const bad of ['{"start":"25:00","end":"08:00","weekends":true}', '{"start":"19:00"}', '{"weekends":"yes"}', '{"from":"19:00"}']) {
      expect(await run('set', 'quiet_hours', bad)).toBe(64);
    }
    expect(await run('set', 'quiet_hours', '{"start":"19:00","end":"08:00","weekends":true}')).toBe(0);
    expect(await run('set', 'interrupt_senders', '["alex"]')).toBe(0);
    expect(out.at(-1)).toBe('interrupt_senders: [] → ["alex"]');
    const [a] = await db.sql<{ event: string; payload: { channel: string } }[]>`
      SELECT event, payload FROM audit_log WHERE event LIKE 'owner_settings.%' ORDER BY seq DESC LIMIT 1`;
    expect(a).toMatchObject({ event: 'owner_settings.set', payload: { channel: 'cli' } });
    expect(await setOwnerSetting(db.sql, { key: 'interrupt_senders', value: ['alex', 'sam'], actor: 'owner:telegram', channel: 'telegram' }))
      .toEqual({ ok: true, previous: ['alex'] });
    expect(await setOwnerSetting(db.sql, { key: 'interrupt_senders', value: ['alex'], actor: 'owner:cli', channel: 'cli' }))
      .toEqual({ ok: true, previous: ['alex', 'sam'] });
    expect(await run('show')).toBe(0);
    expect(out.at(-1)).toMatch(/^effective mode now: /);
    // ask_actions (D-258) is gone with the approval cards (D-318)
    expect(await run('set', 'ask_actions', '["*"]')).toBe(64);
  });

  it('notify is idempotent per key: a re-run returns the row and sends nothing twice', async () => {
    now = new Date('2026-12-01T12:31:00Z');
    const a = await plain('idem', { respondBy: new Date('2026-12-01T12:40:00Z') });
    const b = await plain('idem', { respondBy: new Date('2026-12-01T12:40:00Z') });
    expect(b?.id).toBe(a?.id);
    expect(sent).toEqual([a!.id]);
  });
});
