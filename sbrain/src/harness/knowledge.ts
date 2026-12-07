// The owner's knowledge repository (ARCHITECTURE §5.2, §5.3; plan A6; D-279): `<instance>/knowledge`, a git repository
// the agents work in and commit to. The CoS works at its root, Lead Pro in `pro/`, Lead Perso in `perso/`; each Lead
// keeps its dossier `LEAD.md` there (L1). `sbrain serve` makes sure it exists at boot (deploy/provision.sh creates the
// directory for the sbrain user); a file or a commit that is already there is never touched.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The Leads' directories in the repository, with their dossier's first lines. */
export const KNOWLEDGE_DOSSIERS: readonly { dir: string; title: string }[] = [
  { dir: 'pro', title: 'Lead Pro: the owner\'s working life outside specific projects' },
  { dir: 'perso', title: 'Lead Perso: the owner\'s personal life' },
];

const README = `# Knowledge

The owner's knowledge repository, kept by sbrain's agents (ARCHITECTURE §5.2). The Chief of Staff works here, Lead Pro
in \`pro/\`, Lead Perso in \`perso/\`; each Lead keeps its dossier \`LEAD.md\` current. Agents commit their changes.
`;

function dossier(title: string): string {
  return `# ${title}\n\nThe Lead's dossier (L1, ARCHITECTURE §5.3): what is in flight, what is due, what was decided, the owner's `
    + 'standing preferences. Kept current by the Lead.\n';
}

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

/**
 * Creates what is missing: the directory, `pro/` and `perso/` with a stub `LEAD.md`, a README, and the git repository
 * with a first commit of what is there. Idempotent; never overwrites a file, never commits into a repository that
 * already has a commit.
 */
export function ensureKnowledgeRepo(dir: string): KnowledgeRepoResult {
  const created: string[] = [];
  mkdirSync(dir, { recursive: true });
  const file = (rel: string, text: string): void => {
    const p = join(dir, rel);
    if (existsSync(p)) return;
    writeFileSync(p, text, { flag: 'wx' });
    created.push(rel);
  };
  file('README.md', README);
  for (const d of KNOWLEDGE_DOSSIERS) {
    mkdirSync(join(dir, d.dir), { recursive: true });
    file(join(d.dir, 'LEAD.md'), dossier(d.title));
  }
  if (!existsSync(join(dir, '.git'))) {
    if (!git(dir, ['init', '-q']).ok) return { created, error: 'git init failed (is git installed?)' };
    created.push('.git');
  }
  if (git(dir, ['rev-parse', '--verify', '-q', 'HEAD']).ok) return { created, error: null }; // it has history: leave it
  // The first commit (deploy/provision.sh only runs `git init`) carries an identity of its own, so it works before the
  // sbrain user has a git identity.
  const add = git(dir, ['add', '-A']);
  const commit = add.ok && git(dir, ['-c', 'user.name=sbrain', '-c', 'user.email=sbrain@localhost', '-c', 'commit.gpgsign=false',
    'commit', '-q', '-m', 'Knowledge repository: README, pro/ and perso/ dossiers']).ok;
  if (commit) created.push('HEAD');
  return { created, error: commit ? null : 'the first commit failed' };
}
