// `sbrain import claude|chatgpt <zip-or-dir>…` (D-362): a one-shot importer of the owner's Claude.ai or ChatGPT data
// export into a source of its own. It plays the connector's part: the source row (through the gate), then one
// raw_inbound row per message, deduped on (source, account, `<conversation>:<message>`), so a later export that overlaps
// an earlier one adds only what is new (a new message in an old conversation included). The raw rows of an export
// source keep no `normalize` job each (the trigger's are deleted in the transaction that stores the rows): one `import`
// job per source normalizes and routes them in batches (orch/imports.ts), so a hundred thousand messages never sit in
// the queue in front of live sources. Routing
// sends every one of them to the absorb pass; none is ever Q-read, triaged or put in the brief (an AI chat holds no ask).

import type { Readable } from 'node:stream';
import type { Sql } from '../../core/db.js';
import { addSource } from '../../gate/sources.js';
import { dropRowJobs, enqueueImport } from '../../orch/imports.js';
import { collectExportFiles, kindOf, manifestFiles, type ExportFile, type ExportFileKind } from './files.js';
import { forEachJsonItem, readJson } from './jsonstream.js';
import { accountOf, parseChatgptConversation, parseClaudeConversation, parseClaudeProject, parseMemories,
  type ExportItem, type ParsedConversation } from './parse.js';
import { EXPORT_CONNECTOR, exportExternalId, RawExport, type ExportFormat } from './raw.js';

/** Raw rows per INSERT (one statement each, idempotent on its own). */
const INSERT_BATCH = 500;
/** The account when the export names none and `--account` is not given. */
export const DEFAULT_EXPORT_ACCOUNT = 'owner';

export interface ImportOptions {
  format: ExportFormat;
  inputs: readonly string[];
  /** The source id (default `claude-export` / `chatgpt-export`). */
  source?: string;
  domain?: 'personal' | 'work';
  /** The default scope of its events (`project:<slug>`), else main. */
  scope?: string | null;
  /** The owner's account id at the vendor, when the export carries no users file. */
  account?: string;
  /** Read and count only: no source, no row, no job. */
  dryRun?: boolean;
  actor?: string;
  /** Progress lines (one per file). */
  progress?: (line: string) => void;
}

export interface ImportReport {
  format: ExportFormat;
  source: string;
  /** created | updated | existing (dry run) | new (dry run). */
  sourceState: 'created' | 'updated' | 'existing' | 'new';
  account: string;
  files: { where: string; kind: ExportFileKind }[];
  conversations: number;
  /** Items that are not a conversation of this format (no id, no message list; or the other vendor's shape). */
  malformedConversations: number;
  otherFormat: number;
  /** Messages, documents, memories and instructions read. */
  items: number;
  stored: number;
  duplicates: number;
  /** Items the stored row schema refused (a code bug, counted). */
  invalid: number;
  /** What the parsers left out, by reason: empty, system, hidden, off_branch, tool_long, malformed, content:<type>, … */
  skipped: Record<string, number>;
  /** Files a manifest names that none of the inputs holds (pass every zip of a split export). */
  missing: string[];
  errors: string[];
  job: boolean;
}

export class ImportRefused extends Error {}

/** A text Postgres stores in jsonb: no NUL, no lone surrogate. */
const clean = (s: string): string => s.replace(/\u0000/g, '').toWellFormed();

/** The rows of a set of items, validated; the ones the schema refuses are counted. */
function rowsOf(format: ExportFormat, account: string, items: readonly ExportItem[], r: ImportReport): { ext: string; payload: string }[] {
  const out: { ext: string; payload: string }[] = [];
  for (const it of items) {
    const parsed = RawExport.safeParse({ v: 1, format, account, kind: it.kind,
      conversation: { id: it.conversation.id, title: it.conversation.title === null ? null : clean(it.conversation.title).slice(0, 2000) },
      message: { ...it.message, name: it.message.name === null ? null : clean(it.message.name).slice(0, 500), text: clean(it.message.text) } });
    if (!parsed.success) { r.invalid++; continue; }
    out.push({ ext: exportExternalId(parsed.data), payload: JSON.stringify(parsed.data) });
  }
  return out;
}

/** Runs one import (see the header). Throws ImportRefused for what the owner must fix (an account mismatch). */
export async function importExport(sql: Sql, o: ImportOptions): Promise<ImportReport> {
  const format = o.format;
  const connector = EXPORT_CONNECTOR[format];
  const source = o.source ?? `${format}-export`;
  const say = o.progress ?? ((): void => {});
  const { files, errors } = await collectExportFiles(o.inputs);
  const r: ImportReport = { format, source, sourceState: 'new', account: '', files: [], conversations: 0, malformedConversations: 0,
    otherFormat: 0, items: 0, stored: 0, duplicates: 0, invalid: 0, skipped: {}, missing: [], errors, job: false };

  // What each file holds: its name, or what a manifest says of it. A file a manifest names but no input holds is missing.
  const kinds = new Map<ExportFile, ExportFileKind>(files.map((f) => [f, kindOf(f)]));
  for (const m of files.filter((f) => kinds.get(f) === 'manifest')) {
    for (const ref of manifestFiles(await readJson(await m.open()))) {
      const base = (ref.path.split('/').pop() ?? ref.path).toLowerCase();
      const hit = files.find((f) => f.path === ref.path || f.path.endsWith(`/${ref.path}`)) ?? files.find((f) => f.base === base);
      if (!hit) { r.missing.push(ref.path); continue; }
      const k = ref.kind?.toLowerCase() ?? '';
      const given: ExportFileKind | null = k.includes('conversation') ? 'conversations' : k.includes('project') ? 'projects'
        : k.includes('memor') ? 'memories' : k.includes('user') ? 'users' : null;
      if (given !== null || kinds.get(hit) === 'other') kinds.set(hit, given ?? kindOf({ base, path: ref.path }));
    }
  }
  r.files = files.map((f) => ({ where: f.where, kind: kinds.get(f) ?? 'other' }));

  // The account: the users file's, else --account, else the source's; a source keeps the account it was made with.
  let found: string | null = null;
  for (const f of files.filter((x) => kinds.get(x) === 'users')) found ??= accountOf(await readJson(await f.open()));
  const [existing] = await sql<{ connector: string; account_ref: string }[]>`
    SELECT connector, account_ref FROM sources WHERE id = ${source}`;
  if (existing && existing.connector !== connector) {
    throw new ImportRefused(`source ${source} is a ${existing.connector} source; pass --source <another id>`);
  }
  const given = o.account ?? found;
  if (existing && given !== null && existing.account_ref !== DEFAULT_EXPORT_ACCOUNT && existing.account_ref !== given) {
    throw new ImportRefused(`this export is account ${given}, source ${source} holds account ${existing.account_ref}: `
      + 'pass --source <another id> for another account');
  }
  const account = existing?.account_ref ?? given ?? DEFAULT_EXPORT_ACCOUNT;
  r.account = account;

  if (o.dryRun) {
    r.sourceState = existing ? 'existing' : 'new';
  } else {
    const added = await addSource(sql, { id: source, connector, accountRef: account, domain: o.domain ?? 'personal',
      defaultScope: o.scope ?? null }, o.actor ?? 'owner:cli');
    if (!added.ok) throw new ImportRefused(`source ${source} exists with another connector`);
    r.sourceState = added.created ? 'created' : 'updated';
  }

  let pending: { ext: string; payload: string }[] = [];
  const flush = async (): Promise<void> => {
    const batch = pending;
    pending = [];
    if (batch.length === 0) return;
    if (o.dryRun) {
      const seen = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM raw_inbound
        WHERE source_id = ${source} AND account = ${account} AND external_id = ANY(${batch.map((b) => b.ext)}::text[])`;
      r.duplicates += seen[0]?.n ?? 0;
      r.stored += batch.length - (seen[0]?.n ?? 0);
      return;
    }
    const n = await sql.begin(async (tx) => {
      const ins = await tx<{ id: string }[]>`
        INSERT INTO raw_inbound (source_id, account, external_id, payload)
        SELECT ${source}, ${account}, x.e, x.p::jsonb FROM unnest(${batch.map((b) => b.ext)}::text[], ${batch.map((b) => b.payload)}::text[]) AS x(e, p)
        ON CONFLICT (source_id, account, external_id) DO NOTHING RETURNING id::text`;
      await dropRowJobs(tx, ins.map((x) => x.id));
      return ins.length;
    });
    r.stored += n;
    r.duplicates += batch.length - n;
  };
  const take = async (p: ParsedConversation): Promise<void> => {
    for (const [k, n] of Object.entries(p.skipped)) r.skipped[k] = (r.skipped[k] ?? 0) + n;
    r.items += p.items.length;
    pending.push(...rowsOf(format, account, p.items, r));
    if (pending.length >= INSERT_BATCH) await flush();
  };
  const parseConversation = format === 'claude' ? parseClaudeConversation : parseChatgptConversation;
  const otherShape = (v: unknown): boolean => v !== null && typeof v === 'object'
    && (format === 'claude' ? 'mapping' in v : 'chat_messages' in v);

  for (const f of files) {
    const kind = kinds.get(f);
    const before = { c: r.conversations, s: r.stored, d: r.duplicates };
    const fallbackAt = f.mtime.toISOString();
    if (kind === 'conversations') {
      let stream: Readable;
      try {
        stream = await f.open();
      } catch (err) {
        r.errors.push(`${f.where}: ${err instanceof Error ? err.message : 'unreadable'}`);
        continue;
      }
      const shape = await forEachJsonItem(stream, async (item) => {
        if (!item.ok) { r.malformedConversations++; return; }
        const p = parseConversation(item.value);
        if (p === null) {
          if (otherShape(item.value)) r.otherFormat++;
          else r.malformedConversations++;
          return;
        }
        r.conversations++;
        await take(p);
      }).catch((err: unknown) => {
        r.errors.push(`${f.where}: ${err instanceof Error ? err.message : 'unreadable'}`);
        return 'error' as const;
      });
      if (shape === 'not_array') r.errors.push(`${f.where}: not a JSON array of conversations`);
      if (shape === 'truncated') r.errors.push(`${f.where}: the file ends in the middle (a truncated download?)`);
    } else if (kind === 'projects' && format === 'claude') {
      const v = await readJson(await f.open());
      const list = Array.isArray(v) ? v : v !== null && typeof v === 'object' ? Object.values(v).find(Array.isArray) ?? [] : [];
      if (v === null) r.errors.push(`${f.where}: not JSON`);
      for (const x of list as unknown[]) {
        const p = parseClaudeProject(x, fallbackAt);
        if (p === null) { r.skipped['malformed_project'] = (r.skipped['malformed_project'] ?? 0) + 1; continue; }
        await take(p);
      }
    } else if (kind === 'memories') {
      const v = await readJson(await f.open());
      if (v === null) r.errors.push(`${f.where}: not JSON`);
      else await take(parseMemories(format, v, fallbackAt));
    } else {
      continue;
    }
    await flush();
    const convs = r.conversations - before.c;
    say(`${f.where}: ${kind}${kind === 'conversations' ? `, ${convs} conversation${convs === 1 ? '' : 's'}` : ''}`
      + `, ${r.stored - before.s} ${o.dryRun ? 'would be ' : ''}new, ${r.duplicates - before.d} already stored`);
  }
  await flush();
  // Always, even when nothing was new: rows an interrupted import stored before it could enqueue are picked up too.
  if (!o.dryRun) {
    await enqueueImport(sql, source);
    r.job = true;
  }
  return r;
}
