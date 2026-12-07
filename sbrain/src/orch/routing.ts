// Scopes and conversation routing rules (ARCHITECTURE.md §7.5; MEMORY.md §8.7; D-261, D-326). A scope is `main` or
// `project:<slug>` (the project's `project` alias), set at insert on events, cases, claims, commitments and threads:
// unguarded ranking and routing metadata that no read path filters by (D-240). Every source domain defaults to `main`
// (or the source's own `default_scope`); a project match overrides it. The SQL side (scope_valid, domain_scope,
// project_scope) is in migrations/0016_scope.sql and 0030_scope_main.sql; these mirror it.
//
// `sbrain route set <conversation> main|project:<name>|mute` routes a real conversation. Rules that name real
// conversations are instance data, never in the public repo (no routing.yaml): they live on the conversation entity
// (alias kind `conversation`, attrs `scope` / `project_id`), the same shape the synthetic world seeds (world.ts), so
// routeStage reads both alike; `mute` is the owner setting `muted_conversations`. Orch owns `entities` and
// `entity_aliases` (test/writers.test.ts).

import type { Db, Sql } from '../core/db.js';
import type { JsonObject } from '../core/hash.js';

const SCOPE_RE = /^(main|project:[a-z0-9][a-z0-9_-]{0,31})$/;
export type Scope = string;

export function isScope(s: unknown): s is Scope {
  return typeof s === 'string' && SCOPE_RE.test(s);
}

/** `project:<slug>` for a project entity, from its `project` alias; null when it has none. */
export async function projectScope(sql: Db, projectId: string | null): Promise<Scope | null> {
  if (projectId === null) return null;
  const [r] = await sql<{ scope: string | null }[]>`SELECT project_scope(${projectId}::uuid) AS scope`;
  return isScope(r?.scope) ? r.scope : null;
}

export interface RouteTarget {
  scope: Scope;
  /** The project entity, for a project target. */
  projectId: string | null;
}

/**
 * `main`, `project:<name>` or a bare project name (its `project` alias). Null when it is none of these or names no
 * project.
 */
export async function resolveRouteTarget(sql: Sql, target: string): Promise<RouteTarget | null> {
  if (target === 'main') return { scope: target, projectId: null };
  const name = target.startsWith('project:') ? target.slice('project:'.length) : target;
  const scope = `project:${name}`;
  if (!isScope(scope)) return null;
  const [p] = await sql<{ id: string }[]>`
    SELECT e.id FROM entity_aliases a JOIN entities e ON e.id = a.entity_id
    WHERE a.alias_kind = 'project' AND a.value = ${name} AND e.kind = 'project' AND e.merged_into IS NULL`;
  return p ? { scope, projectId: p.id } : null;
}

/**
 * Sets (or with null clears) the routing rule of one conversation, by its connector key (`slack:T…:C…`,
 * `telegram:-100…`). Creates the conversation entity when it has none. Returns the entity id.
 */
export async function setConversationRoute(sql: Sql, key: string, target: RouteTarget | null): Promise<string> {
  return sql.begin(async (tx) => {
    const [hit] = await tx<{ entity_id: string }[]>`
      SELECT entity_id FROM entity_aliases WHERE alias_kind = 'conversation' AND value = ${key} FOR UPDATE`;
    const rule: JsonObject = target === null ? {} : { scope: target.scope, project_id: target.projectId };
    if (hit) {
      await tx`
        UPDATE entities SET attrs = (attrs - 'scope' - 'project_id') || ${tx.json(rule)} WHERE id = ${hit.entity_id}`;
      return hit.entity_id;
    }
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO entities (kind, name, status, attrs) VALUES ('channel', ${key}, 'active', ${tx.json({ key, ...rule })})
      RETURNING id`;
    if (!row) throw new Error('conversation insert failed');
    await tx`INSERT INTO entity_aliases (entity_id, alias_kind, value) VALUES (${row.id}, 'conversation', ${key})`;
    return row.id;
  });
}

export interface ConversationRoute {
  key: string;
  scope: string | null;
  project: string | null;
}

/** Every conversation with a rule. */
export async function listConversationRoutes(sql: Sql): Promise<ConversationRoute[]> {
  return sql<ConversationRoute[]>`
    SELECT a.value AS key, e.attrs->>'scope' AS scope, p.name AS project
    FROM entity_aliases a JOIN entities e ON e.id = a.entity_id
    LEFT JOIN entities p ON p.id::text = e.attrs->>'project_id'
    WHERE a.alias_kind = 'conversation' AND (e.attrs ? 'scope' OR e.attrs->>'project_id' IS NOT NULL)
    ORDER BY a.value`;
}
