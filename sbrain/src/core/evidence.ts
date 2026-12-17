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
//                 its first id, or its whole list when that id names one list; whatever cannot be undone losslessly
//                 (a broken key, words inside a list, a reference outside one, a list dropped behind its first id) is
//                 reported for "To check"
//   expandStray   the same for a reference that reached a file after expandTree (a report's text), before the commit
//   compactShown  memory_get's default form: `<first id> (+<n> in file)`, as the packs show it (D-395)
//
// The hash makes a reference the same in every file and its key unguessable by a slip of the model: a key that is not
// in the Refs is never taken for another list.

import { createHash } from 'node:crypto';

/** Lists of at most this many ids stay as they are [ASSUMPTION: short enough to read and edit]. */
export const SHORT_LIST = 5;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const MARK = ' · evidence ';
/** A list of ids after the mark, up to the next ` · ` field or the end of the line. */
const LIST_RE = new RegExp(` · evidence ((?:${UUID} )*${UUID})(?= · |$)`, 'gim');
/** Anything that looks like a reference or a part of one (a mangled key, a lost parenthesis, a pack's `(+n in file)`). */
const REF_LIKE = /#k[0-9a-f]|\(\+\s*\d|\bin file\)/i;
/** A pack's form of a long list (D-395) inside a citation. */
const PACK_RE = new RegExp(` · evidence (?:${UUID} )*${UUID} \\(\\+\\d+ in file\\)`, 'i');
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
  /** The hash of every list of the tree: a citation that is one was not left behind by a dropped reference. */
  known: Set<string>;
  /** The hex digits of a key. */
  keyLen: number;
}

/**
 * What expandTree reports for "To check" (none of it is ever silent):
 *   broken   a reference it could not resolve: its first id is kept, the rest of the list is in the base commit
 *   words    words inside a citation list that held a reference: removed, the ids on both sides joined
 *   outside  a reference outside any citation list: its ids put where it stood
 *   dropped  a statement kept a long list's first id without its reference, and which list it was is not known
 */
export interface LostRef {
  path: string;
  first: string | null;
  kind: 'broken' | 'words' | 'outside' | 'dropped';
}

type Report = (first: string | null, kind: LostRef['kind']) => void;
/** How many times each key's list was put back in a file. */
type Used = Map<string, number>;
const bump = (used: Used, key: string): void => { used.set(key, (used.get(key) ?? 0) + 1); };

const hashOf = (list: readonly string[]): string => createHash('sha256').update(list.join(' ')).digest('hex');
const lower = (id: string): string => id.toLowerCase();

/**
 * The view of `files` (path → text) with every long list as a reference, and the Refs that undo it. Deterministic: the
 * keys are the shortest hash prefix (at least 8 hex digits) that tells every distinct list of the tree apart. A pack's
 * `(+n in file)` that a session copied into a file (D-395) is repaired in the view when its first id and count name one
 * list; `repaired` lists those files, which therefore never come back as they were.
 */
export function compactTree(files: ReadonlyMap<string, string>): { files: Map<string, string>; refs: Refs; repaired: Set<string> } {
  const lists = new Map<string, string[]>(); // full hash → list
  const byFirst = new Map<string, string[][]>();
  for (const text of files.values()) {
    for (const m of text.matchAll(LIST_RE)) {
      const list = m[1]!.split(' ');
      const h = hashOf(list);
      if (lists.has(h)) continue;
      lists.set(h, list);
      const f = lower(list[0]!);
      const same = byFirst.get(f);
      if (same) same.push(list);
      else byFirst.set(f, [list]);
    }
  }
  const long = [...lists.keys()].filter((h) => lists.get(h)!.length > SHORT_LIST);
  let len = KEY_MIN;
  while (len < 64 && new Set(long.map((h) => h.slice(0, len))).size < long.length) len++;
  const refs: Refs = { byKey: new Map(), lines: new Map(), byFirst, keyLen: len, known: new Set(lists.keys()) };
  const { byKey, lines } = refs;
  const repaired = new Set<string>();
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
      let full = line;
      if (PACK_RE.test(line)) {
        let bad = false;
        const [body, cr] = splitCr(line);
        const fixed = expandLine(body, { ...refs, lines: new Map() }, () => { bad = true; }, new Map()) + cr;
        if (!bad && fixed !== line) {
          full = fixed;
          repaired.add(path);
        }
      }
      const short = full.replace(LIST_RE, (whole, raw: string) => {
        const split = raw.split(' ');
        if (split.length <= SHORT_LIST) return whole;
        const h = hashOf(split);
        const key = `k${h.slice(0, len)}`;
        byKey.set(key, lists.get(h) ?? split);
        return `${MARK}${split[0]} (+${split.length - 1} #${key})`;
      });
      // A line the session leaves as it is comes back as it was, also one that already looked like a reference.
      if (short !== line) lines.set(short, full);
      else if (REF_LIKE.test(line) && !lines.has(line)) lines.set(line, line);
      return short;
    }).join('\n');
    out.set(path, view);
  }
  return { files: out, refs, repaired };
}

/** A whole list for a reference: by its key, else by the id before it when that id starts one list (of `count` others). */
function resolve(refs: Refs, key: string | null, count: number | null, prev: string | null): { list: string[]; key: string } | null {
  const byKey = key === null ? undefined : refs.byKey.get(lower(key));
  if (byKey) return { list: byKey, key: lower(key!) };
  if (prev === null) return null;
  const all = refs.byFirst.get(lower(prev)) ?? [];
  const fit = count === null ? all : all.filter((l) => l.length - 1 === count);
  return fit.length === 1 ? { list: fit[0]!, key: `k${hashOf(fit[0]!).slice(0, refs.keyLen)}` } : null;
}

const splitCr = (line: string): [string, string] => (line.endsWith('\r') ? [line.slice(0, -1), '\r'] : [line, '']);
/** An id, with punctuation around it (`A0,`, `(A0)`, `A0.`). */
const ID_IN = new RegExp(`^[^0-9a-z]*(${UUID})[^0-9a-z]*$`, 'i');
const ID_LEAD = new RegExp(`^[^0-9a-z]*(${UUID})`, 'i');
const ID_ANY = new RegExp(UUID, 'i');
const ID_ALL = new RegExp(UUID, 'gi');
const KEY_IN = /#(k[0-9a-f]{8,})/i;
const KEY_ANY = /#k[0-9a-f]{8,}/i;
const KEYS = /#(k[0-9a-f]{8,})\)/gi;
const WORDY = /[\p{L}\p{N}]/u;

/** One list's text, its references expanded (see expandTree); `used` gets the key of each list put back. */
function expandList(seg: string, refs: Refs, report: Report, used: Used): string {
  if (!REF_LIKE.test(seg)) return seg;
  const tokens = seg.split(' ');
  const items: string[][] = []; // each: a list or a lone id
  let words = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (!REF_LIKE.test(t)) {
      const id = ID_IN.exec(t)?.[1];
      if (id !== undefined) items.push([id]);
      else if (WORDY.test(t)) words = true; // a word is never part of a citation; punctuation goes silently
      continue;
    }
    // A reference: `(+n #k…)` as written, or the pieces of a mangled one, up to its closing parenthesis.
    let text = t;
    while (!text.includes(')') && i + 1 < tokens.length && !ID_IN.test(tokens[i + 1]!)) text += ` ${tokens[++i]}`;
    const lead = ID_LEAD.exec(text)?.[1];
    if (lead !== undefined) items.push([lead]); // `A0(+9 …`
    const close = text.lastIndexOf(')');
    const tail = close < 0 ? '' : text.slice(close + 1); // `),` `).` `\r`: kept out of the key
    const n = /\(\+\s*(\d+)/.exec(text)?.[1];
    const last = items.at(-1);
    const prev = last?.length === 1 ? last[0]! : null;
    const hit = resolve(refs, KEY_IN.exec(text)?.[1] ?? null, n === undefined ? null : Number(n), prev);
    if (hit === null) report(prev, 'broken'); // the id before it stays; the broken reference goes
    else {
      bump(used, hit.key);
      if (prev !== null && lower(prev) === lower(hit.list[0]!)) items.pop();
      items.push(hit.list);
    }
    const after = ID_ANY.exec(tail)?.[0];
    if (after !== undefined) items.push([after]);
    else if (WORDY.test(tail)) words = true;
  }
  // The union, in order: an id an earlier item already gave is dropped; an item's own repeats stay as they were.
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    for (const id of item) if (!seen.has(lower(id))) out.push(id);
    for (const id of item) seen.add(lower(id));
  }
  if (words) report(out[0] ?? null, 'words');
  return out.join(' ');
}

const LOOSE_RE = new RegExp(`(?:(${UUID}) )?\\(\\+(\\d+) #(k[0-9a-f]+)\\)`, 'gi');
/** What is left of a reference once the whole ones are expanded: a key that resolved to nothing. */
const STRAY_RE = /(?:\(\+\s*\d+\s*)?#k[0-9a-f]{8,}\)?/gi;

/** Text outside any list: a reference comes back as its list where it stands (reported); prose is left alone. */
function expandLoose(text: string, refs: Refs, report: Report, used: Used): string {
  if (!REF_LIKE.test(text)) return text;
  const out = text.replace(LOOSE_RE, (whole, prev: string | undefined, n: string, key: string) => {
    const hit = resolve(refs, key, Number(n), prev ?? null);
    if (hit === null) return whole; // removed below, with the other strays
    bump(used, hit.key);
    report(hit.list[0]!, 'outside');
    const p = prev === undefined ? undefined : lower(prev);
    if (p === undefined || p === lower(hit.list[0]!)) return hit.list.join(' ');
    return [prev, ...hit.list.filter((id) => lower(id) !== p)].join(' ');
  });
  return out.replace(STRAY_RE, () => {
    report(null, 'broken');
    return '';
  });
}

/** Each list of a line (from the mark to the next ` · ` field or the end) through `list`, the rest through `prose`. */
function mapLine(line: string, list: (seg: string) => string, prose: (text: string) => string): string {
  let out = '';
  let at = 0;
  for (;;) {
    const m = line.indexOf(MARK, at);
    if (m < 0) return out + prose(line.slice(at));
    out += prose(line.slice(at, m));
    const from = m + MARK.length;
    const next = line.indexOf(' · ', from);
    const end = next < 0 ? line.length : next;
    const ids = list(line.slice(from, end));
    if (ids !== '') out += MARK + ids; // a list left with nothing is no citation: the mark goes with it (reported)
    at = end;
  }
}

/** An edited line (without its `\r`), back to full lists (see expandTree). */
function expandLine(line: string, refs: Refs, report: Report, used: Used): string {
  if (!REF_LIKE.test(line)) return line;
  return mapLine(line, (seg) => expandList(seg, refs, report, used), (text) => expandLoose(text, refs, report, used));
}

/** A line made of a reference, or of a citation holding one, that a reflow moved off the line it belongs to. */
const CONTINUES = /^\s*(?:\(\+\s*\d|#k[0-9a-f]|· evidence )/i;
const endsInList = (line: string): boolean => {
  const m = line.lastIndexOf(MARK);
  return m >= 0 && !line.includes(' · ', m + MARK.length);
};

/** One file of the edited view, back to full lists; `view`, when given, is the file as the session got it. */
function expandFile(text: string, refs: Refs, report: Report, view: string | undefined): string {
  const used: Used = new Map();
  // A reference wrapped onto a line of its own goes back to the end of the line it continues.
  const joined: string[] = [];
  for (const line of text.split('\n')) {
    const prev = joined.at(-1);
    if (prev !== undefined && !refs.lines.has(line) && REF_LIKE.test(line) && CONTINUES.test(line)) {
      const own = line.trimStart().startsWith('·');
      if (own ? prev.trim() !== '' && !prev.includes(MARK) : endsInList(prev)) {
        const [body, cr] = splitCr(prev);
        joined[joined.length - 1] = `${body} ${splitCr(line)[0].trim()}${cr}`;
        continue;
      }
    }
    joined.push(line);
  }
  const edited: number[] = [];
  const out = joined.map((line, i) => {
    const was = refs.lines.get(line);
    if (was !== undefined) {
      for (const m of line.matchAll(KEYS)) bump(used, lower(m[1]!));
      return was;
    }
    const [body, cr] = splitCr(line);
    if (body.includes(MARK)) edited.push(i);
    return expandLine(body, refs, report, used) + cr;
  });
  // A reference the session dropped while the statement kept its first id: the list back when nothing else could have
  // put that id there (the citation is no list of the tree, and no other missing list starts with it), else reported.
  if (view !== undefined) {
    const shown: Used = new Map();
    for (const m of view.matchAll(KEYS)) bump(shown, lower(m[1]!));
    const missing = [...shown].filter(([key, times]) => (used.get(key) ?? 0) < times && refs.byKey.has(key)).map(([key]) => refs.byKey.get(key)!);
    const starting = new Map<string, number>();
    for (const list of missing) bump(starting, lower(list[0]!));
    const idsOf = missing.length === 0 ? new Map<number, Set<string>>()
      : new Map(edited.map((i) => [i, new Set((out[i]!.match(ID_ALL) ?? []).map(lower))]));
    for (const list of missing) {
      const first = lower(list[0]!);
      const rest = new Set(list.slice(1).map(lower));
      for (const i of edited) {
        const has = idsOf.get(i)!;
        if (!has.has(first) || list.some((id, k) => k > 0 && has.has(lower(id)))) continue;
        const [body, cr] = splitCr(out[i]!);
        out[i] = mapLine(body, (seg) => {
          const ids = seg.split(' ');
          if (!ids.some((id) => lower(id) === first) || ids.some((id) => rest.has(lower(id)))) return seg;
          if (starting.get(first)! > 1 || refs.known.has(hashOf(ids))) {
            report(list[0]!, 'dropped');
            return seg;
          }
          for (const id of list) has.add(lower(id));
          return ids.flatMap((id) => (lower(id) === first ? list : [id])).join(' ');
        }, (t) => t) + cr;
      }
    }
  }
  return out.join('\n');
}

/**
 * `edited` (path → text, the view after the session) with its full lists back, before anything parses evidence or
 * commits. `view` is what compactTree gave the session: a file still equal to it comes back as `original` gave it, byte
 * for byte (leave a repaired file out of `original`). Elsewhere a line left as it was, moved or copied comes back as it
 * was; a reference becomes its list (two on a line: the union in order, no duplicate; ids after one stay); a reference
 * wrapped onto its own line joins the line it continues; a statement that kept a long list's first id without its
 * reference gets the list back. What cannot be done losslessly is reported (LostRef), never silent.
 */
export function expandTree(edited: ReadonlyMap<string, string>, refs: Refs, view?: ReadonlyMap<string, string>,
  original?: ReadonlyMap<string, string>): { files: Map<string, string>; lost: LostRef[] } {
  const files = new Map<string, string>();
  const lost: LostRef[] = [];
  for (const [path, text] of edited) {
    const before = original?.get(path);
    const seen = view?.get(path);
    if (before !== undefined && seen === text) files.set(path, before);
    else files.set(path, expandFile(text, refs, (first, kind) => lost.push({ path, first, kind }), seen));
  }
  return { files, lost };
}

/**
 * The last pass before a commit: a reference that reached a file after expandTree (a sleep entry's or a retrospective
 * finding's text, which code writes into journal/ and archive/) is expanded or removed, and reported like expandTree's.
 */
export function expandStray(files: ReadonlyMap<string, string>, refs: Refs): { files: Map<string, string>; lost: LostRef[] } {
  const out = new Map<string, string>();
  const lost: LostRef[] = [];
  for (const [path, text] of files) {
    const report: Report = (first, kind) => lost.push({ path, first, kind });
    out.set(path, text.split('\n').map((line) => {
      if (!KEY_ANY.test(line)) return line;
      const was = refs.lines.get(line);
      if (was !== undefined) return was;
      const [body, cr] = splitCr(line);
      return expandLine(body, refs, report, new Map()) + cr;
    }).join('\n'));
  }
  return { files: out, lost };
}

/** Whether a text holds a reference's key (expandStray reads only such files). */
export const holdsKey = (text: string): boolean => KEY_ANY.test(text);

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
