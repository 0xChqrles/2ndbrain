// The synthetic world (ROADMAP.md §15.1 setup; issue #12): projects, people, conversations with their routing,
// agents and owner settings, read from fixtures/synthetic/world/ and seeded idempotently (`sbrain sim seed`).
//
// Routing data lives on entities, so the route stage needs no table of its own: a conversation is a `channel`
// entity (alias `conversation:<key>`) whose attrs name its project and members; a person is reached through its
// sender aliases (`sim_user:alex`, `slack_user:U…`); a project's attrs carry its Lead and its stakeholders.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Db, Sql } from '../core/db.js';
import { LEAD_TEMPLATE_FILE } from '../core/agents.js';
import { sha256, type JsonObject, type JsonValue } from '../core/hash.js';
import { DEFAULT_SYSTEM_DIR } from '../runner/charters.js';
import { loadAgents } from './agents.js';
import { leadAgentId, leadDefinition, upsertLeadAgent } from './projects.js';
import { seedOwnerSettings } from '../gate/settings.js';

const Handle = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
const AgentId = z.string().regex(/^[a-z][a-z0-9_.:-]{0,63}$/);

export const World = z.strictObject({
  v: z.literal(1),
  domain: z.enum(['synthetic', 'personal', 'work']),
  owner: z.strictObject({ handle: Handle, name: z.string().min(1).max(100) }),
  projects: z.array(z.strictObject({
    id: Handle,
    name: z.string().min(1).max(100),
    description: z.string().max(300),
    /** The project's Lead, `pl:<id>` (plan A4), made from the template (system/agents/pl-template.md); null: none. */
    lead: AgentId.nullable(),
    repo: z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/).nullable(),
    default_branch: z.string().max(100).nullable(),
    /** People whose technical asks matter to the project (SEC-08). */
    stakeholders: z.array(Handle),
  })),
  people: z.array(z.strictObject({
    handle: Handle,
    name: z.string().min(1).max(100),
    role: z.string().max(100),
    external: z.boolean(),
    /** Their active projects: a single one routes their messages when no conversation rule does. */
    projects: z.array(Handle),
  })),
});
export type World = z.infer<typeof World>;

export const Routing = z.strictObject({
  v: z.literal(1),
  conversations: z.array(z.strictObject({
    key: z.string().min(1).max(200),
    name: z.string().min(1).max(100),
    type: z.enum(['channel', 'group', 'im']),
    project: Handle.nullable(),
    members: z.array(Handle),
  })),
  /** Sender identities → people (alias kinds: sim_user, slack_user, telegram_user, email, …). */
  senders: z.array(z.strictObject({ alias_kind: z.string().regex(/^[a-z_]{1,40}$/), value: z.string().min(1).max(200), person: Handle })),
});
export type Routing = z.infer<typeof Routing>;

export const OwnerSettingsFile = z.strictObject({
  time_zone: z.string().min(1),
  decision_windows: z.array(z.string().regex(/^\d{2}:\d{2}$/)).min(1).max(8),
  interrupt_senders: z.array(Handle),
  mode: z.enum(['normal', 'deep', 'meeting', 'off']),
  /** The static `off` schedule (§11.3; D-186). */
  quiet_hours: z.strictObject({ start: z.string().regex(/^\d{2}:\d{2}$/).optional(), end: z.string().regex(/^\d{2}:\d{2}$/).optional(),
    weekends: z.boolean().optional() }).optional(),
  /**
   * The send mode (D-353): the synthetic world sends at once (`auto`: its replies only reach sim_outbox, and the replay
   * scenarios and evals expect them sent); absent, the instance's default, review.
   */
  send_mode: z.enum(['review', 'auto']).optional(),
});
export type OwnerSettingsFile = z.infer<typeof OwnerSettingsFile>;

export interface LoadedWorld {
  world: World;
  routing: Routing;
  ownerSettings: OwnerSettingsFile;
}

export async function loadWorld(dir: string): Promise<LoadedWorld> {
  const read = async (name: string): Promise<unknown> => JSON.parse(await readFile(join(dir, name), 'utf8'));
  const loaded = {
    world: World.parse(await read('world.json')),
    routing: Routing.parse(await read('routing.json')),
    ownerSettings: OwnerSettingsFile.parse(await read('owner-settings.json')),
  };
  checkReferences(loaded);
  return loaded;
}

function checkReferences({ world, routing }: LoadedWorld): void {
  const people = new Set([world.owner.handle, ...world.people.map((p) => p.handle)]);
  const projects = new Set(world.projects.map((p) => p.id));
  const bad: string[] = [];
  for (const p of world.projects) {
    if (p.lead !== null && p.lead !== leadAgentId(p.id)) bad.push(`project ${p.id}: its lead is ${leadAgentId(p.id)}, not ${p.lead}`);
    for (const s of p.stakeholders) if (!people.has(s)) bad.push(`project ${p.id}: unknown stakeholder ${s}`);
  }
  for (const p of world.people) for (const pr of p.projects) if (!projects.has(pr)) bad.push(`person ${p.handle}: unknown project ${pr}`);
  for (const c of routing.conversations) {
    if (c.project !== null && !projects.has(c.project)) bad.push(`conversation ${c.key}: unknown project ${c.project}`);
    for (const m of c.members) if (!people.has(m)) bad.push(`conversation ${c.key}: unknown member ${m}`);
  }
  for (const s of routing.senders) if (!people.has(s.person)) bad.push(`sender ${s.alias_kind}:${s.value}: unknown person ${s.person}`);
  if (bad.length > 0) throw new Error(`world references: ${bad.join('; ')}`);
}

/** Finds the entity behind an alias, or creates it with the alias. Updates name and attrs when it exists. */
async function upsertEntity(tx: Db, alias: { kind: string; value: string }, e: { kind: string; name: string; attrs: JsonObject })
  : Promise<string> {
  const [hit] = await tx<{ entity_id: string }[]>`
    SELECT entity_id FROM entity_aliases WHERE alias_kind = ${alias.kind} AND value = ${alias.value}`;
  if (hit) {
    await tx`UPDATE entities SET name = ${e.name}, attrs = ${tx.json(e.attrs)}, status = 'active' WHERE id = ${hit.entity_id}`;
    return hit.entity_id;
  }
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO entities (kind, name, status, attrs) VALUES (${e.kind}, ${e.name}, 'active', ${tx.json(e.attrs)}) RETURNING id`;
  if (!row) throw new Error('entity insert failed');
  await tx`INSERT INTO entity_aliases (entity_id, alias_kind, value) VALUES (${row.id}, ${alias.kind}, ${alias.value})`;
  return row.id;
}

async function addAlias(tx: Db, entityId: string, kind: string, value: string): Promise<void> {
  await tx`
    INSERT INTO entity_aliases (entity_id, alias_kind, value) VALUES (${entityId}, ${kind}, ${value})
    ON CONFLICT (alias_kind, value) DO UPDATE SET entity_id = EXCLUDED.entity_id`;
}

export interface SeedResult {
  people: number;
  projects: number;
  conversations: number;
  agents: number;
  ownerSettings: string[];
}

/**
 * Seeds the world. Idempotent: entities are found by alias and updated; settings already set are kept. The agents are
 * the system's definitions (orch/agents.ts, as `sbrain serve` loads them at boot) plus each project's Lead from the
 * template, as `sbrain project add` makes it.
 */
export async function seedWorld(sql: Sql, w: LoadedWorld, o: { systemDir?: string } = {}): Promise<SeedResult> {
  const { world, routing } = w;
  const systemDir = o.systemDir ?? DEFAULT_SYSTEM_DIR;
  const templateSha = sha256(await readFile(join(systemDir, 'agents', LEAD_TEMPLATE_FILE), 'utf8')).toString('hex');
  const counts = await sql.begin(async (tx) => {
    const system = await loadAgents(tx, systemDir);
    if (system.errors.length > 0) throw new Error(`agent definitions: ${system.errors.join('; ')}`);
    let leads = 0;
    for (const p of world.projects) {
      if (p.lead === null) continue;
      await upsertLeadAgent(tx, p.lead, leadDefinition({ name: p.id, domain: world.domain,
        template: { file: `system/agents/${LEAD_TEMPLATE_FILE}`, sha: templateSha } }));
      leads++;
    }
    const person = new Map<string, string>();
    person.set(world.owner.handle, await upsertEntity(tx, { kind: 'person', value: world.owner.handle },
      { kind: 'person', name: world.owner.name, attrs: { handle: world.owner.handle, owner: true } }));
    for (const p of world.people) {
      person.set(p.handle, await upsertEntity(tx, { kind: 'person', value: p.handle },
        { kind: 'person', name: p.name, attrs: { handle: p.handle, role: p.role, external: p.external, projects: p.projects } }));
    }
    const project = new Map<string, string>();
    for (const p of world.projects) {
      const stakeholders = p.stakeholders.map((h) => person.get(h) ?? '');
      project.set(p.id, await upsertEntity(tx, { kind: 'project', value: p.id }, { kind: 'project', name: p.name,
        attrs: { handle: p.id, description: p.description, lead: p.lead, repo: p.repo, default_branch: p.default_branch,
          stakeholders } }));
    }
    for (const c of routing.conversations) {
      await upsertEntity(tx, { kind: 'conversation', value: c.key }, { kind: 'channel', name: c.name,
        attrs: { key: c.key, type: c.type, project_id: c.project === null ? null : project.get(c.project) ?? null,
          members: c.members.map((m) => person.get(m) ?? '') } });
    }
    for (const s of routing.senders) {
      const id = person.get(s.person);
      if (id) await addAlias(tx, id, s.alias_kind, s.value);
    }
    return { people: person.size, projects: project.size, conversations: routing.conversations.length, agents: system.loaded.length + leads };
  });
  const s = w.ownerSettings;
  const ownerSettings = await seedOwnerSettings(sql, { time_zone: s.time_zone, decision_windows: s.decision_windows,
    interrupt_senders: s.interrupt_senders, mode: s.mode, ...(s.quiet_hours ? { quiet_hours: s.quiet_hours as JsonValue } : {}),
    ...(s.send_mode ? { send_mode: s.send_mode } : {}) });
  return { ...counts, ownerSettings };
}
