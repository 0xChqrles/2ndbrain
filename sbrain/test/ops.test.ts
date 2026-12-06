// Ops (M4, issues #35, #36): the four alerts and the dead-man table, the heartbeat, status, the backup → restore-test
// round trip with real pg_dump/pg_restore/restic, and selftest.
//
// The backup tests need tools whose major version matches the server: SBRAIN_PG_DUMP / SBRAIN_PG_RESTORE (default
// `pg_dump` / `pg_restore` on PATH, PostgreSQL ≥ 18) and SBRAIN_RESTIC (default `restic`). They are skipped, with a
// note, when a tool is missing; CI installs both.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import type { Logger } from '../src/core/log.js';
import { clearHalt, setHalt } from '../src/gate/halt.js';
import type { NotifierDeps } from '../src/orch/notifier.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { applyAlerts, evaluateAlerts, monitorTick } from '../src/ops/alerts.js';
import { backup, restoreTest, type BackupConfig } from '../src/ops/backup.js';
import { armExpectations, recordCheck } from '../src/ops/checks.js';
import { selftest } from '../src/ops/selftest.js';
import { heartbeat, serveRunning, statusLines } from '../src/ops/status.js';
import { SERVE_LOCK_KEY } from '../src/serve.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const QUIET: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const H = 3_600_000;
const tmp = mkdtempSync(join(tmpdir(), 'sbrain-ops-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function deps(db: FreshDb, now: Date, sent: string[]): NotifierDeps {
  return { sql: db.sql, now: () => now, timeZone: 'UTC',
    notifier: { async deliver(n) { sent.push(n.id); return { status: 'sent' }; } } };
}

describe.skipIf(!TEST_DB_URL)('the four alerts', () => {
  let db: FreshDb;
  beforeEach(async () => { db = await freshDb(); });
  afterEach(async () => { await db.drop(); });

  it('a failed check opens alert 4 once, as a system-critical interrupt, and resolves when the next run is ok', async () => {
    const now = new Date();
    const sent: string[] = [];
    await recordCheck(db.sql, { kind: 'backup', ok: false, detail: { error: 'restic backup exit 1' }, at: now });
    const first = await monitorTick(db.sql, deps(db, now, sent), now);
    expect(first.opened).toEqual(['check:backup']);
    const [n] = await db.sql<{ tier: string; system_critical: boolean; body: { what: string } }[]>`
      SELECT tier, system_critical, body FROM notifications WHERE kind = 'system'`;
    expect(n).toMatchObject({ tier: 'interrupt', system_critical: true });
    expect(n?.body.what).toBe('Alert 4: Backup failed: restic backup exit 1');
    expect(sent).toHaveLength(1);
    // Still failing: no second notification.
    const again = await monitorTick(db.sql, deps(db, new Date(now.getTime() + 60_000), sent), new Date(now.getTime() + 60_000));
    expect(again.opened).toEqual([]);
    expect(sent).toHaveLength(1);
    await recordCheck(db.sql, { kind: 'backup', ok: true, at: new Date(now.getTime() + 120_000) });
    const cleared = await monitorTick(db.sql, deps(db, now, sent), new Date(now.getTime() + 180_000));
    expect(cleared.resolved).toEqual(['check:backup']);
    const [a] = await db.sql<{ open: number }[]>`SELECT count(*)::int AS open FROM alerts WHERE resolved_at IS NULL`;
    expect(a?.open).toBe(0);
  });

  it('the dead-man table: an armed job with no ok run within alert_after is alert 1 (to the brief)', async () => {
    const t0 = new Date('2026-12-01T00:00:00Z');
    await recordCheck(db.sql, { kind: 'backup', ok: true, at: t0 });
    expect((await evaluateAlerts(db.sql, new Date(t0.getTime() + 25 * H))).map((c) => c.key)).toEqual([]);
    const late = await evaluateAlerts(db.sql, new Date(t0.getTime() + 27 * H));
    expect(late).toMatchObject([{ alert: 1, key: 'cron:backup', what: 'No successful backup for 27 h' }]);
    const sent: string[] = [];
    await applyAlerts(db.sql, deps(db, t0, sent), late, new Date(t0.getTime() + 27 * H));
    const [n] = await db.sql<{ tier: string; delivery: string }[]>`SELECT tier, delivery FROM notifications WHERE kind = 'system'`;
    expect(n).toMatchObject({ tier: 'brief', delivery: 'brief' });
    // `ops arm` arms jobs that never ran; a never-run job is overdue from its arming time.
    expect(await armExpectations(db.sql, ['backup', 'restore_test'], t0)).toEqual(['restore_test']);
    const week = await evaluateAlerts(db.sql, new Date(t0.getTime() + 9 * 24 * H));
    expect(week.map((c) => c.key)).toEqual(['cron:backup', 'cron:restore_test']);
  });

  it('a dead-lettered job is told once, grouped by task', async () => {
    await db.sql`INSERT INTO jobs (task, status, attempts, max_attempts, last_error) VALUES
      ('qread', 'failed', 5, 5, 'x'), ('qread', 'failed', 5, 5, 'x'), ('notify', 'failed', 5, 5, 'x')`;
    const now = new Date();
    const sent: string[] = [];
    const c = await evaluateAlerts(db.sql, now);
    expect(c.map((x) => [x.alert, x.what])).toEqual([[1, '1 notify job failed after every retry'], [1, '2 qread jobs failed after every retry']]);
    await applyAlerts(db.sql, deps(db, now, sent), c, now);
    expect(sent).toHaveLength(0); // brief tier: told in the next daily brief, not pushed
    const [r] = await db.sql<{ n: number; open: number }[]>`
      SELECT count(*)::int AS n, count(*) FILTER (WHERE resolved_at IS NULL)::int AS open FROM alerts`;
    expect(r).toEqual({ n: 2, open: 0 }); // one-shot
    expect(await evaluateAlerts(db.sql, now)).toEqual([]); // the mark moved past them
  });

  it('a stale connector is alert 2; a halt not set by the owner and an exhausted ladder are alert 3', async () => {
    const now = new Date();
    await db.sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by)
      VALUES ('slack-x', 'slack', 'T1', 'personal', ARRAY['in'], 'active', 'owner'),
             ('tg-x', 'telegram_user', 'u1', 'personal', ARRAY['in'], 'active', 'owner')`;
    await db.sql`INSERT INTO source_cursors (source_id, cursor_key, value, updated_at) VALUES
      ('slack-x', '_alive', 'running', ${new Date(now.getTime() - 5 * 60_000)}), ('tg-x', '_alive', 'running', ${now})`;
    await setHalt(db.sql, { actor: 'owner:cli', reason: null });
    await db.sql`INSERT INTO plan_windows (lane, account, provider, window_name, status, utilization, resets_at, observed_at)
      VALUES ('claude-a', 'a', 'anthropic', '5h', 'allowed_warning', 0.97, ${new Date(now.getTime() + H)}, ${now}),
             ('claude-a', 'a', 'anthropic', '7d', 'allowed', 0.4, ${new Date(now.getTime() + 24 * H)}, ${now})`;
    // Without the lane configuration the observed lanes are the pool: plan A alone at its reserve leaves no lane (D-295).
    const c3 = await evaluateAlerts(db.sql, now);
    let keys = c3.map((c) => `${c.alert}:${c.key}`);
    expect(keys).toEqual(['2:source:slack-x', '3:ladder:claude-plans']); // the owner's own halt is not an alert
    // With plan B configured and unobserved, plan A at its reserve is silent: the ladder moves on (INTERFACE §11).
    const plans = { lanes: { claude: [{ lane: 'claude-a' as const, account: 'a' }, { lane: 'claude-b' as const, account: 'b' }], codex: [], gemini: null } };
    expect((await evaluateAlerts(db.sql, now, plans)).filter((c) => c.alert === 3)).toEqual([]);
    // Plan B refusing too: one condition for the whole ladder, not one per window.
    await db.sql`INSERT INTO plan_windows (lane, account, provider, window_name, status, utilization, resets_at, observed_at)
      VALUES ('claude-b', 'b', 'anthropic', '5h', 'rejected', 1, ${new Date(now.getTime() + H)}, ${now})`;
    const both = (await evaluateAlerts(db.sql, now, plans)).filter((c) => c.alert === 3);
    expect(both.map((c) => c.key)).toEqual(['ladder:claude-plans']);
    await db.sql`DELETE FROM plan_windows WHERE lane = 'claude-b'`;
    await db.sql`UPDATE system_flags SET updated_by = 'budget' WHERE key = 'halt'`;
    keys = (await evaluateAlerts(db.sql, now)).map((c) => `${c.alert}:${c.key}`);
    expect(keys).toContain('3:halt:system');
    // The reconciler recording the owner's own sentinel (halted while the DB was down, D-216) is not alert 3.
    await db.sql`UPDATE system_flags SET updated_by = 'system:halt-sentinel' WHERE key = 'halt'`;
    keys = (await evaluateAlerts(db.sql, now)).map((c) => `${c.alert}:${c.key}`);
    expect(keys).not.toContain('3:halt:system');
    await clearHalt(db.sql, { actor: 'owner:cli', reason: null });
  });

  it('the monitor verifies the audit chain once a day and alerts when it breaks', async () => {
    await setHalt(db.sql, { actor: 'owner:cli', reason: 'audit rows' });
    await clearHalt(db.sql, { actor: 'owner:cli', reason: null });
    const now = new Date();
    const sent: string[] = [];
    await monitorTick(db.sql, deps(db, now, sent), now);
    const [c] = await db.sql<{ ok: boolean; n: number }[]>`SELECT bool_and(ok) AS ok, count(*)::int AS n FROM system_checks WHERE kind = 'audit_verify'`;
    expect(c).toEqual({ ok: true, n: 1 });
    await monitorTick(db.sql, deps(db, now, sent), new Date(now.getTime() + H)); // not due again within a day
    // Tamper with a row (a superuser bypassing the triggers), then the next day's verification fails: alert 4.
    await db.sql.unsafe(`ALTER TABLE audit_log DISABLE TRIGGER USER`);
    await db.sql`UPDATE audit_log SET actor = 'mallory' WHERE seq = (SELECT min(seq) FROM audit_log)`;
    await db.sql.unsafe(`ALTER TABLE audit_log ENABLE TRIGGER USER`);
    const r = await monitorTick(db.sql, deps(db, now, sent), new Date(now.getTime() + 25 * H));
    expect(r.opened).toEqual(['check:audit_verify']);
    expect(sent).toHaveLength(1);
  });
});

describe.skipIf(!TEST_DB_URL)('heartbeat and status', () => {
  let db: FreshDb;
  beforeEach(async () => { db = await freshDb(); });
  afterEach(async () => { await db.drop(); });

  it('pings only while serve holds its lock', async () => {
    const pings: string[] = [];
    const fetchImpl = (async (url: string) => { pings.push(url); return new Response('ok'); }) as unknown as typeof fetch;
    expect(await serveRunning(db.sql)).toBe(false);
    expect(await heartbeat({ sql: db.sql, url: 'https://hc.example/ping/x', fetchImpl })).toMatchObject({ healthy: false, pinged: false });
    const conn = await db.sql.reserve();
    try {
      await conn`SELECT pg_advisory_lock(${SERVE_LOCK_KEY})`;
      expect(await serveRunning(db.sql)).toBe(true);
      expect(await heartbeat({ sql: db.sql, url: 'https://hc.example/ping/x', fetchImpl })).toMatchObject({ healthy: true, pinged: true });
      expect(pings).toEqual(['https://hc.example/ping/x']);
      const lines = await statusLines(db.sql);
      expect(lines[0]).toBe('serve      running');
      expect(lines.some((l) => l.startsWith('checks     none armed'))).toBe(true);
      // Plan windows: plan A's lines read as before the pool; another lane's are named (D-287).
      await db.sql`DELETE FROM plan_windows`;
      await db.sql`INSERT INTO plan_windows (lane, account, provider, window_name, status, utilization, representative) VALUES
        ('claude-a', 'a', 'anthropic', '7d', 'allowed', 0.42, true), ('codex', 'main', 'openai', '5h', 'allowed', 0.3, false)`;
      expect((await statusLines(db.sql)).filter((l) => l.startsWith('plan '))).toEqual([
        'plan       7d: 42% allowed', 'plan       codex/main 5h: 30% allowed']);
      // The brief's Lanes line, the same words (D-295); none before any observation.
      expect((await statusLines(db.sql)).filter((l) => l.startsWith('lanes '))).toEqual(['lanes      claude-a 7d 42% · codex/main 5h 30%']);
      expect(lines.some((l) => l.startsWith('lanes '))).toBe(false);
      await db.sql`DELETE FROM plan_windows`;
      await conn`SELECT pg_advisory_unlock(${SERVE_LOCK_KEY})`;
    } finally {
      conn.release();
    }
  });
});

// ─────────────────────────────── backup → restore test ───────────────────────────────

function toolMajor(cmd: string, args: readonly string[] = ['--version']): number | null {
  try {
    const v = execFileSync(cmd, [...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /(\d+)\.\d+/.exec(v);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}
const PG_DUMP = process.env['SBRAIN_PG_DUMP'] ?? 'pg_dump';
const PG_RESTORE = process.env['SBRAIN_PG_RESTORE'] ?? 'pg_restore';
const RESTIC = process.env['SBRAIN_RESTIC'] ?? 'restic';
const TOOLS = (toolMajor(PG_DUMP) ?? 0) >= 18 && (toolMajor(PG_RESTORE) ?? 0) >= 18 && toolMajor(RESTIC, ['version']) !== null;
if (TEST_DB_URL && !TOOLS) process.stderr.write('ops.test: backup tests skipped (need pg_dump/pg_restore ≥ 18 and restic)\n');

describe.skipIf(!TEST_DB_URL || !TOOLS)('backup and the restore test', () => {
  let db: FreshDb;
  let n = 0;
  beforeEach(async () => {
    db = await freshDb();
    await seedWorld(db.sql, await loadWorld(DEFAULT_WORLD_DIR));
    await setHalt(db.sql, { actor: 'owner:cli', reason: 'audit rows' });
    await clearHalt(db.sql, { actor: 'owner:cli', reason: null });
  });
  afterEach(async () => { await db.drop(); });

  function config(): BackupConfig {
    const dir = join(tmp, `case${n++}`);
    const dataDir = join(dir, 'data');
    mkdirSync(join(dataDir, 'files'), { recursive: true });
    writeFileSync(join(dataDir, 'files', 'a'.repeat(64)), 'attachment bytes');
    mkdirSync(join(dataDir, 'mirrors'), { recursive: true });
    mkdirSync(join(dataDir, 'worktrees', 'pl-runtime'), { recursive: true });
    writeFileSync(join(dataDir, 'worktrees', 'pl-runtime', 'notes.md'), 'uncommitted Lead work');
    return { instance: 'test', dbUrl: db.url, dataDir, repo: join(dir, 'repo'), password: 'correct horse', log: QUIET,
      restic: RESTIC, pgDump: PG_DUMP, pgRestore: PG_RESTORE };
  }

  it('backs up, then restores the latest snapshot into a scratch database whose state matches the manifest', async () => {
    const c = config();
    const b = await backup(c, db.sql);
    expect(b.error).toBeNull();
    expect(b.ok).toBe(true);
    expect(b.manifest?.audit_head?.seq).toBeGreaterThan(0);
    expect(b.manifest?.counts['entities']).toBeGreaterThan(0);
    // More writes after the backup don't matter: the restore test checks the snapshot, not the live database.
    await setHalt(db.sql, { actor: 'owner:cli', reason: 'after' });
    const r = await restoreTest(c, db.sql);
    expect(r.error).toBeNull();
    expect(r.checks.filter((x) => !x.ok)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.checks.map((x) => x.check)).toContain('audit chain verifies (anchored at the manifest head)');
    const checks = await db.sql<{ kind: string; ok: boolean }[]>`SELECT kind, ok FROM system_checks ORDER BY id`;
    expect(checks).toEqual([{ kind: 'backup', ok: true }, { kind: 'restore_test', ok: true }]);
    // The snapshot holds the spool, the attachments and the agents' work: the base clones and the Lead worktrees
    // (D-273).
    const ls = execFileSync(RESTIC, ['ls', 'latest', '--json'], { encoding: 'utf8',
      env: { ...process.env, RESTIC_REPOSITORY: c.repo, RESTIC_PASSWORD: c.password } });
    expect(ls).toContain('sbrain.dump');
    expect(ls).toContain('a'.repeat(64));
    expect(ls).toContain('/mirrors');
    expect(ls).toContain('notes.md');
    await clearHalt(db.sql, { actor: 'owner:cli', reason: null });
  }, 120_000);

  it('the restore test fails, and records it, when the backed-up audit chain was tampered with', async () => {
    await db.sql.unsafe(`ALTER TABLE audit_log DISABLE TRIGGER USER`);
    await db.sql`UPDATE audit_log SET actor = 'mallory' WHERE seq = (SELECT min(seq) FROM audit_log)`;
    await db.sql.unsafe(`ALTER TABLE audit_log ENABLE TRIGGER USER`);
    const c = config();
    expect((await backup(c, db.sql)).ok).toBe(true);
    const r = await restoreTest(c, db.sql);
    expect(r.ok).toBe(false);
    expect(r.checks.find((x) => x.check.startsWith('audit chain'))?.ok).toBe(false);
    const [k] = await db.sql<{ ok: boolean }[]>`SELECT ok FROM system_checks WHERE kind = 'restore_test'`;
    expect(k?.ok).toBe(false);
  }, 120_000);

  it('a backup to an unreachable repository fails and records an error name, not the tool output', async () => {
    const c = { ...config(), password: '' };
    const r = await backup(c, db.sql);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^restic (cat config|init) exit \d+$/);
    const [k] = await db.sql<{ detail: { error: string } }[]>`SELECT detail FROM system_checks WHERE kind = 'backup'`;
    expect(k?.detail.error).toBe(r.error);
  }, 60_000);
});

describe.skipIf(!TEST_DB_URL)('selftest', () => {
  let db: FreshDb;
  beforeEach(async () => { db = await freshDb(); });
  afterEach(async () => { await db.drop(); });

  it('passes on a migrated instance: the instance checks, then main-flow on cassettes against a scratch database', async () => {
    const dir = join(tmp, 'selftest');
    const r = await selftest({ sql: db.sql, serverUrl: db.url, dataDir: join(dir, 'data'), haltSentinel: join(dir, 'halt', 'HALT'), log: QUIET });
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.checks.map((c) => c.check)).toEqual(['database reachable, no pending migration', 'audit chain verifies', 'not halted',
      'data dir writable', 'halt directory writable', 'scenario main-flow on cassettes']);
    const [k] = await db.sql<{ ok: boolean }[]>`SELECT ok FROM system_checks WHERE kind = 'selftest'`;
    expect(k?.ok).toBe(true);
  }, 120_000);

  it('fails while halted', async () => {
    const dir = join(tmp, 'selftest-halted');
    await setHalt(db.sql, { actor: 'owner:cli', reason: null });
    const r = await selftest({ sql: db.sql, serverUrl: db.url, dataDir: join(dir, 'data'), haltSentinel: join(dir, 'halt', 'HALT'), log: QUIET });
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => c.check === 'not halted')?.ok).toBe(false);
  }, 120_000);
});

describe('filterRestoreList', () => {
  it('drops EXTENSION and COMMENT ON EXTENSION entries and lists the extensions', async () => {
    const { filterRestoreList } = await import('../src/ops/backup.js');
    const toc = [';', '; Archive created at 2026-12-04', '3; 3079 16385 EXTENSION - btree_gist', '4567; 0 0 COMMENT - EXTENSION btree_gist',
      '2; 3079 16390 EXTENSION - vector', '240; 1259 16500 TABLE public claims sbrain', '4600; 0 0 COMMENT public TABLE claims sbrain'].join('\n');
    const r = filterRestoreList(toc);
    expect(r.extensions).toEqual(['btree_gist', 'vector']);
    expect(r.list).not.toMatch(/EXTENSION/);
    expect(r.list).toContain('TABLE public claims');
    expect(r.list).toContain('COMMENT public TABLE claims');
  });
});

describe.skipIf(!TEST_DB_URL)('serve lock watchdog', () => {
  it('reports a lost single-instance lock (a Postgres restart ends its backend)', async () => {
    const { startServe } = await import('../src/serve.js');
    const db = await freshDb();
    const dir = join(tmp, 'lockwatch');
    let lost = 0;
    const served = await startServe({ sql: db.sql, env: 'dev', log: QUIET, haltSentinel: join(dir, 'halt', 'HALT'), dataDir: dir,
      mirrorsDir: join(dir, 'mirrors'), stepEngine: { name: 'none', run: () => Promise.reject(new Error('no model in this test')) },
      leadEngine: { kind: 'fixture', reply: null } as never, proxy: { host: '127.0.0.1', port: 0 }, mcp: { host: '127.0.0.1', port: 0 },
      telegram: null, lockCheckMs: 50, onLockLost: () => { lost++; }, knowledgeDir: join(dir, 'knowledge') });
    try {
      // Boot made the knowledge repository (plan A6, D-279).
      expect(existsSync(join(dir, 'knowledge', '.git'))).toBe(true);
      expect(existsSync(join(dir, 'knowledge', 'perso', 'LEAD.md'))).toBe(true);
      await new Promise((r) => setTimeout(r, 200));
      expect(lost).toBe(0);
      expect(await serveRunning(db.sql)).toBe(true);
      await db.sql`SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND classid = 0 AND objid = ${SERVE_LOCK_KEY}`;
      const end = Date.now() + 3000;
      while (lost === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
      expect(lost).toBe(1);
      await new Promise((r) => setTimeout(r, 200));
      expect(lost).toBe(1); // once
    } finally {
      await served.stop();
      await db.drop();
    }
  });
});
