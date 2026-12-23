// `sbrain export`, `sbrain import`, `sbrain forget` (M4, issue #34; MEMORY.md §8.8; D-210 to D-213, D-347): the owner's
// portability and erasure commands. The work is done by the gate (src/gate/portability.ts, src/gate/forget.ts); this
// file parses arguments, reads and writes files, bundles and restores the knowledge repository, and deletes attachment
// blobs a forget left unreferenced.
//
//   sbrain export --out <dir> [--domain <d>]           memory.jsonl and knowledge.bundle (D-347)
//   sbrain export --jsonl [--out <file>] [--domain <d>]  the JSON lines alone
//   sbrain import <dir>                                 the knowledge repository first, then the database, then the index
//   sbrain import --jsonl <file>                        the JSON lines alone (version 1 or 2)
//   sbrain forget event|claim|source|person <id> [--confirm]

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { filePath, lockFile } from '../core/attachments.js';
import type { Sql } from '../core/db.js';
import { FORGET_KINDS, forget, forgetPlan, type ForgetKind, type ForgetNotes } from '../gate/forget.js';
import type { GateDeps } from '../gate/gateway.js';
import { asideCounts, parseAside, putBack, setAside, type AsideRow } from '../gate/setaside.js';
import { assertImportable, exportMemory, ImportError, importMemory, parseExport, type KnowledgeRef } from '../gate/portability.js';
import { enqueueKnowledgeCommit, git, gitRun, reindex } from '../orch/knowledge.js';

export const EXPORT_USAGE = 'usage: sbrain export --out <dir> [--domain <domain>] | --jsonl [--out <file>] [--domain <domain>]';
export const IMPORT_USAGE = 'usage: sbrain import <dir> | --jsonl <file>';
export const FORGET_USAGE = 'usage: sbrain forget event|claim|source|person <id> [--confirm]';

export const ASIDE_USAGE = 'usage: sbrain set-aside list | <file> [--confirm]\n       sbrain put-back <file> | --reason <reason> [--confirm]\n'
  + '       <file>: one message per line, <event id>[<tab><reason>]';

/** The files of an export directory (D-347). */
export const MEMORY_FILE = 'memory.jsonl';
export const BUNDLE_FILE = 'knowledge.bundle';

export interface OpsIo {
  out: (line: string) => void;
  err: (line: string) => void;
  /** Writes the export to stdout when no --out is given (raw, newline-terminated lines). */
  stdout?: (chunk: string) => void;
}

function flag(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

const sha256File = async (file: string): Promise<string> => createHash('sha256').update(await readFile(file)).digest('hex');

async function gitMust(dir: string, args: readonly string[], what: string): Promise<string> {
  const r = await gitRun(dir, args);
  if (r.code !== 0) throw new Error(`knowledge ${what} failed: ${r.err.trim().slice(0, 300)}`);
  return r.out.toString('utf8').trim();
}

/** Every record id the files name at a commit (the evidence of their entries, D-425). */
async function citedRecords(dir: string, head: string): Promise<string[]> {
  const out = await git(dir, ['grep', '-hoiE', '[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}', head]); // nothing found: null
  return [...new Set((out?.toString('utf8') ?? '').toLowerCase().split('\n').filter(Boolean))];
}

/** `git bundle create --all` of the repository into `file`; null when it has no commit (nothing to carry). */
export async function bundleKnowledge(dir: string, file: string): Promise<KnowledgeRef | null> {
  if (!existsSync(join(dir, '.git'))) return null;
  const head = (await git(dir, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']))?.toString('utf8').trim() ?? '';
  if (head === '') return null;
  const ref = (await git(dir, ['symbolic-ref', '-q', 'HEAD']))?.toString('utf8').trim() || null;
  await gitMust(dir, ['bundle', 'create', '-q', resolve(file), '--all'], 'bundle');
  return { bundle_sha256: await sha256File(file), head, ref };
}

/**
 * Restores a bundle into `dir` (D-347): a missing or empty repository gets the bundle's refs and HEAD's tree; one whose
 * HEAD is an ancestor of the bundle's is moved forward (its uncommitted edits kept, as a checkout does); anything else
 * is refused, nothing changed. Idempotent: a repository already at the bundle's HEAD only gets its refs.
 */
export async function restoreKnowledge(dir: string, bundle: string, k: KnowledgeRef): Promise<void> {
  const file = resolve(bundle);
  mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, '.git'))) await gitMust(dir, ['init', '-q'], 'init');
  const old = (await git(dir, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']))?.toString('utf8').trim() || null;
  const NS = 'refs/sbrain-import/';
  await gitMust(dir, ['fetch', '-q', '--no-tags', file, `+refs/*:${NS}*`], 'fetch');
  try {
    await gitMust(dir, ['cat-file', '-e', `${k.head}^{commit}`], 'bundle check');
    if (old !== null && old !== k.head && (await gitRun(dir, ['merge-base', '--is-ancestor', old, k.head])).code !== 0) {
      throw new ImportError(`the knowledge repository at ${dir} has history the export does not (HEAD ${old.slice(0, 12)}): `
        + 'import into an empty repository, or move it aside');
    }
    // The working tree first, then the refs: a failure leaves HEAD where the files are.
    if (old === null) await gitMust(dir, ['read-tree', '-u', '--reset', k.head], 'checkout');
    else if (old !== k.head) await gitMust(dir, ['read-tree', '-m', '-u', old, k.head], 'checkout');
    await gitMust(dir, ['fetch', '-q', '--no-tags', '--update-head-ok', file, '+refs/*:refs/*'], 'fetch');
    if (k.ref !== null) await gitMust(dir, ['symbolic-ref', 'HEAD', k.ref], 'symbolic-ref');
    await gitMust(dir, ['update-ref', ...(k.ref === null ? ['--no-deref'] : []), 'HEAD', k.head], 'update-ref');
  } finally {
    const refs = (await git(dir, ['for-each-ref', '--format=%(refname)', NS]))?.toString('utf8').split('\n').filter((r) => r !== '') ?? [];
    if (refs.length > 0) await gitRun(dir, ['update-ref', '--stdin'], refs.map((r) => `delete ${r}\n`).join(''));
  }
}

export async function runExport(argv: readonly string[], sql: Sql, io: OpsIo, opts: { knowledgeDir?: string } = {}): Promise<number> {
  const out = flag(argv, '--out');
  const domain = flag(argv, '--domain');
  const jsonl = argv.includes('--jsonl');
  if ((argv.includes('--out') && !out) || (argv.includes('--domain') && !domain) || (!jsonl && !out)) { io.err(EXPORT_USAGE); return 64; }
  let knowledge: KnowledgeRef | null = null;
  let cited: string[] = [];
  let file = out;
  if (!jsonl && out) {
    // The directory form (D-347): the repository's bundle first, so the header can name it.
    mkdirSync(out, { recursive: true, mode: 0o700 });
    file = join(out, MEMORY_FILE);
    await rm(join(out, BUNDLE_FILE), { force: true });
    knowledge = opts.knowledgeDir ? await bundleKnowledge(opts.knowledgeDir, join(out, BUNDLE_FILE)) : null;
    if (knowledge && opts.knowledgeDir) cited = await citedRecords(opts.knowledgeDir, knowledge.head);
  }
  const r = await exportMemory(sql, { domain: domain ?? null, knowledge, cited });
  const text = `${r.lines.join('\n')}\n`;
  if (file) {
    await writeFile(file, text, { mode: 0o600 });
    io.err(`exported ${r.lines.length - 1} rows to ${file}: ${Object.entries(r.counts).map(([t, n]) => `${t} ${n}`).join(', ')}`);
    if (knowledge) io.err(`knowledge repository at ${knowledge.head.slice(0, 12)} bundled to ${join(out ?? '', BUNDLE_FILE)}`);
  } else {
    (io.stdout ?? ((c: string) => process.stdout.write(c)))(text);
  }
  return 0;
}

export async function runImport(argv: readonly string[], sql: Sql, io: OpsIo, opts: { knowledgeDir?: string } = {}): Promise<number> {
  const jsonl = flag(argv, '--jsonl');
  const dir = argv.includes('--jsonl') ? undefined : argv[0];
  if (!jsonl && !dir) { io.err(IMPORT_USAGE); return 64; }
  const text = await readFile(jsonl ?? join(dir ?? '', MEMORY_FILE), 'utf8');
  try {
    const { header } = parseExport(text);
    // Refused before anything changes when the database is not empty.
    await assertImportable(sql);
    const k = header.knowledge;
    if (k && dir) {
      if (!opts.knowledgeDir) throw new ImportError('no knowledge directory configured');
      const bundle = join(dir, BUNDLE_FILE);
      if (!existsSync(bundle)) throw new ImportError(`${bundle} is missing`);
      if (await sha256File(bundle) !== k.bundle_sha256) throw new ImportError(`${bundle} is not the bundle the export names (sha256 differs)`);
      await restoreKnowledge(opts.knowledgeDir, bundle, k);
      io.out(`knowledge repository restored at ${k.head.slice(0, 12)}`);
    } else if (k) {
      io.err(`the export names a knowledge bundle; --jsonl imports the database only (import the directory for both)`);
    }
    const r = await importMemory(sql, text);
    io.out(`imported: ${Object.entries(r.counts).map(([t, n]) => `${t} ${n}`).join(', ')}`);
    if (opts.knowledgeDir) {
      const ix = await reindex(sql, opts.knowledgeDir);
      if (ix.head) io.out(`search index rebuilt at ${ix.head.slice(0, 12)}: ${ix.paths} file(s)`);
    }
    return 0;
  } catch (err) {
    if (err instanceof ImportError) { io.err(`import refused: ${err.message}`); return 1; }
    if ((err as { code?: string }).code === '55000') { io.err(`import refused: ${(err as Error).message}`); return 1; }
    throw err;
  }
}

/** `sbrain set-aside` / `sbrain put-back` (D-451): out of every reader's reach, and back. Never prints a message. */
export async function runAside(argv: readonly string[], sql: Sql, io: OpsIo, opts: { dataDir?: string } = {}): Promise<number> {
  const back = argv[0] === 'put-back';
  const reason = flag(argv, '--reason');
  const file = argv[1];
  if (!back && file === 'list') {
    const rows = await asideCounts(sql);
    for (const r of rows) io.out(`${r.reason.padEnd(12)} ${r.source.padEnd(18)} ${r.n}`);
    io.out(`${rows.reduce((n, r) => n + r.n, 0)} message(s) set aside`);
    return 0;
  }
  if (back && reason !== undefined ? reason === '' || reason.startsWith('--') : file === undefined || file.startsWith('--')) { io.err(ASIDE_USAGE); return 64; }
  const byReason = back && reason !== undefined;
  let rows: AsideRow[] = [];
  if (!byReason) {
    try { rows = parseAside(await readFile(file as string, 'utf8')); } catch (err) { io.err(`${argv[0]}: ${(err as Error).message}`); return 1; }
  }
  if (!argv.includes('--confirm')) {
    io.out(byReason ? `would put back every message set aside for "${reason}".` : `would ${back ? 'put back' : 'set aside'} ${rows.length} message(s).`);
    io.out('Run again with --confirm.');
    return 64;
  }
  const n = !back ? await setAside(sql, rows) : await putBack(sql, byReason ? { reason: reason as string } : { ids: rows.map((r) => r.id) });
  if (!back && n > 0 && opts.dataDir) await import('../harness/plug.js').then((m) => m.removePlugContexts(opts.dataDir ?? ''));
  io.out(`${n} message(s) ${back ? 'put back' : 'set aside'}${byReason || n === rows.length ? '' : ` (${rows.length - n} of the file's were not, already so or unknown)`}.`);
  return 0;
}

export async function runForget(argv: readonly string[], sql: Sql, gate: GateDeps, io: OpsIo,
  opts: { dataDir?: string; knowledgeDir?: string } = {}): Promise<number> {
  const [kind, target] = argv;
  if (!FORGET_KINDS.includes(kind as ForgetKind) || !target) { io.err(FORGET_USAGE); return 64; }
  const k = kind as ForgetKind;
  if (!argv.includes('--confirm')) {
    const p = await forgetPlan(sql, k, target);
    if (!p.ok) { io.err(`forget: ${p.error}`); return 1; }
    const s = p.scope;
    io.out(`forget ${k} ${target} would erase: ${s.events.length} event(s), ${s.raw.length} raw row(s); retract or wipe `
      + `${s.lineages.length} claim lineage(s) (${s.versions.length} version(s)) and ${s.commitments.length} commitment(s); `
      + `wipe what ${s.sessions.length} session(s) produced (${s.proposals.length} proposal(s), ${p.liveProposals} still live: `
      + `they are invalidated)${k === 'person' ? `; the person's name and aliases (${s.people.length} entit${s.people.length === 1 ? 'y' : 'ies'})` : ''}`
      + `${k === 'source' ? '; the source is revoked' : ''}.`);
    io.out('This cannot be undone. Run again with --confirm.');
    return 64;
  }
  const kd = opts.knowledgeDir;
  const notes: ForgetNotes | null = kd ? { dir: kd, commit: (tx, paths, key) =>
    enqueueKnowledgeCommit(tx, kd, paths, key, 'forget: notes redacted') } : null;
  const r = await forget(sql, gate, { kind: k, target, channel: 'cli' }, { notes });
  if (!r.ok) { io.err(`forget: ${r.error}`); return 1; }
  let blobs = 0;
  if (opts.dataDir && r.files.length > 0) {
    const dataDir = opts.dataDir;
    for (const sha of r.files) {
      // Under the file's lock (D-443): a connector about to claim the same bytes either committed first (kept) or
      // finds the file gone and downloads it again; a stored row never claims a removed file.
      const removed = await sql.begin(async (tx) => {
        await lockFile(tx, sha, 'exclusive');
        if ((await tx`SELECT 1 FROM attachments WHERE sha256 = ${sha} LIMIT 1`).length > 0) return false;
        await rm(filePath(dataDir, sha), { force: true });
        return true;
      });
      if (removed) blobs++;
    }
  }
  // The project contexts Claude Code sessions load (D-439): rebuilt without it at their next start.
  const contexts = opts.dataDir ? await import('../harness/plug.js').then((m) => m.removePlugContexts(opts.dataDir ?? '')) : 0;
  const c = r.counts;
  io.out(`forgotten (action ${r.actionId}): ${c.events} event(s), ${c.raw} raw row(s), ${blobs} file(s); `
    + `${c.claims_retracted} claim(s) retracted, ${c.claim_versions_wiped} version(s) wiped, ${c.commitments} commitment(s); `
    + `${c.proposals} proposal(s) (${r.invalidated} invalidated), ${c.actions} action(s), `
    + `${c.notifications} notification(s); ${c.briefs} brief(s), ${c.recaps} recap(s), ${c.quick_answers} quick answer(s); `
    + `${c.drafts} draft(s); `
    + `${c.notes} note(s) redacted${c.notes > 0 ? ' (committed by serve\'s commit queue)' : ''}.`);
  if (r.kept.length > 0) {
    io.out(`${r.kept.length} line(s) rest on other messages too and stay, without this one: read them and delete what should go: ${r.kept.join(', ')}`);
  }
  if (contexts > 0) io.out(`${contexts} Claude Code project context file(s) removed: rebuilt at the next session start.`);
  if (c.telegram_residue > 0) {
    io.out(`${c.telegram_residue} delivered Telegram message(s) showed this content and were not deleted: delete them in the chat.`);
  }
  return 0;
}
