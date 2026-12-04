// `sbrain export`, `sbrain import`, `sbrain forget` (M4, issue #34; MEMORY.md §8.8; D-210 to D-213): the owner's
// portability and erasure commands. The work is done by the gate (src/gate/portability.ts, src/gate/forget.ts); this
// file parses arguments, reads and writes files, and deletes attachment blobs a forget left unreferenced.
//
//   sbrain export --jsonl [--out <file>] [--domain <d>]
//   sbrain import --jsonl <file>
//   sbrain forget event|claim|source|person <id> [--confirm]

import { readFile, rm, writeFile } from 'node:fs/promises';
import { filePath } from '../core/attachments.js';
import type { Sql } from '../core/db.js';
import { FORGET_KINDS, forget, forgetPlan, type ForgetKind } from '../gate/forget.js';
import type { GateDeps } from '../gate/gateway.js';
import { exportMemory, ImportError, importMemory } from '../gate/portability.js';

export const EXPORT_USAGE = 'usage: sbrain export --jsonl [--out <file>] [--domain <domain>]';
export const IMPORT_USAGE = 'usage: sbrain import --jsonl <file>';
export const FORGET_USAGE = 'usage: sbrain forget event|claim|source|person <id> [--confirm]';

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

export async function runExport(argv: readonly string[], sql: Sql, io: OpsIo): Promise<number> {
  if (!argv.includes('--jsonl')) { io.err(EXPORT_USAGE); return 64; }
  const out = flag(argv, '--out');
  const domain = flag(argv, '--domain');
  if ((argv.includes('--out') && !out) || (argv.includes('--domain') && !domain)) { io.err(EXPORT_USAGE); return 64; }
  const r = await exportMemory(sql, { domain: domain ?? null });
  const text = `${r.lines.join('\n')}\n`;
  if (out) {
    await writeFile(out, text, { mode: 0o600 });
    io.err(`exported ${r.lines.length - 1} rows to ${out}: ${Object.entries(r.counts).map(([t, n]) => `${t} ${n}`).join(', ')}`);
  } else {
    (io.stdout ?? ((c: string) => process.stdout.write(c)))(text);
  }
  return 0;
}

export async function runImport(argv: readonly string[], sql: Sql, io: OpsIo): Promise<number> {
  const file = flag(argv, '--jsonl');
  if (!file) { io.err(IMPORT_USAGE); return 64; }
  const text = await readFile(file, 'utf8');
  try {
    const r = await importMemory(sql, text);
    io.out(`imported: ${Object.entries(r.counts).map(([t, n]) => `${t} ${n}`).join(', ')}`);
    return 0;
  } catch (err) {
    if (err instanceof ImportError) { io.err(`import refused: ${err.message}`); return 1; }
    if ((err as { code?: string }).code === '55000') { io.err(`import refused: ${(err as Error).message}`); return 1; }
    throw err;
  }
}

export async function runForget(argv: readonly string[], sql: Sql, gate: GateDeps, io: OpsIo,
  opts: { dataDir?: string } = {}): Promise<number> {
  const [kind, target] = argv;
  if (!FORGET_KINDS.includes(kind as ForgetKind) || !target) { io.err(FORGET_USAGE); return 64; }
  const k = kind as ForgetKind;
  if (!argv.includes('--confirm')) {
    const p = await forgetPlan(sql, k, target);
    if (!p.ok) { io.err(`forget: ${p.error}`); return 1; }
    const s = p.scope;
    io.out(`forget ${k} ${target} would erase: ${s.events.length} event(s), ${s.raw.length} raw row(s); retract or wipe `
      + `${s.lineages.length} claim lineage(s) (${s.versions.length} version(s)) and ${s.commitments.length} commitment(s); `
      + `wipe what ${s.cases.length} case(s) produced (${s.proposals.length} card(s), ${p.liveProposals} still live: they are `
      + `invalidated)${k === 'person' ? `; the person's name and aliases (${s.people.length} entit${s.people.length === 1 ? 'y' : 'ies'})` : ''}`
      + `${k === 'source' ? '; the source is revoked' : ''}.`);
    io.out('This cannot be undone. Run again with --confirm.');
    return 64;
  }
  const r = await forget(sql, gate, { kind: k, target, channel: 'cli' });
  if (!r.ok) { io.err(`forget: ${r.error}`); return 1; }
  let blobs = 0;
  if (opts.dataDir && r.files.length > 0) {
    const still = await sql<{ sha256: string }[]>`SELECT DISTINCT sha256 FROM attachments WHERE sha256 = ANY(${r.files})`;
    const kept = new Set(still.map((x) => x.sha256));
    for (const sha of r.files) {
      if (kept.has(sha)) continue;
      await rm(filePath(opts.dataDir, sha), { force: true });
      blobs++;
    }
  }
  const c = r.counts;
  io.out(`forgotten (action ${r.actionId}): ${c.events} event(s), ${c.raw} raw row(s), ${blobs} file(s); `
    + `${c.claims_retracted} claim(s) retracted, ${c.claim_versions_wiped} version(s) wiped, ${c.commitments} commitment(s); `
    + `${c.cases} case(s): ${c.proposals} card(s) (${r.invalidated} invalidated), ${c.actions} action(s), `
    + `${c.agent_messages} consult message(s), ${c.notifications} notification(s); ${c.briefs} brief(s), ${c.recaps} recap(s).`);
  if (c.telegram_residue > 0) {
    io.out(`${c.telegram_residue} delivered Telegram message(s) showed this content and were not deleted: delete them in the chat.`);
  }
  return 0;
}
