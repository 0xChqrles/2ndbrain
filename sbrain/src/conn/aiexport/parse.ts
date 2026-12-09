// The two vendors' export formats, read tolerantly (D-362). Neither publishes a schema [UNVERIFIED: the shapes below are
// what exports looked like in 2024–2026 per public write-ups, not a vendor contract]: every field is optional until
// used, unknown keys are ignored, and an item that cannot be read is skipped and counted, never fatal.
//
//   Claude   conversations.json (or split files): [{uuid, name, created_at, updated_at, chat_messages: [{uuid,
//            sender: human|assistant, text, content: [{type: text, text} | {type: tool_use, name} | …], created_at,
//            attachments: [{file_name, extracted_content}], files: [{file_name}]}]}]; projects.json: [{uuid, name,
//            description, prompt_template, docs: [{filename, content, created_at}]}]; memories.json; users.json.
//   ChatGPT  conversations.json (or conversations-000.json …): [{id | conversation_id, title, create_time, update_time
//            (epoch seconds), current_node, mapping: {node: {id, parent, children, message: {id, author: {role, name},
//            content: {content_type, parts | text | …}, create_time, metadata}}}}]; the active branch is the path from
//            current_node up to the root, reversed; user.json.

import { textId, type ExportFormat, type RawExportKind, type RawExportRole } from './raw.js';

/** One message (or document, memory, instructions) ready for a raw row, before the account is known. */
export interface ExportItem {
  kind: RawExportKind;
  conversation: { id: string; title: string | null };
  message: { id: string; role: RawExportRole; name: string | null; at: string; text: string };
}

/** What a conversation gave: its items, and what was left out, by reason. */
export interface ParsedConversation {
  id: string;
  items: ExportItem[];
  skipped: Record<string, number>;
}

/** A ChatGPT tool output is kept only when it is text and this short (a search result page, a code run's output). */
export const TOOL_TEXT_MAX = 2_000;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const bump = (s: Record<string, number>, k: string): void => { s[k] = (s[k] ?? 0) + 1; };

/** A timestamp as ISO 8601 (UTC, milliseconds): an ISO string (any fraction), or epoch seconds (milliseconds if huge). */
export function isoOf(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    const d = new Date(v > 1e12 ? v : v * 1000);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof v === 'string' && v.length > 0) {
    if (/^\d+(\.\d+)?$/.test(v)) return isoOf(Number(v));
    const d = new Date(v.replace(/(\.\d{3})\d+/, '$1'));
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

// ─────────────────────────────── Claude ───────────────────────────────

/** The text of a Claude message: its text blocks (and the tools it used), else `text`; then its attachments. */
function claudeText(m: Obj): string {
  const blocks: string[] = [];
  if (Array.isArray(m['content'])) {
    for (const b of m['content']) {
      if (!isObj(b)) continue;
      if (b['type'] === 'text' && typeof b['text'] === 'string') blocks.push(b['text']);
      else if (b['type'] === 'tool_use' && str(b['name'])) blocks.push(`[tool: ${String(b['name'])}]`);
    }
  }
  let text = blocks.join('\n\n').trim();
  if (text === '' && typeof m['text'] === 'string') text = m['text'].trim();
  const extra: string[] = [];
  for (const a of Array.isArray(m['attachments']) ? m['attachments'] : []) {
    if (!isObj(a)) continue;
    const name = str(a['file_name']) ?? 'attachment';
    const content = typeof a['extracted_content'] === 'string' ? a['extracted_content'].trim() : '';
    extra.push(content === '' ? `[attachment: ${name}]` : `[attachment: ${name}]\n${content}`);
  }
  for (const f of Array.isArray(m['files']) ? m['files'] : []) {
    const name = isObj(f) ? str(f['file_name']) : null;
    if (name) extra.push(`[file: ${name}]`);
  }
  return [text, ...extra].filter((x) => x !== '').join('\n\n');
}

/** One Claude conversation; null when it is not one (no uuid, no message list). */
export function parseClaudeConversation(v: unknown): ParsedConversation | null {
  if (!isObj(v)) return null;
  const id = str(v['uuid']) ?? str(v['id']);
  const messages = v['chat_messages'] ?? v['messages'];
  if (!id || !Array.isArray(messages)) return null;
  const title = str(v['name']) ?? str(v['title']);
  const convAt = isoOf(v['created_at']) ?? isoOf(v['updated_at']);
  const out: ParsedConversation = { id, items: [], skipped: {} };
  for (const m of messages) {
    if (!isObj(m)) { bump(out.skipped, 'malformed'); continue; }
    const mid = str(m['uuid']) ?? str(m['id']);
    const sender = m['sender'] ?? m['role'];
    const role: RawExportRole | null = sender === 'human' || sender === 'user' ? 'owner' : sender === 'assistant' ? 'assistant' : null;
    const at = isoOf(m['created_at']) ?? isoOf(m['updated_at']) ?? convAt;
    if (!mid || !role || !at) { bump(out.skipped, 'malformed'); continue; }
    const text = claudeText(m);
    if (text === '') { bump(out.skipped, 'empty'); continue; }
    out.items.push({ kind: 'chat', conversation: { id, title }, message: { id: mid, role, name: null, at, text } });
  }
  return out;
}

/** Claude's projects: a card (name, description, instructions; the owner's words) and each knowledge document. */
export function parseClaudeProject(v: unknown, fallbackAt: string): ParsedConversation | null {
  if (!isObj(v)) return null;
  const uuid = str(v['uuid']) ?? str(v['id']);
  if (!uuid) return null;
  const name = str(v['name']) ?? 'Untitled project';
  const id = `project:${uuid}`;
  const title = `Project: ${name}`;
  const at = isoOf(v['updated_at']) ?? isoOf(v['created_at']) ?? fallbackAt;
  const out: ParsedConversation = { id, items: [], skipped: {} };
  const description = typeof v['description'] === 'string' ? v['description'].trim() : '';
  const prompt = typeof v['prompt_template'] === 'string' ? v['prompt_template'].trim() : '';
  if (description !== '' || prompt !== '') {
    const text = [`Project ${name}`, description, prompt === '' ? '' : `Instructions:\n${prompt}`].filter((x) => x !== '').join('\n\n');
    out.items.push({ kind: 'instructions', conversation: { id, title }, message: { id: `card:${textId(text)}`, role: 'owner', name: null, at, text } });
  }
  for (const d of Array.isArray(v['docs']) ? v['docs'] : []) {
    if (!isObj(d)) { bump(out.skipped, 'malformed'); continue; }
    const file = str(d['filename']) ?? str(d['file_name']) ?? str(d['name']) ?? 'document';
    const content = typeof d['content'] === 'string' ? d['content'].trim() : '';
    if (content === '') { bump(out.skipped, 'empty'); continue; }
    out.items.push({ kind: 'document', conversation: { id, title },
      message: { id: `doc:${textId(file, content)}`, role: 'document', name: file, at: isoOf(d['created_at']) ?? at,
        text: `Document ${file} (project ${name})\n\n${content}` } });
  }
  return out;
}

const UUIDISH = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A memory file (Claude's memories.json, a ChatGPT memory file): every string in it that says something (not an id),
 * one memory each, labelled by where it sits. The format is not documented, so nothing more is assumed.
 */
export function parseMemories(format: ExportFormat, v: unknown, at: string): ParsedConversation {
  const out: ParsedConversation = { id: 'memories', items: [], skipped: {} };
  const title = `${format === 'claude' ? 'Claude' : 'ChatGPT'} memory`;
  const walk = (x: unknown, path: string[]): void => {
    if (typeof x === 'string') {
      const t = x.trim();
      const last = path[path.length - 1] ?? '';
      if (t === '' || UUIDISH.test(t) || /(^|_)(uuid|id)$/i.test(last)) return;
      const label = path.filter((p) => !/^\d+$/.test(p)).join(' / ');
      const text = label === '' ? t : `${label}:\n${t}`;
      out.items.push({ kind: 'memory', conversation: { id: 'memories', title }, message: { id: textId(text), role: 'memory', name: null, at, text } });
      return;
    }
    if (Array.isArray(x)) { x.forEach((y, i) => walk(y, [...path, String(i)])); return; }
    if (isObj(x)) for (const [k, y] of Object.entries(x)) walk(y, [...path, k]);
  };
  walk(v, []);
  return out;
}

/** The owner's account id in users.json / user.json (`uuid`, `id` or `user_id` of the first user). */
export function accountOf(v: unknown): string | null {
  const u = Array.isArray(v) ? v.find(isObj) : v;
  if (!isObj(u)) return null;
  return str(u['uuid']) ?? str(u['id']) ?? str(u['user_id']) ?? str(u['account_uuid']);
}

// ─────────────────────────────── ChatGPT ───────────────────────────────

type Extracted = { text: string; kind: 'chat' } | { text: string; kind: 'instructions' | 'memory' } | { skip: string };

/** The text of a ChatGPT message's content, by content type; or why it is left out. */
function chatgptContent(c: unknown): Extracted {
  if (!isObj(c)) return { skip: 'malformed' };
  const type = str(c['content_type']) ?? 'unknown';
  const parts = Array.isArray(c['parts']) ? c['parts'] : null;
  const fromParts = (): string => (parts ?? []).map((p) => {
    if (typeof p === 'string') return p;
    if (!isObj(p)) return '';
    if (typeof p['text'] === 'string') return p['text']; // audio_transcription and the like
    if (p['content_type'] === 'image_asset_pointer') return '[image]';
    return '';
  }).filter((x) => x.trim() !== '').join('\n\n').trim();
  switch (type) {
    case 'text':
    case 'multimodal_text':
      return { text: fromParts(), kind: 'chat' };
    case 'code': {
      const t = typeof c['text'] === 'string' ? c['text'].trim() : '';
      return { text: t === '' ? '' : `\`\`\`${str(c['language']) && c['language'] !== 'unknown' ? String(c['language']) : ''}\n${t}\n\`\`\``, kind: 'chat' };
    }
    case 'execution_output':
      return { text: typeof c['text'] === 'string' ? c['text'].trim() : '', kind: 'chat' };
    case 'tether_quote': {
      const t = [str(c['title']), typeof c['text'] === 'string' ? c['text'].trim() : null].filter((x) => x).join('\n');
      return { text: t, kind: 'chat' };
    }
    case 'tether_browsing_display':
      return { text: typeof c['result'] === 'string' ? c['result'].trim() : '', kind: 'chat' };
    case 'user_editable_context': {
      // Custom instructions: what the owner told ChatGPT about themselves and how to answer.
      const profile = typeof c['user_profile'] === 'string' ? c['user_profile'].trim() : '';
      const how = typeof c['user_instructions'] === 'string' ? c['user_instructions'].trim() : '';
      const t = [profile, how].filter((x) => x !== '').join('\n\n');
      return t === '' ? { skip: 'empty' } : { text: `ChatGPT custom instructions\n\n${t}`, kind: 'instructions' };
    }
    case 'model_editable_context': {
      // The saved memory as the model saw it in this conversation.
      const t = typeof c['model_set_context'] === 'string' ? c['model_set_context'].trim() : '';
      return t === '' ? { skip: 'empty' } : { text: t, kind: 'memory' };
    }
    case 'thoughts':
    case 'reasoning_recap':
    case 'system_error':
      return { skip: `content:${type}` };
    default:
      if (parts) return { text: fromParts(), kind: 'chat' };
      if (typeof c['text'] === 'string') return { text: c['text'].trim(), kind: 'chat' };
      return { skip: `content:${type}` };
  }
}

/**
 * The active branch of a ChatGPT conversation tree: from `current_node` (else the newest leaf) up through `parent`
 * to the root, reversed. A cycle stops the walk. Nodes off the branch are counted, not read.
 */
export function activeBranch(mapping: Obj, current: string | null): { path: Obj[]; offBranch: number } {
  let start = current !== null && isObj(mapping[current]) ? current : null;
  if (start === null) {
    let best: { id: string; t: number } | null = null;
    for (const [id, n] of Object.entries(mapping)) {
      if (!isObj(n) || (Array.isArray(n['children']) && n['children'].length > 0)) continue;
      const msg = n['message'];
      const t = isObj(msg) && typeof msg['create_time'] === 'number' ? msg['create_time'] : 0;
      if (best === null || t > best.t || (t === best.t && id > best.id)) best = { id, t };
    }
    start = best?.id ?? null;
  }
  const path: Obj[] = [];
  const seen = new Set<string>();
  for (let id = start; id !== null && !seen.has(id);) {
    seen.add(id);
    const n = mapping[id];
    if (!isObj(n)) break;
    path.push(n);
    id = str(n['parent']);
  }
  path.reverse();
  const withMessage = Object.values(mapping).filter((n) => isObj(n) && isObj(n['message'])).length;
  return { path, offBranch: Math.max(0, withMessage - path.filter((n) => isObj(n['message'])).length) };
}

/** One ChatGPT conversation; null when it is not one (no id, no mapping). */
export function parseChatgptConversation(v: unknown): ParsedConversation | null {
  if (!isObj(v)) return null;
  const id = str(v['conversation_id']) ?? str(v['id']);
  const mapping = v['mapping'];
  if (!id || !isObj(mapping)) return null;
  const title = str(v['title']);
  const convAt = isoOf(v['create_time']) ?? isoOf(v['update_time']);
  const out: ParsedConversation = { id, items: [], skipped: {} };
  const { path, offBranch } = activeBranch(mapping, str(v['current_node']));
  if (offBranch > 0) out.skipped['off_branch'] = offBranch;
  for (const node of path) {
    const m = node['message'];
    if (m === null || m === undefined) continue; // the root
    if (!isObj(m)) { bump(out.skipped, 'malformed'); continue; }
    const mid = str(m['id']) ?? str(node['id']);
    const author = isObj(m['author']) ? m['author'] : {};
    const role = str(author['role']);
    const at = isoOf(m['create_time']) ?? isoOf(m['update_time']) ?? convAt;
    if (!mid || !role || !at) { bump(out.skipped, 'malformed'); continue; }
    const content = chatgptContent(m['content']);
    if ('skip' in content) { bump(out.skipped, content.skip); continue; }
    if (content.kind !== 'chat') {
      // Custom instructions and saved memory travel inside conversations (hidden): kept once each, by their text.
      const cid = content.kind === 'instructions' ? 'instructions' : 'memories';
      out.items.push({ kind: content.kind, conversation: { id: cid, title: content.kind === 'instructions' ? 'ChatGPT custom instructions' : 'ChatGPT memory' },
        message: { id: textId(content.text), role: content.kind === 'instructions' ? 'owner' : 'memory', name: null, at, text: content.text } });
      continue;
    }
    const meta = isObj(m['metadata']) ? m['metadata'] : {};
    if (role === 'system') { bump(out.skipped, 'system'); continue; }
    if (meta['is_visually_hidden_from_conversation'] === true) { bump(out.skipped, 'hidden'); continue; }
    if (content.text === '') { bump(out.skipped, 'empty'); continue; }
    if (role === 'tool') {
      if (content.text.length > TOOL_TEXT_MAX) { bump(out.skipped, 'tool_long'); continue; }
      out.items.push({ kind: 'chat', conversation: { id, title }, message: { id: mid, role: 'tool', name: str(author['name']), at, text: content.text } });
      continue;
    }
    if (role !== 'user' && role !== 'assistant') { bump(out.skipped, `role:${role}`); continue; }
    out.items.push({ kind: 'chat', conversation: { id, title },
      message: { id: mid, role: role === 'user' ? 'owner' : 'assistant', name: null, at, text: content.text } });
  }
  return out;
}
