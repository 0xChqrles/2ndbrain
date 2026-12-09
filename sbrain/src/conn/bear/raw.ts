// What a Bear source stores in raw_inbound.payload, and the wire format the Mac-side pusher sends (D-360).
//
// Bear runs on the owner's Mac; the VPS cannot read it. The pusher (conn/bear/push.ts, launchd on the Mac) reads the
// notes through Bear's own CLI (`bearcli`, Bear 2.8+) and pipes NDJSON lines over ssh into `sbrain bear ingest
// <source>` (conn/bear/ingest.ts), which stores one raw row per note version and one per deleted note. A note is a
// document, not a message: `normalizeBear` makes it an `internal` event of the owner's, never Q-read; the route stage
// sends it to the absorb pass (orch/absorb.ts), which reads it into knowledge/.

import { z } from 'zod';

/** A Bear note as the pusher reads it (`bearcli show <id> --fields all,content`), flattened to plain types. */
export const BearNote = z.object({
  /** Bear's note id (ZUNIQUEIDENTIFIER, a UUID): stable across edits, devices and the trash. */
  id: z.string().regex(/^[A-Za-z0-9-]{1,100}$/),
  title: z.string(),
  /** The note's markdown; null for a locked (encrypted) note, whose text Bear does not give out. */
  content: z.string().nullable(),
  tags: z.array(z.string()),
  created: z.iso.datetime(),
  modified: z.iso.datetime(),
  /** `notes` (live), `archive` or `trash` (Bear's own word for where the note is). */
  location: z.enum(['notes', 'archive', 'trash']),
  locked: z.boolean(),
  pinned: z.boolean(),
  todos: z.number().int().nonnegative(),
  done: z.number().int().nonnegative(),
  /** The attachments' file names, as the note lists them. */
  attachments: z.array(z.string()),
});
export type BearNote = z.infer<typeof BearNote>;

/** One attachment of a note on the wire: its bytes in base64 only when the pusher has not shipped this file before. */
export const BearFile = z.object({
  filename: z.string().min(1),
  size: z.number().int().nonnegative(),
  base64: z.string().nullable(),
});
export type BearFile = z.infer<typeof BearFile>;

/** The lines the pusher sends, in order: one `batch`, any number of `note`, one `live` last. */
export const BearLine = z.discriminatedUnion('type', [
  z.object({ type: z.literal('batch'), v: z.literal(1), sent_at: z.iso.datetime(), agent: z.string().max(100) }),
  z.object({ type: z.literal('note'), note: BearNote, files: z.array(BearFile).default([]) }),
  /** Every note id Bear has, trash and archive included: a known note missing from it was deleted for good. */
  z.object({ type: z.literal('live'), ids: z.array(z.string()) }),
]);
export type BearLine = z.infer<typeof BearLine>;

/** The stored payload: one version of a note, or its deletion. Self-contained, so normalizeBear is pure. */
export const RawBear = z.discriminatedUnion('kind', [
  z.strictObject({
    v: z.literal(1),
    kind: z.literal('note'),
    /** sources.account_ref (a label for the Mac, e.g. `mac`): part of every key. */
    account: z.string().min(1),
    /** events.object_version: the modification time in seconds, raised past the note's last stored version if needed. */
    version: z.number().int().min(1),
    /** The first version of this note the source stored. */
    first: z.boolean(),
    /** sha256 of the note's fields: the raw row's dedup key with the note id. */
    stamp: z.string().regex(/^[0-9a-f]{64}$/),
    note: BearNote,
  }),
  z.strictObject({
    v: z.literal(1),
    kind: z.literal('deleted'),
    account: z.string().min(1),
    note_id: z.string().min(1),
    /** The note's last known title (from its last stored version). */
    title: z.string().nullable(),
    /** When the ingest found it gone (the server's clock). */
    at: z.iso.datetime(),
  }),
]);
export type RawBear = z.infer<typeof RawBear>;

/** raw_inbound.external_id: a note version by its id and stamp; a deletion by the id and the stamp it ended. */
export function bearExternalId(raw: RawBear, lastStamp?: string): string {
  return raw.kind === 'note' ? `note:${raw.note.id}:${raw.stamp}` : `deleted:${raw.note_id}:${lastStamp ?? 'none'}`;
}

/** The conversation every note of a source belongs to (one per Mac): `bear:<account>`. */
export function bearConversationKey(account: string): string {
  return `bear:${account}`;
}

/** One note's object key and thread key: `bear:<account>:<note id>`. */
export function bearNoteKey(account: string, noteId: string): string {
  return `bear:${account}:${noteId}`;
}

/** The link that opens the note in Bear on any of the owner's devices. */
export function bearLink(noteId: string): string {
  return `bear://x-callback-url/open-note?id=${encodeURIComponent(noteId)}`;
}
