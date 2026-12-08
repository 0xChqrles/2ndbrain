// `sbrain project`: real projects for the Leads (issue #32; D-79, D-106).
//
//   project add <name> --repo <owner>/<repo> [--domain personal|work] [--url <git url>]
//       clones a bare mirror (`git clone --mirror`, default https://github.com/<owner>/<repo>.git) into
//       <mirrors>/<owner>/<repo> (or fetches it when it is already there), then creates or updates the project entity
//       and its Lead `pl:<name>` (definition from system/agents/pl-template.md), and the Lead's memory folder
//       `<knowledge>/projects/<name>/PROJECT.md` when missing (D-337). Idempotent.
//   project sync [<name>]
//       `git fetch --prune` of the project's mirror, or of every project's; synthetic mirrors (no origin) are skipped.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Sql } from '../core/db.js';
import { sha256 } from '../core/hash.js';
import { ensureProjectDir } from '../harness/knowledge.js';
import { cloneMirror, fetchMirror, githubUrl, mirrorDir } from '../harness/repo.js';
import { addProject, listProjects, ProjectDomain, ProjectName, RepoName } from '../orch/projects.js';

export const PROJECT_USAGE = `usage: sbrain project <command>
  add <name> --repo <owner>/<repo> [--domain personal|work] [--url <git url>]
                     clone the repo as a bare mirror and register the project and its Lead pl:<name>
  sync [<name>]      fetch the project's mirror (all projects when omitted; synthetic mirrors are skipped)`;

/** The template's path as agent definitions name it (relative to the repo root, like the world's `def.file`). */
export const LEAD_TEMPLATE_FILE = 'system/agents/pl-template.md';

export interface ProjectIo {
  out: (line: string) => void;
  err: (line: string) => void;
  mirrorsDir: string;
  /** The system dir (absolute), where agents/pl-template.md is read. */
  systemDir: string;
  /** The knowledge repository, where the project's memory folder `projects/<name>/` is created (D-337). */
  knowledgeDir?: string;
  /** Clone timeout (default 10 min) and sync fetch timeout (default 60 s). */
  cloneTimeoutMs?: number;
  fetchTimeoutMs?: number;
}

export async function runProject(argv: readonly string[], sql: Sql, io: ProjectIo): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === 'add') return add(rest, sql, io);
  if (cmd === 'sync' && rest.length <= 1) return sync(rest[0], sql, io);
  io.err(PROJECT_USAGE);
  return cmd === undefined || cmd === 'help' ? 0 : 64;
}

async function add(argv: readonly string[], sql: Sql, io: ProjectIo): Promise<number> {
  const opts = new Map<string, string>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (a === '--repo' || a === '--domain' || a === '--url') {
      const v = argv[++i];
      if (v === undefined) {
        io.err(`${a} needs a value`);
        return 64;
      }
      opts.set(a, v);
    } else if (a.startsWith('-')) {
      io.err(`unknown option ${a}\n${PROJECT_USAGE}`);
      return 64;
    } else positional.push(a);
  }
  const name = ProjectName.safeParse(positional[0]);
  const repo = RepoName.safeParse(opts.get('--repo'));
  const domain = ProjectDomain.exclude(['synthetic']).safeParse(opts.get('--domain') ?? 'personal');
  if (positional.length !== 1 || !name.success || !repo.success || !domain.success) {
    io.err(!name.success ? 'the name must match ^[a-z0-9][a-z0-9_-]{0,31}$'
      : !repo.success ? '--repo <owner>/<repo> is required' : !domain.success ? '--domain is personal or work' : PROJECT_USAGE);
    return 64;
  }
  const url = opts.get('--url') ?? githubUrl(repo.data);
  const templateText = await readFile(join(io.systemDir, 'agents', 'pl-template.md'), 'utf8');
  const dir = mirrorDir(io.mirrorsDir, repo.data);
  let mirror: { status: 'cloned' | 'fetched'; head: string };
  try {
    mirror = await cloneMirror(url, dir, { timeoutMs: io.cloneTimeoutMs ?? 10 * 60_000 });
  } catch (err) {
    io.err(`mirror failed: ${err instanceof Error ? err.message.split('\n')[0]?.slice(0, 200) : 'unknown'}`);
    return 1;
  }
  const r = await addProject(sql, { name: name.data, repo: repo.data, domain: domain.data, url,
    defaultBranch: await defaultBranch(dir), template: { file: LEAD_TEMPLATE_FILE, sha: sha256(templateText).toString('hex') } });
  const index = io.knowledgeDir !== undefined ? ensureProjectDir(io.knowledgeDir, name.data) : null;
  io.out(`project ${name.data} ${r.created ? 'created' : 'updated'} (${r.projectId}); lead ${r.agentId}; `
    + `mirror ${mirror.status} at ${dir} (HEAD ${mirror.head.slice(0, 12)})${index !== null ? `; ${index} created` : ''}`);
  return 0;
}

/** The mirror's HEAD branch (`main` for refs/heads/main), or null. */
async function defaultBranch(dir: string): Promise<string | null> {
  const head = await readFile(join(dir, 'HEAD'), 'utf8').catch(() => '');
  return /^ref: refs\/heads\/(.+)$/m.exec(head)?.[1]?.trim() ?? null;
}

async function sync(name: string | undefined, sql: Sql, io: ProjectIo): Promise<number> {
  if (name !== undefined && !ProjectName.safeParse(name).success) {
    io.err('the name must match ^[a-z0-9][a-z0-9_-]{0,31}$');
    return 64;
  }
  const projects = (await listProjects(sql, name)).filter((p) => p.repo !== null);
  if (name !== undefined && projects.length === 0) {
    io.err(`no project ${name} with a repo`);
    return 1;
  }
  let failed = 0;
  for (const p of projects) {
    const r = await fetchMirror(mirrorDir(io.mirrorsDir, p.repo ?? ''), { timeoutMs: io.fetchTimeoutMs ?? 60_000 });
    if (r.status === 'failed') failed++;
    io.out(`${p.name}: ${r.status}${r.reason ? ` (${r.reason})` : ''}`);
  }
  return failed > 0 ? 1 : 0;
}
