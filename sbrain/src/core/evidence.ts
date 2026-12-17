// Long citation lists in the knowledge files (D-436; MEMORY.md §8.5, §8.6). A line of knowledge/ ends with
// ` · evidence <uuid> <uuid> …` (then ` · closes …` or ` · state {…}`). A synthesis can cite thousands of records, so a
// line can run to hundreds of kilobytes: too long to read or edit in a model session, and a rewrite would lose the
// provenance forget and the Knowledge explorer depend on. Pure functions, no I/O:
//
//   compactTree   the curator's view: each list of more than SHORT_LIST ids becomes `<first id> (+<n> #k<hash>)`, the
//                 reference; the full lists are returned (the Refs), kept by orch outside the worktree
//   expandTree    the edited view back to full lists, before anything parses evidence or commits: a line left as it was
//                 is restored byte for byte, a reference anywhere else comes back as its list (two on a line: the union,
//                 in order, no duplicate; ids added after one stay); a reference whose key is mangled or unknown keeps
//                 its first id, or its whole list when that id names one list, and is reported for "To check"
//   compactShown  memory_get's default form: `<first id> (+<n> in file)`, as the packs show it (D-395)
//
// The hash makes a reference the same in every file and its key unguessable by a slip of the model: a key that is not
// in the Refs is never taken for another list.

import { createHash } from 'node:crypto';

/** Lists of at most this many ids stay as they are [ASSUMPTION: short enough to read and edit]. */
export const SHORT_LIST = 5;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID_ONLY = new RegExp(`^${UUID}$`, 'i');
const MARK = ' · evidence ';
/** A list of ids after the mark, up to the next ` · ` field or the end of the line. */
const LIST_RE = new RegExp(` · evidence ((?:${UUID} )*${UUID})(?= · |$)`, 'gim');
/** A reference as compactTree writes it. */
const REF_RE = /^\(\+(\d+) #(k[0-9a-f]+)\)$/;
/** Anything that looks like a reference or a part of one (a mangled key, a lost parenthesis, a pack's `(+n in file)`). */
const REF_LIKE = /#k[0-9a-f]|\(\+\s*\d|\bin file\)/i;
/** Whether `text` may hold a reference, whole or mangled (expandTree reads only such files and the view's). */
export const mayHoldRef = (text: string): boolean => REF_LIKE.test(text);
const KEY_MIN = 8;

export interface Refs {
  /** Key (`k<hex>`) → the full list it stands for. */
  byKey: Map<string, string[]>;
  /** A compacted line → the line it was (a line moved or copied as it is comes back byte for byte). */
  lines: Map<string, string>;
  /** Lowercased first id → every list of the tree that starts with it (short ones too): a mangled reference's last hope. */
  byFirst: Map<string, string[][]>;
}

/** A reference expandTree could not resolve: its first id is kept, the rest of the list is in the base commit. */
export interface LostRef {
  path: string;
  first: string | null;
}

const hashOf = (list: readonly string[]): string => createHash('sha256').update(list.join(' ')).digest('hex');

/**
 * The view of `files` (path → text) with every long list as a reference, and the Refs that undo it. Deterministic: the
 * keys are the shortest hash prefix (at least 8 hex digits) that tells every distinct list of the tree apart.
 */
export function compactTree(files: ReadonlyMap<string, string>): { files: Map<string, string>; refs: Refs } {
  const lists = new Map<string, string[]>(); // full hash → list
  const byFirst = new Map<string, string[][]>();
  for (const text of files.values()) {
    for (const m of text.matchAll(LIST_RE)) {
      const list = m[1]!.split(' ');
      const h = hashOf(list);
      if (lists.has(h)) continue;
      lists.set(h, list);
      const f = list[0]!.toLowerCase();
      const same = byFirst.get(f);
      if (same) same.push(list);
      else byFirst.set(f, [list]);
    }
  }
  let len = KEY_MIN;
  const long = [...lists.keys()].filter((h) => lists.get(h)!.length > SHORT_LIST);
  while (len < 64 && new Set(long.map((h) => h.slice(0, len))).size < long.length) len++;
  const byKey = new Map<string, string[]>();
  const lines = new Map<string, string>();
  const out = new Map<string, string>();
  for (const [path, text] of files) {
    if (!text.includes(MARK) && !REF_LIKE.test(text)) {
      out.set(path, text);
      continue;
    }
    const view = text.split('\n').map((line) => {
      if (!line.includes(MARK)) {
        if (REF_LIKE.test(line) && !lines.has(line)) lines.set(line, line);
        return line;
      }
      const short = line.replace(LIST_RE, (whole, raw: string) => {
        const list = raw.split(' ');
        if (list.length <= SHORT_LIST) return whole;
        const key = `k${hashOf(list).slice(0, len)}`;
        byKey.set(key, list);
        return `${MARK}${list[0]} (+${list.length - 1} #${key})`;
      });
      // A line the session leaves as it is comes back as it was, also one that already looked like a reference.
      if (short !== line) lines.set(short, line);
      else if (REF_LIKE.test(line) && !lines.has(line)) lines.set(line, line);
      return short;
    }).join('\n');
    out.set(path, view);
  }
  return { files: out, refs: { byKey, lines, byFirst } };
}

/** A whole list for a reference: by its key, else by the id before it when that id starts one list (of `count` others). */
function resolve(refs: Refs, key: string | null, count: number | null, prev: string | null): string[] | null {
  const byKey = key === null ? undefined : refs.byKey.get(key);
  if (byKey) return byKey;
  if (prev === null) return null;
  const all = refs.byFirst.get(prev.toLowerCase()) ?? [];
  const fit = count === null ? all : all.filter((l) => l.length - 1 === count);
  return fit.length === 1 ? fit[0]! : null;
}

const isId = (t: string | undefined): t is string => t !== undefined && UUID_ONLY.test(t);

/** One list's text, its references expanded; `lost` gets the first id of each that could not be. */
function expandList(seg: string, refs: Refs, lost: (first: string | null) => void): string {
  if (!REF_LIKE.test(seg)) return seg;
  const tokens = seg.split(' ');
  const items: string[][] = []; // each: a list, a lone id, or a word kept as it is
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (!REF_LIKE.test(t)) {
      if (t !== '') items.push([t]);
      continue;
    }
    // A reference: `(+n #k…)` as written, or the pieces of a mangled one, up to its closing parenthesis.
    let text = t;
    while (!text.endsWith(')') && i + 1 < tokens.length && !isId(tokens[i + 1])) text += ` ${tokens[++i]}`;
    const strict = REF_RE.exec(text);
    const n = strict?.[1] ?? /\(\+\s*(\d+)/.exec(text)?.[1];
    const last = items.at(-1);
    const prev = last?.length === 1 && isId(last[0]) ? last[0] : null;
    const list = resolve(refs, strict?.[2] ?? null, n === undefined ? null : Number(n), prev);
    if (list === null) {
      lost(prev);
      continue; // the id before it stays; the broken reference goes
    }
    if (prev !== null && prev.toLowerCase() === list[0]!.toLowerCase()) items.pop();
    items.push(list);
  }
  // The union, in order: an id an earlier item already gave is dropped; an item's own repeats stay as they were.
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    for (const id of item) if (!isId(id) || !seen.has(id.toLowerCase())) out.push(id);
    for (const id of item) if (isId(id)) seen.add(id.toLowerCase());
  }
  return out.join(' ');
}

const LOOSE_RE = new RegExp(`(?:(${UUID}) )?\\(\\+(\\d+) #(k[0-9a-f]+)\\)`, 'gi');

/** Text outside any list: a reference as written comes back as its list where it stands; prose is left alone. */
function expandLoose(text: string, refs: Refs, lost: (first: string | null) => void): string {
  if (!REF_LIKE.test(text)) return text;
  return text.replace(LOOSE_RE, (_, prev: string | undefined, n: string, key: string) => {
    const list = resolve(refs, key, Number(n), prev ?? null);
    if (list === null) {
      lost(prev ?? null);
      return prev ?? '';
    }
    const p = prev?.toLowerCase();
    if (prev === undefined || p === list[0]!.toLowerCase()) return list.join(' ');
    return [prev, ...list.filter((id) => id.toLowerCase() !== p)].join(' ');
  });
}

/** A line of the edited view, back to full lists (see expandTree). */
function expandLine(line: string, refs: Refs, lost: (first: string | null) => void): string {
  const was = refs.lines.get(line);
  if (was !== undefined) return was;
  if (!REF_LIKE.test(line)) return line;
  // Each list runs from the mark to the next ` · ` field or the end of the line.
  let out = '';
  let at = 0;
  for (;;) {
    const m = line.indexOf(MARK, at);
    if (m < 0) return out + expandLoose(line.slice(at), refs, lost);
    out += expandLoose(line.slice(at, m), refs, lost);
    const from = m + MARK.length;
    const next = line.indexOf(' · ', from);
    const end = next < 0 ? line.length : next;
    const ids = expandList(line.slice(from, end), refs, lost);
    if (ids !== '') out += MARK + ids; // a list left with nothing is no citation: the mark goes with it (reported)
    at = end;
  }
}

/**
 * `edited` (path → text, the view after the session) with its full lists back. `view` is what compactTree gave the
 * session: a file still equal to it comes back as `original` gave it, byte for byte. Returns the texts and the
 * references that could not be resolved.
 */
export function expandTree(edited: ReadonlyMap<string, string>, refs: Refs, view?: ReadonlyMap<string, string>,
  original?: ReadonlyMap<string, string>): { files: Map<string, string>; lost: LostRef[] } {
  const files = new Map<string, string>();
  const lost: LostRef[] = [];
  for (const [path, text] of edited) {
    const before = original?.get(path);
    if (before !== undefined && view?.get(path) === text) {
      files.set(path, before);
      continue;
    }
    files.set(path, text.split('\n').map((l) => expandLine(l, refs, (first) => lost.push({ path, first }))).join('\n'));
  }
  return { files, lost };
}

/**
 * memory_get's default form of a file's text (D-436): each list of more than SHORT_LIST ids as its first id and the
 * count of the others, `(+<n> in file)` as the packs show it (D-395). `hidden`: the ids left out.
 */
export function compactShown(text: string): { text: string; hidden: number } {
  let hidden = 0;
  const out = text.replace(LIST_RE, (whole, raw: string) => {
    const list = raw.split(' ');
    if (list.length <= SHORT_LIST) return whole;
    hidden += list.length - 1;
    return `${MARK}${list[0]} (+${list.length - 1} in file)`;
  });
  return { text: out, hidden };
}
