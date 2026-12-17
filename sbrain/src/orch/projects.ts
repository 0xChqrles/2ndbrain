// Real projects (issue #32 "Lead on a real repo"; D-79, D-106): `sbrain project add` registers a project entity with
// its repo and its Lead agent row, the same shapes the synthetic world seeds (src/orch/world.ts, D-144), so routing,
// missions and `sbrain attach` treat both alike. Orch owns `entities` and `entity_aliases` (test/writers.test.ts);
// the git side (the bare mirror) is src/harness/repo.ts.

import { z } from 'zod';
import type { Db, Sql } from '../core/db.js';
import { canonicalJson, sha256, type JsonObject } from '../core/hash.js';

export const ProjectName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/); // `2ndbrain` starts with a digit
export const RepoName = z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9_-][A-Za-z0-9._-]*$/);
export const ProjectDomain = z.enum(['personal', 'work', 'synthetic']);

/** A Project Lead's id (plan A4: `pl:<project>`; the spec's `lead:<project>` was corrected). */
export const leadAgentId = (project: string): string => `pl:${project}`;

export interface AddProjectInput {
  name: string;
  /** `owner/name` on GitHub; the mirror lives at `<mirrors>/<owner>/<name>`. */
  repo: string;
  domain: z.infer<typeof ProjectDomain>;
  /** Where the mirror was cloned from (recorded for `project sync`; the mirror's own origin is authoritative). */
  url: string;
  /** The mirror's default branch, when known. */
  defaultBranch: string | null;
  /** The generic Lead definition (system/agents/pl-template.md) and the SHA-256 of its text. */
  template: { file: string; sha: string };
}

export interface AddProjectResult {
  projectId: string;
  agentId: string;
  /** False when the project entity already existed (its attrs were updated). */
  created: boolean;
  defSha: string;
}

/** The Lead's definition row: the template plus the project it serves; `def_sha` covers the template's text too. */
export function leadDefinition(i: Pick<AddProjectInput, 'name' | 'domain' | 'template'>): JsonObject {
  return { file: i.template.file, template_sha: i.template.sha, project: i.name, domain: i.domain };
}

/** A Lead row's def_sha: over its whole definition, the template's hash included (orch/agents.ts refreshes it at boot). */
export const leadDefSha = (def: JsonObject): string => sha256(canonicalJson(def)).toString('hex');

/**
 * Upserts a Project Lead's row (role `lead`, runtime `agent`, D-275, D-277), active.
 * Shared by `project add` and the synthetic world's seed (orch/world.ts).
 */
export async function upsertLeadAgent(tx: Db, agentId: string, def: JsonObject): Promise<string> {
  const defSha = leadDefSha(def);
  await tx`
    INSERT INTO agents (id, role, runtime, def, def_sha, status)
    VALUES (${agentId}, 'lead', 'agent', ${tx.json(def)}, ${defSha}, 'active')
    ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role, runtime = EXCLUDED.runtime, def = EXCLUDED.def,
      def_sha = EXCLUDED.def_sha, status = 'active', updated_at = now()`;
  return defSha;
}

/**
 * Creates or updates the project entity (alias `project:<name>`) and the Lead agent `pl:<name>`. Idempotent: a re-run
 * finds the entity by its alias and merges the new attrs over the old ones (description and stakeholders the owner
 * added stay), and the agent row is upserted with the recomputed `def_sha`.
 */
export async function addProject(sql: Sql, input: AddProjectInput): Promise<AddProjectResult> {
  const name = ProjectName.parse(input.name);
  const repo = RepoName.parse(input.repo);
  const domain = ProjectDomain.parse(input.domain);
  const agentId = leadAgentId(name);
  const def = leadDefinition({ name, domain, template: input.template });
  const defSha = leadDefSha(def);
  return sql.begin(async (tx) => {
    await upsertLeadAgent(tx, agentId, def);
    const attrs: JsonObject = { handle: name, lead: agentId, repo, default_branch: input.defaultBranch, domain, url: input.url };
    const [hit] = await tx<{ entity_id: string }[]>`
      SELECT entity_id FROM entity_aliases WHERE alias_kind = 'project' AND value = ${name}`;
    if (hit) {
      await tx`UPDATE entities SET name = ${name}, status = 'active', attrs = attrs || ${tx.json(attrs)} WHERE id = ${hit.entity_id}`;
      return { projectId: hit.entity_id, agentId, created: false, defSha };
    }
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO entities (kind, name, status, attrs)
      VALUES ('project', ${name}, 'active', ${tx.json({ description: '', stakeholders: [], ...attrs })}) RETURNING id`;
    if (!row) throw new Error('project insert failed');
    await tx`INSERT INTO entity_aliases (entity_id, alias_kind, value) VALUES (${row.id}, 'project', ${name})`;
    return { projectId: row.id, agentId, created: true, defSha };
  });
}

export interface ProjectRow {
  id: string;
  name: string;
  repo: string | null;
  lead: string | null;
  /** `attrs.domain`; the synthetic world's projects carry none and are `synthetic`. */
  domain: string;
}

/** Projects by name (the `project:<name>` alias), or every project with a repo when `name` is omitted. */
export async function listProjects(sql: Sql, name?: string): Promise<ProjectRow[]> {
  const rows = await sql<{ id: string; name: string; repo: string | null; lead: string | null; domain: string | null }[]>`
    SELECT e.id, a.value AS name, e.attrs->>'repo' AS repo, e.attrs->>'lead' AS lead, e.attrs->>'domain' AS domain
    FROM entity_aliases a JOIN entities e ON e.id = a.entity_id
    WHERE a.alias_kind = 'project' AND e.kind = 'project' AND e.status = 'active'
      AND (${name ?? null}::text IS NULL OR a.value = ${name ?? null})
    ORDER BY a.value`;
  return rows.map((r) => ({ id: r.id, name: r.name, repo: r.repo, lead: r.lead, domain: r.domain ?? 'synthetic' }));
}
