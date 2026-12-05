// The agent loader (ORGANIZATION.md §4.1; plan A5): every definition in `system/agents/` becomes its `agents` row at
// serve boot, so an edit to a definition (agents may make one, D-239) applies after a restart. It also runs in
// `sbrain sim seed`, so a dev or test database has the same rows. Production gets cos, qreader, writer, recap (and
// checker, lead:pro, lead:perso) without the synthetic world; project Leads come from `sbrain project add`
// (orch/projects.ts) and the world's projects, on the template, never from here.
//
// A row is upserted with its role, runtime, definition and def_sha; its status is the owner's (a paused agent stays
// paused, D-195), except that a `retired` row (an import's placeholder, migration 0011) comes back active, since its
// definition exists. A definition that does not parse is skipped and reported: its row, if any, stays as it was.

import type { Db } from '../core/db.js';
import { readAgentDefinitions, type AgentDef } from '../core/agents.js';
import { assertJsonValue } from '../core/hash.js';

/**
 * agents.runtime as the schema accepts it today: a definition's `agent` runtime is stored as `harness`, the value the
 * agent sessions' rows already use, until migration 0017 (plan commit 15) adds `agent` to the CHECK (D-275).
 */
export function dbRuntime(runtime: AgentDef['runtime']): 'step' | 'harness' {
  return runtime === 'agent' ? 'harness' : 'step';
}

export interface LoadAgentsResult {
  /** Agent ids upserted, sorted. */
  loaded: string[];
  /** One line per definition file that was skipped. */
  errors: string[];
}

/** Upserts every definition's row; idempotent. `systemDir` is the deploy's system directory (`system/` in the repo). */
export async function loadAgents(db: Db, systemDir: string): Promise<LoadAgentsResult> {
  const defs = readAgentDefinitions(systemDir);
  const loaded: string[] = [];
  for (const a of defs.agents) {
    const def: unknown = { ...a.def, file: `system/agents/${a.file}` };
    assertJsonValue(def);
    await db`
      INSERT INTO agents (id, role, runtime, def, def_sha, status)
      VALUES (${a.def.id}, ${a.def.role}, ${dbRuntime(a.def.runtime)}, ${db.json(def)}, ${a.sha}, 'active')
      ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role, runtime = EXCLUDED.runtime, def = EXCLUDED.def,
        def_sha = EXCLUDED.def_sha, status = CASE WHEN agents.status = 'retired' THEN 'active' ELSE agents.status END,
        updated_at = now()`;
    loaded.push(a.def.id);
  }
  return { loaded: loaded.sort(), errors: defs.errors };
}
