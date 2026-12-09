// normalizeBear: raw_inbound payload → a normalized note event (ARCHITECTURE.md §7.2, §7.4; D-360).
//
// Pure and deterministic like the other normalizers. A note is the owner's own document: direction `internal`, no
// author, its object key and thread key the note's (`bear:<account>:<note id>`), every note of the source in one
// conversation (`bear:<account>`). A version is the note's whole markdown; a locked note has no text; a deletion is a
// `delete` with no text. Where the note is (trash, archive), its tags, title and Bear link ride in `document` for the
// absorb pass's transcript; `permalink` stays null (events take https links only).

import { sha256 } from '../../core/hash.js';
import { DELETE_VERSION } from '../slack/normalize.js';
import { bearConversationKey, bearLink, bearNoteKey, RawBear } from './raw.js';

/** What the absorb pass needs of a note besides its text (stored in the normalize record as `document`). */
export interface BearDocument {
  [k: string]: string | boolean | string[] | null;
  note_id: string;
  title: string | null;
  location: 'notes' | 'archive' | 'trash' | 'deleted';
  locked: boolean;
  tags: string[];
  created: string | null;
  modified: string | null;
  attachments: string[];
  /** Opens the note in Bear on the owner's devices (`bear://…`; events.permalink takes https links only). */
  link: string;
}

export interface NormalizedBearEvent {
  kind: 'message' | 'edit' | 'delete';
  objectKey: string;
  objectVersion: number;
  occurredAt: string;
  direction: 'internal';
  threadKey: string;
  conversation: { key: string; type: 'notes'; title: string };
  author: null;
  text: string | null;
  contentHash: string;
  /** Null: a note has no web link (its Bear link is in `document`). */
  permalink: null;
  mentionsOwner: false;
  forwarded: null;
  /** `trashed`, `archived`, `locked`: shown in the trace, never a reason to skip. */
  badges: string[];
  document: BearDocument;
}

export function normalizeBear(input: unknown): NormalizedBearEvent {
  const raw = RawBear.parse(input);
  const conversation = { key: bearConversationKey(raw.account), type: 'notes' as const, title: 'Bear' };
  if (raw.kind === 'deleted') {
    const key = bearNoteKey(raw.account, raw.note_id);
    return { kind: 'delete', objectKey: key, objectVersion: DELETE_VERSION, occurredAt: new Date(raw.at).toISOString(),
      direction: 'internal', threadKey: key, conversation, author: null, text: null, contentHash: sha256('').toString('hex'),
      permalink: null, mentionsOwner: false, forwarded: null, badges: ['deleted'],
      document: { note_id: raw.note_id, title: raw.title, location: 'deleted', locked: false, tags: [], created: null,
        modified: null, attachments: [], link: bearLink(raw.note_id) } };
  }
  const n = raw.note;
  const key = bearNoteKey(raw.account, n.id);
  const text = n.locked ? null : n.content;
  const badges = [...(n.location === 'trash' ? ['trashed'] : n.location === 'archive' ? ['archived'] : []), ...(n.locked ? ['locked'] : [])];
  return { kind: raw.first ? 'message' : 'edit', objectKey: key, objectVersion: raw.version,
    occurredAt: new Date(n.modified).toISOString(), direction: 'internal', threadKey: key, conversation, author: null, text,
    contentHash: sha256(text ?? '').toString('hex'), permalink: null, mentionsOwner: false, forwarded: null, badges,
    document: { note_id: n.id, title: n.title, location: n.location, locked: n.locked, tags: [...n.tags], created: n.created,
      modified: n.modified, attachments: [...n.attachments], link: bearLink(n.id) } };
}
