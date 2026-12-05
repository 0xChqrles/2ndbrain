// Interaction-mode cards and the reply validator (ARCHITECTURE.md §5.7, D-13; issue #30). Pure code: no DB, no model.
//
// A mode card is `system/modes/<id>.md`: a frontmatter of YAML flow syntax with the machine-checkable parts, then the
// prompt text appended to the agent's system prompt for that turn. The validator checks a reply against the machine
// parts (length, one question per turn, the review objection count) and says what failed, so the caller can ask the
// model to redo the reply once.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

export const MODES = ['quick', 'discuss', 'explore', 'review', 'brainstorm', 'socratic', 'decide', 'plan'] as const;
export type ModeId = (typeof MODES)[number];
export const DEFAULT_MODE: ModeId = 'discuss';

export const ModeCard = z.object({
  id: z.enum(MODES),
  response: z.object({ max_words: z.number().int().positive().nullable(), one_question_per_turn: z.boolean() }),
  challenge_policy: z.union([z.string(), z.object({ adversarial: z.object({ min_objections: z.number().int().min(1) }) })]),
  teaching_policy: z.string().nullable(),
  exit: z.array(z.string()),
});
export type ModeCard = z.infer<typeof ModeCard> & { prompt: string };

// ─────────────────────────────── a small YAML-flow parser ───────────────────────────────
// Enough for mode cards: `key: value` lines, values being scalars, `{k: v, …}` maps or `[a, "b", …]` lists, with
// `#` comments. Anything else is an error, so a card can't silently mean something other than it says.

function stripComment(line: string): string {
  let q: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") q = c;
    else if (c === '#') return line.slice(0, i);
  }
  return line;
}

class FlowParser {
  i = 0;
  readonly s: string;
  constructor(s: string) { this.s = s; }
  ws(): void { while (this.i < this.s.length && /\s/.test(this.s[this.i] ?? '')) this.i++; }
  value(): unknown {
    this.ws();
    const c = this.s[this.i];
    if (c === '{') return this.map();
    if (c === '[') return this.list();
    if (c === '"' || c === "'") return this.quoted();
    return this.scalar();
  }
  map(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    this.i++; this.ws();
    if (this.s[this.i] === '}') { this.i++; return out; }
    for (;;) {
      this.ws();
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(this.s.slice(this.i));
      if (!m) throw new Error(`mode card: bad key at ${this.i}`);
      this.i += m[0].length; this.ws();
      if (this.s[this.i] !== ':') throw new Error(`mode card: expected ':' at ${this.i}`);
      this.i++;
      out[m[0]] = this.value(); this.ws();
      const c = this.s[this.i++];
      if (c === '}') return out;
      if (c !== ',') throw new Error(`mode card: expected ',' or '}' at ${this.i - 1}`);
    }
  }
  list(): unknown[] {
    const out: unknown[] = [];
    this.i++; this.ws();
    if (this.s[this.i] === ']') { this.i++; return out; }
    for (;;) {
      out.push(this.value()); this.ws();
      const c = this.s[this.i++];
      if (c === ']') return out;
      if (c !== ',') throw new Error(`mode card: expected ',' or ']' at ${this.i - 1}`);
    }
  }
  quoted(): string {
    const q = this.s[this.i++];
    const start = this.i;
    while (this.i < this.s.length && this.s[this.i] !== q) this.i++;
    if (this.i >= this.s.length) throw new Error('mode card: unterminated string');
    return this.s.slice(start, this.i++);
  }
  scalar(): unknown {
    const m = /^[^,}\]]*/.exec(this.s.slice(this.i));
    const raw = (m?.[0] ?? '').trim();
    this.i += m?.[0].length ?? 0;
    if (raw === 'null' || raw === '~' || raw === '') return null;
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
    return raw;
  }
}

export function parseFlowYaml(text: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const line of text.split('\n')) {
    const l = stripComment(line).trim();
    if (l === '') continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(l);
    if (!m) throw new Error(`mode card: bad line "${l.slice(0, 40)}"`);
    const p = new FlowParser(m[2] ?? '');
    out[m[1] ?? ''] = p.value();
    p.ws();
    if (p.i !== p.s.length) throw new Error(`mode card: trailing text after ${m[1]}`);
  }
  return out;
}

/** True when every `{`/`[` outside quotes is closed. */
function flowClosed(s: string): boolean {
  let depth = 0;
  let q: string | null = null;
  for (const c of s) {
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") q = c;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') depth--;
  }
  return depth <= 0;
}

/**
 * parseFlowYaml plus one level of sections (system/models.yaml): a top-level `name:` with no value opens a section
 * whose indented `key: value` lines make a map, and a flow value whose brackets are still open continues on the next
 * lines. Duplicate keys, an indented line outside a section and an empty section are errors.
 */
export function parseFlowYamlSections(text: string, what: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let section: Record<string, unknown> | null = null;
  const lines = text.split('\n');
  for (let n = 0; n < lines.length; n++) {
    const line = stripComment(lines[n] ?? '');
    if (line.trim() === '') continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(line.trim());
    if (!m) throw new Error(`${what}: bad line ${n + 1} "${line.trim().slice(0, 40)}"`);
    const key = m[1] ?? '';
    let value = m[2] ?? '';
    while (!flowClosed(value) && n + 1 < lines.length) value += ` ${stripComment(lines[++n] ?? '').trim()}`;
    const parse = (): unknown => {
      const p = new FlowParser(value);
      const v = p.value();
      p.ws();
      if (p.i !== p.s.length) throw new Error(`${what}: trailing text after ${key}`);
      return v;
    };
    const target: Record<string, unknown> = /^\s/.test(line) ? (section ?? (() => { throw new Error(`${what}: indented line ${n + 1} outside a section`); })()) : out;
    if (Object.hasOwn(target, key)) throw new Error(`${what}: duplicate key ${key}`);
    if (target === out) {
      if (section && Object.keys(section).length === 0) throw new Error(`${what}: empty section before ${key}`);
      section = null;
      if (value.trim() === '') { section = {}; out[key] = section; continue; }
    } else if (value.trim() === '') throw new Error(`${what}: ${key} has no value`);
    target[key] = parse();
  }
  if (section && Object.keys(section).length === 0) throw new Error(`${what}: empty section at the end`);
  return out;
}

export function parseModeCard(markdown: string): ModeCard {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(markdown);
  if (!m) throw new Error('mode card: no frontmatter');
  const card = ModeCard.parse(parseFlowYaml(m[1] ?? ''));
  const prompt = (m[2] ?? '').trim();
  if (prompt === '' || /^TODO\b/m.test(prompt)) throw new Error(`mode card ${card.id}: no prompt text`);
  return { ...card, prompt };
}

export function isMode(id: string): id is ModeId {
  return (MODES as readonly string[]).includes(id);
}

export function loadModeCard(id: string, systemDir: string): ModeCard {
  if (!isMode(id)) throw new Error(`unknown mode: ${id} (one of ${MODES.join(', ')})`);
  const card = parseModeCard(readFileSync(join(systemDir, 'modes', `${id}.md`), 'utf8'));
  if (card.id !== id) throw new Error(`mode card ${id}.md declares id ${card.id}`);
  return card;
}

// ─────────────────────────────── the reply validator ───────────────────────────────

export interface ReplyProblem {
  rule: 'max_words' | 'one_question_per_turn' | 'min_objections';
  detail: string;
}

/** Words as a reader counts them: code blocks count as one word each, citations as one. */
export function wordCount(text: string): number {
  return text.replace(/```[\s\S]*?```/g, ' code ').split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

/** Questions asked: sentences ending in `?` outside code. */
export function questionCount(text: string): number {
  return (text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, ' ').match(/[^.!?\n]*\?+/g) ?? [])
    .filter((q) => /[\p{L}]/u.test(q)).length;
}

/**
 * Objections in a review reply: the numbered or bulleted items after a line that starts with "Objections"
 * (markdown emphasis and a heading marker allowed), up to the next line that is neither an item, its continuation
 * nor blank.
 */
export function objectionCount(text: string): number {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^\s*(?:#{1,6}\s*)?[*_]*objections?[*_]*\s*:?[*_]*\s*$/i.test(l)
    || /^\s*(?:#{1,6}\s*)?[*_]*objections?[*_]*\s*:/i.test(l));
  if (start < 0) return 0;
  let n = 0;
  for (const l of lines.slice(start + 1)) {
    if (/^\s*(?:\d+[.)]|[-*•])\s+\S/.test(l)) n++;
    else if (l.trim() === '' || (n > 0 && /^\s{2,}\S/.test(l))) continue;
    else if (n > 0) break;
  }
  return n;
}

/** What a reply gets wrong against its mode card's machine parts (empty: fine). */
export function validateReply(card: Pick<ModeCard, 'response' | 'challenge_policy'>, text: string): ReplyProblem[] {
  const out: ReplyProblem[] = [];
  const max = card.response.max_words;
  if (max !== null) {
    const n = wordCount(text);
    if (n > max) out.push({ rule: 'max_words', detail: `${n} words; the limit is ${max}` });
  }
  if (card.response.one_question_per_turn) {
    const q = questionCount(text);
    if (q !== 1) out.push({ rule: 'one_question_per_turn', detail: `${q} questions; ask exactly one` });
  }
  const cp = card.challenge_policy;
  if (typeof cp === 'object') {
    const need = cp.adversarial.min_objections;
    const n = objectionCount(text);
    if (n < need) out.push({ rule: 'min_objections', detail: `${n} objections listed under "Objections:"; at least ${need} are needed` });
  }
  return out;
}

/** The redo instruction for a reply that failed validation (said to the model, once). */
export function redoInstruction(card: Pick<ModeCard, 'id'>, problems: readonly ReplyProblem[]): string {
  return `Your previous reply does not follow the ${card.id} mode: ${problems.map((p) => p.detail).join('; ')}. `
    + 'Write the reply again, fixing exactly that, and nothing else.';
}
