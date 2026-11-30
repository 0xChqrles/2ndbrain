// Forward-only migration runner (ARCHITECTURE.md §2.2, §13.4 deploy step 3). Files are `NNNN_name.sql` in
// sbrain/migrations, applied in order, each in its own transaction under an advisory lock, and recorded with a
// SHA-256 of their text. An applied file that later changes is an error: migrations are never edited.

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Sql } from './db.js';
import { sha256 } from './hash.js';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url)); // same from src/ and dist/
const LOCK_KEY = 0x7362726d; // 'sbrm'
const FILE_RE = /^(\d{4})_[a-z0-9_]+\.sql$/;

export async function migrate(sql: Sql, dir = MIGRATIONS_DIR): Promise<string[]> {
  const files = (await readdir(dir)).filter((f) => FILE_RE.test(f)).sort();
  const applied: string[] = [];
  for (const [i, file] of files.entries()) {
    const version = Number(FILE_RE.exec(file)?.[1]);
    if (version !== i + 1) throw new Error(`migration numbering gap or duplicate at ${file}`);
    const text = await readFile(join(dir, file), 'utf8');
    const digest = sha256(text).toString('hex');
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(${LOCK_KEY})`;
      const [table] = await tx`SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present`;
      const [row] = table?.['present']
        ? await tx`SELECT sha256 FROM schema_migrations WHERE version = ${version}`
        : [];
      if (row) {
        if (row['sha256'] !== digest) throw new Error(`applied migration ${file} was modified`);
        return;
      }
      await tx.unsafe(text); // simple protocol: several statements, no parameters
      await tx`INSERT INTO schema_migrations (version, name, sha256) VALUES (${version}, ${file}, ${digest})`;
      applied.push(file);
    });
  }
  return applied;
}
