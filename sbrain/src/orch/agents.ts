// The agent loader (ORGANIZATION.md §4.1; plan A5): every definition in `system/agents/` becomes its `agents` row at
// serve boot, so an edit to a definition (agents may make one, D-239) applies after a restart. It also runs in
// `sbrain sim seed`, so a dev or test database has the same rows. Production gets main, qreader, writer, recap (and
// mission, reviewer) without the synthetic world; project Leads come from `sbrain project add`
// (orch/projects.ts) and the world's projects, on the template, never from here.
//
// A row is upserted with its role, runtime, definition and def_sha; its status is the owner's (a paused agent stays
// paused, D-195), except that a `retired` row (an import's placeholder, migration 0011) comes back active, since its
// definition exists. A definition that does not parse is skipped and reported: its row, if any, stays as it was.
//
// The Project Leads' rows (`pl:<project>`, orch/projects.ts) are made from the template, not from a file of their own.
// Their charter is never stored: every session reads the template (core/agents.ts sessionCharter), so a template edit
// reaches every Lead, its open conversations included, at its next turn. What the row stores is which template text it
// was made from (def.template_sha, folded into def_sha, each run's prompt_bundle_sha): brought here to the current
// template, status untouched, so after a restart the runs record the charter they actually ran with.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from '../core/db.js';
import { LEAD_TEMPLATE_FILE, readAgentDefinitions } from '../core/agents.js';
import { assertJsonValue, sha256, type JsonObject } from '../core/hash.js';
import { leadDefSha } from './projects.js';

export interface LoadAgentsResult {
  /** Agent ids upserted, sorted. */
  loaded: string[];
  /** One line per definition file that was skipped. */
  errors: string[];
  /** Project Lead ids whose row was brought to the current template, sorted (none when the template did not parse). */
  leads: string[];
}

/**
 * Upserts every definition's row and brings the Leads' rows to the template; idempotent. `systemDir` is the deploy's
 * system directory (`system/` in the repo).
 */
export async function loadAgents(db: Db, systemDir: string): Promise<LoadAgentsResult> {
  const defs = readAgentDefinitions(systemDir);
  const loaded: string[] = [];
  for (const a of defs.agents) {
    const def: unknown = { ...a.def, file: `system/agents/${a.file}` };
    assertJsonValue(def);
    await db`
      INSERT INTO agents (id, role, runtime, def, def_sha, status)
      VALUES (${a.def.id}, ${a.def.role}, ${a.def.runtime}, ${db.json(def)}, ${a.sha}, 'active')
      ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role, runtime = EXCLUDED.runtime, def = EXCLUDED.def,
        def_sha = EXCLUDED.def_sha, status = CASE WHEN agents.status = 'retired' THEN 'active' ELSE agents.status END,
        updated_at = now()`;
    loaded.push(a.def.id);
  }
  const leads: string[] = [];
  if (defs.template !== null) {
    const file = `system/agents/${LEAD_TEMPLATE_FILE}`;
    // The raw text's hash, as `project add` and the world's seed record it.
    const sha = sha256(readFileSync(join(systemDir, 'agents', LEAD_TEMPLATE_FILE), 'utf8')).toString('hex');
    const stale = await db<{ id: string; def: JsonObject }[]>`
      SELECT id, def FROM agents WHERE role = 'lead' AND def->>'file' = ${file} AND def->>'template_sha' IS DISTINCT FROM ${sha}
      ORDER BY id`;
    for (const r of stale) {
      const def: JsonObject = { ...r.def, template_sha: sha };
      await db`UPDATE agents SET def = ${db.json(def)}, def_sha = ${leadDefSha(def)}, updated_at = now() WHERE id = ${r.id}`;
      leads.push(r.id);
    }
  }
  return { loaded: loaded.sort(), errors: defs.errors, leads };
}
