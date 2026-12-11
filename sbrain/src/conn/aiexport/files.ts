// The files of an AI data export (D-362): what the owner gives `sbrain import` (zip archives, directories they were
// extracted to, or single JSON files), listed as one set of JSON files whatever their container. A large export comes
// as several zips; a manifest may name the data files of all of them.

import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import type { Readable } from 'node:stream';
import { listZip, openZipEntry } from './zip.js';

export interface ExportFile {
  /** Where it is, for messages: `<input>!<entry>` for a zip entry, the path otherwise. */
  where: string;
  /** Its path inside the export (`/`-separated, relative to the zip or the directory). */
  path: string;
  /** Its base name, lowercase. */
  base: string;
  size: number;
  /** Its modification time: the zip entry's, or the file's. */
  mtime: Date;
  open(): Promise<Readable>;
}

/** Lists the JSON files of every input, in a stable order (input order, then path). */
export async function collectExportFiles(inputs: readonly string[]): Promise<{ files: ExportFile[]; errors: string[] }> {
  const files: ExportFile[] = [];
  const errors: string[] = [];
  for (const input of inputs) {
    let st;
    try {
      st = await stat(input);
    } catch {
      errors.push(`${input}: not found`);
      continue;
    }
    if (st.isDirectory()) {
      const found: ExportFile[] = [];
      await walk(input, input, found);
      files.push(...found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)));
      continue;
    }
    if (/\.json$/i.test(input)) {
      files.push({ where: input, path: basename(input), base: basename(input).toLowerCase(), size: st.size, mtime: st.mtime,
        open: async () => createReadStream(input) });
      continue;
    }
    try {
      const entries = await listZip(input);
      for (const e of entries.filter((x) => /\.json$/i.test(x.name) && !x.name.endsWith('/') && !isJunk(x.name))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
        files.push({ where: `${input}!${e.name}`, path: e.name, base: (e.name.split('/').pop() ?? e.name).toLowerCase(), size: e.size,
          mtime: e.mtime, open: () => openZipEntry(input, e) });
      }
    } catch (err) {
      errors.push(`${input}: ${err instanceof Error ? err.message : 'unreadable'}`);
    }
  }
  return { files, errors };
}

/** macOS resource forks and dot files a zip made on a Mac carries. */
const isJunk = (p: string): boolean => p.split('/').some((s) => s === '__MACOSX' || s.startsWith('._'));

async function walk(root: string, dir: string, out: ExportFile[]): Promise<void> {
  for (const d of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, d.name);
    if (d.isDirectory()) { if (!isJunk(d.name)) await walk(root, p, out); continue; }
    if (!d.isFile() || !/\.json$/i.test(d.name) || isJunk(d.name)) continue;
    const st = await stat(p);
    const rel = relative(root, p).split('\\').join('/');
    out.push({ where: p, path: rel, base: d.name.toLowerCase(), size: st.size, mtime: st.mtime, open: async () => createReadStream(p) });
  }
}

export type ExportFileKind = 'conversations' | 'projects' | 'memories' | 'users' | 'manifest' | 'other';

/** What a file holds, by its name (both vendors name them alike; the manifest may name split files differently). */
export function kindOf(f: Pick<ExportFile, 'base' | 'path'>): ExportFileKind {
  const b = f.base;
  if (/manifest/.test(b)) return 'manifest';
  // The users file first: a 2026 ChatGPT export keeps user.json in its Conversations/ folder.
  if (/^users?\.json$/.test(b)) return 'users';
  if (/^conversations?([-_. ].*)?\.json$/.test(b) || /(^|\/)conversations\/[^/]+\.json$/i.test(f.path)) return 'conversations';
  if (/^projects?([-_. ].*)?\.json$/.test(b)) return 'projects';
  if (/^memor(y|ies)([-_. ].*)?\.json$/.test(b)) return 'memories';
  return 'other';
}

/**
 * The data files a manifest names (`data_files`, `files` or `parts`: strings, or objects with a path, file, filename
 * or name), with the kind it gives them when it gives one (`type` or `kind`). Tolerant: anything else is ignored.
 */
export function manifestFiles(manifest: unknown): { path: string; kind: string | null }[] {
  if (manifest === null || typeof manifest !== 'object') return [];
  const m = manifest as Record<string, unknown>;
  const list = [m['data_files'], m['files'], m['parts']].find(Array.isArray) as unknown[] | undefined;
  if (!list) return [];
  const out: { path: string; kind: string | null }[] = [];
  for (const x of list) {
    if (typeof x === 'string') { out.push({ path: x, kind: null }); continue; }
    if (x === null || typeof x !== 'object') continue;
    const o = x as Record<string, unknown>;
    const path = [o['path'], o['file'], o['filename'], o['file_name'], o['name']].find((v) => typeof v === 'string') as string | undefined;
    const kind = [o['type'], o['kind'], o['category']].find((v) => typeof v === 'string') as string | undefined;
    if (path) out.push({ path, kind: kind ?? null });
  }
  return out;
}
