// `sbrain source files` and `sbrain source drop-files` (D-443; src/gate/files.ts, src/cli/source.ts): the dry run
// changes nothing; --confirm adds the kind to the source's skip list, removes each file no other stored row uses, and
// marks the rows skipped_kind; a file another source or kind still uses is kept; a crash between a file's removal and
// its rows' update is finished by the next run; a second run changes nothing. Synthetic data only.

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { filePath, putFile } from '../src/core/attachments.js';
import { prepareAttachments } from '../src/conn/attachments.js';
import { runSource } from '../src/cli/source.js';
import { dropFiles, dropFilesPlan, sourceFiles } from '../src/gate/files.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

describe.skipIf(!TEST_DB_URL)('source files and drop-files (live database)', () => {
  let db: FreshDb;
  let dataDir: string;
  const sha: Record<string, string> = {};
  let ext = 0;

  /** One raw row of `source` with these files (`bytes` null: a row with no file, in `status`). */
  async function message(source: string, files: { key: string; mime: string | null; bytes?: string; status?: string; size?: number }[]) {
    const [raw] = await db.sql<{ id: string }[]>`
      INSERT INTO raw_inbound (source_id, account, external_id, payload)
      VALUES (${source}, 'acct', ${`m${++ext}`}, '{}') RETURNING id`;
    for (const [i, f] of files.entries()) {
      const s = f.bytes === undefined ? null : await putFile(dataDir, Buffer.from(f.bytes));
      await db.sql`
        INSERT INTO attachments (raw_id, source_id, ordinal, file_key, name, mime, size, sha256, status, original_link)
        VALUES (${raw?.id ?? null}, ${source}, ${i}, ${f.key}, ${`${f.key}.bin`}, ${f.mime},
                ${f.size ?? (f.bytes === undefined ? null : Buffer.byteLength(f.bytes))}, ${s}, ${f.status ?? (s ? 'stored' : 'failed')},
                ${`https://t.me/c/1700000001/${ext}`})`;
    }
  }
  const io = () => {
    const out: string[] = [];
    return { out, io: { out: (l: string) => out.push(l), err: (l: string) => out.push(l) } };
  };
  const rowsOf = (source: string) => db.sql<{ file_key: string; status: string; sha256: string | null; name: string; mime: string | null;
    size: string | null; original_link: string }[]>`
    SELECT file_key, status, sha256, name, mime, size::text AS size, original_link FROM attachments WHERE source_id = ${source}
    ORDER BY file_key, created_at`;
  const scope = async (id: string) => (await db.sql<{ scope: Record<string, unknown> }[]>`SELECT scope FROM sources WHERE id = ${id}`)[0]?.scope;

  beforeAll(async () => {
    db = await freshDb();
    dataDir = mkdtempSync(join(tmpdir(), 'sbrain-drop-'));
    await db.sql`
      INSERT INTO sources (id, connector, account_ref, domain, directions, scope, status, authorized_by) VALUES
        ('tg-test', 'telegram_user', '5000000001', 'synthetic', ARRAY['in'], ${db.sql.json({ exclude: ['-1001'] })}, 'active', 'seed'),
        ('slack-test', 'slack', 'T0SYNTH01/U0OWNER01', 'synthetic', ARRAY['in'], '{}', 'active', 'seed')`;
    const bytes = (k: string) => `bytes ${k} `.repeat(k.length * 10);
    for (const k of ['v1', 'v2', 'shared', 'mixed', 'img']) sha[k] = await putFile(dataDir, Buffer.from(bytes(k)));
    // tg-test: the same clip in two messages, another clip, a clip also stored by the Slack source, a clip whose bytes
    // are also an image of tg-test's, an image, a voice note, and a video row that was never stored.
    await message('tg-test', [{ key: 'doc:1', mime: 'video/mp4', bytes: bytes('v1') }, { key: 'photo:1', mime: 'image/jpeg', bytes: bytes('img') }]);
    await message('tg-test', [{ key: 'doc:1', mime: 'video/mp4', bytes: bytes('v1') }]);
    await message('tg-test', [{ key: 'doc:2', mime: 'Video/QuickTime', bytes: bytes('v2') }, { key: 'doc:3', mime: 'video/mp4', bytes: bytes('shared') }]);
    await message('tg-test', [{ key: 'doc:4', mime: 'video/webm', bytes: bytes('mixed') }, { key: 'doc:5', mime: 'image/png', bytes: bytes('mixed') },
      { key: 'doc:6', mime: 'audio/ogg', bytes: 'a voice note' }, { key: 'doc:7', mime: 'video/mp4', status: 'skipped_too_large', size: 9_000_000 },
      { key: 'doc:8', mime: null, bytes: 'no type at all' }]);
    await message('slack-test', [{ key: 'F0SHARED1', mime: 'video/mp4', bytes: bytes('shared') }]);
  });
  afterAll(async () => {
    await db.drop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('files: counts, distinct files and bytes by kind and status', async () => {
    const lines = await sourceFiles(db.sql, 'tg-test');
    expect(lines?.find((l) => l.kind === 'video' && l.status === 'stored')).toMatchObject({ rows: 5, files: 4 });
    expect(lines?.find((l) => l.kind === 'video' && l.status === 'skipped_too_large')).toEqual({ kind: 'video', status: 'skipped_too_large',
      rows: 1, files: 0, bytes: 9_000_000 });
    expect(lines?.find((l) => l.kind === null)).toMatchObject({ status: 'stored', rows: 1 });
    expect(lines?.map((l) => l.kind)).toEqual(['audio', 'image', 'video', 'video', null]);
    expect(await sourceFiles(db.sql, 'nope')).toBeNull();
    const o = io();
    expect(await runSource(['files', 'tg-test'], db.sql, o.io)).toBe(0);
    expect(o.out.join('\n')).toMatch(/video\s+stored\s+5 rows\s+4 files/);
    expect(await runSource(['files', 'nope'], db.sql, o.io)).toBe(1);
  });

  it('the dry run says what it would delete and what it keeps, and changes nothing', async () => {
    const len = (k: string) => Buffer.byteLength(`bytes ${k} `.repeat(k.length * 10));
    const p = await dropFilesPlan(db.sql, 'tg-test', 'video');
    // doc:1 twice, doc:2, doc:3 (also Slack's), doc:4 (also tg-test's image): 5 rows, 4 files, 2 kept.
    expect(p).toEqual({ rows: 5, files: 4, kept: 2, bytes: len('v1') + len('v2'), skipped: false });
    expect(await dropFilesPlan(db.sql, 'tg-test', 'Video!')).toBe('bad_kind');
    expect(await dropFilesPlan(db.sql, 'nope', 'video')).toBe('no_source');
    const o = io();
    expect(await runSource(['drop-files', 'tg-test', '--kind', 'VIDEO'], db.sql, o.io, { dataDir })).toBe(64);
    expect(o.out[0]).toContain('would delete 2 file(s)');
    expect(o.out[0]).toContain('of 5 stored row(s) (4 distinct file(s); 2 kept because another row still uses them)');
    expect(o.out[1]).toContain('Nothing changed. Run again with --confirm');
    expect(await runSource(['drop-files', 'tg-test'], db.sql, o.io, { dataDir })).toBe(64);
    expect(await runSource(['drop-files', 'tg-test', '--kind', 'not/a kind', '--confirm'], db.sql, o.io, { dataDir })).toBe(64);
    for (const k of Object.keys(sha)) expect(existsSync(filePath(dataDir, sha[k] ?? ''))).toBe(true);
    expect((await rowsOf('tg-test')).filter((r) => r.status === 'stored')).toHaveLength(9);
    expect(await scope('tg-test')).toEqual({ exclude: ['-1001'] });
    expect(await db.sql`SELECT 1 FROM audit_log WHERE event = 'source.drop_files'`).toHaveLength(0);
  });

  it('a crash between a removal and the rows update is finished by the next run; a third run changes nothing', async () => {
    // The first batch (one row: doc:1 of the first message) removes its file, then "crashes" before its rows change.
    await expect(dropFiles(db.sql, 'tg-test', 'video', { dataDir, actor: 'owner:cli', batch: 1,
      afterRemove: () => { throw new Error('simulated crash'); } })).rejects.toThrow('simulated crash');
    expect(existsSync(filePath(dataDir, sha['v1'] ?? ''))).toBe(false);
    expect((await rowsOf('tg-test')).filter((r) => r.file_key === 'doc:1').map((r) => r.status)).toEqual(['stored', 'stored']);
    // The kind was added before any file went: a connector already downloads no more of it.
    expect(await scope('tg-test')).toEqual({ exclude: ['-1001'], attachments_skip_kinds: ['video'] });
    expect(await db.sql`SELECT 1 FROM audit_log WHERE event = 'source.drop_files'`).toHaveLength(0);

    const o = io();
    expect(await runSource(['drop-files', 'tg-test', '--kind', 'video', '--confirm'], db.sql, o.io, { dataDir })).toBe(0);
    expect(o.out[0]).toMatch(/5 row\(s\) marked skipped_kind; 1 file\(s\) removed \(.+\), 1 already gone, 2 kept because another row still uses them; video already in/);
    const rows = await rowsOf('tg-test');
    expect(rows.filter((r) => /^doc:[1-4]$/.test(r.file_key)).every((r) => r.status === 'skipped_kind' && r.sha256 === null)).toBe(true);
    // Name, type, size and link kept.
    expect(rows.find((r) => r.file_key === 'doc:2')).toMatchObject({ name: 'doc:2.bin', mime: 'Video/QuickTime', size: String(Buffer.byteLength('bytes v2 '.repeat(20))),
      original_link: expect.stringMatching(/^https:\/\/t\.me\//) });
    // Other kinds, the row never stored, and the files other rows use are untouched.
    expect(rows.filter((r) => r.status === 'stored').map((r) => r.file_key)).toEqual(['doc:5', 'doc:6', 'doc:8', 'photo:1']);
    expect(rows.find((r) => r.file_key === 'doc:7')?.status).toBe('skipped_too_large');
    expect(existsSync(filePath(dataDir, sha['v2'] ?? ''))).toBe(false);
    expect(existsSync(filePath(dataDir, sha['shared'] ?? ''))).toBe(true);
    expect(existsSync(filePath(dataDir, sha['mixed'] ?? ''))).toBe(true);
    expect(existsSync(filePath(dataDir, sha['img'] ?? ''))).toBe(true);
    expect((await rowsOf('slack-test'))[0]).toMatchObject({ status: 'stored', sha256: sha['shared'] });

    // Again: nothing left to do, nothing changes.
    const before = JSON.stringify(await rowsOf('tg-test'));
    const again = await dropFiles(db.sql, 'tg-test', 'video', { dataDir, actor: 'owner:cli' });
    expect(again).toEqual({ added: false, rows: 0, removed: 0, missing: 0, kept: 0, bytes: 0 });
    expect(JSON.stringify(await rowsOf('tg-test'))).toBe(before);
    expect(await scope('tg-test')).toEqual({ exclude: ['-1001'], attachments_skip_kinds: ['video'] });

    // One audit entry per finished run, with counts and no file names.
    const audits = await db.sql<{ actor: string; payload: Record<string, unknown> }[]>`
      SELECT actor, payload FROM audit_log WHERE event = 'source.drop_files' ORDER BY seq`;
    expect(audits.map((a) => a.payload)).toEqual([
      { source: 'tg-test', kind: 'video', added: false, rows: 5, removed: 1, missing: 1, kept: 2, bytes: Buffer.byteLength('bytes v2 '.repeat(20)) },
      { source: 'tg-test', kind: 'video', added: false, rows: 0, removed: 0, missing: 0, kept: 0, bytes: 0 }]);
    expect(audits[0]?.actor).toBe('owner:cli');
    expect(JSON.stringify(audits)).not.toContain('.bin');

    // The connector's next message of that kind is recorded, not downloaded.
    const prepared = await prepareAttachments(db.sql, 'tg-test', [{ fileKey: 'doc:1', name: 'clip.mp4', mime: 'video/mp4', size: 3, link: null,
      fetch: async () => { throw new Error('must not download'); } }], { dataDir, maxBytes: Number.POSITIVE_INFINITY });
    expect(prepared.map((p) => p.status)).toEqual(['skipped_kind']);
  });

  it('works through batches, and a kind first set by drop-files is added once', async () => {
    for (let i = 0; i < 7; i++) await message('slack-test', [{ key: `F0AUD${i}`, mime: 'audio/mpeg', bytes: `audio clip ${i}` }]);
    const r = await dropFiles(db.sql, 'slack-test', 'audio', { dataDir, actor: 'owner:cli', batch: 3 });
    expect(r).toMatchObject({ added: true, rows: 7, removed: 7, missing: 0, kept: 0 });
    expect(await scope('slack-test')).toEqual({ attachments_skip_kinds: ['audio'] });
    expect(await dropFiles(db.sql, 'slack-test', 'audio', { dataDir, actor: 'owner:cli', batch: 3 })).toMatchObject({ added: false, rows: 0 });
    expect(await scope('slack-test')).toEqual({ attachments_skip_kinds: ['audio'] });
    expect((await rowsOf('slack-test')).filter((x) => x.status === 'skipped_kind')).toHaveLength(7);
  });
});
