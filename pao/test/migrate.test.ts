// Integration test for the migration runner. Runs only when PAO_TEST_DATABASE_URL points at a throwaway
// PostgreSQL 18 database with pgvector available (see README "Development"); skipped otherwise.

import { cpSync, mkdtempSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/core/db.js';
import { MIGRATIONS_DIR, migrate } from '../src/core/migrate.js';

const url = process.env['PAO_TEST_DATABASE_URL'];

describe.skipIf(!url)('migrate (live database)', () => {
  const sql = createPool({ url: url ?? '', role: 'pao_deploy', max: 2 });
  const tmp = mkdtempSync(join(tmpdir(), 'pao-migrations-'));
  afterAll(async () => {
    rmSync(tmp, { recursive: true, force: true });
    await sql.end();
  });

  it('applies 0001 once, then nothing, even when run concurrently', async () => {
    const [a, b] = await Promise.all([migrate(sql), migrate(sql)]);
    expect([...(a ?? []), ...(b ?? [])]).toEqual(['0001_extensions.sql']);
    expect(await migrate(sql)).toEqual([]);
    const exts = await sql`SELECT extname FROM pg_extension ORDER BY extname`;
    expect(exts.map((r) => r['extname'])).toEqual(expect.arrayContaining(['btree_gist', 'pg_trgm', 'unaccent', 'vector']));
    const [v] = await sql`SELECT uuidv7() AS id`; // PG18 builtin (§2.2)
    expect(String(v?.['id'])).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('refuses an applied migration whose text changed', async () => {
    cpSync(MIGRATIONS_DIR, tmp, { recursive: true });
    appendFileSync(join(tmp, '0001_extensions.sql'), '\n-- edited\n');
    await expect(migrate(sql, tmp)).rejects.toThrow(/was modified/);
  });
});
