// The owner's knowledge repository (MEMORY.md §8.1; ARCHITECTURE §5.2; D-279, D-337): `<instance>/knowledge`, a git
// repository and the agents' only memory folder (Claude Code's auto-memory is off, D-337). The main agent works at
// its root; a Project Lead's memory is `projects/<slug>/`. `sbrain serve` makes sure the layout exists at boot
// (deploy/provision.sh creates the directory for the sbrain user); a file or a commit that is already there is never
// touched.
//
//   SOUL.md      the main agent's voice and persona (owner-edited; the curator never edits it)
//   USER.md      the owner card
//   MEMORY.md    the index: "## Now" (active fronts), durable facts, pointers; "## Dormant" at the end
//   STYLE.md     the owner's writing voice, for the Writer
//   notes/ people/ topics/ procedures/ research/ projects/<slug>/PROJECT.md
//   inbox/       the owner's drop folder (README.md stays): the curator files each item, then deletes it (D-357)
//   .sbrain/watermarks.json   the curator's watermarks (written by code, committed with the merge it describes)

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const FILES: readonly [string, string][] = [
  ['SOUL.md', '# Soul\n\nThe main agent\'s voice and persona, the same on every surface. The owner edits this file; the '
    + 'knowledge curator never does.\n'],
  ['USER.md', '# The owner\n\nThe owner card: who the owner is, how they work, what they want from their agents. The '
    + 'curator merges what the agents learn about the owner here.\n'],
  ['MEMORY.md', '# Memory\n\nThe index of this repository: the active fronts, durable facts with dates, and pointers to '
    + '`people/`, `topics/`, `projects/` and `notes/`. Kept current by the knowledge curator with small edits.\n\n'
    + '## Now\n\n## Dormant\n'],
  ['STYLE.md', '# Style\n\nThe owner\'s writing voice, per person and per channel, for the Writer. Curated from the '
    + 'owner\'s own sent messages.\n'],
  ['.sbrain/watermarks.json', '{}\n'],
  ['inbox/README.md', '# Inbox\n\nDrop anything here for your agents: a note, a document, context on a person or a project, a '
    + 'decision, a preference. Any format, any name, no structure needed.\n\nEach night the knowledge curator reads every '
    + 'file in this folder, files what it says into the right places (`USER.md`, `MEMORY.md`, `STYLE.md`, `people/`, '
    + '`topics/`, `projects/<slug>/`, …) and deletes it from here. This README stays.\n\nWhat you write here, and any edit '
    + 'you push to this repository, is your word: the agents take it as confirmed and never revert or "correct" it. They '
    + 'may reshape it into the memory format, never change its substance. On a conflict with an agent\'s edit, your '
    + 'version wins; theirs stays in the history.\n'],
];

/** The inbox's README (D-357): the curator never deletes it. */
export const INBOX_README = 'inbox/README.md';

/** Directories of the layout; git keeps an empty one through its `.gitkeep`. */
const DIRS: readonly string[] = ['notes', 'people', 'topics', 'procedures', 'research', 'projects'];

const COMMIT_IDENTITY = ['-c', 'user.name=sbrain', '-c', 'user.email=sbrain@localhost', '-c', 'commit.gpgsign=false'];

export interface KnowledgeRepoResult {
  /** What this call created, relative to the repository (`.git` when it ran `git init`, `HEAD` for the first commit). */
  created: string[];
  /** Why the git part failed (git missing, …), or null. The directories exist either way. */
  error: string | null;
}

function git(dir: string, args: readonly string[]): { ok: boolean; out: string } {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] });
  return { ok: r.status === 0, out: `${r.stdout ?? ''}`.trim() };
}

/** Writes `rel` under `dir` unless it exists (never overwrites); true when this call created it. */
function createFile(dir: string, rel: string, text: string): boolean {
  const p = join(dir, rel);
  if (existsSync(p)) return false;
  mkdirSync(join(p, '..'), { recursive: true });
  try {
    writeFileSync(p, text, { flag: 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  }
  return true;
}

function projectIndex(slug: string): string {
  return `# ${slug}\n\nThe project Lead's index: what is in flight, decisions with dates, open questions, pointers to this `
    + 'folder\'s files and notes. Code rules stay in the repository\'s own CLAUDE.md and AGENTS.md.\n\n## Now\n\n## Dormant\n';
}

/** `projects/<slug>/PROJECT.md`, created when missing; the path when this call created it, else null. */
export function ensureProjectDir(dir: string, slug: string): string | null {
  const rel = `projects/${slug}/PROJECT.md`;
  return createFile(dir, rel, projectIndex(slug)) ? rel : null;
}

/**
 * Creates what is missing of the layout (MEMORY.md §8.1), `projects/<slug>/PROJECT.md` for each project given, and
 * the git repository with a first commit of what is there. Idempotent; never overwrites a file, never commits into a
 * repository that already has a commit.
 */
export function ensureKnowledgeRepo(dir: string, opts: { projects?: readonly string[] } = {}): KnowledgeRepoResult {
  const created: string[] = [];
  mkdirSync(dir, { recursive: true });
  for (const [rel, text] of FILES) if (createFile(dir, rel, text)) created.push(rel);
  for (const d of DIRS) {
    if (existsSync(join(dir, d))) continue;
    mkdirSync(join(dir, d), { recursive: true });
    writeFileSync(join(dir, d, '.gitkeep'), '');
    created.push(`${d}/`);
  }
  for (const slug of opts.projects ?? []) {
    const rel = ensureProjectDir(dir, slug);
    if (rel !== null) created.push(rel);
  }
  if (!existsSync(join(dir, '.git'))) {
    if (!git(dir, ['init', '-q']).ok) return { created, error: 'git init failed (is git installed?)' };
    created.push('.git');
  }
  if (git(dir, ['rev-parse', '--verify', '-q', 'HEAD']).ok) return { created, error: null }; // it has history: leave it
  // The first commit (deploy/provision.sh only runs `git init`) carries an identity of its own, so it works before the
  // sbrain user has a git identity.
  const add = git(dir, ['add', '-A']);
  const commit = add.ok && git(dir, [...COMMIT_IDENTITY, 'commit', '-q', '-m', 'Knowledge repository: the memory layout']).ok;
  if (commit) created.push('HEAD');
  return { created, error: commit ? null : 'the first commit failed' };
}

// ─────────────────────────────── people ───────────────────────────────

const ENTITY_LINE = (entityId: string): string => `sbrain-entity: ${entityId}`;

/** A file name from a person's name: lower-case ASCII words joined by `-` (`person` when nothing is left). */
export function personSlug(name: string): string {
  const s = name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/, '');
  return s === '' ? 'person' : s;
}

/** One primary entity followed by any additional app identities, before the title. */
export function profileIds(body: string): string[] {
  const ids = new Set<string>();
  for (const line of body.split('\n')) {
    const id = /^sbrain-entity:\s*([0-9a-f-]{36})$/i.exec(line.trim())?.[1];
    if (!id) break;
    ids.add(id.toLowerCase());
  }
  return [...ids];
}

/** D-414. Former titles are recall cues only, never account bindings. */
export function profileAliases(body: string) {
  return [...body.matchAll(/^sbrain-alias: (.+)$/gm)].map((m) => m[1]!);
}

export function profileSpellings(title: string) {
  const match = /^(.+?)\s+\(([^()]+)\)$/.exec(title);
  return match ? match.slice(1) : [title];
}

export function findPersonFile(dir: string, entityId: string): string | null {
  const people = join(dir, 'people');
  if (!existsSync(people)) return null;

  for (const f of readdirSync(people).filter((n) => n.endsWith('.md')).sort()) {
    const body = readFileSync(join(people, f), 'utf8');
    if (profileIds(body).includes(entityId.toLowerCase())) return `people/${f}`;
  }
  return null;
}

/**
 * The person's file, created when missing: `people/<slug>.md` (`<slug>-2.md`, … on a collision) whose first line
 * binds it to the entity, so a rename of the person or of the file never loses it. Returns the path relative to the
 * repository. The file is left uncommitted, like an agent's edit.
 */
export function ensurePersonFile(dir: string, entityId: string, name: string): string {
  const found = findPersonFile(dir, entityId);
  if (found !== null) return found;
  const slug = personSlug(name);
  for (let n = 1; ; n++) {
    const rel = `people/${n === 1 ? slug : `${slug}-${n}`}.md`;
    if (createFile(dir, rel, `${ENTITY_LINE(entityId.toLowerCase())}\n# ${name.trim() || slug}\n`)) return rel;
  }
}

// ─────────────────────────────── migrate ───────────────────────────────

/** The step-2 dossiers and where the layout keeps them (plan K1). */
export const LEGACY_DOSSIERS: readonly { from: string; to: string }[] = [
  { from: 'pro/LEAD.md', to: 'topics/work.md' },
  { from: 'perso/LEAD.md', to: 'topics/personal.md' },
];

export interface MigrateResult {
  moved: { from: string; to: string }[];
  /** Dossiers left where they are, with why (already moved, target taken). */
  skipped: { from: string; reason: string }[];
  error: string | null;
}

/**
 * `sbrain knowledge migrate`: moves Lead Pro's and Lead Perso's dossiers into `topics/` with `git mv` and commits the
 * move. Once: a second run finds nothing to move. The emptied `pro/` and `perso/` directories go.
 */
export function migrateKnowledge(dir: string): MigrateResult {
  const moved: MigrateResult['moved'] = [];
  const skipped: MigrateResult['skipped'] = [];
  if (!existsSync(join(dir, '.git'))) return { moved, skipped, error: `${dir} is not a git repository` };
  for (const d of LEGACY_DOSSIERS) {
    if (!existsSync(join(dir, d.from))) continue;
    if (existsSync(join(dir, d.to))) {
      skipped.push({ from: d.from, reason: `${d.to} exists` });
      continue;
    }
    mkdirSync(join(dir, 'topics'), { recursive: true });
    // Staged first, so an uncommitted dossier or uncommitted edits to it move too.
    if (!git(dir, ['add', '--', d.from]).ok || !git(dir, ['mv', d.from, d.to]).ok) {
      return { moved, skipped, error: `git mv ${d.from} failed` };
    }
    moved.push(d);
    const parent = join(dir, d.from, '..');
    if (readdirSync(parent).length === 0) rmdirSync(parent);
  }
  if (moved.length > 0) {
    const paths = moved.flatMap((m) => [m.from, m.to]);
    if (!git(dir, [...COMMIT_IDENTITY, 'commit', '-q', '-m', 'Knowledge: the Lead dossiers move to topics/', '--', ...paths]).ok) {
      return { moved, skipped, error: 'the commit failed' };
    }
  }
  return { moved, skipped, error: null };
}
