// Cases (ARCHITECTURE.md §7.8; docs/m0-runtime.md pipeline steps 4–10):
//
//   case.open ─▶ new ─┬─ forced consult ─▶ investigating ─▶ awaiting_consult ─(reply | timeout)─┐
//                     └──────────────────────────────────────────────────────────▶ drafting ◀─┘
//   drafting: cos.case ─▶ draft ─▶ propose (gate) ─▶ proposed ─┬─ (default, D-241) the gate already approved it
//                                                              └─ (ask_actions names a member) notify: the owner's card
//   then the outcome follows the proposal (syncCases): approved ─▶ executing ─▶ done | failed; rejected; expired;
//   an invalidated bundle (a newer message, S-stale) or an expired approval sends the case back to drafting at a new
//   revision: the CoS rechecks and proposes again; a bundle a halt stopped parks the case for the owner (D-198, G6).
//   Once an auto bundle has finished, the owner is told what was done (outcomes.ts, INTERFACE §11 v2).
//
// Every transition is guarded (`UPDATE … WHERE state = … AND revision = …`) and goes through the transition trigger
// with `sbrain.actor` set. Jobs carry the revision they were made for; a job for an older revision is a no-op.

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { crashPoint } from '../core/crash.js';
import { isClaudeLane } from '../core/lanes.js';
import { ConsultRequest, CosCaseOutput, QReadOutput, WriterOutput, type ContentSpec } from '../core/protocol.js';
import { sha256, type JsonObject, type JsonValue } from '../core/hash.js';
import { cancelCaseConsults } from '../gate/control.js';
import { closeSession, invalidatePending, isHalted, openSession, ownerAskTypes, propose } from '../gate/gateway.js';
import { localIsoMinute, resolveDeadline, respondBy } from './deadline.js';
import { enqueue, PermanentJobError } from './jobs.js';
import { askHandledFromBrief } from './brief.js';
import { notifierDeps, notify } from './notifier.js';
import type { ConsultOutcome, CosCaseInput } from './ports.js';
import type { NormalizeStage, QReadStage, RouteStage } from './stages.js';
import { SLACK_SEND_TYPES, slackEscape, slackReplyTarget } from '../gate/slack.js';
import { TELEGRAM_SEND_TYPES, telegramTopicOf } from '../gate/telegram.js';
import { checkSinkText, formatFlags } from '../core/containment.js';
import { StepError } from '../runner/engine.js';
import { cardLine, DEFAULT_BUDGETS, DEFAULT_CONSULT_TIMEOUT_MS, getStage, loadOwnerSettings, normalizeForQuote, runOutput,
  runStep, threadMessages, transitionCase, type CaseState, type NextJob, type OrchDeps } from './support.js';

export interface CaseRow {
  id: string;
  domain: string;
  /** pro, perso or project:<slug> (plan T4): the source event's scope at case.open. */
  scope: string;
  project_id: string | null;
  thread_key: string;
  revision: number;
  state: CaseState;
  consult_status: 'none' | 'pending' | 'answered' | 'timed_out';
  respond_by: Date | null;
  deadline: Date | null;
  deadline_text: string | null;
  tree_id: string;
  sender_id: string | null;
  source_event: string | null;
}

export async function loadCase(deps: OrchDeps, caseId: string): Promise<CaseRow> {
  const [c] = await deps.sql<CaseRow[]>`
    SELECT id, domain, scope, project_id, thread_key, revision, state, consult_status, respond_by, deadline, deadline_text,
           tree_id, sender_id, source_event FROM cases WHERE id = ${caseId}`;
  if (!c) throw new PermanentJobError('case not found');
  return c;
}

const caseKind = (rev: number): string => `case.r${rev}`;
const consultKind = (rev: number): string => `consult.r${rev}`;

// ─────────────────────────────── 4. case.open ───────────────────────────────

export function askHash(quote: string): Buffer {
  return createHash('sha256').update(`ask:${normalizeForQuote(quote)}`).digest();
}

export async function caseOpenStage(deps: OrchDeps, eventId: string, askIndex: number): Promise<string> {
  const { sql } = deps;
  const q = await getStage<QReadStage>(sql, eventId, 'qread');
  const route = await getStage<RouteStage>(sql, eventId, 'route');
  const result = q?.asks.find((a) => a.index === askIndex);
  const out = q?.output ? QReadOutput.parse(q.output) : null;
  const ask = out?.asks[askIndex];
  if (!q || !route || !result || !ask) throw new PermanentJobError('no such triaged ask');
  // An ask the triage sent to the brief opens a case only when the owner tapped [handle] on it there (D-192).
  if (result.triage !== 'case' && !(result.triage === 'brief' && await askHandledFromBrief(sql, eventId, askIndex))) {
    throw new PermanentJobError('no such triaged ask');
  }
  const [e] = await sql<{ domain: string; scope: string; thread_key: string | null; occurred_at: Date }[]>`
    SELECT domain, scope, thread_key, occurred_at FROM events WHERE id = ${eventId}`;
  if (!e || e.thread_key === null) throw new PermanentJobError('event has no thread');
  const settings = await loadOwnerSettings(sql, deps);
  const deadline = result.deadline === null ? null : new Date(result.deadline);
  const rb = deadline === null ? null : respondBy(deadline, e.occurred_at, settings.windows, settings.timeZone);
  const inserted = await sql<{ id: string }[]>`
    INSERT INTO cases (domain, scope, project_id, thread_key, ask_hash, state, respond_by, sender_id, source_event, deadline,
                       deadline_text)
    VALUES (${e.domain}, ${e.scope}, ${route.project_id}, ${e.thread_key}, ${askHash(ask.quote)}, 'new', ${rb}, ${route.author_id},
            ${eventId}, ${deadline}, ${ask.due_text})
    ON CONFLICT (thread_key, ask_hash) DO NOTHING
    RETURNING id`;
  const [row] = inserted.length > 0 ? inserted : await sql<{ id: string }[]>`
    SELECT id FROM cases WHERE thread_key = ${e.thread_key} AND ask_hash = ${askHash(ask.quote)}`;
  if (!row) throw new Error('case conflict without a row');
  crashPoint('orch.case_open.after_insert'); // restart: the insert conflicts, the re-run advances the existing case
  await advanceCase(deps, row.id);
  return row.id;
}

/**
 * Why a case does or doesn't consult its project's Lead (§7.8 forced-consult rule): a technical ask in a project with
 * an active Lead consults that Lead, whoever sent it (the stakeholder condition is gone, plan T6, D-263).
 */
export interface ConsultDecision {
  consult: boolean;
  lead: string | null;
  /** Shown on the card when a technical ask goes without a consult. */
  skippedReason: string | null;
}

export async function consultDecision(deps: OrchDeps, c: CaseRow): Promise<ConsultDecision> {
  const { sql } = deps;
  const q = c.source_event === null ? null : await getStage<QReadStage>(sql, c.source_event, 'qread');
  const topic = q?.output ? QReadOutput.parse(q.output).topic : null;
  if (topic !== 'technical') return { consult: false, lead: null, skippedReason: null };
  if (c.project_id === null) return { consult: false, lead: null, skippedReason: 'no project for this thread' };
  const [p] = await sql<{ name: string; attrs: JsonObject }[]>`SELECT name, attrs FROM entities WHERE id = ${c.project_id}`;
  const lead = typeof p?.attrs['lead'] === 'string' ? p.attrs['lead'] : null;
  const [agent] = lead === null ? [] : await sql<{ status: string }[]>`SELECT status FROM agents WHERE id = ${lead}`;
  if (lead === null || agent?.status !== 'active') {
    return { consult: false, lead: null, skippedReason: `${p?.name ?? 'the project'} has no active Lead` };
  }
  return { consult: true, lead, skippedReason: null };
}

/** The job a case in `state` at `revision` waits for, or null (it waits for the owner or is finished). */
export function caseJob(caseId: string, state: CaseState, revision: number): NextJob | null {
  if (state === 'investigating' || state === 'awaiting_consult') {
    return { task: 'consult', payload: { case_id: caseId, revision }, jobKey: `case:${caseId}:consult:${revision}` };
  }
  if (state === 'drafting') return { task: 'cos.case', payload: { case_id: caseId, revision }, jobKey: `case:${caseId}:cos:${revision}` };
  return null;
}

/** Moves a new case to its first working state and (re-)enqueues the job its state needs. Safe to call again. */
export async function advanceCase(deps: OrchDeps, caseId: string): Promise<void> {
  let c = await loadCase(deps, caseId);
  if (c.state === 'new') {
    const d = await consultDecision(deps, c);
    const to: CaseState = d.consult ? 'investigating' : 'drafting';
    if (await transitionCase(deps.sql, caseId, ['new'], to, 'orch:case.open', { revision: c.revision,
      then: caseJob(caseId, to, c.revision), crashAt: 'orch.case_open.after_transition' })) return;
    c = await loadCase(deps, caseId);
  }
  const job = caseJob(caseId, c.state, c.revision);
  if (job) await enqueue(deps.sql, job.task, job.payload, { jobKey: job.jobKey });
}

// ─────────────────────────────── 5. consult ───────────────────────────────

const ConsultOutcomeSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('answered'), reply: z.record(z.string(), z.unknown()), messageId: z.string().nullable() }),
  z.object({ status: z.literal('timed_out') }),
  z.object({ status: z.literal('failed'), reason: z.string().max(200) }),
]);

export async function consultStage(deps: OrchDeps, caseId: string, revision: number, signal: AbortSignal): Promise<void> {
  const { sql } = deps;
  let c = await loadCase(deps, caseId);
  if (c.revision !== revision) return;
  if (c.state === 'investigating') {
    await transitionCase(sql, caseId, ['investigating'], 'awaiting_consult', 'orch:consult', { revision, consultStatus: 'pending' });
    c = await loadCase(deps, caseId);
  }
  if (c.state !== 'awaiting_consult') return;
  const d = await consultDecision(deps, c);
  const ask = await caseAsk(deps, c);
  let outcome: ConsultOutcome;
  if (!d.consult || d.lead === null || c.project_id === null || !ask) {
    outcome = { status: 'failed', reason: 'consult_no_longer_applies' };
  } else {
    const lead = d.lead;
    const projectId = c.project_id;
    const request = ConsultRequest.parse({ v: 1, question: `${ask.text}\n\nQuoted from the thread: "${ask.quote}"`.slice(0, 2000),
      why: 'The owner needs to know if this is feasible before replying.', want: 'feasibility', mode: 'quick',
      context_refs: c.source_event === null ? [] : [{ kind: 'event', id: c.source_event }] });
    const deadline = new Date(deps.now().getTime() + (deps.consultTimeoutMs ?? DEFAULT_CONSULT_TIMEOUT_MS));
    const out = await runStep(deps, { agent: lead, sessionAgent: 'cos', runtime: 'agent', triggerKind: consultKind(revision),
      crashAt: 'orch.step.consult.after_model_call',
      triggerRef: caseId, treeId: c.tree_id, caseId, domain: c.domain,
      budgetTokens: deps.budgets?.consult ?? DEFAULT_BUDGETS.consult, manifest: { case: caseId, want: 'feasibility' },
      // The Lead's lane (plan L7): the lead ladder, the other plan then the API lane; the callee session carries it.
      pick: { route: request.mode === 'thorough' ? 'lead_thorough' : 'lead', harness: 'claude' } },
    (auth) => deps.steps.consulter.consult({ caseId, treeId: c.tree_id, domain: c.domain, leadAgent: lead, projectId,
      fromSessionId: auth.sessionId, request, deadline, signal, ...(isClaudeLane(auth.lane) ? { lane: auth.lane } : {}),
      ...(auth.onUsage ? { onUsage: auth.onUsage } : {}) }),
    (o) => ConsultOutcomeSchema.parse(o) as unknown as JsonObject);
    outcome = ConsultOutcomeSchema.parse(out) as ConsultOutcome;
  }
  const answered = outcome.status === 'answered';
  // A halt during the consult (S-halt, D-198): the Lead was killed, so its silence is not an answer. The case is parked
  // `halted` with the consult still pending; the owner's restart after the resume asks the Lead again.
  if (!answered && await isHalted(sql, deps.gate)) {
    await transitionCase(sql, caseId, ['awaiting_consult'], 'halted', 'orch:halt', { revision });
    await cancelCaseConsults(sql, caseId, 'orch:halt');
    return;
  }
  // The transition and the cos.case job commit together (#17): a re-run of this job finds the case drafting and
  // returns, so a crash between the two used to leave the case drafting with no job.
  await transitionCase(sql, caseId, ['awaiting_consult'], 'drafting', 'orch:consult',
    { revision, consultStatus: answered ? 'answered' : 'timed_out', then: caseJob(caseId, 'drafting', revision),
      crashAt: 'orch.consult.after_transition' });
}

// ─────────────────────────────── 6. cos.case ───────────────────────────────

async function caseAsk(deps: OrchDeps, c: CaseRow): Promise<{ text: string; quote: string; due_text: string | null } | null> {
  if (c.source_event === null) return null;
  const q = await getStage<QReadStage>(deps.sql, c.source_event, 'qread');
  const out = q?.output ? QReadOutput.parse(q.output) : null;
  const hash = await deps.sql<{ ask_hash: Buffer }[]>`SELECT ask_hash FROM cases WHERE id = ${c.id}`;
  return out?.asks.find((a) => hash[0] !== undefined && askHash(a.quote).equals(hash[0].ask_hash)) ?? null;
}

/**
 * The latest answered consult of this case (any revision: a recheck doesn't consult again). A reply that landed
 * after the consult timed out (S-async) is read from the gate's message, since its run ended `timed_out`.
 */
async function latestConsultReply(deps: OrchDeps, c: CaseRow): Promise<JsonObject | null> {
  const rows = await deps.sql<{ output: JsonValue }[]>`
    SELECT output FROM runs WHERE trigger_ref = ${c.id} AND trigger_kind LIKE 'consult.r%' AND status = 'ok'
    ORDER BY started_at DESC`;
  for (const r of rows) {
    const o = ConsultOutcomeSchema.safeParse(r.output);
    if (o.success && o.data.status === 'answered') return o.data.reply as JsonObject;
  }
  if (c.consult_status !== 'answered') return null;
  const [late] = await deps.sql<{ body: JsonObject }[]>`
    SELECT body FROM agent_messages WHERE case_id = ${c.id} AND kind = 'consult.reply' ORDER BY created_at DESC LIMIT 1`;
  return late?.body ?? null;
}

// ─────────────────────────────── S-async: a late consult reply ───────────────────────────────

/**
 * A Lead reply that landed after orch went on without it (the consult timed out; ROADMAP §15.1 S-async; D-188).
 * Once the case has its card: a card still pending is withdrawn and the case rechecked with the answer (the CoS
 * proposes again, the owner decides on the new card); in every case the owner is told, through the notifier, what
 * the Lead said. Cases still drafting are left alone until they propose. Each late reply is handled once (the case's
 * consult_status moves from `timed_out` to `answered` under a guard). Returns the number handled.
 */
export async function lateConsultTick(deps: OrchDeps): Promise<number> {
  const { sql } = deps;
  const rows = await sql<{ case_id: string; state: CaseState; reply_id: string; body: JsonObject; lead: string;
    p_id: string | null; p_status: string | null }[]>`
    SELECT c.id AS case_id, c.state, r.id AS reply_id, r.body, r.from_agent AS lead, p.id AS p_id, p.status AS p_status
    FROM cases c
    JOIN LATERAL (SELECT id, body, from_agent FROM agent_messages WHERE case_id = c.id AND kind = 'consult.reply'
                  ORDER BY created_at DESC LIMIT 1) r ON true
    LEFT JOIN LATERAL (SELECT id, status FROM proposals WHERE case_id = c.id AND status <> 'superseded'
                       ORDER BY created_at DESC LIMIT 1) p ON true
    WHERE c.consult_status = 'timed_out' AND c.state NOT IN ('new', 'investigating', 'awaiting_consult', 'drafting')`;
  let n = 0;
  for (const r of rows) {
    const claimed = await sql`UPDATE cases SET consult_status = 'answered' WHERE id = ${r.case_id} AND consult_status = 'timed_out'`;
    if (claimed.count !== 1) continue;
    const withdrawn = r.p_id !== null && r.p_status === 'pending' && await invalidatePending(sql, r.p_id, 'consult_late');
    const verdict = typeof r.body['verdict'] === 'string' ? r.body['verdict'] : 'answered';
    const conf = typeof r.body['confidence'] === 'number' ? ` (${Math.round(r.body['confidence'] * 100)}%)` : '';
    const answer = typeof r.body['answer'] === 'string' ? r.body['answer'] : '';
    // The card's own status, not only the case's: syncCases runs after this tick, so a card approved a moment ago
    // still has its case `proposed`.
    const after = r.p_status === 'approved' || r.state === 'approved' || r.state === 'executing' || r.state === 'done';
    // An auto proposal (D-241) went out without the owner: say so rather than "you decided".
    const [auto] = !after || r.p_id === null ? [] : await sql`
      SELECT 1 FROM executions x JOIN actions a ON a.id = x.action_id WHERE a.proposal_id = ${r.p_id} AND x.authorization_kind = 'auto'
      LIMIT 1`;
    const parked = r.state === 'halted' || r.state === 'paused';
    await notify(notifierDeps(deps), { kind: 'consult_late', tier: withdrawn || after ? 'decide' : 'brief', dedupKey: r.reply_id,
      body: { what: `${r.lead} answered late: ${verdict}${conf}`, why: answer.replace(/\s+/g, ' ').trim() || 'No answer text.',
        recommend: withdrawn ? 'The card made without it is withdrawn; a new one follows.'
          : after && auto ? 'The reply already went out without it; check it still holds.'
            : after ? 'You already decided without it; check it still holds.'
            : parked ? 'The case is paused; restarting it uses this answer.' : 'Nothing to decide: the case is closed.' } });
    deps.log?.info('late consult reply', { case: r.case_id, state: r.state, withdrawn });
    n++;
  }
  return n;
}

/** How many of the thread's latest messages the CoS sees. */
const THREAD_WINDOW = 20;

/**
 * The thread the CoS decided this revision on (its run's manifest, D-259): the gate refuses to run a reply when a
 * newer inbound message it never saw is on the thread. Null for a run recorded before the manifest carried it.
 */
async function cosSeen(deps: OrchDeps, caseId: string, revision: number): Promise<{ eventIds: string[]; since: string | null } | null> {
  const [r] = await deps.sql<{ seen: JsonValue; since: JsonValue }[]>`
    SELECT context_manifest->'thread_seen' AS seen, context_manifest->'thread_since' AS since FROM runs
    WHERE agent_id = 'cos' AND trigger_kind = ${caseKind(revision)} AND trigger_ref = ${caseId} AND status = 'ok'`;
  if (!r || !Array.isArray(r.seen)) return null;
  return { eventIds: r.seen.filter((x): x is string => typeof x === 'string'), since: typeof r.since === 'string' ? r.since : null };
}

export async function cosCaseStage(deps: OrchDeps, caseId: string, revision: number): Promise<void> {
  const { sql } = deps;
  const c = await loadCase(deps, caseId);
  if (c.state !== 'drafting' || c.revision !== revision) return;
  const ask = await caseAsk(deps, c);
  if (!ask) throw new PermanentJobError('case ask not found');
  const [project] = c.project_id === null ? [] : await sql<{ id: string; name: string; attrs: JsonObject }[]>`
    SELECT id, name, attrs FROM entities WHERE id = ${c.project_id}`;
  const [sender] = c.sender_id === null ? [] : await sql<{ name: string; status: string }[]>`
    SELECT name, status FROM entities WHERE id = ${c.sender_id}`;
  const stakeholders = Array.isArray(project?.attrs['stakeholders']) ? (project.attrs['stakeholders'] as string[]) : [];
  const decision = await consultDecision(deps, c);
  const reply = await latestConsultReply(deps, c);
  // The card a recheck replaces: invalidated, expired, or approved but stopped by a crash before any effect.
  const [prev] = await sql<{ id: string; status: string }[]>`
    SELECT id, CASE status WHEN 'approved' THEN 'not_sent' ELSE status END AS status FROM proposals
    WHERE case_id = ${caseId} AND status IN ('invalidated', 'expired', 'approved')
    ORDER BY created_at DESC LIMIT 1`;
  const str = (v: JsonValue | undefined): string | null => (typeof v === 'string' ? v : null);
  const input: CosCaseInput = {
    caseId, revision, domain: c.domain,
    project: project ? { id: project.id, name: project.name, lead: str(project.attrs['lead']), repo: str(project.attrs['repo']) } : null,
    sender: { personId: c.sender_id, name: sender?.name ?? null, status: sender?.status ?? null,
      stakeholder: c.sender_id !== null && stakeholders.includes(c.sender_id) },
    ask: { text: ask.text, quote: ask.quote, dueText: ask.due_text },
    now: ownerLocalNow(deps.now(), deps.gate.timeZone),
    deadline: c.deadline?.toISOString() ?? null,
    deadlineUnparsed: c.deadline === null ? c.deadline_text : null,
    respondBy: c.respond_by?.toISOString() ?? null,
    thread: await threadMessages(sql, c.thread_key, { limit: THREAD_WINDOW }),
    consult: reply !== null ? { status: 'answered', reply }
      : c.consult_status === 'timed_out' ? { status: 'timed_out' } : { status: 'none', skippedReason: decision.skippedReason },
    recheck: prev && revision > 0 ? { previousProposal: prev.id, reason: prev.status } : null,
    githubRepo: deps.github?.repo ?? null,
  };
  const out = CosCaseOutput.parse(await runStep(deps, { agent: 'cos', runtime: 'step', triggerKind: caseKind(revision),
    triggerRef: caseId, treeId: c.tree_id, caseId, domain: c.domain, budgetTokens: deps.budgets?.cos ?? DEFAULT_BUDGETS.cos,
    pick: { route: 'cos' },
    // thread_seen / thread_since: what the CoS decided on, for the gate's staleness check at propose (S-stale, D-259).
    manifest: { case: caseId, revision, thread: input.thread.length, consult: input.consult.status,
      thread_seen: input.thread.map((m) => m.eventId),
      thread_since: input.thread.length >= THREAD_WINDOW ? (input.thread[0]?.occurredAt ?? null) : null } },
  (auth) => deps.steps.cos.caseStep(input, auth),
  (o) => CosCaseOutput.parse(o) as unknown as JsonObject));
  if (out.decision === 'no_action') {
    await transitionCase(sql, caseId, ['drafting'], 'closed_silent', 'orch:cos.case', { revision });
    return;
  }
  crashPoint('orch.cos.before_enqueue_draft'); // restart: the re-run reuses the CoS run's output, enqueues draft
  await enqueue(sql, 'draft', { case_id: caseId, revision }, { jobKey: `case:${caseId}:draft:${revision}` });
}

// ─────────────────────────────── 7. draft ───────────────────────────────

const WRITER_TRIES = 2;

export async function draftStage(deps: OrchDeps, caseId: string, revision: number): Promise<void> {
  const { sql } = deps;
  const c = await loadCase(deps, caseId);
  if (c.state !== 'drafting' || c.revision !== revision) return;
  const cos = await cosOutput(deps, caseId, revision);
  const thread = await threadMessages(sql, c.thread_key, { limit: THREAD_WINDOW });
  const [to] = c.sender_id === null ? [] : await sql<{ name: string }[]>`SELECT name FROM entities WHERE id = ${c.sender_id}`;
  const check = await draftCheckAllowance(deps, c, cos.content_spec);
  let fallback = true;
  for (let i = 0; i < WRITER_TRIES && fallback; i++) {
    try {
      await runStep(deps, { agent: 'writer', runtime: 'step', triggerKind: caseKind(revision), triggerRef: caseId,
        treeId: c.tree_id, caseId, domain: c.domain, budgetTokens: deps.budgets?.writer ?? DEFAULT_BUDGETS.writer,
        manifest: { case: caseId, revision, lang: cos.content_spec.lang },
        // Gemini, then Opus on a plan (plan L6, W1), when Gemini refused (`shed`) or failed to answer (an error, a
        // timeout, invalid output: fallOverOnFailure); with no room on either, or both failing, the card carries the
        // CoS's plain draft. A draft the check refused twice does not fall over (draft_rejected, steps/writer.ts).
        pick: { route: 'writer', onExhausted: 'throw', fallOverOnFailure: true } },
      (auth) => deps.steps.writer.draft({ caseId, revision, spec: cos.content_spec, thread,
        recipient: { name: to?.name ?? null }, ...check }, auth),
      (o) => WriterOutput.parse(o) as unknown as JsonObject);
      fallback = false;
    } catch (err) {
      deps.log?.warn('writer failed', { case: caseId, revision, attempt: i + 1, error: err instanceof Error ? err.name : 'Error',
        code: err instanceof StepError ? err.code : null });
    }
  }
  // Twice failed: the card carries the CoS's plain draft and says so (§15.1 step 7).
  await enqueue(sql, 'propose', { case_id: caseId, revision, writer_fallback: fallback }, { jobKey: `case:${caseId}:propose:${revision}` });
}

/**
 * What the Writer's draft check (core/containment.ts) allows beyond spec ∪ thread: the names of known people (the
 * owner's own left out) and the case's resolved dates in owner-local time, the ask's deadline and each commitment's
 * due date (the same ones `buildBundle` records). Never shown to the Writer: the step input, and so the cassette
 * key, stays as it was.
 */
async function draftCheckAllowance(deps: OrchDeps, c: CaseRow, spec: ContentSpec)
  : Promise<{ people: string[]; dates: string[] }> {
  const people = (await deps.sql<{ name: string }[]>`
    SELECT DISTINCT name FROM entities
    WHERE kind = 'person' AND merged_into IS NULL AND coalesce(attrs->>'owner', '') <> 'true'
    ORDER BY name`).map((r) => r.name);
  const { timeZone } = await loadOwnerSettings(deps.sql, deps);
  const [src] = c.source_event === null ? [] : await deps.sql<{ occurred_at: Date }[]>`
    SELECT occurred_at FROM events WHERE id = ${c.source_event}`;
  const at = [c.deadline?.toISOString() ?? null, ...spec.commitments.map((k) => commitmentDue(k, c, src?.occurred_at ?? null, timeZone))];
  const dates = [...new Set(at.flatMap((iso) => (iso === null ? [] : [localIsoMinute(new Date(iso), timeZone)])))];
  return { people, dates };
}

async function cosOutput(deps: OrchDeps, caseId: string, revision: number): Promise<CosCaseOutput> {
  const out = await runOutput(deps.sql, 'cos', caseKind(revision), caseId);
  if (out === null) throw new PermanentJobError('no cos.case output for this revision');
  return CosCaseOutput.parse(out);
}

// ─────────────────────────────── 8. propose ───────────────────────────────

/**
 * The gate bundle for a case (§15.1 step 8): A1 the reply, A2 github.issue.create (when configured), then commitments.
 * The reply goes back where the ask came from: `slack.message.reply` for a Slack source (in the ask's thread, or at the
 * top level of an unthreaded DM; the Writer's plain text escaped for mrkdwn, D-267), `telegram.message.send` for the
 * owner's Telegram account (in the ask's forum topic; quoting the ask in a group, not in a private chat; D-271), else
 * the sim's `chat.send`.
 */
export async function buildBundle(deps: OrchDeps, c: CaseRow, cos: CosCaseOutput, text: string)
  : Promise<{ type: string; params: JsonObject }[]> {
  const route = c.source_event === null ? null : await getStage<RouteStage>(deps.sql, c.source_event, 'route');
  const [src] = c.source_event === null ? [] : await deps.sql<{ occurred_at: Date }[]>`
    SELECT occurred_at FROM events WHERE id = ${c.source_event}`;
  const { timeZone } = await loadOwnerSettings(deps.sql, deps);
  const slack = await slackReplyOf(deps, c);
  const telegram = slack === null ? await telegramReplyOf(deps, c) : null;
  const actions: { type: string; params: JsonObject }[] = [
    slack !== null
      ? { type: 'slack.message.reply', params: { conversation: slack.conversation, thread_ts: slack.thread_ts, text: slackEscape(text) } }
      : telegram !== null
        ? { type: 'telegram.message.send', params: { ...telegram, text } }
        : { type: 'chat.send', params: { channel: route?.channel ?? '', thread_key: c.thread_key, text } },
  ];
  if (deps.github && cos.issue) {
    actions.push({ type: 'github.issue.create', params: { repo: deps.github.repo, title: cos.issue.title, body: cos.issue.body, labels: [] } });
  }
  for (const k of cos.content_spec.commitments) {
    actions.push({ type: 'commitment.record', params: { side: 'me', text: k.what, thread_key: c.thread_key,
      due_at: commitmentDue(k, c, src?.occurred_at ?? null, timeZone) } });
  }
  return actions;
}

/** Where a Slack-sourced case's reply goes (conversation key and thread), or null for any other source. */
async function slackReplyOf(deps: OrchDeps, c: CaseRow): Promise<{ conversation: string; thread_ts: string | null } | null> {
  if (c.source_event === null) return null;
  const [s] = await deps.sql<{ connector: string }[]>`
    SELECT s.connector FROM events e JOIN sources s ON s.id = e.source_id WHERE e.id = ${c.source_event}`;
  if (s?.connector !== 'slack') return null;
  const norm = await getStage<NormalizeStage>(deps.sql, c.source_event, 'normalize');
  const conversation = norm?.conversation.key ?? '';
  const target = slackReplyTarget(conversation, c.thread_key);
  if (target === null) throw new PermanentJobError('slack case thread is not in its conversation');
  return { conversation, thread_ts: target.thread_ts };
}

/**
 * Where a reply to a case from the owner's Telegram account goes, or null for any other source: the conversation, its
 * forum topic (from the thread key), and, in a group, the ask's message id as the reply quote (a private chat gets a
 * plain message, as a person would answer).
 */
async function telegramReplyOf(deps: OrchDeps, c: CaseRow)
  : Promise<{ conversation: string; topic_id: number | null; reply_to_msg_id: number | null } | null> {
  if (c.source_event === null) return null;
  const [s] = await deps.sql<{ connector: string; object_key: string }[]>`
    SELECT s.connector, e.object_key FROM events e JOIN sources s ON s.id = e.source_id WHERE e.id = ${c.source_event}`;
  if (s?.connector !== 'telegram_user') return null;
  const norm = await getStage<NormalizeStage>(deps.sql, c.source_event, 'normalize');
  const conversation = norm?.conversation.key ?? '';
  const target = telegramTopicOf(conversation, c.thread_key);
  if (target === null) throw new PermanentJobError('telegram case thread is not in its conversation');
  const ask = s.object_key.startsWith(`${conversation}:`) ? Number(s.object_key.slice(conversation.length + 1)) : NaN;
  const quote = norm?.conversation.type !== 'user' && Number.isSafeInteger(ask) && ask > 0 ? ask : null;
  return { conversation, topic_id: target.topic_id, reply_to_msg_id: quote };
}

function commitmentDue(k: ContentSpec['commitments'][number], c: CaseRow, ref: Date | null, timeZone: string): string | null {
  if (k.use_ask_deadline) return c.deadline?.toISOString() ?? null;
  if (k.due_text === null || ref === null) return null;
  const d = resolveDeadline(k.due_text, ref, timeZone);
  return d.status === 'resolved' ? d.at.toISOString() : null;
}

export async function proposeStage(deps: OrchDeps, caseId: string, revision: number, writerFallback: boolean): Promise<void> {
  const { sql } = deps;
  const c = await loadCase(deps, caseId);
  if (c.state !== 'drafting' || c.revision !== revision) return;
  // The owner revoked the case's session tree (`sbrain revoke session|tree`): nothing it would propose executes, so the
  // case closes silently instead of proposing from a fresh session in the same tree (D-284 (8)).
  const [revoked] = await sql`SELECT 1 FROM sessions WHERE tree_id = ${c.tree_id} AND revoked_at IS NOT NULL LIMIT 1`;
  if (revoked) {
    await transitionCase(sql, caseId, ['drafting'], 'closed_silent', 'orch:revoked', { revision });
    return;
  }
  const cos = await cosOutput(deps, caseId, revision);
  const written = writerFallback ? null : await runOutput(sql, 'writer', caseKind(revision), caseId);
  const text = written === null ? cos.content_spec.plain_draft : WriterOutput.parse(written).text;
  const notes: string[] = [];
  const decision = await consultDecision(deps, c);
  if (c.consult_status === 'timed_out') notes.push('Lead: no answer');
  else if (decision.skippedReason !== null && c.consult_status === 'none') notes.push(`no Lead consult: ${decision.skippedReason}`);
  if (written === null) notes.push('Writer failed: CoS draft');
  const why = cardLine(notes.length === 0 ? cos.why : `${cos.why} (${notes.join('; ')})`);

  const session = await openCosSession(deps, c);
  try {
    // The gate checks the text against the spec ∪ thread (D-38 b). A Writer draft it refuses falls back to the CoS's
    // plain draft once, and the card says so; a refused plain draft fails the proposal (§15.1 step 7).
    const thread = await threadMessages(sql, c.thread_key, { limit: THREAD_WINDOW });
    const [to] = c.sender_id === null ? [] : await sql<{ name: string }[]>`SELECT name FROM entities WHERE id = ${c.sender_id}`;
    const content = { spec: cos.content_spec, thread: thread.map((m) => ({ text: m.text, author: m.author })),
      recipient: to?.name ?? null, ...(await draftCheckAllowance(deps, c, cos.content_spec)) };
    // The gate applies the owner's `ask_actions` (D-258) and refuses to run a reply decided on an older thread (D-259).
    const seen = await cosSeen(deps, caseId, revision);
    const attempt = async (body: string, why: string) => {
      const actions = await buildBundle(deps, c, cos, body);
      return propose(sql, deps.gate, { sessionId: session, caseId, what: cardLine(cos.what), why, recommend: cardLine(cos.recommend),
        actions, content, seen });
    };
    const afterPropose = async (res: Awaited<ReturnType<typeof attempt>>): Promise<void> => {
      if (!res.ok) {
        deps.log?.warn('proposal refused', { case: caseId, revision, reason: res.reason, denied: res.denied.length,
          reasons: res.denied.map((d) => `${d.seq}:${d.reason}`).join(',') });
        await transitionCase(sql, caseId, ['drafting'], 'failed', 'orch:propose', { revision });
        return;
      }
      // restart: the re-run proposes again and the gate returns this proposal (dedup_key: case, revision, agent)
      crashPoint('orch.propose.after_gate_propose');
      // The case and its notify job commit together (#17): a re-run finds the case proposed and returns, so a crash
      // between the two used to leave a card that was never notified. An auto proposal has no card: syncCases follows
      // its execution and outcomes.ts reports what was done.
      await transitionCase(sql, caseId, ['drafting'], 'proposed', 'orch:propose', { revision,
        then: res.status === 'pending'
          ? { task: 'notify', payload: { proposal_id: res.proposalId }, jobKey: `proposal:${res.proposalId}:notify` } : null });
      crashPoint('orch.propose.after_transition'); // restart: notify runs; boot recovery closes this CoS session
      // Stale at birth (a newer message landed while the case was drafting, D-259): back to the CoS now.
      if (res.status === 'invalidated') await syncCases(deps);
    };
    // A real channel's reply is never refused for containment (ACTIONS §9.3, D-267, D-268). When the owner reviews it
    // (`ask_actions` names a type of the bundle), the Writer's draft goes on the card as written, with the warning on the
    // why line. Otherwise (auto) a flagged Writer draft is redrafted here, before anything is queued (the CoS's plain
    // draft, as for chat.send), and a plain draft still flagged goes out with the warning (in the trace).
    const bundle = await buildBundle(deps, c, cos, text);
    const replyType = bundle[0]?.type ?? '';
    if (SLACK_SEND_TYPES.has(replyType) || TELEGRAM_SEND_TYPES.has(replyType)) {
      const flags = (t: string) => checkSinkText(t, content);
      const asks = await ownerAskTypes(sql); // the gate reads it again at propose; a change in between only moves a redraft
      const reviewed = asks.has('*') || bundle.some((a) => asks.has(a.type));
      let body = text;
      let notesNow = notes;
      if (written !== null && !reviewed && flags(text).length > 0) {
        deps.log?.warn('writer draft flagged by containment: redrafted', { case: caseId, revision });
        body = cos.content_spec.plain_draft;
        notesNow = [...notes, 'Writer draft flagged: CoS draft'];
      }
      const left = flags(body);
      if (left.length > 0) notesNow = [...notesNow, `warning ${formatFlags(left)}`];
      const res = await attempt(body, cardLine(notesNow.length === 0 ? cos.why : `${cos.why} (${notesNow.join('; ')})`));
      await afterPropose(res);
      return;
    }
    let res = await attempt(text, why);
    if (!res.ok && written !== null && res.reason === 'containment:text') {
      deps.log?.warn('writer draft refused at the sink', { case: caseId, revision });
      res = await attempt(cos.content_spec.plain_draft, cardLine(`${cos.why} (${[...notes, 'Writer draft refused: CoS draft'].join('; ')})`));
    }
    await afterPropose(res);
  } finally {
    await closeSession(sql, session); // execution ignores a closed proposing session; only revocation counts
  }
}

/** The CoS session a proposal is made under; it calls no model, so it gets no token budget. */
async function openCosSession(deps: OrchDeps, c: CaseRow): Promise<string> {
  const s = await openSession(deps.sql, deps.gate, { agentId: 'cos', domain: c.domain, originChannel: 'event', caseId: c.id,
    treeId: c.tree_id, ttlSeconds: 600, budgetTokens: 0 });
  return s.id;
}

// ─────────────────────────────── 9. notify ───────────────────────────────

const H = 3_600_000;

/** "Tue 2026-12-01 10:02 Europe/Paris": the case's time for the CoS (D-238). */
export function ownerLocalNow(now: Date, timeZone: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now).map((x) => [x.type, x.value]));
  return `${p['weekday']} ${p['year']}-${p['month']}-${p['day']} ${p['hour']}:${p['minute']} ${timeZone}`;
}

/**
 * The tier a proposal card suggests to the notifier: `interrupt` when the case's resolved deadline is under 4 h away
 * or the Q-reader read the ask as `urgent`, else `decide`. A suggestion only: the policy (`decide` in notifier.ts)
 * grants an interrupt by rule alone (the sender is in interrupt_senders and the deadline is under 4 h away).
 * A message that forwards someone else's (the `forwarded` badge, D-66) always suggests `decide`: its text, and so its
 * deadline, is not the sender's, so the sender's interrupt status must not lend it an interrupt (D-224; found by the
 * triage eval). Pure, so the eval (src/cli/eval/) runs the same mapping (D-222).
 */
export function proposalTier(deadline: Date | null, urgent: boolean, now: Date, forwarded = false): 'interrupt' | 'decide' {
  if (forwarded) return 'decide';
  const soon = deadline !== null && deadline.getTime() - now.getTime() < 4 * H;
  return soon || urgent ? 'interrupt' : 'decide';
}

/**
 * Hands the card to the notifier (src/orch/notifier.ts, INTERFACE.md §11.3) with the tier `proposalTier` suggests,
 * so untrusted text never buys an interrupt (R3). Otherwise the card waits for the next decision window, or a focus
 * block's end, unless its respond_by needs it sooner.
 */
export async function notifyStage(deps: OrchDeps, proposalId: string): Promise<void> {
  const { sql } = deps;
  const [p] = await sql<{ status: string; case_id: string | null; respond_by: Date | null }[]>`
    SELECT status, case_id, respond_by FROM proposals WHERE id = ${proposalId}`;
  if (!p) throw new PermanentJobError('proposal not found');
  if (p.status !== 'pending') return; // dead before it reached the owner (a newer message, a supersession)
  const [c] = p.case_id === null ? [] : await sql<{ sender_id: string | null; deadline: Date | null; respond_by: Date | null;
    urgent: boolean; forwarded: boolean }[]>`
    SELECT c.sender_id, c.deadline, c.respond_by,
           coalesce((SELECT s.result #>> '{output,claimed_urgency}' FROM event_stages s
                     WHERE s.event_id = c.source_event AND s.stage = 'qread') = 'urgent', false) AS urgent,
           coalesce((SELECT s.result->'badges' @> '["forwarded"]'::jsonb FROM event_stages s
                     WHERE s.event_id = c.source_event AND s.stage = 'normalize'), false) AS forwarded
    FROM cases c WHERE c.id = ${p.case_id}`;
  crashPoint('orch.notify.after_insert'); // restart: notify finds the row (once per proposal) and delivers it if due
  await notify(notifierDeps(deps), { kind: 'proposal', proposalId,
    tier: proposalTier(c?.deadline ?? null, c?.urgent === true, deps.now(), c?.forwarded === true),
    senderId: c?.sender_id ?? null, deadline: c?.deadline ?? null, respondBy: p.respond_by ?? c?.respond_by ?? null });
  crashPoint('orch.notify.after_deliver'); // restart: the re-run finds the row delivered and sends nothing
}

// ─────────────────────────────── 10. outcome ───────────────────────────────

interface SyncRow {
  id: string;
  state: CaseState;
  revision: number;
  p_status: string;
  n: number;
  ok: number;
  running: number;
  started: number;
  bad: number;
  not_sent: number;
  halt_stopped: number;
  halt_refused: number;
  owner_stopped: boolean;
  p_dedup: Buffer;
  not_sent_proposals: number;
}

/** The forward path through the case graph from `from` to a terminal or working state. */
function pathTo(from: CaseState, to: CaseState): CaseState[] {
  if (from === to) return [];
  const chain: CaseState[] = ['proposed', 'approved', 'executing'];
  const i = chain.indexOf(from);
  if (to === 'done' || to === 'failed') return [...chain.slice(i + 1), to];
  const j = chain.indexOf(to);
  if (j >= 0) return j > i ? chain.slice(i + 1, j + 1) : [];
  return [to];
}

/**
 * Brings each case with a live proposal in line with its latest proposal and that proposal's executions: approved,
 * executing, done or failed; rejected; expired. A bundle that died before anything ran (invalidated by a newer
 * message, or an approval that expired) sends the case back to drafting at the next revision and re-enqueues the
 * CoS (recheck); one a halt stopped parks the case `halted` instead (G6). So does a bundle that a crash stopped
 * before any effect: every member that started was found `not_sent` by reconciliation and none succeeded (ACTIONS.md
 * §9.6: never re-sent blindly). The CoS then decides with the reason (`recheck.reason = not_sent`) whether to propose
 * again, and the owner has been told what did not go out (outcomes.ts; plan G5, D-258). Idempotent; runs after every
 * outbox pass, every sweep and every invalidation.
 */
export async function syncCases(deps: OrchDeps): Promise<number> {
  const { sql } = deps;
  const rows = await sql<SyncRow[]>`
    SELECT c.id, c.state, c.revision, p.status AS p_status,
           count(a.id)::int AS n,
           count(a.id) FILTER (WHERE a.status = 'succeeded')::int AS ok,
           count(a.id) FILTER (WHERE a.status = 'executing')::int AS running,
           count(a.id) FILTER (WHERE a.status IN ('executing', 'succeeded', 'failed', 'unknown'))::int AS started,
           count(a.id) FILTER (WHERE a.status IN ('failed', 'unknown'))::int AS bad,
           count(a.id) FILTER (WHERE a.status = 'failed' AND EXISTS (SELECT 1 FROM executions x WHERE x.action_id = a.id
                                 AND x.error = 'reconcile:not_sent'))::int AS not_sent,
           count(a.id) FILTER (WHERE a.status = 'cancelled' AND EXISTS (SELECT 1 FROM executions x WHERE x.action_id = a.id
                                 AND x.error = 'cancelled:halted'))::int AS halt_stopped,
           -- claimed, then refused by the executor's own halt check before anything went out (D-268, D-284)
           count(a.id) FILTER (WHERE a.status = 'failed' AND EXISTS (SELECT 1 FROM executions x WHERE x.action_id = a.id
                                 AND x.error = 'cancelled:halted'))::int AS halt_refused,
           -- the owner stopped it: a revoked session (sbrain revoke session|tree), a revoked approval, a forget
           (bool_or(EXISTS (SELECT 1 FROM executions x WHERE x.action_id = a.id
                              AND x.error IN ('invalidated:recheck:session_revoked', 'invalidated:approval_revoked',
                                              'invalidated:forgotten')))
            OR EXISTS (SELECT 1 FROM sessions s WHERE s.id = p.session_id AND s.revoked_at IS NOT NULL)) AS owner_stopped,
           p.dedup_key AS p_dedup,
           (SELECT count(DISTINCT y.proposal_id)::int FROM executions x JOIN actions y ON y.id = x.action_id
            JOIN proposals q ON q.id = y.proposal_id
            WHERE q.case_id = c.id AND x.error = 'reconcile:not_sent') AS not_sent_proposals
    FROM cases c
    JOIN LATERAL (SELECT id, status, session_id, dedup_key FROM proposals WHERE case_id = c.id AND status <> 'superseded'
                  ORDER BY created_at DESC LIMIT 1) p ON true
    JOIN actions a ON a.proposal_id = p.id
    WHERE c.state IN ('proposed', 'approved', 'executing')
       OR (c.state = 'failed' AND EXISTS (SELECT 1 FROM executions x JOIN actions y ON y.id = x.action_id
                                           WHERE y.proposal_id = p.id AND x.error = 'reconcile:not_sent'))
    GROUP BY c.id, c.state, c.revision, p.status, p.session_id, p.dedup_key`;
  let changed = 0;
  for (const r of rows) {
    let target: CaseState | 'recheck' | 'retry' | null;
    if (r.n > 0 && r.ok === r.n) target = 'done';
    // G5, once per case (D-284 (7)): only the current revision's bundle retries (a refused re-propose leaves the old
    // not-sent bundle latest, and must not bump the revision again on every pass), and only the case's first not-sent
    // bundle (a reconcile that wrongly says "absent" must not post again and again). Otherwise the case fails.
    else if (r.ok === 0 && r.running === 0 && r.started > 0 && r.not_sent === r.started) {
      target = r.p_dedup.equals(sha256(`${r.id}|${r.revision}|cos`)) && r.not_sent_proposals === 1 ? 'retry' : 'failed';
    }
    // Claimed, then refused by the executor's halt check before anything went out: parked like a bundle the halt
    // cancelled before its claim (G6; D-284 (6)).
    else if (r.ok === 0 && r.running === 0 && r.started > 0 && r.halt_refused === r.started) target = 'halted';
    else if (r.bad > 0 && r.running === 0) target = 'failed';
    else if (r.started > 0) target = r.running > 0 || r.p_status === 'approved' ? 'executing' : 'failed';
    else if (r.p_status === 'pending') target = 'proposed';
    else if (r.p_status === 'approved') target = 'approved';
    else if (r.p_status === 'rejected') target = 'rejected';
    // A bundle a halt stopped before anything ran (G6): the case is parked, then paused at the resume, and the owner
    // restarts or closes it (D-198). It never re-proposes, and so never re-sends, on its own.
    else if (r.p_status === 'invalidated' && r.halt_stopped > 0) target = 'halted';
    // A bundle the owner stopped (a revoked session or tree, a revoked approval, a forget) is not decided again: a
    // recheck would propose a new, auto-executed reply in a fresh session (D-284 (8)). The case closes silently.
    else if (r.p_status === 'invalidated' && r.owner_stopped) target = 'closed_silent';
    else if (r.p_status === 'invalidated') target = 'recheck';
    else if (r.p_status === 'expired') target = r.state === 'approved' ? 'recheck' : 'expired';
    else target = null;
    if (target === null || target === r.state) continue;
    if (r.state === 'failed' && target !== 'retry') continue; // a failed case moves again only for a crash retry
    const recheck = target === 'recheck' || target === 'retry';
    // A halt revokes every unstarted approval (D-136); the recheck waits for the resume, so no model work starts.
    if (recheck && await isHalted(sql, deps.gate)) continue;
    // A retry goes through `failed` (there is no executing → drafting edge); a crash there is picked up by the next
    // pass, which selects failed cases whose bundle a crash stopped.
    const path = target === 'recheck' ? [] : pathTo(r.state, target === 'retry' ? 'failed' : target);
    let from: CaseState = r.state;
    for (const step of path) {
      if (!(await transitionCase(sql, r.id, [from], step, step === 'halted' ? 'orch:halt' : 'orch:outcome', { revision: r.revision }))) break;
      from = step;
      changed++;
      crashPoint('orch.outcome.after_transition'); // restart: the next pass continues from this state
    }
    // The new revision and its cos.case job commit together (#17): a crash between them used to leave the case
    // drafting with no job, out of reach of this sweep.
    if (recheck && from === (target === 'retry' ? 'failed' : r.state)
      && await transitionCase(sql, r.id, [from], 'drafting', 'orch:recheck', { revision: r.revision, bumpRevision: true,
        then: caseJob(r.id, 'drafting', r.revision + 1), crashAt: 'orch.recheck.after_transition' })) changed++;
  }
  return changed;
}
