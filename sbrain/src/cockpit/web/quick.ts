// The /quick page (D-428, D-438; the owner's fast path: pick a project, ask, read the answer aloud in about 5 s; a
// question received on Slack or WhatsApp, or in person, answered in two taps). Phone first, top to bottom: the project
// chips (the last one used selected), the model (Opus 5.5 by default, or Fable 5.2), one large field for a question
// typed, pasted or dictated (iOS dictation, an Apple Shortcut opening /quick?q=…&go=1), then the latest chat messages,
// those that ask the owner first (orch/quick.ts latestAsks: SQL only). The page's script asks the pool to warm a
// process for the selected project and model when the page opens, when either changes and when the page comes back
// into view (POST /quick/warm). One tap on a message, or Ask, streams the warm session's answer (orch/quick.ts
// QuickPool: every tool, in a worktree of the project, its context preloaded): its tool steps in plain words while it
// checks, then the answer in large type, with the time from the tap to the first words; then Copy, Send where the
// source allows (Slack, Telegram: quickSend, the review card's own path, at most once), a follow-up and Go deeper (the
// project's Lead in a cockpit thread on it, orch/ownerturn.ts). The answer names the model and project that gave it
// (Everything routes a question naming one project to it); a follow-up goes to the chip and model selected when it is
// asked, a fresh process with the last answer when they changed. The page posts what it measured (tap to first words,
// tap to the whole answer) to the answer's run, and shows the median of the latest.
//
//   GET  /quick                 the page: never calls the model (a GET only renders; ?q= prefills, ?p= and ?m= pick
//                               the chip and the model, ?go=1 makes the page's script ask once, so a link prefetcher
//                               that runs no script asks nothing and warms nothing)
//   POST /quick/ask   (JSON)    the answer as an event stream: `delta` {t}, `step` {t}, then `done` {answer_id, text,
//                               can_send, first_ms, total_ms, by, project} or `error` {reason, text}; X-CSRF and same-origin like
//                               /push/*. `by`: the model and project that answered ("Opus 5.5 · kestrel"), shown with it
//   POST /quick/warm  (JSON)    {project, model}: a warm process for them (QuickPool.prepare), {ok}
//   POST /quick/timing (JSON)   {answer_id, tap_first_ms, tap_done_ms}: what the page measured, {ok}
//   POST /quick/send  (JSON)    the owner's Send: {ok, text}
//   POST /quick       (form)    the same ask without a script: waits for the whole answer and renders it
//   POST /quick/send  (form)    the same Send without a script: back to /quick with a notice
//   POST /quick/deeper (form)   opens the Lead's conversation on the question and goes there
//
// Nothing here sends by itself and nothing notifies (no push on any route). It says plainly when nothing can answer:
// no serve (the standalone `sbrain cockpit web` has no pool), halted (checked before the pool is called), no Claude lane
// open; the question stays in the field in every case (and in the device's storage while it is not answered).
// Sender and model text is always escaped, and the script writes it with textContent only.

import type { ServerResponse } from 'node:http';
import { z } from 'zod';
import type { Sql } from '../../core/db.js';
import type { Logger } from '../../core/log.js';
import { isHalted, type GateDeps } from '../../gate/gateway.js';
import type { LanePicker } from '../../llmproxy/picker.js';
import { noLaneReply, openAppThread, postOwnerMessage } from '../../orch/ownerturn.js';
import { listProjects } from '../../orch/projects.js';
import { DEFAULT_MODEL, DEFAULT_QUESTION, isQuickModel, latestAsks, QUICK_MODELS, QUICK_ROUTE, quickSend, quickTimings, recordPageTiming,
  whereOf, type LatestAsk, type QuickAsk, type QuickKey, type QuickModel, type QuickPool } from '../../orch/quick.js';
import { esc, form, plain, when } from './html.js';

/** Whether a Claude lane would take a quick answer now (the picker's read-only pick: SQL, no model). */
export type LaneState = { open: true } | { open: false; until: Date | null };

/** What serve gives the web cockpit for /quick; absent: the standalone cockpit, nothing can answer. */
export interface QuickWeb {
  pool: QuickPool;
  /** Conversation keys never listed: the cockpit bot's chat and its forum (serve's triage mutes them too, D-262, D-279). */
  exclude?: readonly string[];
  /** Whether a lane is open, for the page's notice before the owner asks. */
  lane?: () => Promise<LaneState>;
}

export interface QuickWebDeps {
  sql: Sql;
  gate: GateDeps;
  now: () => Date;
  quick: QuickWeb | null;
  log?: Logger;
}

/** The lane state from serve's picker (route `lead`, harness `claude`, as the pool picks); no picker: no lane. */
export function quickLaneState(picker: LanePicker | null): () => Promise<LaneState> {
  return async () => {
    if (picker === null) return { open: false, until: null };
    const p = await picker.pick({ route: QUICK_ROUTE, harness: 'claude' });
    return p.kind === 'lane' ? { open: true } : { open: false, until: p.until };
  };
}

/** The home-screen manifest of /quick: an icon added from this page opens on it. */
export const QUICK_MANIFEST = JSON.stringify({
  id: '/quick', name: 'sbrain Ask', short_name: 'Ask', start_url: '/quick', scope: '/', display: 'standalone',
  background_color: '#08090a', theme_color: '#08090a',
  icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }],
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHIP = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** How many messages the page lists at a time ("Older" pages through the rest). */
const PAGE = 30;

const NO_SERVE = 'Nothing can answer here: sbrain serve is not running, this cockpit runs on its own (sbrain cockpit web). '
  + 'Your question stays in the field; ask again once serve runs.';
const HALTED = 'sbrain is halted: nothing ran. Resume it in Controls, then ask again. Your question stays in the field.';

/** Outcome notices of /quick (`?n=<code>`), chosen by code. */
export const QUICK_NOTICES: Readonly<Record<string, { text: string; kind: 'ok' | 'error' }>> = {
  quick_sent: { text: 'Sent.', kind: 'ok' },
  quick_sent_edited: { text: 'Sent as written.', kind: 'ok' },
  quick_halted: { text: 'sbrain is halted: nothing was sent.', kind: 'error' },
  quick_newer: { text: 'A newer message arrived in that conversation: nothing was sent. Tap it to answer it too.', kind: 'error' },
  quick_done: { text: 'This answer was already sent, or decided. Nothing changed.', kind: 'error' },
  quick_no_target: { text: 'This message cannot be answered from here: copy the answer.', kind: 'error' },
  quick_unknown: { text: 'That answer is not stored any more. Ask again.', kind: 'error' },
  quick_failed: { text: 'Not sent.', kind: 'error' },
  quick_deeper_failed: { text: 'The Lead could not be opened on it.', kind: 'error' },
};

// ─────────────────────────────── input ───────────────────────────────

const optionalId = z.string().trim().regex(UUID).optional().catch(undefined);
/** The ask, as the page's script posts it (JSON) or a form without a script (the same names). */
const AskBody = z.object({
  q: z.string().optional().catch(undefined),
  event_id: optionalId,
  follow_up: optionalId,
  ask_id: optionalId,
  project: z.string().optional().catch(undefined),
  model: z.string().optional().catch(undefined),
});

/** A chip's value as the pool takes it: a project name, or null for everything. */
function chipOf(v: string | null | undefined): string | null {
  const s = (v ?? '').trim().toLowerCase();
  return CHIP.test(s) && s !== 'everything' ? s : null;
}

/** A model choice as the pool takes it: `opus` (the default) or `fable`. */
function modelOf(v: string | null | undefined): QuickModel {
  const s = (v ?? '').trim().toLowerCase();
  return isQuickModel(s) ? s : DEFAULT_MODEL;
}

function toAsk(raw: unknown): QuickAsk {
  const p = AskBody.safeParse(raw ?? {});
  const b = p.success ? p.data : {}; // not an object: nothing asked (the pool says so)
  const text = (b.q ?? '').trim();
  return { ...(b.event_id ? { eventId: b.event_id.toLowerCase() } : {}), ...(b.follow_up ? { followUpOf: b.follow_up.toLowerCase() } : {}),
    ...(b.ask_id ? { askId: b.ask_id.toLowerCase() } : {}), ...(text !== '' ? { text } : {}), project: chipOf(b.project),
    model: modelOf(b.model) };
}

/** A form body as the ask's fields. */
export function formAsk(body: URLSearchParams): QuickAsk {
  return toAsk({ q: body.get('q') ?? undefined, event_id: body.get('event_id') || undefined,
    follow_up: body.get('follow_up') || undefined, ask_id: body.get('ask_id') || undefined, project: body.get('project') ?? undefined,
    model: body.get('model') ?? undefined });
}

/** The key the page asks the pool to warm (POST /quick/warm). */
function toKey(raw: unknown): QuickKey {
  const b = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return { project: chipOf(typeof b['project'] === 'string' ? b['project'] : null),
    model: modelOf(typeof b['model'] === 'string' ? b['model'] : null) };
}

/**
 * POST /quick/warm: a warm process for the page's project and model (the page opened, either changed, the page came
 * back into view). Nothing without serve; the pool warms nothing while halted. Waits until it is ready.
 */
export async function warmFor(deps: QuickWebDeps, raw: unknown): Promise<{ ok: boolean }> {
  if (deps.quick === null) return { ok: false };
  try {
    await deps.quick.pool.prepare(toKey(raw));
    return { ok: true };
  } catch (err) {
    deps.log?.warn('quick warm failed', { error: err instanceof Error ? err.name : 'Error' });
    return { ok: false };
  }
}

/** POST /quick/timing: what the page measured for an answer, into its run (orch/quick.ts recordPageTiming). */
export async function pageTiming(deps: QuickWebDeps, raw: unknown): Promise<{ ok: boolean }> {
  const b = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const id = typeof b['answer_id'] === 'string' ? b['answer_id'].toLowerCase() : '';
  if (!UUID.test(id)) return { ok: false };
  return { ok: await recordPageTiming(deps.sql, id, { tapFirstMs: num(b['tap_first_ms']), tapDoneMs: num(b['tap_done_ms']) }) };
}

/** Why nothing can answer now, before the pool is called (no pool, or halted); null: ask. */
async function blocked(deps: QuickWebDeps): Promise<{ reason: 'no_serve' | 'halted'; text: string } | null> {
  if (deps.quick === null) return { reason: 'no_serve', text: NO_SERVE };
  if (await isHalted(deps.sql, deps.gate)) return { reason: 'halted', text: HALTED };
  return null;
}

// ─────────────────────────────── the answer ───────────────────────────────

/** An answer as the page shows it (the no-script ask renders one; the script fills the same panel). */
export interface AnswerView {
  ok: boolean;
  reason: string | null;
  text: string;
  answerId: string | null;
  canSend: boolean;
  firstMs: number | null;
  totalMs: number;
  /** What was asked, for the follow-up and Go deeper forms. */
  ask: QuickAsk;
  /** "Reply to Sam · Slack DM", or null for a typed question. */
  to: string | null;
  /** The tool steps it took, in plain words (the no-script ask). */
  steps?: string[];
  /** The model and project that answered (answeredBy), or null. */
  by?: string | null;
}

interface EventLabel {
  who: string | null;
  where: string;
  text: string | null;
  at: Date;
}

async function eventLabel(sql: Sql, id: string | undefined): Promise<EventLabel | null> {
  if (id === undefined || !UUID.test(id)) return null;
  const [e] = await sql<{ who: string | null; connector: string; ctype: string | null; title: string | null; text: string | null;
    at: Date }[]>`
    SELECT coalesce(a.name, ns.result->>'author_name') AS who, s.connector, ns.result->'conversation'->>'type' AS ctype,
           ns.result->'conversation'->>'title' AS title, e.text, e.occurred_at AS at
    FROM events e JOIN sources s ON s.id = e.source_id
      LEFT JOIN event_stages ns ON ns.event_id = e.id AND ns.stage = 'normalize'
      LEFT JOIN entities a ON a.id = e.author_id
    WHERE e.id = ${id} AND e.erased_at IS NULL`;
  return e ? { who: e.who, where: whereOf(e.connector, e.ctype, e.title), text: e.text, at: e.at } : null;
}

const toLine = (e: EventLabel | null): string | null => (e === null ? null : `Reply to ${e.who ?? 'them'} · ${e.where}`);

/** Who answered, as the page says it: the model's label and the project ("Opus 5.5 · kestrel", "Fable 5.2 · Everything"). */
export function answeredBy(a: { project: string | null; model: QuickModel }): string {
  return `${QUICK_MODELS[a.model].label} · ${a.project ?? 'Everything'}`;
}

/** The answer as an event stream (POST /quick/ask): deltas as they come, then done or error. */
export async function streamAsk(deps: QuickWebDeps, res: ServerResponse, headers: Readonly<Record<string, string>>, raw: unknown)
  : Promise<void> {
  res.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const event = (name: string, data: unknown): void => {
    if (!res.destroyed && !res.writableEnded) res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  try {
    const stop = await blocked(deps);
    if (stop !== null || deps.quick === null) {
      event('error', stop ?? { reason: 'no_serve', text: NO_SERVE });
      return;
    }
    const t0 = Date.now();
    let first: number | null = null;
    const a = await deps.quick.pool.ask(toAsk(raw), (t) => {
      first ??= Date.now() - t0;
      event('delta', { t });
    }, (s) => event('step', { t: s.text }));
    if (a.ok) event('done', { answer_id: a.answerId, text: a.text, can_send: a.canSend, first_ms: first, total_ms: Date.now() - t0,
      by: answeredBy(a), project: a.project ?? '' });
    else event('error', { reason: a.reason, text: a.text });
  } catch (err) {
    deps.log?.error('quick ask failed', { error: err instanceof Error ? err.name : 'Error' });
    event('error', { reason: 'failed', text: 'The answer failed. Your question stays in the field; ask again.' });
  } finally {
    res.end();
  }
}

/** The same ask without a script (POST /quick): the whole answer, for the page to render. */
export async function answerNow(deps: QuickWebDeps, ask: QuickAsk): Promise<AnswerView> {
  const t0 = Date.now();
  const label = toLine(await eventLabel(deps.sql, ask.eventId));
  const base = { ask, to: label, firstMs: null, answerId: null, canSend: false };
  const stop = await blocked(deps);
  if (stop !== null || deps.quick === null) {
    return { ...base, ok: false, reason: stop?.reason ?? 'no_serve', text: stop?.text ?? NO_SERVE, totalMs: Date.now() - t0 };
  }
  let first: number | null = null;
  const steps: string[] = [];
  const a = await deps.quick.pool.ask(ask, () => {
    first ??= Date.now() - t0;
  }, (s) => steps.push(s.text));
  return a.ok ? { ...base, ok: true, reason: null, text: a.text, answerId: a.answerId, canSend: a.canSend, firstMs: first, totalMs: Date.now() - t0,
    steps, by: answeredBy(a) }
    : { ...base, ok: false, reason: a.reason, text: a.text, firstMs: first, totalMs: Date.now() - t0, steps };
}

/** The owner's Send on an answer: quickSend (its draft, then the review card's Send), as a notice code and its text. */
export async function sendAnswer(deps: QuickWebDeps, answerId: string): Promise<{ ok: boolean; code: string; text: string }> {
  const code = await (async (): Promise<string> => {
    if (!UUID.test(answerId)) return 'quick_unknown';
    const r = await quickSend({ sql: deps.sql, gate: deps.gate, now: deps.now }, { answerId: answerId.toLowerCase() });
    if (r.ok) return r.outcome === 'edited' ? 'quick_sent_edited' : r.outcome === 'sent' ? 'quick_sent' : 'quick_done';
    if (r.reason === 'halted') return 'quick_halted';
    if (r.reason === 'newer_inbound') return 'quick_newer';
    if (r.reason === 'no_reply_target' || r.reason === 'unknown_event') return 'quick_no_target';
    if (r.reason === 'unknown') return 'quick_unknown';
    if (r.reason.startsWith('state:')) return 'quick_done';
    return 'quick_failed';
  })();
  deps.log?.info('quick send from the web cockpit', { code });
  const n = QUICK_NOTICES[code] ?? { text: 'Not sent.', kind: 'error' };
  return { ok: n.kind === 'ok', code, text: n.text };
}

/**
 * Go deeper: a cockpit conversation with the chip's Lead (`pl:<project>`, else the main agent) whose first message is
 * the question, the message it is about and the quick answer, so the Lead works from there (a `lead.turn` job).
 */
export async function goDeeper(deps: QuickWebDeps, body: URLSearchParams)
  : Promise<{ ok: true; threadId: string } | { ok: false; reason: string }> {
  const ask = formAsk(body);
  // The answer and the follow-ups it came from, back to the first question (each run names the one it follows up on).
  const chain: { question: string | null; event_id: string | null; text: string | null }[] = [];
  const seen = new Set<string>();
  for (let id = body.get('answer_id') ?? ''; UUID.test(id) && !seen.has(id);) {
    seen.add(id);
    const [r] = await deps.sql<{ question: string | null; event_id: string | null; text: string | null; follow_up: string | null }[]>`
      SELECT context_manifest->>'question' AS question, context_manifest->>'event_id' AS event_id, output->>'text' AS text,
             context_manifest->>'follow_up' AS follow_up
      FROM runs WHERE id = ${id} AND trigger_kind = 'quick'`;
    if (!r) break;
    chain.unshift(r);
    id = r.follow_up ?? '';
  }
  const answer = chain.at(-1)?.text ?? null;
  const e = await eventLabel(deps.sql, ask.eventId ?? chain.find((r) => r.event_id !== null)?.event_id ?? undefined);
  // A tapped message with nothing typed asked DEFAULT_QUESTION: the Lead gets the message itself.
  const first = chain[0];
  const typed = first !== undefined ? (first.question === DEFAULT_QUESTION ? null : first.question) : ask.text ?? null;
  const quote = (s: string): string => s.split('\n').map((l) => `> ${l}`).join('\n');
  const parts = [typed ?? (e !== null ? 'Help me answer this message.' : '')];
  if (e !== null) parts.push(`The message (${e.who ?? 'someone'}, ${e.where}, ${when(e.at, deps.gate.timeZone)}):\n${quote(e.text ?? '')}`);
  const then = chain.slice(1).map((r) => r.question ?? '').filter((q) => q.trim() !== '');
  if (then.length > 0) parts.push(`Then I asked: ${then.join(' / ')}`);
  if (answer) parts.push(`The quick answer was:\n${quote(answer)}`);
  const text = parts.filter((p) => p.trim() !== '').join('\n\n');
  if (text === '') return { ok: false, reason: 'empty' };
  const t = await openAppThread(deps.sql, deps.gate, { agentId: ask.project ? `pl:${ask.project}` : 'main' });
  if (!t.ok) return t;
  const m = await postOwnerMessage(deps.sql, t.threadId, { text, now: deps.now() });
  return m.ok ? { ok: true, threadId: t.threadId } : { ok: false, reason: m.reason };
}

// ─────────────────────────────── the page ───────────────────────────────

const secs = (ms: number): string => `${(ms / 1000).toFixed(1)}\u00a0s`;

/** "17:30" today, else "Wed 2 Dec 17:30", in the owner's zone. */
function shortWhen(at: Date, now: Date, timeZone: string): string {
  const day = (d: Date): string => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  if (day(at) !== day(now)) return when(at, timeZone);
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
}

function hidden(name: string, value: string | null | undefined): string {
  return `<input type="hidden" name="${name}" value="${esc(value ?? '')}">`;
}

/**
 * The answer panel: filled by the server after a no-script ask, else empty and hidden until the script fills it. The
 * text in large type; the time the first words took in small type; Copy, Send, Go deeper and the follow-up.
 */
function answerPanel(a: AnswerView | null, csrf: string): string {
  const ok = a?.ok === true;
  const project = a?.ask.project ?? '';
  const eventId = a?.ask.eventId ?? '';
  const time = a === null ? '' : ok ? `first words ${secs(a.firstMs ?? a.totalMs)} · whole answer ${secs(a.totalMs)}` : '';
  return `<section class="q-answer${a === null ? '' : ok ? ' ok' : ' failed'}" id="q-answer" aria-live="polite"${a === null ? ' hidden' : ''}>
<p class="label q-for">${esc(a !== null && !ok ? 'Not answered' : a?.to ?? 'Your answer')}</p>
<ol class="q-steps" aria-label="What it checked"${a?.steps?.length ? '' : ' hidden'}>${(a?.steps ?? []).map((t) => `<li>${esc(t)}</li>`).join('')}</ol>
<div class="q-text">${ok && a ? plain(a.text) : ''}</div>
<p class="notice error q-state" role="status"${ok || a === null ? ' hidden' : ''}>${!ok && a ? esc(a.text) : ''}</p>
<p class="q-time">${esc(time)}</p>
<p class="meta q-by"${ok && a?.by ? '' : ' hidden'}>${esc(ok && a?.by ? `Answered by ${a.by}` : '')}</p>
<div class="q-actions">
<button type="button" class="primary q-copy">Copy</button>
${form('/quick/send', csrf, `${hidden('answer_id', a?.answerId)}<button type="submit" class="q-sendb">Send</button>`, `q-send${ok && a?.canSend ? '' : ' off'}`)}
${form('/quick/deeper', csrf, `${hidden('answer_id', a?.answerId)}${hidden('q', a?.ask.text)}${hidden('event_id', eventId)}${hidden('project', project)}<button type="submit" class="quiet">Go deeper</button>`, 'q-deeper')}
</div>
${form('/quick', csrf, `${hidden('follow_up', a?.answerId)}${hidden('event_id', eventId)}${hidden('project', project)}${hidden('model', a?.ask.model ?? DEFAULT_MODEL)}
<textarea name="q" rows="1" data-grow placeholder="Shorter, say no…" aria-label="Follow-up" enterkeyhint="send" autocapitalize="sentences"></textarea>
<button type="submit">Again</button>`, 'q-follow')}
</section>`;
}

/**
 * A message of the list: a submit button of the Ask form (`form="q-ask"`), so a tap sends the message with what the
 * owner typed in the field and the chip picked, with or without the script (an empty field asks for their reply).
 */
function row(m: LatestAsk, o: { now: Date; tz: string }): string {
  return `<li><button type="submit" form="q-ask" name="event_id" value="${esc(m.id)}" class="q-row" data-who="${esc(m.who ?? 'them')}" data-where="${esc(m.where)}">
<span class="q-head"><span class="q-who">${esc(m.who ?? 'Someone')}</span><span class="q-where">${esc(m.where)} · ${esc(shortWhen(m.at, o.now, o.tz))}</span></span>
<span class="q-msg">${esc(m.text)}</span></button></li>`;
}

/**
 * The /quick page's body (the shell is server.ts's). Reads the list, the chips, the last key used, the lane and the
 * page's timings: SQL only, no model, nothing warmed (the script asks for that).
 */
export async function quickBody(deps: QuickWebDeps, o: { csrf: string; tz: string; halted: boolean; q: string; project: string | null;
  model?: string | null; go: boolean; offset: number; answer: AnswerView | null }): Promise<string> {
  const offset = Math.max(0, Math.floor(o.offset));
  const [asks, projects, lane, lastKey, timing] = await Promise.all([
    latestAsks(deps.sql, { limit: PAGE + 1, offset, exclude: deps.quick?.exclude ?? [] }),
    listProjects(deps.sql),
    deps.quick?.lane && !o.halted ? deps.quick.lane().catch(() => null) : Promise.resolve(null),
    deps.quick ? deps.quick.pool.last().catch(() => null) : Promise.resolve(null),
    quickTimings(deps.sql).catch(() => null),
  ]);
  const more = asks.length > PAGE;
  const list = asks.slice(0, PAGE);
  const names = projects.filter((p) => CHIP.test(p.name)).map((p) => p.name);
  // The chip: the answer's, else the address's, else the last one used (when it is still a project).
  const asked = o.answer?.ask.project ?? (o.project !== null ? chipOf(o.project) : undefined);
  const project = asked !== undefined ? asked : lastKey?.project !== null && lastKey?.project !== undefined && names.includes(lastKey.project)
    ? lastKey.project : null;
  const model = o.answer?.ask.model ?? (o.model ? modelOf(o.model) : lastKey?.model ?? DEFAULT_MODEL);
  const chips = [['', 'Everything'], ...names.map((n) => [n, n])].map(([v, label]) =>
    `<label class="q-chip"><input type="radio" name="project" value="${esc(v ?? '')}"${(project ?? '') === v ? ' checked' : ''}><span>${esc(label ?? '')}</span></label>`)
    .join('');
  const models = (Object.keys(QUICK_MODELS) as QuickModel[]).map((m) =>
    `<label class="q-model"><input type="radio" name="model" value="${m}"${m === model ? ' checked' : ''}><span>${esc(QUICK_MODELS[m].label)}</span></label>`)
    .join('');
  const state = deps.quick === null ? NO_SERVE : o.halted ? HALTED
    : lane !== null && !lane.open ? `No Claude lane is open: ${noLaneReply(lane.until, o.tz)}` : null;
  const now = deps.now();
  const asking = list.filter((m) => m.asksYou);
  const others = list.filter((m) => !m.asksYou);
  const rowOpts = { now, tz: o.tz };
  const q = o.answer?.ask.followUpOf ? o.q : o.answer?.ask.text ?? o.q;
  const measured = timing !== null && timing.n > 0 && timing.median !== null
    ? `<p class="meta q-measured">Tap to first words: ${secs(timing.median)} median${timing.n > 1 && timing.p90 !== null ? `, ${secs(timing.p90)} at worst for 9 in 10` : ''}, over the last ${timing.n} answer${timing.n === 1 ? '' : 's'}.</p>`
    : '';
  return `<div class="quick">
${state === null ? '' : `<p class="notice error q-down" role="status">${esc(state)}</p>`}
<form method="post" action="/quick" class="q-ask" id="q-ask"${o.go ? ' data-go="1"' : ''}>${hidden('_csrf', o.csrf)}
<div class="q-chips" role="radiogroup" aria-label="Project">${chips}</div>
<div class="q-models" role="radiogroup" aria-label="Model">${models}</div>
<label class="label" for="q-field">Ask</label>
<textarea id="q-field" name="q" class="q-field" rows="3" data-grow autofocus enterkeyhint="send" autocapitalize="sentences" autocomplete="off"
 placeholder="Type, paste or dictate what you were asked">${esc(q)}</textarea>
<div class="q-bar"><button type="submit" class="primary q-go">Ask</button></div></form>
${answerPanel(o.answer, o.csrf)}
${list.length === 0 ? `<div class="item empty"><strong>No message yet.</strong>Slack, Telegram and WhatsApp messages show up here, those that ask you first.</div>` : ''}
${list.length > 0 ? '<p class="meta q-hint">Tap a message to answer it. What you typed above goes with it.</p>' : ''}
${asking.length > 0 ? `<h2>Asking you <span class="n">${asking.length}</span></h2><ul class="q-list">${asking.map((m) => row(m, rowOpts)).join('\n')}</ul>` : ''}
${others.length > 0 ? `<h2>Latest <span class="meta">${others.length}</span></h2><ul class="q-list">${others.map((m) => row(m, rowOpts)).join('\n')}</ul>` : ''}
${more || offset > 0 ? `<p class="buttons">${offset > 0 ? `<a href="/quick${offset - PAGE > 0 ? `?offset=${offset - PAGE}` : ''}">Newer</a>` : ''}${
  more ? `<a href="/quick?offset=${offset + PAGE}">Older</a>` : ''}</p>` : ''}
${measured}
</div>`;
}

// ─────────────────────────────── style and script ───────────────────────────────

/** The page's rules, appended to the stylesheet (assets.ts). Phone first: 390 px wide, 44 px targets, safe areas. */
export const QUICK_CSS = `
/* ── /quick (D-428) ── */
.sections > a[href="/quick"] { --icon: url(/i/quick.svg); }
.quick { max-width: 40rem; }
.quick .q-ask { margin: 0 0 1.2rem; }
.q-field { min-height: 6.5rem; max-height: 45vh; padding: .85rem .95rem; font: 400 1.25rem/1.45 var(--sans); border-radius: 4px; }
.q-bar { display: flex; justify-content: flex-end; gap: .6rem; margin-top: .6rem; }
.q-chips { display: flex; flex-wrap: wrap; gap: .4rem; margin: 0 0 .6rem; }
.q-models { display: inline-flex; margin: 0 0 .9rem; border: 1px solid var(--line-2); border-radius: 999px; overflow: hidden; }
.q-model { position: relative; display: inline-flex; }
.q-model input { position: absolute; opacity: 0; width: 1px; height: 1px; }
.q-model span { display: inline-flex; align-items: center; min-height: 2.5rem; padding: 0 .9rem; font: 500 .82rem/1 var(--sans);
  color: var(--fg-3); cursor: pointer; user-select: none; -webkit-user-select: none; }
.q-model + .q-model span { border-left: 1px solid var(--line-2); }
.q-model input:checked + span { color: var(--fg); background: var(--bg-2); }
.q-model input:focus-visible + span { outline: 1px solid var(--accent); outline-offset: -2px; }
.q-steps { list-style: none; margin: 0 0 .7rem; padding: 0; font: 400 .88rem/1.45 var(--sans); color: var(--fg-3); }
.q-steps[hidden] { display: none; }
.q-steps li { position: relative; padding-left: 1rem; overflow-wrap: anywhere; }
.q-steps li::before { content: "·"; position: absolute; left: .2rem; color: var(--fg-3); }
.q-steps li.q-said { padding-left: 0; margin-bottom: .2rem; color: var(--fg-2); font-size: .95rem; }
.q-steps li.q-said::before { content: none; }
.q-answer.busy .q-steps li:last-child:not(.q-said) { color: var(--fg-2); }
.q-measured { margin-top: 1.4rem; }
.q-chip { position: relative; display: inline-flex; }
.q-chip input { position: absolute; opacity: 0; width: 1px; height: 1px; }
.q-chip span { display: inline-flex; align-items: center; min-height: 2.75rem; padding: 0 .85rem; border: 1px solid var(--line-2);
  border-radius: 999px; font: 500 .9rem/1 var(--sans); color: var(--fg-2); cursor: pointer; user-select: none; -webkit-user-select: none; }
.q-chip input:checked + span { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
.q-chip input:focus-visible + span { outline: 1px solid var(--accent); outline-offset: 2px; }
.q-go { min-height: 2.75rem; min-width: 5.5rem; font-size: .95rem; }
.q-down { margin-bottom: 1rem; }
.q-answer { position: relative; margin: 0 0 1.6rem; padding: 1.1rem 1.15rem 1rem; border: 1px solid var(--line-2); background: var(--bg-1);
  scroll-margin-top: 6rem; }
.q-answer[hidden] { display: none; }
.q-answer.busy { border-color: var(--accent); }
.q-answer .q-for { margin-bottom: .6rem; }
.q-text { min-height: 2.2rem; font: 450 1.5rem/1.42 var(--sans); letter-spacing: -.012em; color: var(--fg); overflow-wrap: anywhere;
  white-space: pre-wrap; -webkit-user-select: text; user-select: text; }
.q-answer.busy .q-text:empty::before { content: "…"; color: var(--fg-3); }
.q-answer.failed .q-text { display: none; }
.q-state { margin: 0 0 .6rem; }
.q-state[hidden] { display: none; }
.q-time { margin: .55rem 0 0; font: 500 .75rem/1.4 var(--mono); letter-spacing: .04em; color: var(--fg-3); }
.q-time:empty { display: none; }
.q-actions { display: flex; flex-wrap: wrap; gap: .5rem; margin-top: .9rem; }
/* Copy and Send stay in reach under a long answer: stuck to the screen's bottom (above the tabs) while the text runs on. */
.q-answer.ok .q-actions { position: sticky; bottom: 0; z-index: 2; margin: .9rem -1.15rem 0; padding: .6rem 1.15rem;
  background: var(--bg-1); border-top: 1px solid var(--line); }
.q-hint { margin: 0 0 .6rem; }
.q-actions button { min-height: 2.75rem; min-width: 5.5rem; font-size: .9rem; }
.q-answer:not(.ok) .q-actions, .q-answer:not(.ok) .q-follow, .q-send.off { display: none; }
.q-copy { display: none; } .js .q-copy { display: inline-flex; }
.q-follow { display: flex; gap: .5rem; align-items: flex-end; margin-top: .8rem; }
.q-follow textarea { min-height: 2.75rem; padding: .55rem .7rem; font-size: 1.05rem; }
.q-follow button { min-height: 2.75rem; }
.q-list { list-style: none; margin: 0 0 1rem; padding: 0; border-top: 1px solid var(--line); }
.q-list > li { border-bottom: 1px solid var(--line); }
.q-row { display: block; width: 100%; min-height: 2.75rem; padding: .8rem .2rem .85rem; border: 0; border-radius: 0; background: transparent;
  text-align: left; white-space: normal; font: inherit; letter-spacing: 0; color: var(--fg); user-select: auto; -webkit-user-select: auto; }
.q-row:hover { background: var(--bg-1); border: 0; }
.q-row:active { transform: none; background: var(--bg-2); }
.q-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: .15rem .6rem; margin-bottom: .2rem; }
.q-who { font: 600 1rem/1.3 var(--sans); }
.q-where { font: 400 .86rem/1.3 var(--sans); color: var(--fg-3); }
.q-msg { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; font: 400 1rem/1.5 var(--serif);
  color: var(--fg-2); overflow-wrap: anywhere; }
@media (max-width: 40rem) { .q-bar { flex-direction: column; align-items: stretch; } .q-go { width: 100%; } .q-text { font-size: 1.4rem; }
  .q-chips { flex-wrap: nowrap; overflow-x: auto; margin-right: -1rem; padding-right: 1rem; scrollbar-width: none; }
  .q-chips::-webkit-scrollbar { display: none; } .q-chip { flex: none; } }
@media (max-width: 63.99rem) { .q-answer.ok .q-actions { bottom: calc(var(--tabs) + env(safe-area-inset-bottom)); } }
`;

/**
 * The page's script, appended to the cockpit's one script (assets.ts): the warm-up of the selected project and model
 * (on load, on a change, when the page comes back into view), the ask streamed over fetch (the event stream read from
 * the response body, written with textContent only) with its tool steps, the time from the tap to the first words
 * (posted to the answer's run), Copy, Send over fetch, the follow-up, ?go=1 (asks once, then the address loses it so a
 * reload asks nothing), Enter to ask, and the question kept in the device's storage until it is answered. Each ask
 * carries an id of its own (the question's id, orch/quick.ts): a follow-up is a new one.
 */
export const QUICK_JS = `(function () {
  var ask = document.querySelector('form.q-ask');
  var panel = document.getElementById('q-answer');
  if (!ask || !panel) return;
  document.documentElement.classList.add('js');
  var KEY = 'sbrain.quick.q';
  var UNREACHABLE = 'sbrain is not reachable: serve may not be running, or this device is offline. Your question stays in the field; ask again.';
  var field = ask.querySelector('textarea[name="q"]');
  var text = panel.querySelector('.q-text'), state = panel.querySelector('.q-state'), time = panel.querySelector('.q-time');
  var steps = panel.querySelector('.q-steps');
  var who = panel.querySelector('.q-for'), sendForm = panel.querySelector('form.q-send'), follow = panel.querySelector('form.q-follow');
  var deeper = panel.querySelector('form.q-deeper'), by = panel.querySelector('.q-by');
  var ctl = null, run = 0, last = null;
  function token() { var m = document.querySelector('meta[name="sbrain-csrf"]'); return m ? m.content : ''; }
  function store(v) { try { if (v) localStorage.setItem(KEY, v); else localStorage.removeItem(KEY); } catch (e) {} }
  try { var kept = localStorage.getItem(KEY); if (kept && !field.value) field.value = kept; } catch (e) {}
  field.addEventListener('input', function () { store(field.value); });
  function secs(ms) { return (ms / 1000).toFixed(1) + '\\u00a0s'; }
  function now() { return window.performance && performance.now ? performance.now() : Date.now(); }
  function newId() { try { return crypto.randomUUID(); } catch (e) { return undefined; } }
  function radio(name) { var c = ask.querySelector('input[name="' + name + '"]:checked'); return c ? c.value : ''; }
  function chip() { return radio('project'); }
  function model() { return radio('model') || 'opus'; }
  function post(path, body) {
    return fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF': token() },
      body: JSON.stringify(body) });
  }
  // A warm process for what is selected: the page opened, the chip or the model changed, the page came back into view.
  var warmed = '';
  function warm(force) {
    var k = chip() + '|' + model();
    if (!force && k === warmed) return;
    warmed = k;
    post('/quick/warm', { project: chip(), model: model() }).catch(function () {});
  }
  ask.addEventListener('change', function (e) { if (e.target && (e.target.name === 'project' || e.target.name === 'model')) warm(false); });
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') warm(true); });
  function set(f, name, v) { var i = f && f.querySelector('input[name="' + name + '"]'); if (i) i.value = v || ''; }
  function say(t, cls) { state.textContent = t || ''; state.hidden = !t; state.className = 'notice ' + (cls || 'error') + ' q-state'; }
  function clearSteps() { while (steps.firstChild) steps.removeChild(steps.firstChild); steps.hidden = true; }
  function addStep(t, cls) { var li = document.createElement('li'); if (cls) li.className = cls; li.textContent = t; steps.appendChild(li); steps.hidden = false; }
  // back: the answer shown before a follow-up; when the follow-up fails, it comes back with its actions and the
  // follow-up box (its text still there), and the error under it.
  function fail(t, back) {
    if (back) { panel.className = 'q-answer ok'; who.textContent = back.who; text.textContent = back.text; time.textContent = back.time; }
    else { panel.className = 'q-answer failed'; who.textContent = 'Not answered'; }
    say(t || UNREACHABLE);
  }
  function start(payload, label, back, tap) {
    function failed(t) { fail(t, back); if (back && byBefore) { by.textContent = byBefore; by.hidden = false; } }
    if (ctl) ctl.abort();
    var mine = ++run;
    ctl = window.AbortController ? new AbortController() : null;
    payload.ask_id = newId();
    payload.model = payload.model || model();
    panel.hidden = false; panel.className = 'q-answer busy';
    who.textContent = label; text.textContent = ''; time.textContent = ''; say(''); clearSteps();
    var byBefore = by.textContent; by.textContent = ''; by.hidden = true;
    var b = sendForm.querySelector('button'); b.disabled = false; b.textContent = 'Send';
    panel.scrollIntoView({ block: 'start', behavior: 'smooth' });
    var t0 = typeof tap === 'number' ? tap : now(), first = null, got = '', ended = false;
    function handle(block) {
      var ev = 'message', data = '';
      block.split('\\n').forEach(function (l) { if (l.indexOf('event: ') === 0) ev = l.slice(7); else if (l.indexOf('data: ') === 0) data += l.slice(6); });
      var d; try { d = JSON.parse(data || '{}'); } catch (x) { return; }
      if (ev === 'delta') {
        if (first === null) { first = now() - t0; time.textContent = 'first words ' + secs(first) + ' from your tap'; }
        got += d.t || ''; text.textContent = got;
      } else if (ev === 'step') {
        // What it said before checking moves up with the steps; the answer comes after them.
        if (got.trim()) addStep(got.trim(), 'q-said');
        got = ''; text.textContent = '';
        addStep(d.t || 'Checking');
      } else if (ev === 'done') {
        ended = true;
        var total = now() - t0;
        text.textContent = d.text || got;
        panel.className = 'q-answer ok';
        time.textContent = 'first words ' + secs(first === null ? total : first) + ' from your tap · whole answer ' + secs(total);
        by.textContent = d.by ? 'Answered by ' + d.by : ''; by.hidden = !d.by;
        last = { id: d.answer_id, event_id: payload.event_id || '', project: typeof d.project === 'string' ? d.project : payload.project || '',
          model: payload.model, q: payload.q || '' };
        set(sendForm, 'answer_id', d.answer_id); sendForm.classList.toggle('off', !d.can_send);
        set(deeper, 'answer_id', d.answer_id); set(deeper, 'q', payload.follow_up ? '' : payload.q); set(deeper, 'event_id', last.event_id);
        set(deeper, 'project', last.project);
        set(follow, 'follow_up', d.answer_id); set(follow, 'event_id', last.event_id); set(follow, 'project', last.project);
        set(follow, 'model', last.model);
        if (!payload.follow_up && payload.q) store('');
        if (payload.follow_up) { var fa = follow.querySelector('textarea'); if (fa.value.trim() === (payload.q || '')) fa.value = ''; }
        post('/quick/timing', { answer_id: d.answer_id, tap_first_ms: first === null ? total : first, tap_done_ms: total }).catch(function () {});
      } else if (ev === 'error') { ended = true; failed(d.text); }
    }
    fetch('/quick/ask', { method: 'POST', credentials: 'same-origin', signal: ctl ? ctl.signal : undefined,
      headers: { 'Content-Type': 'application/json', 'X-CSRF': token() }, body: JSON.stringify(payload) }).then(function (r) {
      if (r.status === 401 || r.status === 403) throw { said: 'This device is not signed in any more: reload the page. Your question stays in the field.' };
      var ct = r.headers.get('content-type') || '';
      if (!r.ok || ct.indexOf('text/event-stream') !== 0 || !r.body) throw { said: UNREACHABLE };
      var reader = r.body.getReader(), dec = new TextDecoder(), buf = '';
      function pump() {
        return reader.read().then(function (x) {
          if (mine !== run) return;
          if (x.done) { if (!ended) failed('The answer stopped half-way (serve restarted or the connection dropped). Ask again.'); return; }
          buf += dec.decode(x.value, { stream: true });
          var i;
          while ((i = buf.indexOf('\\n\\n')) >= 0) { var blk = buf.slice(0, i); buf = buf.slice(i + 2); handle(blk); }
          return pump();
        });
      }
      return pump();
    }).catch(function (e) { if (mine === run) failed(e && e.said ? e.said : UNREACHABLE); });
  }
  function askField(tap) {
    var q = field.value.trim();
    if (!q) { field.focus(); return; }
    store(field.value);
    start({ q: q, project: chip() }, 'Your answer', undefined, tap);
  }
  // A tapped message, with what is typed in the field as the owner's instruction (none: their reply is asked for).
  function pick(btn, tap) {
    var q = field.value.trim();
    if (q) store(field.value);
    start({ event_id: btn.value, q: q || undefined, project: chip() },
      'Reply to ' + btn.getAttribute('data-who') + ' · ' + btn.getAttribute('data-where'), undefined, tap);
  }
  var picked = null, tapped = null; // the row tapped and when, for browsers without SubmitEvent.submitter
  document.addEventListener('click', function (e) { picked = e.target.closest ? e.target.closest('.q-row') : null; tapped = now(); }, true);
  document.addEventListener('submit', function (e) {
    var f = e.target;
    var tap = tapped !== null && now() - tapped < 1000 ? tapped : now(); tapped = null;
    if (f === ask) {
      e.preventDefault();
      var b = e.submitter || picked; picked = null;
      if (b && b.classList && b.classList.contains('q-row')) pick(b, tap); else askField(tap);
      return;
    }
    if (f === follow) {
      e.preventDefault();
      var ta = follow.querySelector('textarea'), more = ta.value.trim();
      var id = follow.querySelector('input[name="follow_up"]').value;
      if (!id) return;
      // Its box is emptied only once the answer is done: a failed follow-up keeps what was typed. It goes to the chip and
      // the model selected now: changed since the answer, a fresh process gets the answer with the follow-up.
      start({ follow_up: id, q: more, event_id: follow.querySelector('input[name="event_id"]').value,
        project: chip(), model: model() }, who.textContent,
        { who: who.textContent, text: text.textContent, time: time.textContent }, tap);
      return;
    }
    if (f === sendForm) {
      e.preventDefault();
      var sb = sendForm.querySelector('button');
      if (sb.disabled) return;
      sb.disabled = true; sb.textContent = 'Sending…';
      post('/quick/send', { answer_id: sendForm.querySelector('input[name="answer_id"]').value })
        .then(function (r) { if (!r.ok) throw r; return r.json(); })
        .then(function (d) { say(d.text, d.ok ? 'ok' : 'error'); sb.textContent = d.ok ? 'Sent' : 'Send'; sb.disabled = !!d.ok; })
        .catch(function () { say(UNREACHABLE); sb.textContent = 'Send'; sb.disabled = false; });
    }
  });
  field.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && !e.isComposing) { e.preventDefault(); askField(now()); }
  });
  panel.querySelector('.q-copy').addEventListener('click', function () {
    var b = this, t = text.textContent;
    function done() { b.textContent = 'Copied'; setTimeout(function () { b.textContent = 'Copy'; }, 1500); }
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(t).then(done, function () { say('Copy failed: select the text.'); });
    else { var r = document.createRange(); r.selectNodeContents(text); var s = getSelection(); s.removeAllRanges(); s.addRange(r);
      try { document.execCommand('copy'); done(); } catch (x) { say('Copy failed: select the text.'); } }
  });
  warm(true);
  if (ask.getAttribute('data-go') === '1') {
    history.replaceState(null, '', location.pathname);
    if (field.value.trim()) askField(now());
  }
})();
`;
