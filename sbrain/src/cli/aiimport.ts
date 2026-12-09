// `sbrain import claude|chatgpt <zip-or-dir>…` (D-362): the owner's Claude.ai or ChatGPT data export, imported once
// into a source of its own and absorbed into knowledge/ (conn/aiexport/import.ts). `sbrain import <dir>` (a memory
// export, cli/memory-ops.ts) is another command: a directory literally named `claude` or `chatgpt` is `./claude` there.

import { parseArgs } from 'node:util';
import type { Sql } from '../core/db.js';
import { importExport, ImportRefused, type ImportReport } from '../conn/aiexport/import.js';
import type { ExportFormat } from '../conn/aiexport/raw.js';

export const AI_IMPORT_USAGE = `usage: sbrain import claude|chatgpt <zip-or-dir>… [--source <id>] [--domain personal|work]
                     [--scope project:<name>] [--account <id>] [--dry-run]
  The owner's Claude.ai (Settings > Privacy > Export data) or ChatGPT (Settings > Data controls > Export) data export:
  every zip of it (a large export comes in several), or the directories they were extracted to. Copy them to the host
  first (scp). Each conversation becomes a thread of events of the source (default claude-export / chatgpt-export,
  domain personal): stored, searchable, never triaged; the absorb pass reads them into knowledge/ (sbrain absorb status).
  Claude's projects (instructions, documents) and memories, ChatGPT's custom instructions and saved memory come too.
  Run it again with a later export: only what is new is added. --dry-run reads and counts, and changes nothing.
  --account: the owner's account id at the vendor when the export has no users file.`;

interface Io {
  out: (l: string) => void;
  err: (l: string) => void;
}

export function isAiImport(argv: readonly string[]): boolean {
  return (argv[0] === 'claude' || argv[0] === 'chatgpt') && argv.length > 1;
}

export async function runAiImport(argv: readonly string[], sql: Sql, io: Io): Promise<number> {
  const format = argv[0] as ExportFormat;
  let parsed;
  try {
    parsed = parseArgs({ args: argv.slice(1), allowPositionals: true, strict: true, options: {
      source: { type: 'string' }, domain: { type: 'string' }, scope: { type: 'string' }, account: { type: 'string' },
      'dry-run': { type: 'boolean' } } });
  } catch (e) {
    io.err(`${(e as Error).message}\n${AI_IMPORT_USAGE}`);
    return 64;
  }
  const { values: v, positionals: inputs } = parsed;
  if (inputs.length === 0) { io.err(AI_IMPORT_USAGE); return 64; }
  if (v.source !== undefined && !/^[a-z][a-z0-9-]{0,63}$/.test(v.source)) {
    io.err('--source is lowercase letters, digits and dashes');
    return 64;
  }
  if (v.domain !== undefined && v.domain !== 'personal' && v.domain !== 'work') { io.err('--domain is personal or work'); return 64; }
  if (v.scope !== undefined && !/^project:[a-z0-9][a-z0-9_-]{0,31}$/.test(v.scope)) { io.err('--scope is project:<name>'); return 64; }
  let r: ImportReport;
  try {
    r = await importExport(sql, { format, inputs, ...(v.source ? { source: v.source } : {}),
      ...(v.domain ? { domain: v.domain as 'personal' | 'work' } : {}), ...(v.scope ? { scope: v.scope } : {}),
      ...(v.account ? { account: v.account } : {}), dryRun: v['dry-run'] === true, progress: io.out });
  } catch (err) {
    if (err instanceof ImportRefused) { io.err(`import refused: ${err.message}`); return 1; }
    throw err;
  }
  for (const line of reportLines(r, v['dry-run'] === true)) io.out(line);
  for (const e of r.errors) io.err(`error: ${e}`);
  return r.errors.length > 0 && r.stored + r.duplicates === 0 ? 1 : 0;
}

/** The import's summary (pure). */
export function reportLines(r: ImportReport, dryRun: boolean): string[] {
  const n = (x: number, w: string): string => `${x} ${w}${x === 1 ? '' : 's'}`;
  const lines = [
    `${dryRun ? 'dry run: ' : ''}${r.format} export → source ${r.source} (${r.sourceState}, account ${r.account})`,
    `read ${n(r.files.filter((f) => f.kind !== 'other').length, 'file')}, ${n(r.conversations, 'conversation')}, ${n(r.items, 'item')}`
      + ` (messages, documents, memories, instructions): ${r.stored} ${dryRun ? 'would be ' : ''}new, ${r.duplicates} already stored`,
  ];
  const skipped = Object.entries(r.skipped).sort(([a], [b]) => (a < b ? -1 : 1));
  if (skipped.length > 0) lines.push(`left out: ${skipped.map(([k, x]) => `${k} ${x}`).join(', ')}`);
  if (r.malformedConversations > 0) lines.push(`skipped ${n(r.malformedConversations, 'malformed conversation')}`);
  if (r.invalid > 0) lines.push(`skipped ${n(r.invalid, 'item')} the stored row schema refused`);
  if (r.otherFormat > 0) {
    lines.push(`${n(r.otherFormat, 'conversation')} ${r.otherFormat === 1 ? 'looks' : 'look'} like a ${r.format === 'claude' ? 'ChatGPT' : 'Claude'} export:`
      + ` sbrain import ${r.format === 'claude' ? 'chatgpt' : 'claude'} …?`);
  }
  if (r.missing.length > 0) lines.push(`the manifest names files no input holds (pass every zip of the export): ${r.missing.join(', ')}`);
  if (r.job) {
    lines.push(`serve routes them (job import:${r.source}), then the absorb pass reads them into knowledge/: sbrain absorb status`);
  }
  return lines;
}
