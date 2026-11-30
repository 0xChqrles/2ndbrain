// Integration test for the migration runner. Runs only when SBRAIN_TEST_DATABASE_URL points at a throwaway
// PostgreSQL 18 server with pgvector available (see README "Development"); skipped otherwise.

import { appendFileSync, cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, migrate } from '../src/core/migrate.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

describe.skipIf(!TEST_DB_URL)('migrate (live database)', () => {
  let db: FreshDb;
  const tmp = mkdtempSync(join(tmpdir(), 'sbrain-migrations-'));
  const all = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  beforeAll(async () => {
    db = await freshDb({ migrate: false });
  });
  afterAll(async () => {
    rmSync(tmp, { recursive: true, force: true });
    await db.drop();
  });

  it('applies every migration once, then nothing, even when run concurrently', async () => {
    const [a, b] = await Promise.all([migrate(db.sql), migrate(db.sql)]);
    expect([...(a ?? []), ...(b ?? [])].sort()).toEqual(all);
    expect(await migrate(db.sql)).toEqual([]);
    const exts = await db.sql`SELECT extname FROM pg_extension ORDER BY extname`;
    expect(exts.map((r) => r['extname'])).toEqual(expect.arrayContaining(['btree_gist', 'pg_trgm', 'unaccent', 'vector']));
    const [v] = await db.sql`SELECT uuidv7() AS id`; // PG18 builtin (§2.2)
    expect(String(v?.['id'])).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('refuses an applied migration whose text changed', async () => {
    cpSync(MIGRATIONS_DIR, tmp, { recursive: true });
    appendFileSync(join(tmp, '0001_extensions.sql'), '\n-- edited\n');
    await expect(migrate(db.sql, tmp)).rejects.toThrow(/was modified/);
  });
});
