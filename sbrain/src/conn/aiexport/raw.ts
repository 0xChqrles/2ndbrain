// What `sbrain import claude|chatgpt` stores in raw_inbound.payload, its dedup key, and normalizeExport (D-362).
//
// One row per message the owner exchanged with an AI assistant (or per project document, memory or set of custom
// instructions the export carries), already extracted from the vendor's tree: the vendor's JSON for a conversation is
// one object for all its messages, so the row keeps only what the message says, who said it, when and where. That
// keeps `normalizeExport(row)` pure, like every normalizer (D-65): same row, same event, no I/O, no clock, no model.

import { z } from 'zod';
import { sha256 } from '../../core/hash.js';

export const EXPORT_FORMATS = ['claude', 'chatgpt'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** The connector of an export source, per format (sources.connector). */
export const EXPORT_CONNECTOR = { claude: 'claude_export', chatgpt: 'chatgpt_export' } as const satisfies Record<ExportFormat, string>;

/**
 *   chat          a message of a conversation: the owner's (`owner`), the assistant's, or a short tool output (`tool`)
 *   instructions  what the owner wrote for the assistant: a Claude project's description and instructions, ChatGPT's
 *                 custom instructions (`owner`)
 *   document      a Claude project's knowledge document, as the export gives its text
 *   memory        what the assistant's memory holds about the owner (Claude's memories, ChatGPT's saved memory)
 */
export const RawExportKind = z.enum(['chat', 'instructions', 'document', 'memory']);
export type RawExportKind = z.infer<typeof RawExportKind>;

export const RawExportRole = z.enum(['owner', 'assistant', 'tool', 'document', 'memory']);
export type RawExportRole = z.infer<typeof RawExportRole>;

export const RawExport = z.strictObject({
  v: z.literal(1),
  format: z.enum(EXPORT_FORMATS),
  /** The vendor's account id of the owner (users.json / user.json), or what `--account` said. */
  account: z.string().min(1).max(200),
  kind: RawExportKind,
  conversation: z.strictObject({
    /** The vendor's conversation id; `project:<uuid>`, `memories` or `instructions` for the other kinds. */
    id: z.string().min(1).max(300),
    title: z.string().max(2000).nullable(),
  }),
  message: z.strictObject({
    /** The vendor's message id; a content hash for documents, memories and instructions (a changed text is new). */
    id: z.string().min(1).max(300),
    role: RawExportRole,
    /** A tool's name (role `tool`), a document's file name. */
    name: z.string().max(500).nullable(),
    at: z.iso.datetime({ offset: true }),
    text: z.string(),
  }),
});
export type RawExport = z.infer<typeof RawExport>;

/** raw_inbound.external_id: the conversation and the message, so a later export that overlaps an earlier one dedups. */
export function exportExternalId(raw: Pick<RawExport, 'conversation' | 'message'>): string {
  return `${raw.conversation.id}:${raw.message.id}`;
}

/** A short content hash, the id of a document, memory or set of instructions. */
export function textId(...parts: string[]): string {
  return sha256(parts.join('\u0000')).toString('hex').slice(0, 32);
}

export interface NormalizedExport {
  kind: 'message';
  objectKey: string;
  objectVersion: 1;
  occurredAt: string;
  /** The owner's words are `out` (origin `owner`); the assistant's, a tool's, a document's or a memory's are `in`. */
  direction: 'in' | 'out';
  threadKey: string;
  conversation: { key: string; type: string; title: string | null };
  /** The owner's account (an alias of the owner entity); null for anything else: an AI is not a person. */
  author: { kind: string; id: string } | null;
  /** Who said it, when it is not the owner: `Claude`, `ChatGPT`, `ChatGPT (tool browser)`, `Document notes.md`, … */
  authorName: string | null;
  text: string;
  contentHash: string;
  permalink: string | null;
  mentionsOwner: false;
  forwarded: null;
  badges: string[];
}

const VENDOR: Readonly<Record<ExportFormat, string>> = { claude: 'Claude', chatgpt: 'ChatGPT' };

/** The web address of a conversation or project, as the vendor's app shows it; null for the others. */
function permalinkOf(raw: RawExport): string | null {
  const c = raw.conversation.id;
  if (raw.kind === 'chat') return raw.format === 'claude' ? `https://claude.ai/chat/${c}` : `https://chatgpt.com/c/${c}`;
  if (raw.format === 'claude' && c.startsWith('project:')) return `https://claude.ai/project/${c.slice('project:'.length)}`;
  return null;
}

/** raw_inbound payload → event. Throws on a payload that is not a valid stored export row. */
export function normalizeExport(input: unknown): NormalizedExport {
  const raw = RawExport.parse(input);
  const m = raw.message;
  const owner = m.role === 'owner';
  const key = `${raw.format}:${raw.conversation.id}`;
  const vendor = VENDOR[raw.format];
  const authorName = owner ? null
    : m.role === 'assistant' ? vendor
    : m.role === 'tool' ? `${vendor} (tool${m.name ? ` ${m.name}` : ''})`
    : m.role === 'document' ? `Document${m.name ? ` ${m.name}` : ''}`
    : `${vendor} memory`;
  return {
    kind: 'message',
    objectKey: `${key}:${m.id}`,
    objectVersion: 1,
    occurredAt: new Date(m.at).toISOString(),
    direction: owner ? 'out' : 'in',
    threadKey: key,
    conversation: { key, type: raw.kind === 'chat' ? 'ai_chat' : `ai_${raw.kind}`, title: raw.conversation.title },
    author: owner ? { kind: `${raw.format}_account`, id: raw.account } : null,
    authorName,
    text: m.text,
    contentHash: sha256(m.text).toString('hex'),
    permalink: permalinkOf(raw),
    mentionsOwner: false,
    forwarded: null,
    badges: [],
  };
}
