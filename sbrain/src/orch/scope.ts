// Scope (ARCHITECTURE.md §7.5; MEMORY.md §8.7; plan T4, T5; D-261): `pro`, `perso` or `project:<slug>`, set at insert
// on events, cases, claims, commitments and threads. Unguarded ranking and routing metadata: no read path filters by
// it (D-240). A source's default scope comes from its own `default_scope`, else its domain (work → pro, personal →
// perso, synthetic → pro); a project match overrides it; a conversation rule (`sbrain route set`) can set either.
// The SQL side (scope_valid, domain_scope, project_scope) is in migrations/0016_scope.sql; these mirror it.

import { z } from 'zod';
import type { Db } from '../core/db.js';

export const SCOPE_RE = /^(pro|perso|project:[a-z0-9][a-z0-9_-]{0,31})$/;
export const Scope = z.string().regex(SCOPE_RE);
export type Scope = z.infer<typeof Scope>;

export function isScope(s: unknown): s is Scope {
  return typeof s === 'string' && SCOPE_RE.test(s);
}

/** The scope a domain defaults to (synthetic is a work world [ASSUMPTION]). */
export function domainScope(domain: string): Scope {
  return domain === 'personal' ? 'perso' : 'pro';
}

/** `project:<slug>` for a project entity, from its `project` alias; null when it has none. */
export async function projectScope(sql: Db, projectId: string | null): Promise<Scope | null> {
  if (projectId === null) return null;
  const [r] = await sql<{ scope: string | null }[]>`SELECT project_scope(${projectId}::uuid) AS scope`;
  return isScope(r?.scope) ? r.scope : null;
}
