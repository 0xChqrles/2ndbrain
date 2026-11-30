// Throwaway databases for integration tests. SBRAIN_TEST_DATABASE_URL points at a PostgreSQL 18 server with pgvector;
// each call creates its own database on it, so test files can run in parallel and never share state.

import { randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { createPool, type Sql } from '../../src/core/db.js';
import { migrate } from '../../src/core/migrate.js';

export const TEST_DB_URL = process.env['SBRAIN_TEST_DATABASE_URL'];

export interface FreshDb {
  sql: Sql;
  url: string;
  drop(): Promise<void>;
}

export async function freshDb(opts: { migrate?: boolean } = {}): Promise<FreshDb> {
  if (!TEST_DB_URL) throw new Error('SBRAIN_TEST_DATABASE_URL is not set');
  const name = `sbrain_t_${randomBytes(6).toString('hex')}`;
  const admin = postgres(TEST_DB_URL, { max: 1, onnotice: () => {} });
  await admin.unsafe(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(TEST_DB_URL);
  url.pathname = `/${name}`;
  const sql = createPool({ url: url.toString(), role: 'sbrain_gate', max: 8 });
  if (opts.migrate !== false) await migrate(sql);
  return {
    sql,
    url: url.toString(),
    async drop() {
      await sql.end();
      const a = postgres(TEST_DB_URL, { max: 1, onnotice: () => {} });
      await a.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await a.end();
    },
  };
}
