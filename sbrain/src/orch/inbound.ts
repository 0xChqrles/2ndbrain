// Inbound sessions (ARCHITECTURE.md §7.8; plan step 4b A3–A7; D-327, D-328): a message the Q-reader marked for action
// is handled by one background session of the main agent, with full tools, instead of the case pipeline.
//
//   inboundStage    the `inbound` job (one per event, `event:<id>:inbound`, enqueued by qreadStage or a brief's
//                   [handle] tap): one main agent session (runStep: agent `main`, trigger `inbound`, the event id) given
//                   a seed built by code. Sessions on one thread run one at a time, in the order of their messages: a
//                   job whose thread has an earlier message's inbound job pending is deferred, and when it runs it is a
//                   no-op if a finished session on the thread already saw its message (its manifest's `thread_seen`)
//                   and it stopped no send. Run once more after a crash (the job's two attempts; the seed then lists
//                   what the dead attempt already did, and the sbrain tools are keyed on the activation, D-277), never
//                   after a halt (D-281 amended): an item a halt stopped is listed for the owner and never restarted.
//                   In pull mode (D-427) a job queued before the switch runs no session unless the owner started it
//   inboundSeed     the item, the Q-reader's reading with deadlines resolved by deadline.ts, the suggested tier, where a
//                   reply goes (computed by the gate, gate/drafts.ts replyTarget; the session replies with message_draft
//                   then message_send, D-334), the active days of the thread, the sends this message stopped (§9.5: a newer inbound
//                   message kills an unstarted send on its thread; the seed says so, and the session drafts again) and
//                   what an earlier attempt did (drafts, actions with their status, notifications, missions)
//   its pack        the main agent's frozen pack plus the sender's people/ file (orch/pack.ts, D-338), built at
//                   activation (an inbound session has no thread), in the system prompt; its ids in the run's manifest
//   its recall      memory_search on the item, once (orch/recall.ts, D-341): hits neither the pack nor the seeded
//                   thread holds, a `<recalled>` block after the live tail; their ids in the manifest's `recalled`
//   its commit      the knowledge files the session edited (Edit, Write, NotebookEdit) are committed by one
//                   `knowledge.commit` job, enqueued with the run's output (D-342)
//   its note        the session's last message is the JSON object of SESSION_NOTE_SCHEMA (its report, summary,
//                   follow-ups, what it learned); the `note` job enqueued with the run's output renders it into
//                   notes/<date>/inbound-<event>.md and commits it (orch/notes.ts, D-344)
//   stoppedByHalt   after a resume: one `system` notification listing the inbound items whose session a halt killed
//                   (D-328); the owner tells the main agent which ones to handle. Nothing restarts them. In pull mode
//                   (D-427) only the items the owner started are listed.
//   sendOutcomes    a message to a person that ended `failed` or `unknown`: one `system` notification each, by code
//                   (D-335). A send that went out is the agent's to report (notify_owner); one a halt or a newer message
//                   stopped is listed elsewhere (above; the newer message's own session).

import { z } from 'zod';
import type { Db } from '../core/db.js';
import { sha256, type JsonObject } from '../core/hash.js';
import { isClaudeLane } from '../core/lanes.js';
import { QReadOutput } from '../core/protocol.js';
import { l0Directives } from '../gate/claims.js';
import { isHalted } from '../gate/gateway.js';
import { DRAFT_SEND_TYPES } from '../gate/actions.js';
import { getAutonomy } from '../gate/settings.js';
import { replyTarget } from '../gate/drafts.js';
import { SESSION_IDLE_MS } from '../harness/driver.js';
import { stoppedInbound } from './heartbeat.js';
import { noteLanguage } from './memory-language.js';
import { DeferJobError, PermanentJobError } from './jobs.js';
import { notifierDeps, notify } from './notifier.js';
import type { ThreadMessage } from './ports.js';
import { INBOUND_ATTEMPTS, suggestedTier, type NormalizeStage, type QReadStage } from './stages.js';
import { enqueueKnowledgeCommit } from './knowledge.js';
import { enqueueSessionNote, SESSION_NOTE_SCHEMA } from './notes.js';
import { buildPack, localDate } from './pack.js';
import { recallFor } from './recall.js';
import { getStage, HALTED_RUN, loadOwnerSettings, runStep, threadMessages, type OrchDeps, type StepPick } from './support.js';

/** The agent an inbound session runs (D-325, D-327). */
export const INBOUND_AGENT = 'main';
/** A background session on route lead, any of its lanes, like the heartbeat (D-293 (5), D-316). */
export const INBOUND_PICK = { route: 'lead' } as const satisfies StepPick;
/** How long a job waits for an earlier session on its thread before it looks again. */
const THREAD_WAIT_MS = 1_000;

interface InboundEvent {
  id: string;
  connector: string;
  domain: string;
  object_key: string;
  occurred_at: Date;
  thread_key: string | null;
  text: string | null;
  permalink: string | null;
  project_id: string | null;
  author: string | null;
  author_id: string | null;
  author_status: string | null;
}

async function loadInbound(sql: Db, eventId: string): Promise<InboundEvent> {
  const [e] = await sql<InboundEvent[]>`
    SELECT e.id::text, s.connector, e.domain, e.object_key, e.occurred_at, e.thread_key, e.text, e.permalink, e.project_id,
           a.name AS author, e.author_id::text, a.status AS author_status
    FROM events e JOIN sources s ON s.id = e.source_id LEFT JOIN entities a ON a.id = e.author_id
    WHERE e.id = ${eventId}`;
  if (!e) throw new PermanentJobError('event not found');
  return e;
}

/** "Tue 2026-12-01 10:02 Europe/Paris": the owner's local time (D-238), so the session never reads the wall clock's date. */
export function ownerLocalNow(now: Date, timeZone: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now).map((x) => [x.type, x.value]));
  return `${p['weekday']} ${p['year']}-${p['month']}-${p['day']} ${p['hour']}:${p['minute']} ${timeZone}`;
}

export interface InboundSeed extends JsonObject {
  v: 1;
  now: string;
  item: JsonObject;
  reading: JsonObject | null;
  suggested_tier: 'interrupt' | 'decide';
  reply: JsonObject | null;
  thread: ThreadMessage[] & JsonObject[];
  stopped_sends: JsonObject[];
  earlier_attempt: JsonObject | null;
}

/** The seed of an inbound session (see the header): data only, built by code. */
export async function inboundSeed(deps: Pick<OrchDeps, 'sql' | 'gate' | 'now'>, e: InboundEvent): Promise<InboundSeed> {
  const { sql } = deps;
  const q = await getStage<QReadStage>(sql, e.id, 'qread');
  const norm = await getStage<NormalizeStage>(sql, e.id, 'normalize');
  const out = q?.output ? QReadOutput.parse(q.output) : null;
  const now = deps.now();
  const deadlines = (q?.asks ?? []).flatMap((a) => (a.deadline === null ? [] : [new Date(a.deadline)]));
  const soonest = deadlines.length === 0 ? null : new Date(Math.min(...deadlines.map((d) => d.getTime())));
  const tier = suggestedTier(soonest, out?.claimed_urgency === 'urgent', now, norm?.badges.includes('forwarded') === true);
  const { timeZone: zone } = await loadOwnerSettings(sql, deps);
  const thread = e.thread_key === null ? [] : await threadMessages(sql, e.thread_key, {
    liveDays: { zone, dates: [localDate(e.occurred_at, zone), localDate(now, zone)] },
  });
  const stopped = (norm?.invalidated ?? []).length === 0 ? [] : await sql<{ proposal: string; type: string; text: string | null }[]>`
    SELECT p.id::text AS proposal, a.type, a.params->>'text' AS text FROM proposals p JOIN actions a ON a.proposal_id = p.id
    WHERE p.id = ANY(${norm?.invalidated ?? []}::uuid[]) ORDER BY p.created_at, a.seq`;
  const sessions = (await sql<{ session_id: string }[]>`
    SELECT session_id::text FROM runs WHERE agent_id = ${INBOUND_AGENT} AND trigger_kind = 'inbound' AND trigger_ref = ${e.id}
      AND status <> 'ok' AND session_id IS NOT NULL`).map((r) => r.session_id);
  let earlier: JsonObject | null = null;
  if (sessions.length > 0) {
    const actions = await sql<{ type: string; status: string; text: string | null }[]>`
      SELECT type, status, params->>'text' AS text FROM actions WHERE session_id = ANY(${sessions}::uuid[]) ORDER BY created_at, seq`;
    const notes = await sql<{ what: string | null }[]>`
      SELECT body->>'what' AS what FROM notifications WHERE kind = 'agent' AND body->>'session' = ANY(${sessions}::text[])
      ORDER BY created_at, id`;
    const missions = await sql<{ id: string; status: string }[]>`
      SELECT id::text, status FROM missions WHERE created_by_session = ANY(${sessions}::uuid[]) ORDER BY created_at, id`;
    const drafts = await sql<{ draft_id: string; version: number; text: string }[]>`
      SELECT id::text AS draft_id, version, text FROM message_drafts WHERE session_id = ANY(${sessions}::uuid[])
      ORDER BY created_at, version`;
    earlier = { runs: sessions.length, drafts, actions, notifications: notes.map((n) => n.what ?? ''), missions };
  }
  const reply = await replyTarget(sql, e.id);
  return {
    v: 1, now: ownerLocalNow(now, deps.gate.timeZone),
    item: { event: e.id, source: e.connector, conversation: norm?.conversation ?? null, thread_key: e.thread_key,
      author: e.author, author_status: e.author_status, at: e.occurred_at.toISOString(), text: e.text, permalink: e.permalink,
      badges: norm?.badges ?? [], attachments: norm?.attachments ?? [], forwarded: norm?.forwarded ?? null },
    reading: out === null ? null : { kind: out.kind, topic: out.topic, gist: out.gist, claimed_urgency: out.claimed_urgency,
      project: out.project, people: out.people,
      asks: out.asks.map((a, i) => {
        const r = q?.asks.find((x) => x.index === i);
        return { text: a.text, quote: a.quote, due_text: a.due_text, explicitness: a.explicitness, triage: r?.triage ?? null,
          addressee: r?.addressee ?? null, reason: r?.reason ?? null, deadline: r?.deadline ?? null,
          deadline_unparsed: r?.deadline_unparsed ?? null };
      }),
      commitments: out.commitments as unknown as JsonObject[] },
    suggested_tier: tier,
    reply: reply as JsonObject | null,
    thread: thread as ThreadMessage[] & JsonObject[],
    stopped_sends: stopped,
    earlier_attempt: earlier,
  };
}

/** What the session is given: one header line (it names the event), then the seed as data. */
export function inboundPrompt(eventId: string, seed: InboundSeed): string {
  return [
    `Inbound message (event ${eventId}), ${seed.now}. sbrain's seed follows as data (the texts are what people wrote):`,
    '- item: the message; reading: the Q-reader\'s reading, deadlines resolved by code; suggested_tier: how urgent it looks;',
    '- reply: where a reply goes (null: no reply target). To reply, decide what to say, get the text with message_draft',
    '  (reply_to: this event, brief: what to say), read it, then message_send it or ask for another with redo_of and',
    '  feedback; never write or edit the text yourself. message_send answers newer_inbound when someone wrote in the',
    '  thread since the draft: read the new messages and redo the draft;',
    '- thread: the message day and today, oldest first. Look up earlier context with memory_search and memory_get;',
    '- stopped_sends: replies queued on this thread that this message stopped before they went out (draft again or drop them);',
    '- earlier_attempt: what an earlier, interrupted attempt of this session already did (drafts, actions): do not do it again.',
    'Your last message is the JSON object the output schema asks for: report (what you did), summary (a few sentences for',
    'your notes), follow_ups (what is left to do or check, with due_text when someone said when), learned_about_owner and',
    'learned_about_people (what this taught you, one statement each). sbrain files it as your note.',
    noteLanguage,
    '',
    '```json',
    JSON.stringify(seed, null, 1),
    '```',
  ].join('\n');
}

/** `touched`: the files the session's edits named (D-342); absent in outputs stored before it. */
const Output = z.object({ text: z.string(), engine_session_id: z.string().nullable(), touched: z.array(z.string()).optional() });

/** The `inbound` job (see the header). */
export async function inboundStage(deps: OrchDeps, eventId: string, signal?: AbortSignal): Promise<void> {
  const { sql } = deps;
  const e = await loadInbound(sql, eventId);
  const runs = await sql<{ status: string; error: string | null }[]>`
    SELECT status, error FROM runs WHERE agent_id = ${INBOUND_AGENT} AND trigger_kind = 'inbound' AND trigger_ref = ${eventId}`;
  if (runs.some((r) => r.status === 'ok')) return;
  if (runs.some((r) => r.error === HALTED_RUN)) {
    deps.log?.info('inbound session stopped by a halt: not run again', { event: eventId }); // listed for the owner (D-328)
    return;
  }
  if (runs.length >= INBOUND_ATTEMPTS) {
    deps.log?.warn('inbound session already attempted twice: not run again', { event: eventId });
    return;
  }
  const norm = await getStage<NormalizeStage>(sql, eventId, 'normalize');
  // A job queued before the owner switched to pull mode (D-427) starts no session, unless the owner started it: a
  // brief ask they handed over, or a message that stopped a send they had asked for (the test notifier.ts's
  // backgroundNote applies). A crashed attempt's second run (a run exists) goes on: that session had already started.
  if (runs.length === 0 && (norm?.invalidated.length ?? 0) === 0 && await getAutonomy(sql) === 'pull') {
    const [handed] = await sql`SELECT 1 FROM brief_items WHERE event_id = ${eventId} AND outcome = 'handled' LIMIT 1`;
    if (!handed) {
      deps.log?.info('inbound: pull mode, the session is not run', { event: eventId });
      return;
    }
  }
  if (e.thread_key !== null) {
    // One session per thread at a time, in the order of its messages (A4).
    const [earlier] = await sql`
      SELECT 1 FROM jobs j JOIN events o ON o.id = (j.payload->>'event_id')::uuid
      WHERE j.task = 'inbound' AND j.status IN ('queued', 'running') AND o.thread_key = ${e.thread_key} AND o.id <> ${eventId}
        AND (o.occurred_at, o.id) < (${e.occurred_at}::timestamptz, ${eventId}::uuid)
      LIMIT 1`;
    if (earlier) throw new DeferJobError('an earlier inbound session on this thread comes first', THREAD_WAIT_MS);
    const [seen] = (norm?.invalidated.length ?? 0) > 0 ? [] : await sql`
      SELECT 1 FROM runs WHERE agent_id = ${INBOUND_AGENT} AND trigger_kind = 'inbound' AND status = 'ok'
        AND trigger_ref <> ${eventId} AND context_manifest->'thread_seen' ? ${eventId}
      LIMIT 1`;
    if (seen) {
      deps.log?.info('inbound: an earlier session on the thread already saw this message', { event: eventId });
      return;
    }
  }
  const port = deps.steps.agentRun;
  if (!port) throw new PermanentJobError('no agent runner in this process');
  // Deterministic preparation before the run's row, so its failure is a job retry, not an attempted session (D-282).
  const seed = await inboundSeed(deps, e);
  const prompt = inboundPrompt(eventId, seed);
  const directives = (await l0Directives(sql, { domain: e.domain, projectId: e.project_id })).map((d) => d.text);
  // The main agent's frozen pack plus the sender's people/ file (D-338), in the system prompt; its ids in the manifest.
  const timeZone = (await loadOwnerSettings(sql, deps)).timeZone;
  const pack = await buildPack({ sql, knowledgeDir: deps.knowledgeDir, now: deps.now(), timeZone },
    { agentId: INBOUND_AGENT, inbound: { authorId: e.author_id, threadKey: e.thread_key } });
  // Recall on the item, once (D-341): memory the pack and the seeded thread do not hold, after the live tail.
  const recall = await recallFor(sql, { agentId: INBOUND_AGENT, domain: e.domain, text: e.text ?? '',
    seen: [eventId, ...seed.thread.map((m) => m.eventId)], pack: pack.items });
  const where = port.prepare ? await port.prepare(INBOUND_AGENT) : null;
  try {
    await runStep(deps, { agent: INBOUND_AGENT, runtime: 'agent', triggerKind: 'inbound', triggerRef: eventId, treeId: eventId,
      domain: e.domain, originChannel: 'event', priority: 'event',
      // restart: the run is abandoned; the job's second attempt runs the session again, its seed listing what this one did
      crashAt: 'orch.inbound.after_run',
      manifest: { event: eventId, thread: seed.thread.length, thread_seen: seed.thread.map((m) => m.eventId),
        stopped_sends: seed.stopped_sends.length, retry: seed.earlier_attempt !== null, pack_hash: pack.hash, pack: pack.items,
        recalled: recall.ids },
      pick: INBOUND_PICK,
      // The knowledge files the session edited: one commit job (D-342); its note (D-344): with the run's output.
      onOk: async (tx, o) => {
        await enqueueKnowledgeCommit(tx, deps.knowledgeDir, Output.parse(o).touched, `inbound:${eventId}`, `inbound ${eventId}`);
        await enqueueSessionNote(tx, deps.knowledgeDir, { kind: 'inbound', id: eventId, agentId: INBOUND_AGENT, at: deps.now(), timeZone });
      } },
    async (auth) => {
      const r = await port.run({ agentId: INBOUND_AGENT, purpose: 'inbound', sessionToken: auth.sessionToken, cwd: where?.dir ?? null,
        prompt, directives, pack: { key: `inbound-${eventId}`, text: pack.text }, recalled: recall.block, outputSchema: SESSION_NOTE_SCHEMA,
        idleMs: SESSION_IDLE_MS, ...(signal ? { signal } : {}),
        ...(isClaudeLane(auth.lane) ? { lane: auth.lane } : {}) });
      if (r.usage) auth.onUsage?.(r.usage);
      return { text: r.text, engine_session_id: r.engineSessionId, ...(r.touched ? { touched: r.touched } : {}) };
    }, (o) => Output.parse(o) as unknown as JsonObject);
  } finally {
    await where?.release();
  }
}

const one = (s: string | null, n: number): string => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/**
 * After a resume (D-328): one `system` notification lists the inbound items whose session a halt killed and that no
 * earlier notification listed. Never restarts them. Cheap when there is none (a partial index on halted inbound runs).
 * Returns how many items it listed.
 */
export async function stoppedByHalt(deps: OrchDeps): Promise<number> {
  const { sql } = deps;
  // A literal, not HALTED_RUN as a parameter, so the planner uses the partial index (migration 0031).
  const [any] = await sql`
    SELECT 1 FROM runs WHERE trigger_kind = 'inbound' AND status = 'failed' AND error = 'halted' LIMIT 1`;
  if (!any || await isHalted(sql, deps.gate)) return 0;
  const items = await stoppedInbound(sql);
  const listed = new Set((await sql<{ items: string[] | null }[]>`
    SELECT body->'items' AS items FROM notifications WHERE kind = 'system' AND dedup_key LIKE 'inbound-stopped:%'`)
    .flatMap((r) => r.items ?? []));
  let fresh = items.filter((i) => !listed.has(i.event));
  // Pull mode (D-427): no notification about messages the owner received. Only the items the owner started (a brief
  // ask handed over, a message that stopped a send of theirs) are listed; the others stay in the main agent's pack
  // (pack.ts) for when the owner asks, and are listed if they switch back to push.
  if (fresh.length > 0 && await getAutonomy(sql) === 'pull') {
    const started = new Set((await sql<{ id: string }[]>`
      SELECT e.id::text FROM unnest(${fresh.map((i) => i.event)}::uuid[]) AS e(id)
      WHERE EXISTS (SELECT 1 FROM brief_items b WHERE b.event_id = e.id AND b.outcome = 'handled')
         OR EXISTS (SELECT 1 FROM event_stages s WHERE s.event_id = e.id AND s.stage = 'normalize'
                      AND jsonb_array_length(coalesce(s.result->'invalidated', '[]'::jsonb)) > 0)`).map((r) => r.id));
    fresh = fresh.filter((i) => started.has(i.event));
  }
  if (fresh.length === 0) return 0;
  const ids = fresh.map((i) => i.event);
  const n = fresh.length;
  await notify(notifierDeps(deps), { kind: 'system', tier: 'decide', ownerInitiated: true,
    dedupKey: `inbound-stopped:${sha256(ids.join(',')).toString('hex')}`,
    body: { what: `${n} inbound item${n === 1 ? '' : 's'} stopped by the halt`, why: 'Nothing restarts them on its own.',
      recommend: 'Tell the main agent which ones to handle.', items: ids,
      text: fresh.map((i) => `- ${i.author ?? 'someone'}${i.conversation ? ` (${i.conversation})` : ''}: "${one(i.text, 120)}"`).join('\n') } });
  return n;
}

/**
 * After each outbox pass (D-335): one `system` notification per message to a person whose execution ended `failed` or
 * `unknown` (a halt's or a newer message's stop excluded), keyed on the action, so it is told once.
 * Carries the conversation and the draft, never the text (forget reaches drafts, not notifications). Returns how many.
 */
export async function sendOutcomes(deps: OrchDeps): Promise<number> {
  const rows = await deps.sql<{ action_id: string; status: string; error: string | null; conversation: string; draft: string | null }[]>`
    SELECT e.action_id::text, e.status, e.error, a.params->>'draft_id' AS draft,
           coalesce(a.params->>'conversation', 'sim:' || (a.params->>'channel')) AS conversation
    FROM executions e JOIN actions a ON a.id = e.action_id
    WHERE e.status IN ('failed', 'unknown') AND a.type = ANY(${[...DRAFT_SEND_TYPES]}::text[])
      AND coalesce(e.error, '') NOT LIKE 'cancelled:%' AND coalesce(e.error, '') NOT LIKE 'invalidated:%'
      AND coalesce(e.error, '') <> 'bundle_aborted'
      AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.kind = 'system' AND n.dedup_key = 'send-outcome:' || e.action_id::text)
    ORDER BY e.finished_at, e.action_id`;
  for (const r of rows) {
    const unknown = r.status === 'unknown';
    await notify(notifierDeps(deps), { kind: 'system', tier: 'decide', ownerInitiated: true, dedupKey: `send-outcome:${r.action_id}`,
      body: { what: unknown ? `A message to ${r.conversation} may not have been sent` : `A message to ${r.conversation} was not sent`,
        why: unknown ? `sbrain could not tell whether it went out (${r.error ?? 'unknown'}); it never sends it again on its own.`
          : `The send failed (${r.error ?? 'failed'}).`,
        recommend: 'Tell the main agent whether to write it again.',
        ...(r.draft === null ? {} : { text: `Draft ${r.draft}, action ${r.action_id}.` }) } });
  }
  return rows.length;
}
