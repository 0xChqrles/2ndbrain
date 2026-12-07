// Off-box backups and the weekly restore test (M4, issue #35; ARCHITECTURE.md §13.4 "Backups"; D-36 as amended by
// D-113; as built: D-229, D-230).
//
//   backup()        pg_dump -Fc of the instance database into <data dir>/backup/ with a manifest (migration version,
//                   audit head, row counts, the dump's SHA-256), then one restic snapshot of that spool plus the data
//                   files worth keeping (attachments, the web cockpit's VAPID key, the cockpit cursor). restic encrypts
//                   and deduplicates; the repository is off-box (rest-server --append-only, S3 with object lock, sftp…).
//                   The agents' work is kept too (D-273): `worktrees/` (a Lead's uncommitted files) and `mirrors/`
//                   (the base clones, whose object stores hold the Lead branches' commits, pushed or not), and the
//                   knowledge repository (the CoS's, Lead Pro's and Lead Perso's files and commits, D-279), and
//                   `missions/` (missions' scratch directories; their worktrees are under `worktrees/`, D-281).
//                   Unless the target is append-only, old snapshots are forgotten and pruned (7 daily, 4 weekly,
//                   6 monthly). Not backed up: secrets (/etc/sbrain/creds, the Telegram session, the Lead login),
//                   and the code (git).
//   restoreTest()   restores the latest snapshot's spool into a temporary directory, checks the dump's SHA-256,
//                   pg_restore's it into a scratch database, and checks there: the migration version, the row counts
//                   and the audit-chain head against the manifest, the chain itself, and the exactly-once data
//                   invariants; then migrates the copy forward to this code's schema. `sbrain selftest` runs after it
//                   in the same unit (deploy/systemd/sbrain-restore-test.service).
//
// Both record their run as a check (`backup`, `restore_test`); a failure is alert 4. Error details recorded or logged
// are exit codes and error names only: a tool's stderr can carry a connection string.
//
// Config (env): SBRAIN_BACKUP_REPO (restic repository; required), credential `backup-password` (the restic
// password), optional credential `backup-env` (dotenv lines for the target, e.g. AWS_ACCESS_KEY_ID), SBRAIN_RESTIC
// (default `restic`), SBRAIN_PG_DUMP / SBRAIN_PG_RESTORE (default `pg_dump` / `pg_restore`; their major version must
// be at least the server's), SBRAIN_BACKUP_APPEND_ONLY=1 (never forget/prune from this host).

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync,
  writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { createPool, type Sql } from '../core/db.js';
import type { JsonObject } from '../core/hash.js';
import type { Logger } from '../core/log.js';
import { migrate } from '../core/migrate.js';
import { auditHead, verifyAuditChain } from '../gate/audit.js';
import { recordCheck } from './checks.js';

/** Tables whose row counts the manifest records and the restore test compares (the durable state that matters). */
export const COUNTED_TABLES = [
  'raw_inbound', 'events', 'cases', 'case_transitions', 'sessions', 'agent_messages', 'proposals', 'actions', 'approvals',
  'approval_uses', 'executions', 'commitments', 'notifications', 'runs', 'ledger', 'audit_log', 'threads', 'messages',
  'claims', 'claim_evidence', 'claim_transitions', 'entities', 'sources', 'attachments', 'briefs', 'jobs',
] as const;

/**
 * Data-dir entries a backup keeps (relative to the data dir; the Lead login and the codex homes, `codex/<account>`, are
 * left out: a restored ChatGPT refresh token may already be rotated, so a codex account signs in again, plan C9, D-303). `mirrors` (the default
 * SBRAIN_MIRRORS_DIR) and `worktrees` go together: restored to the same paths, each Lead worktree is again linked to
 * its base clone with its commits. A worktree whose link is broken (a base clone elsewhere, not restored) is moved
 * aside on the next run and a fresh one is made (ensureWorktree), so its files are kept either way. `missions`: the
 * scratch directories of missions without a repository (D-281).
 */
export const DATA_PATHS = ['files', 'web', 'cockpit', 'mirrors', 'worktrees', 'missions'] as const;

export interface BackupConfig {
  instance: string;
  /** The instance database (credential db-url). */
  dbUrl: string;
  dataDir: string;
  /** The knowledge repository (SBRAIN_KNOWLEDGE_DIR, outside the data dir), kept when it exists. */
  knowledgeDir?: string;
  repo: string;
  password: string;
  /** Extra environment for restic (the target's credentials). */
  targetEnv?: Record<string, string>;
  restic?: string;
  pgDump?: string;
  pgRestore?: string;
  appendOnly?: boolean;
  log: Logger;
}

export interface Manifest {
  format: 1;
  instance: string;
  at: string;
  migration: number;
  audit_head: { seq: number; hash: string } | null;
  counts: Record<string, number>;
  dump_sha256: string;
  dump_bytes: number;
}

class ToolError extends Error {
  override name = 'ToolError';
}

/** Runs a tool; resolves its stdout. Rejects with "<tool> exit <code>" only (stderr is never surfaced: it can carry URLs). */
function runTool(cmd: string, args: readonly string[], o: { env?: NodeJS.ProcessEnv; stdoutFile?: string; stdinFile?: string;
  label: string; log?: Logger }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, [...args], { env: o.env ?? process.env, stdio: [o.stdinFile ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    let out = '';
    let errBytes = 0;
    const sink = o.stdoutFile ? createWriteStream(o.stdoutFile, { mode: 0o600 }) : null;
    if (sink) child.stdout?.pipe(sink);
    else child.stdout?.on('data', (b: Buffer) => { if (out.length < 1_000_000) out += b.toString('utf8'); });
    child.stderr?.on('data', (b: Buffer) => { errBytes += b.length; });
    if (o.stdinFile && child.stdin) createReadStream(o.stdinFile).pipe(child.stdin);
    child.once('error', (err) => reject(new ToolError(`${o.label} ${(err as NodeJS.ErrnoException).code ?? 'spawn failed'}`)));
    child.once('close', (code) => {
      const done = (): void => {
        if (code === 0) resolve(out);
        else {
          o.log?.warn('tool failed', { tool: o.label, code: code ?? -1, stderr_bytes: errBytes });
          reject(new ToolError(`${o.label} exit ${code ?? 'signal'}`));
        }
      };
      if (sink) sink.close(done);
      else done();
    });
  });
}

function resticEnv(c: BackupConfig): NodeJS.ProcessEnv {
  return { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: process.env['HOME'] ?? tmpdir(), ...c.targetEnv,
    RESTIC_REPOSITORY: c.repo, RESTIC_PASSWORD: c.password, RESTIC_PROGRESS_FPS: '0' };
}

const restic = (c: BackupConfig, args: readonly string[], label: string, extra: { stdoutFile?: string } = {}): Promise<string> =>
  runTool(c.restic ?? 'restic', args, { env: resticEnv(c), label, log: c.log, ...extra });

function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(path).on('data', (b) => h.update(b)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

export async function readManifestState(sql: Sql): Promise<Omit<Manifest, 'format' | 'instance' | 'at' | 'dump_sha256' | 'dump_bytes'>> {
  const [m] = await sql<{ v: number | null }[]>`SELECT max(version) AS v FROM schema_migrations`;
  const head = await auditHead(sql);
  const counts: Record<string, number> = {};
  for (const t of COUNTED_TABLES) {
    const [r] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM ${sql(t)}`;
    counts[t] = r?.n ?? 0;
  }
  return { migration: m?.v ?? 0, audit_head: head ? { seq: head.seq, hash: head.hash } : null, counts };
}

async function ensureRepo(c: BackupConfig): Promise<void> {
  try {
    await restic(c, ['cat', 'config', '--no-lock'], 'restic cat config');
  } catch {
    await restic(c, ['init'], 'restic init');
    c.log.info('backup repository initialized');
  }
}

export interface BackupResult {
  ok: boolean;
  snapshot: string | null;
  manifest: Manifest | null;
  error: string | null;
}

/** One backup run (sbrain backup; sbrain-backup.timer, nightly). Records the `backup` check. */
export async function backup(c: BackupConfig, sql: Sql): Promise<BackupResult> {
  const started = Date.now();
  const spool = join(c.dataDir, 'backup');
  try {
    mkdirSync(spool, { recursive: true, mode: 0o700 });
    // The manifest's state is read before the dump starts, so every count is ≤ the dump's (rows only get added between);
    // the restore test compares counts as "at least", and the audit head as "present and verifying".
    const state = await readManifestState(sql);
    const tmpDump = join(spool, 'sbrain.dump.tmp');
    await runTool(c.pgDump ?? 'pg_dump', ['--format=custom', '--no-owner', '--no-acl', `--dbname=${c.dbUrl}`],
      { stdoutFile: tmpDump, label: 'pg_dump', log: c.log });
    renameSync(tmpDump, join(spool, 'sbrain.dump'));
    const dump = join(spool, 'sbrain.dump');
    const manifest: Manifest = { format: 1, instance: c.instance, at: new Date().toISOString(), ...state,
      dump_sha256: await sha256File(dump), dump_bytes: statSync(dump).size };
    writeFileSync(join(spool, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });

    await ensureRepo(c);
    const paths = [spool, ...[...DATA_PATHS.map((p) => join(c.dataDir, p)), ...(c.knowledgeDir ? [c.knowledgeDir] : [])]
      .filter((p) => existsSync(p))];
    const out = await restic(c, ['backup', '--json', '--tag', 'sbrain', '--host', c.instance, ...paths], 'restic backup');
    const summary = out.split('\n').map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return null; } })
      .find((o) => o?.['message_type'] === 'summary');
    const snapshot = typeof summary?.['snapshot_id'] === 'string' ? summary['snapshot_id'].slice(0, 16) : null;
    if (!c.appendOnly) {
      await restic(c, ['forget', '--tag', 'sbrain', '--host', c.instance, '--keep-daily', '7', '--keep-weekly', '4',
        '--keep-monthly', '6', '--prune'], 'restic forget');
    }
    const detail: JsonObject = { snapshot, dump_bytes: manifest.dump_bytes, dump_sha256: manifest.dump_sha256,
      migration: manifest.migration, audit_seq: manifest.audit_head?.seq ?? null, ms: Date.now() - started,
      pruned: !c.appendOnly };
    await recordCheck(sql, { kind: 'backup', ok: true, detail });
    c.log.info('backup done', { snapshot, bytes: manifest.dump_bytes, ms: Date.now() - started });
    return { ok: true, snapshot, manifest, error: null };
  } catch (err) {
    const error = errorText(err);
    await recordCheck(sql, { kind: 'backup', ok: false, detail: { error, ms: Date.now() - started } }).catch(() => undefined);
    c.log.error('backup failed', { error });
    return { ok: false, snapshot: null, manifest: null, error };
  }
}

export interface RestoreCheck {
  check: string;
  ok: boolean;
  detail: string;
}

export interface RestoreResult {
  ok: boolean;
  snapshot: string | null;
  checks: RestoreCheck[];
  error: string | null;
}

/**
 * The restore test (sbrain restore-test; weekly). The scratch database `sbrain_restore_<hex>` is created on the same
 * server (the instance role needs CREATEDB, as for replay and selftest) and always dropped.
 */
export async function restoreTest(c: BackupConfig, sql: Sql, o: { keep?: boolean } = {}): Promise<RestoreResult> {
  const started = Date.now();
  const checks: RestoreCheck[] = [];
  const add = (check: string, ok: boolean, detail: string): void => { checks.push({ check, ok, detail }); };
  const work = mkdtempSync(join(tmpdir(), 'sbrain-restore-'));
  const dbName = `sbrain_restore_${randomBytes(6).toString('hex')}`;
  let created = false;
  let snapshot: string | null = null;
  try {
    const snaps = JSON.parse(await restic(c, ['snapshots', '--json', '--tag', 'sbrain', '--host', c.instance, '--latest', '1'],
      'restic snapshots')) as { short_id?: string; id?: string }[];
    const latest = snaps.at(-1);
    if (!latest) throw new ToolError('no snapshot in the repository');
    snapshot = latest.short_id ?? latest.id?.slice(0, 8) ?? null;
    const spool = join(c.dataDir, 'backup');
    await restic(c, ['restore', latest.id ?? 'latest', '--target', work, '--include', spool], 'restic restore');
    const restored = join(work, spool);
    const manifest = JSON.parse(readFileSync(join(restored, 'manifest.json'), 'utf8')) as Manifest;
    const dump = join(restored, 'sbrain.dump');
    const sha = await sha256File(dump);
    add('dump SHA-256 matches the manifest', sha === manifest.dump_sha256, sha.slice(0, 16));

    const admin = postgres(c.dbUrl, { max: 1, onnotice: () => {} });
    try {
      await admin.unsafe(`CREATE DATABASE ${dbName}`);
      created = true;
    } finally {
      await admin.end();
    }
    const url = new URL(c.dbUrl);
    url.pathname = `/${dbName}`;
    const copy = createPool({ url: url.toString(), role: 'sbrain_deploy', max: 2 });
    try {
      // Extensions are a superuser's (provision.sh installs them in template1, so every new database has them): the
      // dump's EXTENSION and COMMENT ON EXTENSION entries would fail for the instance role. They are left out of the
      // restore list, and any extension the scratch database lacks (a server without the template1 set) is created.
      const toc = await runTool(c.pgRestore ?? 'pg_restore', ['--list'], { stdinFile: dump, label: 'pg_restore --list', log: c.log });
      const { list, extensions } = filterRestoreList(toc);
      for (const ext of extensions) await copy`CREATE EXTENSION IF NOT EXISTS ${copy(ext)}`;
      const listFile = join(work, 'restore.list');
      writeFileSync(listFile, list, { mode: 0o600 });
      await runTool(c.pgRestore ?? 'pg_restore', ['--no-owner', '--no-acl', '--exit-on-error', `--use-list=${listFile}`,
        `--dbname=${url.toString()}`], { stdinFile: dump, label: 'pg_restore', log: c.log });
      const state = await readManifestState(copy);
      add('migration version matches', state.migration === manifest.migration, `${state.migration} (manifest ${manifest.migration})`);
      const short = Object.entries(manifest.counts).filter(([t, n]) => (state.counts[t] ?? -1) < n);
      add('row counts at least the manifest\'s', short.length === 0,
        short.length === 0 ? `${Object.keys(manifest.counts).length} tables` : short.map(([t, n]) => `${t} ${state.counts[t]}<${n}`).join(', '));
      const chain = manifest.audit_head
        ? await verifyAuditChain(copy, { anchor: manifest.audit_head }) : await verifyAuditChain(copy);
      add('audit chain verifies (anchored at the manifest head)', chain.ok,
        chain.ok ? `${chain.rows} rows` : `broken at ${chain.broken?.seq} (${chain.broken?.reason})`);
      for (const inv of await dataInvariants(copy)) checks.push(inv);
      const applied = await migrate(copy);
      add('migrates forward to this code', true, applied.length === 0 ? 'already current' : `applied ${applied.join(', ')}`);
    } finally {
      await copy.end({ timeout: 5 });
    }
    const ok = checks.every((x) => x.ok);
    await recordCheck(sql, { kind: 'restore_test', ok, detail: { snapshot, checks: checks.length,
      failed: checks.filter((x) => !x.ok).map((x) => x.check).join('; ').slice(0, 300), ms: Date.now() - started,
      ...(ok ? {} : { error: `${checks.filter((x) => !x.ok).length} check(s) failed` }) } });
    return { ok, snapshot, checks, error: null };
  } catch (err) {
    const error = errorText(err);
    await recordCheck(sql, { kind: 'restore_test', ok: false, detail: { snapshot, error, ms: Date.now() - started } }).catch(() => undefined);
    c.log.error('restore test failed', { error });
    return { ok: false, snapshot, checks, error };
  } finally {
    rmSync(work, { recursive: true, force: true });
    if (created && !o.keep) {
      const a = postgres(c.dbUrl, { max: 1, onnotice: () => {} });
      await a.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => undefined);
      await a.end();
    }
  }
}

/**
 * A pg_restore TOC (`pg_restore --list`) without its EXTENSION and COMMENT ON EXTENSION entries, and the extensions
 * the dump needs. Entry lines look like `3; 3079 16385 EXTENSION - btree_gist` and `4567; 0 0 COMMENT - EXTENSION btree_gist`.
 */
export function filterRestoreList(toc: string): { list: string; extensions: string[] } {
  const extensions: string[] = [];
  const kept = toc.split('\n').filter((line) => {
    const ext = /^\d+; \d+ \d+ EXTENSION - (\S+)/.exec(line);
    if (ext) {
      extensions.push(ext[1] ?? '');
      return false;
    }
    return !/^\d+; \d+ \d+ COMMENT - EXTENSION /.test(line);
  });
  return { list: `${kept.join('\n')}\n`, extensions: extensions.filter((e) => /^[a-z_][a-z0-9_]*$/.test(e)) };
}

/** The exactly-once invariants that hold on any instance database (the replay harness's, minus the sim-only ones). */
export async function dataInvariants(sql: Sql): Promise<RestoreCheck[]> {
  const [x] = await sql<{ over_used: number; unapproved: number; double_approved: number }[]>`
    SELECT (SELECT count(*)::int FROM (SELECT action_id FROM approval_uses GROUP BY action_id HAVING count(*) > 1) u) AS over_used,
           (SELECT count(*)::int FROM executions x JOIN actions a ON a.id = x.action_id
             WHERE a.proposal_id IS NOT NULL AND x.status = 'succeeded' AND x.authorization_kind = 'approval'
               AND NOT EXISTS (SELECT 1 FROM approval_uses u WHERE u.action_id = a.id)) AS unapproved,
           (SELECT count(*)::int FROM (SELECT proposal_id FROM approvals WHERE revoked_at IS NULL
              GROUP BY proposal_id HAVING count(*) > 1) p) AS double_approved`;
  return [
    { check: 'no approval used twice for one action', ok: x?.over_used === 0, detail: `${x?.over_used}` },
    // An asked action (§9.2) runs only on its approval; an `auto` one (D-241) has none to consume (D-258).
    { check: 'every executed asked action consumed its approval', ok: x?.unapproved === 0, detail: `${x?.unapproved}` },
    { check: 'no proposal approved twice', ok: x?.double_approved === 0, detail: `${x?.double_approved}` },
  ];
}

function errorText(err: unknown): string {
  if (err instanceof ToolError) return err.message.slice(0, 120);
  if (err instanceof Error) return ((err as NodeJS.ErrnoException).code ?? err.name).slice(0, 60);
  return 'unknown';
}
