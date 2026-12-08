// `sbrain sim` and the synthetic world (issue #12): the sim normalizer, the clock, the CLI commands against a live
// database (say with a duplicate delivery, tail, clock, seed) and the world loader's reference checks.

import { mkdtempSync, rmSync, writeFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_WORLD_DIR, formatOutbox, runSim, type SimIo } from '../src/cli/sim.js';
import { normalizeSim, RawSim } from '../src/conn/sim.js';
import { formatOffset, OffsetClock, parseOffset } from '../src/core/clock.js';
import { loadWorld } from '../src/orch/world.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const raw = (over: Partial<RawSim> = {}): RawSim => ({ v: 1, id: 'm1abc', as: 'alex', channel: 'runtime', channel_type: 'channel',
  thread: null, text: 'Could we support it by Friday? @me', ts: '2026-12-01T09:02:00.000Z', forwarded: null, attachments: [], ...over });

describe('normalizeSim', () => {
  it('an inbound channel message starts its own thread', () => {
    expect(normalizeSim(raw())).toEqual({
      kind: 'message', objectKey: 'sim:runtime:m1abc', objectVersion: 1, occurredAt: '2026-12-01T09:02:00.000Z', direction: 'in',
      threadKey: 'sim:runtime:m1abc', conversation: { key: 'sim:runtime', type: 'channel', title: 'runtime' },
      author: { kind: 'sim_user', id: 'alex' }, text: 'Could we support it by Friday? @me',
      contentHash: expect.stringMatching(/^[0-9a-f]{64}$/), permalink: null, mentionsOwner: true, forwarded: null,
      attachments: [], badges: [],
    });
  });

  it('a reply joins its root thread; the owner is outbound; forwards and files are badged', () => {
    expect(normalizeSim(raw({ thread: 'root1' })).threadKey).toBe('sim:runtime:root1');
    expect(normalizeSim(raw({ as: 'me' })).direction).toBe('out');
    expect(normalizeSim(raw({ text: 'mail me at x@me.com' })).mentionsOwner).toBe(false);
    const n = normalizeSim(raw({ forwarded: { from_name: 'Synthaudit Labs', date: '2026-11-20T10:00:00Z' },
      attachments: [{ name: 'audit.md', mime: 'text/markdown', size: 10 }] }));
    expect(n.badges).toEqual(['forwarded', 'attachment']);
    expect(n.forwarded).toEqual({ from: null, fromName: 'Synthaudit Labs', date: '2026-11-20T10:00:00.000Z' });
  });

  it('is pure and rejects a malformed payload', () => {
    expect(normalizeSim(JSON.parse(JSON.stringify(raw())))).toEqual(normalizeSim(raw()));
    expect(() => normalizeSim({ ...raw(), as: 'Alex!' })).toThrow();
    expect(() => normalizeSim({ ...raw(), extra: 1 })).toThrow();
  });
});

describe('clock', () => {
  it('parses and formats offsets', () => {
    expect(parseOffset('+3h')).toBe(3 * 3_600_000);
    expect(parseOffset('-30m')).toBe(-30 * 60_000);
    expect(parseOffset('+1d12h')).toBe(36 * 3_600_000);
    expect(parseOffset('3h')).toBeNull();
    expect(parseOffset('+3x')).toBeNull();
    expect(formatOffset(27 * 3_600_000 + 90_000)).toBe('+1d03h01m30s');
    expect(formatOffset(-30 * 60_000)).toBe('-00h30m');
  });

  it('an offset clock adds its offset to the base clock', () => {
    const c = new OffsetClock(0, () => new Date('2026-12-01T09:00:00Z'));
    c.setOffset(3_600_000);
    expect(c.now().toISOString()).toBe('2026-12-01T10:00:00.000Z');
    expect(() => c.setOffset(1.5)).toThrow();
  });
});

describe('world loader', () => {
  it('loads the synthetic world and rejects dangling references', async () => {
    const w = await loadWorld(DEFAULT_WORLD_DIR);
    expect(w.world.people.map((p) => p.handle)).toEqual(['alex', 'sam', 'bob']);
    expect(w.world.projects[0]).toMatchObject({ id: 'runtime', lead: 'pl:runtime', stakeholders: ['alex'] });
    expect(w.ownerSettings).toEqual({ time_zone: 'Europe/Paris', decision_windows: ['09:30', '13:30', '17:30'], interrupt_senders: [], mode: 'normal',
      quiet_hours: { start: '19:00', end: '08:00', weekends: true }, send_mode: 'auto' });
    const dir = mkdtempSync(join(tmpdir(), 'sbrain-world-'));
    try {
      cpSync(DEFAULT_WORLD_DIR, dir, { recursive: true });
      writeFileSync(join(dir, 'routing.json'), JSON.stringify({ ...w.routing, senders: [{ alias_kind: 'sim_user', value: 'eve', person: 'eve' }] }));
      await expect(loadWorld(dir)).rejects.toThrow(/unknown person eve/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!TEST_DB_URL)('sbrain sim (live database)', () => {
  let db: FreshDb;
  const out: string[] = [];
  const err: string[] = [];
  const io = (over: Partial<SimIo> = {}): SimIo => ({ out: (l) => out.push(l), err: (l) => err.push(l), env: 'dev',
    wall: () => new Date('2026-12-01T09:02:00Z'), ...over });
  beforeAll(async () => { db = await freshDb(); });
  afterAll(async () => { await db.drop(); });

  it('seed loads the world, idempotently, and never overwrites owner settings', async () => {
    expect(await runSim(['seed'], db.sql, io())).toBe(0);
    expect(out.pop()).toMatch(/^seeded 4 people, 1 projects, 3 conversations, 8 agents; owner settings set: time_zone, decision_windows, interrupt_senders, mode, quiet_hours, send_mode$/);
    await db.sql`UPDATE owner_settings SET value = '["09:00"]' WHERE key = 'decision_windows'`;
    expect(await runSim(['seed'], db.sql, io())).toBe(0);
    expect(out.pop()).toMatch(/owner settings set: none \(already set\)$/);
    const [w] = await db.sql<{ value: unknown }[]>`SELECT value FROM owner_settings WHERE key = 'decision_windows'`;
    expect(w?.value).toEqual(['09:00']);
    const [n] = await db.sql<{ people: number; aliases: number }[]>`
      SELECT (SELECT count(*)::int FROM entities WHERE kind = 'person') AS people, (SELECT count(*)::int FROM entity_aliases) AS aliases`;
    expect(n).toEqual({ people: 4, aliases: 4 + 1 + 3 + 4 }); // person:*, project:runtime, conversation:*, sim_user:*
    const agents = await db.sql<{ id: string }[]>`SELECT id FROM agents ORDER BY id`;
    expect(agents.map((a) => a.id)).toEqual(['curator', 'main', 'mission', 'pl:runtime', 'qreader', 'recap', 'reviewer', 'writer']);
  });

  it('say stores a raw row (and drops a duplicate delivery); the trigger enqueues normalize', async () => {
    expect(await runSim(['say', '--as', 'alex', '--channel', 'runtime', '--dup', 'Could we support it by Friday?'], db.sql, io())).toBe(0);
    const line = out.pop() ?? '';
    expect(line).toMatch(/^said [a-z0-9]+ in thread sim:runtime:[a-z0-9]+ at 2026-12-01T09:02:00.000Z \(1 stored, 1 duplicate dropped\)$/);
    const rows = await db.sql<{ id: string; payload: RawSim }[]>`SELECT id, payload FROM raw_inbound WHERE source_id = 'sim'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toMatchObject({ as: 'alex', channel: 'runtime', thread: null, text: 'Could we support it by Friday?' });
    const jobs = await db.sql<{ task: string; payload: { raw_id: string } }[]>`SELECT task, payload FROM jobs`;
    expect(jobs).toEqual([{ task: 'normalize', payload: { raw_id: rows[0]?.id } }]);
  });

  it('say validates its arguments', async () => {
    expect(await runSim(['say', '--as', 'alex', 'no channel'], db.sql, io())).toBe(64);
    expect(await runSim(['say', '--as', 'alex', '--channel', 'runtime', '--bogus', 'x'], db.sql, io())).toBe(64);
    expect(await runSim(['nope'], db.sql, io())).toBe(64);
    expect(err.join('\n')).toContain('usage: sbrain sim');
  });

  it('clock moves only in dev and shifts what say stamps', async () => {
    expect(await runSim(['clock', '+3h'], db.sql, io())).toBe(0);
    expect(out.pop()).toBe('sim clock +03h00m: now 2026-12-01T12:02:00.000Z');
    expect(await runSim(['clock', '+30m'], db.sql, io())).toBe(0);
    expect(out.pop()).toBe('sim clock +03h30m: now 2026-12-01T12:32:00.000Z');
    expect(await runSim(['clock', '+1h'], db.sql, io({ env: 'prod' }))).toBe(78);
    expect(await runSim(['clock', 'soon'], db.sql, io())).toBe(64);
    expect(await runSim(['say', '--as', 'sam', '--channel', 'general', 'hello'], db.sql, io())).toBe(0);
    expect(out.pop()).toContain('at 2026-12-01T12:32:00.000Z');
    expect(await runSim(['clock', 'reset'], db.sql, io())).toBe(0);
    expect(out.pop()).toBe('sim clock +00h00m: now 2026-12-01T09:02:00.000Z');
    expect(await runSim(['clock'], db.sql, io({ env: 'prod' }))).toBe(0); // show is always allowed
  });

  it('tail prints the sim outbox, every line of a message indented', async () => {
    expect(formatOutbox({ id: 'x', channel: 'runtime', thread_key: 'sim:runtime:m1', text: 'line 1\nline 2', sent_at: new Date('2026-12-01T12:00:00Z') }))
      .toBe('2026-12-01T12:00:00.000Z #runtime [sim:runtime:m1]:\n  line 1\n  line 2');
    expect(await runSim(['tail'], db.sql, io())).toBe(0);
    expect(await runSim(['tail', 'extra'], db.sql, io())).toBe(64);
  });
});
