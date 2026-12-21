// `sbrain source files` and `sbrain source drop-files` (D-443; src/gate/files.ts, src/cli/source.ts): the dry run
// changes nothing; --confirm adds the kind to the source's skip list, removes each file no other stored row uses, and
// marks the rows skipped_kind; a file another source or kind still uses is kept; a crash between a file's removal and
// its rows' update is finished by the next run; a second run changes nothing. Synthetic data only.

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { absentFileNote, AttachmentFileGone, filePath, putFile } from '../src/core/attachments.js';
import { insertAttachments, prepareAttachments, type AttachmentRef } from '../src/conn/attachments.js';
import type { Db } from '../src/core/db.js';
import { sha256 } from '../src/core/hash.js';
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

describe.skipIf(!TEST_DB_URL)('drop-files racing a connector, and older Bear rows (live database)', () => {
  let db: FreshDb;
  let dataDir: string;
  let ext = 0;
  const opts = () => ({ dataDir, maxBytes: Number.POSITIVE_INFINITY });
  const clip = (n: string) => Buffer.from(`synthetic clip ${n} `.repeat(40));

  /** A raw row of `source`, in the caller's transaction. */
  async function raw(tx: Db, source: string): Promise<string> {
    const [r] = await tx<{ id: string }[]>`
      INSERT INTO raw_inbound (source_id, account, external_id, payload) VALUES (${source}, 'acct', ${`r${++ext}`}, '{}') RETURNING id`;
    return r?.id ?? '';
  }
  /** What a connector does: downloads first, then inserts the raw row and its attachment rows in one transaction. */
  async function store(source: string, refs: AttachmentRef[]) {
    const prepared = await prepareAttachments(db.sql, source, refs, opts());
    await db.sql.begin(async (tx) => insertAttachments(tx, await raw(tx, source), source, prepared));
  }
  const ref = (key: string, mime: string, bytes: Buffer, fetched: string[] = []): AttachmentRef => ({ fileKey: key, name: `${key}.bin`,
    mime, size: bytes.byteLength, link: null, fetch: async () => { fetched.push(key); return bytes; } });
  const rowsOf = (source: string) => db.sql<{ file_key: string; status: string; sha256: string | null; mime: string | null }[]>`
    SELECT file_key, status, sha256, mime FROM attachments WHERE source_id = ${source} ORDER BY created_at, ordinal`;

  beforeAll(async () => {
    db = await freshDb();
    dataDir = mkdtempSync(join(tmpdir(), 'sbrain-drop-race-'));
    await db.sql`
      INSERT INTO sources (id, connector, account_ref, domain, directions, scope, status, authorized_by) VALUES
        ('tg-a', 'telegram_user', '5000000001', 'synthetic', ARRAY['in'], '{}', 'active', 'seed'),
        ('tg-b', 'telegram_user', '5000000002', 'synthetic', ARRAY['in'], '{}', 'active', 'seed'),
        ('tg-d', 'telegram_user', '5000000003', 'synthetic', ARRAY['in'], '{}', 'active', 'seed'),
        ('slack-c', 'slack', 'T0SYNTH01/U0OWNER01', 'synthetic', ARRAY['in'], '{}', 'active', 'seed'),
        ('bear', 'bear', 'mac', 'synthetic', ARRAY['in'], '{}', 'active', 'seed')`;
  });
  afterAll(async () => {
    await db.drop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('another source that downloaded the same bytes before drop-files removed them rolls back, and its retry stores the file again', async () => {
    const bytes = clip('one');
    await store('tg-a', [ref('doc:1', 'video/mp4', bytes)]);
    const sha = (await rowsOf('tg-a'))[0]?.sha256 ?? '';
    // slack-c (no skip list) receives the same bytes: the file is on disk already, so nothing new is written.
    const prepared = await prepareAttachments(db.sql, 'slack-c', [ref('F0CLIP1', 'video/mp4', bytes)], opts());
    expect(prepared[0]).toMatchObject({ status: 'stored', sha256: sha });
    // drop-files runs before slack-c's transaction commits: no committed row uses the file, so it goes.
    expect(await dropFiles(db.sql, 'tg-a', 'video', { dataDir, actor: 'owner:cli' })).toMatchObject({ rows: 1, removed: 1, kept: 0 });
    expect(existsSync(filePath(dataDir, sha))).toBe(false);
    // slack-c's insert finds the file gone and rolls back: no stored row claims a removed file.
    await expect(db.sql.begin(async (tx) => insertAttachments(tx, await raw(tx, 'slack-c'), 'slack-c', prepared)))
      .rejects.toBeInstanceOf(AttachmentFileGone);
    expect(await rowsOf('slack-c')).toEqual([]);
    // Its next pass downloads the file again.
    const fetched: string[] = [];
    await store('slack-c', [ref('F0CLIP1', 'video/mp4', bytes, fetched)]);
    expect(fetched).toEqual(['F0CLIP1']);
    expect(await rowsOf('slack-c')).toEqual([{ file_key: 'F0CLIP1', status: 'stored', sha256: sha, mime: 'video/mp4' }]);
    expect(existsSync(filePath(dataDir, sha))).toBe(true);
    // A second drop-files of tg-a changes nothing and keeps slack-c's file.
    expect(await dropFiles(db.sql, 'tg-a', 'video', { dataDir, actor: 'owner:cli' })).toMatchObject({ rows: 0, removed: 0 });
    expect(existsSync(filePath(dataDir, sha))).toBe(true);
  });

  it('the same bytes under another kind of the same source: the same, the insert rolls back', async () => {
    const bytes = clip('two');
    await store('tg-b', [ref('doc:2', 'video/mp4', bytes)]);
    const prepared = await prepareAttachments(db.sql, 'tg-b', [ref('doc:3', 'application/octet-stream', bytes)], opts());
    expect(await dropFiles(db.sql, 'tg-b', 'video', { dataDir, actor: 'owner:cli' })).toMatchObject({ rows: 1, removed: 1 });
    await expect(db.sql.begin(async (tx) => insertAttachments(tx, await raw(tx, 'tg-b'), 'tg-b', prepared)))
      .rejects.toBeInstanceOf(AttachmentFileGone);
    expect((await rowsOf('tg-b')).map((r) => r.status)).toEqual(['skipped_kind']);
  });

  it('a connector transaction that claims the file first holds drop-files until it commits, and the file is kept', async () => {
    const bytes = clip('three');
    await store('tg-d', [ref('doc:4', 'video/mp4', bytes)]);
    const sha = (await rowsOf('tg-d')).find((r) => r.file_key === 'doc:4')?.sha256 ?? '';
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
    const prepared = await prepareAttachments(db.sql, 'slack-c', [ref('F0CLIP3', 'video/mp4', bytes)], opts());
    let inserted!: () => void;
    let commit!: () => void;
    const insertedP = new Promise<void>((r) => { inserted = r; });
    const commitP = new Promise<void>((r) => { commit = r; });
    const connector = db.sql.begin(async (tx) => {
      await insertAttachments(tx, await raw(tx, 'slack-c'), 'slack-c', prepared);
      inserted();
      await commitP;
    });
    await insertedP;
    let done = false;
    const drop = dropFiles(db.sql, 'tg-d', 'video', { dataDir, actor: 'owner:cli' }).then((r) => { done = true; return r; });
    await new Promise((r) => setTimeout(r, 300));
    expect(done).toBe(false); // waiting on the file's lock
    commit();
    await connector;
    expect(await drop).toMatchObject({ rows: 1, removed: 0, kept: 1 });
    expect(existsSync(filePath(dataDir, sha))).toBe(true);
    expect((await rowsOf('slack-c')).find((r) => r.file_key === 'F0CLIP3')).toMatchObject({ status: 'stored', sha256: sha });
  });

  it('Bear video and audio rows stored without a MIME type get one (migration 0055), so drop-files reaches them', async () => {
    const r = await db.sql<{ id: string }[]>`
      INSERT INTO raw_inbound (source_id, account, external_id, payload) VALUES ('bear', 'mac', 'note:1:x', '{}') RETURNING id`;
    const files = [['clip.MOV', 'old clip'], ['memo.m4a', 'old memo'], ['notes.xyz', 'other']] as const;
    for (const [i, [name, text]] of files.entries()) {
      const s = await putFile(dataDir, Buffer.from(text));
      await db.sql`INSERT INTO attachments (raw_id, source_id, ordinal, file_key, name, mime, size, sha256, status)
        VALUES (${r[0]?.id ?? ''}, 'bear', ${i}, ${name}, ${name}, NULL, 8, ${s}, 'stored')`;
    }
    // A non-Bear row with no type is left alone.
    await store('tg-a', [{ ...ref('doc:9', 'video/mp4', clip('nine')), name: 'doc9.mp4', mime: null }]);
    expect(await dropFilesPlan(db.sql, 'bear', 'video')).toMatchObject({ rows: 0 });
    const text = readFileSync(join(import.meta.dirname, '../migrations/0055_bear_media_mime.sql'), 'utf8');
    await db.sql.unsafe(text);
    await db.sql.unsafe(text); // idempotent
    expect((await rowsOf('bear')).map((x) => x.mime)).toEqual(['video/quicktime', 'audio/mp4', null]);
    expect((await rowsOf('tg-a')).find((x) => x.file_key === 'doc:9')?.mime).toBeNull();
    expect(await dropFiles(db.sql, 'bear', 'video', { dataDir, actor: 'owner:cli' })).toMatchObject({ rows: 1, removed: 1 });
    expect((await rowsOf('bear')).map((x) => x.status)).toEqual(['skipped_kind', 'stored', 'stored']);
  });
});

describe.skipIf(!TEST_DB_URL)('drop-files --chat: one Telegram chat (D-445, live database)', () => {
  let db: FreshDb;
  let dataDir: string;
  let n = 0;
  const BOOKS = '-1001700000009';
  const OTHER = '-1001700000010';

  /** One raw row of `chat` (external id `<chat>:<n>`) with these stored files. */
  async function message(source: string, chat: string, files: { key: string; mime: string; bytes: string }[]) {
    const [raw] = await db.sql<{ id: string }[]>`
      INSERT INTO raw_inbound (source_id, account, external_id, payload)
      VALUES (${source}, 'acct', ${`${chat}:${++n}`}, '{}') RETURNING id`;
    for (const [i, f] of files.entries()) {
      await db.sql`
        INSERT INTO attachments (raw_id, source_id, ordinal, file_key, name, mime, size, sha256, status, original_link)
        VALUES (${raw?.id ?? null}, ${source}, ${i}, ${f.key}, ${`${f.key}.bin`}, ${f.mime}, ${Buffer.byteLength(f.bytes)},
                ${await putFile(dataDir, Buffer.from(f.bytes))}, 'stored', ${`https://t.me/c/1700000009/${n}`})`;
    }
  }
  const io = () => {
    const out: string[] = [];
    return { out, io: { out: (l: string) => out.push(l), err: (l: string) => out.push(l) } };
  };
  const rows = () => db.sql<{ file_key: string; status: string; sha256: string | null; name: string; mime: string; size: string }[]>`
    SELECT file_key, status, sha256, name, mime, size::text AS size FROM attachments ORDER BY file_key, created_at`;
  const scope = async (id: string) => (await db.sql<{ scope: Record<string, unknown> }[]>`SELECT scope FROM sources WHERE id = ${id}`)[0]?.scope;
  const has = (bytes: string) => existsSync(filePath(dataDir, sha256(Buffer.from(bytes)).toString('hex')));

  beforeAll(async () => {
    db = await freshDb();
    dataDir = mkdtempSync(join(tmpdir(), 'sbrain-dropchat-'));
    await db.sql`
      INSERT INTO sources (id, connector, account_ref, domain, directions, scope, status, authorized_by) VALUES
        ('tg-test', 'telegram_user', '5000000001', 'synthetic', ARRAY['in'],
         ${db.sql.json({ exclude: ['-1001'], attachments_skip_kinds: ['video'] })}, 'active', 'seed'),
        ('slack-test', 'slack', 'T0SYNTH01/U0OWNER01', 'synthetic', ARRAY['in'], '{}', 'active', 'seed')`;
    // The book chat: two books (one posted twice), a cover, a book another chat also holds, a book the Slack source
    // also holds. Another chat: its own file and the shared book. A chat whose id only starts like the book chat's.
    await message('tg-test', BOOKS, [{ key: 'doc:b1', mime: 'application/epub+zip', bytes: 'book one' }, { key: 'photo:c1', mime: 'image/jpeg', bytes: 'a cover' }]);
    await message('tg-test', BOOKS, [{ key: 'doc:b1', mime: 'application/epub+zip', bytes: 'book one' }]);
    await message('tg-test', BOOKS, [{ key: 'doc:b2', mime: 'application/epub+zip', bytes: 'book two' }, { key: 'doc:b3', mime: 'application/epub+zip', bytes: 'shared in a chat' }]);
    await message('tg-test', BOOKS, [{ key: 'doc:b4', mime: 'application/pdf', bytes: 'shared with slack' }]);
    await message('tg-test', OTHER, [{ key: 'doc:o1', mime: 'application/pdf', bytes: 'a contract' }, { key: 'doc:o2', mime: 'application/epub+zip', bytes: 'shared in a chat' }]);
    await message('tg-test', `${BOOKS}7`, [{ key: 'doc:p1', mime: 'application/pdf', bytes: 'a longer chat id' }]);
    await message('slack-test', 'C0SYNTH01', [{ key: 'F0BOOK1', mime: 'application/pdf', bytes: 'shared with slack' }]);
  });
  afterAll(async () => {
    await db.drop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('refuses a chat on another connector, a malformed chat, and both or neither of --kind and --chat', async () => {
    expect(await dropFilesPlan(db.sql, 'slack-test', { chat: BOOKS })).toBe('not_telegram');
    expect(await dropFiles(db.sql, 'slack-test', { chat: BOOKS }, { dataDir, actor: 'test' })).toBe('not_telegram');
    expect(await dropFilesPlan(db.sql, 'tg-test', { chat: '%' })).toBe('bad_chat');
    expect(await dropFiles(db.sql, 'tg-test', { chat: 'books' }, { dataDir, actor: 'test' })).toBe('bad_chat');
    const a = io();
    expect(await runSource(['drop-files', 'tg-test', '--chat', BOOKS, '--kind', 'video'], db.sql, a.io, { dataDir })).toBe(64);
    expect(await runSource(['drop-files', 'tg-test'], db.sql, a.io, { dataDir })).toBe(64);
    expect((await rows()).every((r) => r.status === 'stored')).toBe(true);
  });

  it('the dry run counts the chat alone and changes nothing', async () => {
    const before = await rows();
    const a = io();
    expect(await runSource(['drop-files', 'tg-test', '--chat', BOOKS], db.sql, a.io, { dataDir })).toBe(64);
    expect(a.out.join('\n')).toContain('would delete 3 file(s)');
    expect(a.out.join('\n')).toContain('of 6 stored row(s) (5 distinct file(s); 2 kept');
    expect(await dropFilesPlan(db.sql, 'tg-test', { chat: BOOKS })).toMatchObject({ rows: 6, files: 5, kept: 2, skipped: false });
    expect(await rows()).toEqual(before);
    expect(await scope('tg-test')).toEqual({ exclude: ['-1001'], attachments_skip_kinds: ['video'] });
  });

  it('removes the chat files no other row uses, marks the rows dropped, excludes the chat; again changes nothing', async () => {
    const a = io();
    expect(await runSource(['drop-files', 'tg-test', `--chat=${BOOKS}`, '--confirm'], db.sql, a.io, { dataDir })).toBe(0);
    expect(a.out.join('\n')).toContain('6 row(s) marked dropped; 3 file(s) removed');
    expect(a.out.join('\n')).toContain('2 kept because another row still uses them');
    const after = await rows();
    const of = (k: string) => after.filter((r) => r.file_key === k);
    for (const k of ['doc:b1', 'doc:b2', 'doc:b3', 'doc:b4', 'photo:c1']) {
      for (const r of of(k)) expect(r).toMatchObject({ status: 'dropped', sha256: null, name: `${k}.bin` });
    }
    expect(of('doc:b1')).toHaveLength(2);
    expect(of('doc:b1')[0]).toMatchObject({ mime: 'application/epub+zip', size: String(Buffer.byteLength('book one')) });
    for (const k of ['doc:o1', 'doc:o2', 'doc:p1', 'F0BOOK1']) expect(of(k)[0]?.status).toBe('stored');
    expect(has('book one')).toBe(false);
    expect(has('book two')).toBe(false);
    expect(has('a cover')).toBe(false);
    expect(has('shared in a chat')).toBe(true);
    expect(has('shared with slack')).toBe(true);
    expect(has('a contract')).toBe(true);
    expect(has('a longer chat id')).toBe(true);
    expect(await scope('tg-test')).toEqual({ exclude: ['-1001', BOOKS], attachments_skip_kinds: ['video'] });
    const [log] = await db.sql<{ payload: Record<string, unknown> }[]>`
      SELECT payload FROM audit_log WHERE event = 'source.drop_files' ORDER BY seq DESC LIMIT 1`;
    expect(log?.payload).toMatchObject({ source: 'tg-test', chat: BOOKS, added: true, rows: 6, removed: 3, missing: 0, kept: 2 });
    expect(JSON.stringify(log?.payload)).not.toContain('.bin');

    const again = await dropFiles(db.sql, 'tg-test', { chat: BOOKS }, { dataDir, actor: 'test' });
    expect(again).toEqual({ added: false, rows: 0, removed: 0, missing: 0, kept: 0, bytes: 0 });
    expect(await rows()).toEqual(after);
    expect(await scope('tg-test')).toEqual({ exclude: ['-1001', BOOKS], attachments_skip_kinds: ['video'] });
  });

  it('a crash after a removal leaves the rows stored, and the next run finishes them, in batches of one row', async () => {
    await message('tg-test', OTHER, [{ key: 'doc:x1', mime: 'application/zip', bytes: 'archive one' }, { key: 'doc:x2', mime: 'application/zip', bytes: 'archive two' }]);
    let calls = 0;
    await expect(dropFiles(db.sql, 'tg-test', { chat: OTHER }, { dataDir, actor: 'test', batch: 1,
      afterRemove: () => { if (++calls === 2) throw new Error('crash'); } })).rejects.toThrow('crash');
    const mid = (await rows()).filter((r) => ['doc:o1', 'doc:o2', 'doc:x1', 'doc:x2'].includes(r.file_key));
    expect(mid.filter((r) => r.status === 'stored').length).toBeGreaterThan(0);
    const r = await dropFiles(db.sql, 'tg-test', { chat: OTHER }, { dataDir, actor: 'test', batch: 1 });
    expect(r).toMatchObject({ added: false });
    if (typeof r !== 'string') expect(r.removed + r.missing).toBeGreaterThan(0);
    const end = (await rows()).filter((x) => ['doc:o1', 'doc:o2', 'doc:x1', 'doc:x2'].includes(x.file_key));
    expect(end.every((x) => x.status === 'dropped' && x.sha256 === null)).toBe(true);
    // The book both chats held is gone now that neither holds it; the longer chat id was never touched.
    expect(has('shared in a chat')).toBe(false);
    expect(has('a longer chat id')).toBe(true);
    expect(absentFileNote('dropped')).toContain('the owner dropped');
  });
});
