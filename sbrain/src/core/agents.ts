// Agent definitions (ORGANIZATION.md §4.1; plan A4, A5, A11): `system/agents/<id>.md`, a frontmatter of YAML flow syntax
// (the mode cards' parser, core/modes.ts) and the agent's charter. Pure code: files in, definitions out. Orch loads
// them into `agents` at serve boot (orch/agents.ts); the harness renders an agent session's charter from them (L0,
// ARCHITECTURE.md §5.3).
//
//   <id>.md               one definition per agent, the file name being the id with ':' as '-' (`lead-perso.md`)
//   pl-template.md        the Project Lead template, id `pl:<project>`: never a row itself; `project add` and the
//                         synthetic world make `pl:<name>` rows from it, and `<project>` becomes the project's name
//   a `session_charter`   a definition may name another file for its agent session's charter, when its own body is a
//                         step's (the CoS: cos.md keys the cos cassettes, cos-session.md is the session's; plan A11).
//                         That file has no frontmatter and is not a definition

import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { canonicalJson, sha256 } from './hash.js';
import { MODES, parseFlowYaml } from './modes.js';

/**
 * A charter as a system prompt: the body without the YAML frontmatter and HTML comments. The step charters' text is
 * part of their cassette key (runner/cassette.ts), so editing one means re-recording its cassettes.
 */
export function charterText(markdown: string): string {
  const body = markdown.replace(/^---\n[\s\S]*?\n---\n/, '');
  return body.replace(/<!--[\s\S]*?-->/g, '').replace(/\n{3,}/g, '\n\n').trim();
}

const AGENT_ID = /^[a-z][a-z0-9_.:-]{0,63}$/; // agents.id's CHECK (0002_core.sql)
export const LEAD_TEMPLATE_ID = 'pl:<project>';
export const LEAD_TEMPLATE_FILE = 'pl-template.md';
const PROJECT_PLACEHOLDER = /<project>/g;

export const AgentDef = z.strictObject({
  id: z.string().refine((id) => id === LEAD_TEMPLATE_ID || AGENT_ID.test(id), 'not an agent id'),
  role: z.enum(['cos', 'lead', 'mission', 'step']),
  /** Ranks memory and routes events (§7.5): null for every scope (the CoS, steps). */
  scope: z.string().regex(/^(?:pro|perso|project:(?:<project>|[a-z0-9][a-z0-9_-]{0,31}))$/).nullable(),
  runtime: z.enum(['agent', 'step']),
  /** `claude` | `codex` for agent sessions (`other-vendor`: the cross-vendor reviewer, D-309); the step engine (`claude-cli`, `gemini`) for steps. */
  runtime_engine: z.string().regex(/^[a-z][a-z0-9:-]{0,31}$/),
  model_route: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
  /** Relative to the instance's directories (`knowledge/pro`); null: none (steps) or set by code (a Lead's worktree). */
  workdir: z.string().regex(/^[a-z0-9][a-z0-9_./-]{0,127}$/).refine((w) => !w.split('/').includes('..'), 'no ..').nullable(),
  default_mode: z.enum(MODES).nullable(),
  wake: z.strictObject({
    owner_msg: z.boolean(),
    consult: z.boolean(),
    routed_events: z.string().nullable(),
    heartbeat: z.boolean(),
    schedule: z.array(z.string()),
  }),
  session_charter: z.string().regex(/^[a-z0-9][a-z0-9-]*\.md$/).optional(),
});
export type AgentDef = z.infer<typeof AgentDef>;

export interface AgentDefinition {
  def: AgentDef;
  /** The definition's file name in `system/agents/`. */
  file: string;
  /** The body's charter text (frontmatter and HTML comments removed; runner/charters.ts). */
  charter: string;
  /** The session charter's text, when `session_charter` names one. */
  sessionCharter: string | null;
  /** SHA-256 over the definition's file and its session charter's file, as read. */
  sha: string;
}

export interface AgentDefinitions {
  /** Every definition but the template, by file name. */
  agents: AgentDefinition[];
  /** The Project Lead template, or null when the file is missing or invalid (see `errors`). */
  template: AgentDefinition | null;
  /** One line per file that could not be read as a definition; its agent is left out. */
  errors: string[];
}

function parseDefinition(file: string, text: string): { def: AgentDef; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!m) throw new Error('no frontmatter');
  const parsed = AgentDef.safeParse(parseFlowYaml(m[1] ?? ''));
  if (!parsed.success) throw new Error(parsed.error.issues.map((i) => `${i.path.join('.') || 'frontmatter'}: ${i.message}`).join('; '));
  const def = parsed.data;
  const expected = def.id === LEAD_TEMPLATE_ID ? LEAD_TEMPLATE_FILE : `${def.id.replaceAll(':', '-')}.md`;
  if (file !== expected) throw new Error(`id ${def.id} belongs in ${expected}`);
  return { def, body: m[2] ?? '' };
}

/**
 * Reads every definition in `<systemDir>/agents`. A file that does not parse is reported in `errors` and left out,
 * so one bad edit (agents may edit definitions, §4.1) never stops the others from loading.
 */
export function readAgentDefinitions(systemDir: string): AgentDefinitions {
  const dir = join(systemDir, 'agents');
  const files = readdirSync(dir).filter((f) => f.endsWith('.md')).sort();
  const errors: string[] = [];
  // A read failure (a directory or broken link named *.md, an unreadable file) is reported like a parse failure.
  const texts = new Map<string, string>();
  for (const f of files) {
    try {
      texts.set(f, readFileSync(join(dir, f), 'utf8'));
    } catch (err) {
      errors.push(`${f}: unreadable (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  const parsed: { file: string; def: AgentDef; body: string }[] = [];
  const sessionFiles = new Set<string>();
  for (const [file, text] of texts) {
    if (!text.startsWith('---\n')) continue; // a session charter, checked below
    try {
      const p = parseDefinition(file, text);
      parsed.push({ file, ...p });
      if (p.def.session_charter) sessionFiles.add(p.def.session_charter);
    } catch (err) {
      errors.push(`${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  for (const file of texts.keys()) {
    if (!texts.get(file)?.startsWith('---\n') && !sessionFiles.has(file)) errors.push(`${file}: no frontmatter, and no definition names it`);
  }
  const ids = new Set<string>();
  const out: AgentDefinitions = { agents: [], template: null, errors };
  for (const p of parsed) {
    const session = p.def.session_charter;
    const sessionText = session === undefined ? null : texts.get(session) ?? null;
    if (session !== undefined && (sessionText === null || sessionText.startsWith('---\n'))) {
      errors.push(`${p.file}: session_charter ${session} is ${sessionText === null ? 'missing' : 'a definition'}`);
      continue;
    }
    if (ids.has(p.def.id)) {
      errors.push(`${p.file}: duplicate id ${p.def.id}`);
      continue;
    }
    ids.add(p.def.id);
    const files: Record<string, string> = { [p.file]: texts.get(p.file) ?? '' };
    if (session !== undefined && sessionText !== null) files[session] = sessionText;
    const d: AgentDefinition = { def: p.def, file: p.file, charter: charterText(p.body),
      sessionCharter: sessionText === null ? null : charterText(sessionText), sha: sha256(canonicalJson(files)).toString('hex') };
    if (p.def.id === LEAD_TEMPLATE_ID) out.template = d;
    else out.agents.push(d);
  }
  if (out.template === null && !errors.some((e) => e.startsWith(`${LEAD_TEMPLATE_FILE}:`))) errors.push(`${LEAD_TEMPLATE_FILE}: missing`);
  return out;
}

/** A Project Lead's agent id is `pl:<project>` (plan A4; the spec's `lead:<project>` was corrected). */
export function projectOfLead(agentId: string): string | null {
  return /^pl:([a-z0-9][a-z0-9_-]{0,31})$/.exec(agentId)?.[1] ?? null;
}

/**
 * The charter an agent session of `agentId` runs with (L0, §5.3): the session charter when the definition names one,
 * else its own body; a Project Lead's is the template's with its project's name. Throws for an unknown agent, a step
 * agent and an empty or TODO charter: an agent session never starts without its charter.
 */
export function sessionCharter(agentId: string, systemDir: string): string {
  const defs = readAgentDefinitions(systemDir);
  const project = projectOfLead(agentId);
  const d = project === null ? defs.agents.find((a) => a.def.id === agentId) : defs.template;
  if (!d) {
    const why = defs.errors.find((e) => e.startsWith(project === null ? `${agentId.replaceAll(':', '-')}.md:` : `${LEAD_TEMPLATE_FILE}:`));
    throw new Error(`no definition for agent ${agentId}${why ? ` (${why})` : ''}`);
  }
  if (d.def.runtime !== 'agent') throw new Error(`agent ${agentId} is a step: it has no session`);
  const text = d.sessionCharter ?? d.charter;
  if (text.length === 0 || /^TODO\b/m.test(text)) throw new Error(`agent ${agentId} has no charter text`);
  return project === null ? text : text.replace(PROJECT_PLACEHOLDER, project);
}

/**
 * The working directory of an agent session that has no repository (the CoS, Lead Pro, Lead Perso; ARCHITECTURE §5.2,
 * plan A6): its definition's `workdir`, where `knowledge[/…]` is under the instance's knowledge repository and any
 * other path under `<dataDir>/agents`; without one, `<dataDir>/agents/<id>` (the agent's home). A Project Lead's is its
 * worktree (harness/repo.ts), never this.
 */
export function agentWorkdir(agentId: string, workdir: string | null | undefined, dirs: { knowledgeDir: string; dataDir: string }): string {
  if (workdir && !workdir.split('/').includes('..')) {
    const [head, ...rest] = workdir.split('/').filter((p) => p !== '' && p !== '.');
    if (head === 'knowledge') return resolve(dirs.knowledgeDir, ...rest);
    if (head !== undefined) return resolve(dirs.dataDir, 'agents', head, ...rest);
  }
  return resolve(dirs.dataDir, 'agents', agentId.replaceAll(':', '-'));
}
