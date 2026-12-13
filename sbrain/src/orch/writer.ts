// Orch's side of `message_draft` (plan step 4b W3; D-333): the Writer step for one draft. The gate (gate/drafts.ts)
// finds the slot and stores the draft; this builds the Writer's input from the database and the knowledge repository
// and runs the step: agent `writer`, trigger `draft`, ref the draft id, so a crashed activation's re-run reuses the
// first `ok` output (runStep) and the Writer is called once per draft. Gemini only (models.yaml `writer`): a Writer
// error fails the call, and nothing else writes the text.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JsonObject } from '../core/hash.js';
import { WriterOutput } from '../core/protocol.js';
import type { WriterCall, WriterHook } from '../gate/drafts.js';
import { findPersonFile } from '../harness/knowledge.js';
import { compactEvidence, recipientContext } from './knowledge.js';
import { directory } from './synthesis.js';
import { StepError } from '../runner/engine.js';
import { DeferJobError } from './jobs.js';
import type { WriterInput } from './ports.js';
import { localDate } from './day.js';
import { loadOwnerSettings, runStep, threadMessages, type OrchDeps } from './support.js';

/** A person's file in `<knowledge>/people/`, found by its entity line (plan K2): its text, or null. */
export function personFile(knowledgeDir: string | null, entityId: string): string | null {
  const rel = knowledgeDir === null ? null : findPersonFile(knowledgeDir, entityId);
  return knowledgeDir === null || rel === null ? null : readFileSync(join(knowledgeDir, rel), 'utf8');
}

/** The Writer's input for one draft (plan W3). */
export async function writerInput(deps: Pick<OrchDeps, 'sql' | 'gate' | 'now'>, knowledgeDir: string | null, c: WriterCall): Promise<WriterInput> {
  const { sql } = deps;
  const { timeZone: zone } = await loadOwnerSettings(sql, deps);
  const [reply] = c.replyTo ? await sql<{ occurred_at: Date }[]>`SELECT occurred_at FROM events WHERE id = ${c.replyTo}` : [];
  const dates = [localDate(deps.now(), zone), ...(reply ? [localDate(reply.occurred_at, zone)] : [])];
  // The recipient: the author of the message answered, else of the thread's newest inbound message.
  const [to] = await sql<{ id: string; name: string }[]>`
    SELECT a.id::text, a.name FROM events e JOIN entities a ON a.id = e.author_id
    WHERE (${c.replyTo}::uuid IS NOT NULL AND e.id = ${c.replyTo}::uuid)
       OR (${c.replyTo}::uuid IS NULL AND e.thread_key = ${c.threadKey} AND e.direction = 'in' AND e.erased_at IS NULL)
    ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1`;
  const own = await sql<{ at: Date; text: string }[]>`
    SELECT e.occurred_at AS at, e.text FROM events e JOIN sources src ON src.id = e.source_id
      JOIN event_stages ns ON ns.event_id = e.id AND ns.stage = 'normalize'
    WHERE ns.result->'conversation'->>'key' = ${c.conversation} AND e.direction = 'out' AND e.origin = 'owner'
      AND e.text IS NOT NULL AND e.erased_at IS NULL AND e.occurred_at >= src.activated_at
      AND (e.occurred_at AT TIME ZONE ${zone})::date = ANY(${dates}::date[])
    ORDER BY e.occurred_at, e.id`;
  const style = knowledgeDir !== null && existsSync(join(knowledgeDir, 'STYLE.md'))
    ? readFileSync(join(knowledgeDir, 'STYLE.md'), 'utf8') : null;
  const ids = to ? (await directory(sql)).get(to.id)?.ids ?? [to.id] : [];
  const file = ids.map((id) => personFile(knowledgeDir, id)).find((v) => v !== null) ?? null;
  return {
    brief: c.brief,
    conversation: await threadMessages(sql, c.threadKey, { liveDays: { zone, dates } }),
    recipient: to ? { name: to.name, file: file === null ? null : recipientContext(file) } : null,
    style: style === null ? null : compactEvidence(style),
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
