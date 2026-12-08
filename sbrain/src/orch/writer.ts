// Orch's side of `message_draft` (plan step 4b W3; D-333): the Writer step for one draft. The gate (gate/drafts.ts)
// finds the slot and stores the draft; this builds the Writer's input from the database and the knowledge repository
// and runs the step: agent `writer`, trigger `draft`, ref the draft id, so a crashed activation's re-run reuses the
// first `ok` output (runStep) and the Writer is called once per draft. Gemini only (models.yaml `writer`): a Writer
// error fails the call, and nothing else writes the text.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JsonObject } from '../core/hash.js';
import { WriterOutput } from '../core/protocol.js';
import type { WriterCall, WriterHook } from '../gate/drafts.js';
import { StepError } from '../runner/engine.js';
import { DeferJobError } from './jobs.js';
import type { WriterInput } from './ports.js';
import { runStep, threadMessages, type OrchDeps } from './support.js';

/** A person's file in `<knowledge>/people/`: the one whose first line is `sbrain-entity: <id>` (plan K2), or null. */
export function personFile(knowledgeDir: string | null, entityId: string): string | null {
  if (knowledgeDir === null) return null;
  const dir = join(knowledgeDir, 'people');
  if (!existsSync(dir)) return null;
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.md')).sort()) {
    const text = readFileSync(join(dir, f), 'utf8');
    if ((text.split('\n', 1)[0] ?? '').trim() === `sbrain-entity: ${entityId}`) return text;
  }
  return null;
}

/** The Writer's input for one draft (plan W3). */
export async function writerInput(deps: Pick<OrchDeps, 'sql'>, knowledgeDir: string | null, c: WriterCall): Promise<WriterInput> {
  const { sql } = deps;
  // The recipient: the author of the message answered, else of the thread's newest inbound message.
  const [to] = await sql<{ id: string; name: string }[]>`
    SELECT a.id::text, a.name FROM events e JOIN entities a ON a.id = e.author_id
    WHERE (${c.replyTo}::uuid IS NOT NULL AND e.id = ${c.replyTo}::uuid)
       OR (${c.replyTo}::uuid IS NULL AND e.thread_key = ${c.threadKey} AND e.direction = 'in' AND e.erased_at IS NULL)
    ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1`;
  const own = await sql<{ at: Date; text: string }[]>`
    SELECT e.occurred_at AS at, e.text FROM events e
      JOIN event_stages ns ON ns.event_id = e.id AND ns.stage = 'normalize'
    WHERE ns.result->'conversation'->>'key' = ${c.conversation} AND e.direction = 'out' AND e.origin = 'owner'
      AND e.text IS NOT NULL AND e.erased_at IS NULL
    ORDER BY e.occurred_at, e.id`;
  const style = knowledgeDir !== null && existsSync(join(knowledgeDir, 'STYLE.md'))
    ? readFileSync(join(knowledgeDir, 'STYLE.md'), 'utf8') : null;
  return {
    brief: c.brief,
    conversation: await threadMessages(sql, c.threadKey), // the whole thread (D-319)
    recipient: to ? { name: to.name, file: personFile(knowledgeDir, to.id) } : null,
    style,
    owner_messages: own.map((m) => ({ at: m.at.toISOString(), text: m.text })),
    previous: c.previous,
  };
}

/** The `AgentTools.draftMessage` hook: the Writer step for one draft; an error fails the call (no fallback). */
export function writerHook(deps: OrchDeps, knowledgeDir: string | null): WriterHook {
  return async (c) => {
    const input = await writerInput(deps, knowledgeDir, c);
    const [s] = await deps.sql<{ tree_id: string }[]>`SELECT tree_id::text FROM sessions WHERE id = ${c.sessionId}`;
    try {
      const out = await runStep(deps, { agent: 'writer', runtime: 'step', triggerKind: 'draft', triggerRef: c.draftId,
        treeId: s?.tree_id ?? c.draftId, domain: c.domain,
        manifest: { draft: c.draftId, by: c.agentId, conversation: c.conversation, thread: input.conversation.length,
          redo: c.previous !== null },
        pick: { route: 'writer', onExhausted: 'throw' } },
      (auth) => deps.steps.writer.draft(input, auth), (o) => WriterOutput.parse(o) as unknown as JsonObject);
      const [run] = await deps.sql<{ id: string }[]>`
        SELECT id::text FROM runs WHERE agent_id = 'writer' AND trigger_kind = 'draft' AND trigger_ref = ${c.draftId} AND status = 'ok'`;
      return { ok: true, text: String(out['text']), runId: run?.id ?? null };
    } catch (err) {
      if (err instanceof DeferJobError) return { ok: false, error: 'writer_paused' };
      if (err instanceof StepError) return { ok: false, error: err.code === 'halted' ? 'halted' : `writer_failed: ${err.code}` };
      throw err;
    }
  };
}
