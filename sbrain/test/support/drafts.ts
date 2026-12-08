// Writer drafts for tests of the send executors (D-334): a message to a person carries the draft its text comes from,
// and execute refuses a text whose hash is not the draft's. These helpers store such a draft (a live database) or
// answer the executor's draft lookup (a unit test's fake sql).

import type { Db } from '../../src/core/db.js';
import { sha256, type JsonObject } from '../../src/core/hash.js';
import { DRAFT_SEND_TYPES } from '../../src/gate/actions.js';
import { draftIdOf } from '../../src/gate/drafts.js';
import { slackUnescape } from '../../src/gate/slack.js';

/** A draft id for unit tests whose fake sql answers every draft lookup with `draftSql`. */
export const DRAFT_ID = '00000000-0000-4000-8000-00000000d0af';

/**
 * A fake sql (tagged template) for unit tests: a `message_drafts` lookup finds a draft whose text is `text` (the
 * Writer's, unescaped for Slack); every other query goes to `base` (default: no rows).
 */
export function draftSql(text: string, base: (strings: TemplateStringsArray, ...v: unknown[]) => Promise<unknown[]> = async () => [])
  : never {
  return (async (strings: TemplateStringsArray, ...v: unknown[]) =>
    (strings.join('?').includes('message_drafts') ? [{ text_hash: sha256(text) }] : base(strings, ...v))) as never;
}

/**
 * Stores a draft of `text` for the session (its agent), as message_draft would; returns its id. The id comes from the
 * text alone, so the same text gives the same params (and action hash) whichever session sends it.
 */
export async function storeDraft(sql: Db, sessionId: string, text: string, o: { threadKey?: string; conversation?: string } = {})
  : Promise<string> {
  const slot = `test:${sha256(text).toString('hex')}`;
  const id = draftIdOf('test', 'test', slot, 1);
  await sql`
    INSERT INTO message_drafts (id, session_id, agent_id, activation, slot, version, conversation, thread_key, brief, text, text_hash)
    SELECT ${id}, s.id, s.agent_id, 'test', ${slot}, 1, ${o.conversation ?? 'test'}, ${o.threadKey ?? 'test'}, 'test', ${text},
           ${sha256(text)}
    FROM sessions s WHERE s.id = ${sessionId}
    ON CONFLICT DO NOTHING`;
  const [row] = await sql`SELECT 1 FROM message_drafts WHERE id = ${id}`;
  if (!row) throw new Error('storeDraft: no such session');
  return id;
}

/** The action with a stored draft of its text (the Writer's: unescaped for Slack) and its `draft_id`. */
export async function withDraft<A extends { type: string; params: JsonObject }>(sql: Db, sessionId: string, action: A)
  : Promise<A> {
  const text = String(action.params['text']);
  const id = await storeDraft(sql, sessionId, action.type.startsWith('slack.') ? slackUnescape(text) : text);
  return { ...action, params: { ...action.params, draft_id: id } };
}

/** The actions, each message to a person given a stored draft of its text (an action that names one is kept). */
export async function drafting<A extends { type: string; params: unknown }>(sql: Db, sessionId: string, actions: readonly A[])
  : Promise<A[]> {
  const out: A[] = [];
  for (const a of actions) {
    const p = a.params as JsonObject | null;
    out.push(DRAFT_SEND_TYPES.has(a.type) && p !== null && typeof p === 'object' && typeof p['text'] === 'string' && !('draft_id' in p)
      ? await withDraft(sql, sessionId, a as unknown as { type: string; params: JsonObject }) as unknown as A : a);
  }
  return out;
}
