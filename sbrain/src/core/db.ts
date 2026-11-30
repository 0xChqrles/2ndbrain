// DB pool (stub). One pool per process, connected as that unit's own role (§3.2, SECURITY.md §9.2 grants).
// The runner must never import this module: the dependency-boundary test (test/boundaries.test.ts) fails
// if src/runner reaches `postgres`, directly or through src/core.

import postgres from 'postgres';

export type DbRole = 'sbrain_serve' | 'sbrain_gate' | 'sbrain_llm' | 'sbrain_orch' | 'sbrain_cockpit' | 'sbrain_conn' | 'sbrain_deploy';
export type Sql = postgres.Sql;
/** Anything that runs queries: the pool or a transaction. Functions that only query take this. */
export type Db = postgres.ISql;
/** A transaction (it can open savepoints). */
export type TxSql = postgres.TransactionSql;
/** One connection taken out of the pool (session-level state such as an advisory lock). */
export type ReservedSql = postgres.ReservedSql;

export interface PoolOptions {
  url: string;
  role: DbRole;
  max?: number;
}

export function createPool({ url, role, max = 5 }: PoolOptions): Sql {
  return postgres(url, {
    max,
    onnotice: () => {}, // NOTICE text can carry content; never log it (§13.1)
    connection: { application_name: `sbrain/${role}` },
  });
}
