// The checks behind a scenario's `expect` steps, and the invariants every replay ends with (exactly-once sends,
// no failed job, no action card). Read-only: SELECTs only.

import { execFileSync } from 'node:child_process';
import type { Sql } from '../../core/db.js';
import type { JsonValue } from '../../core/hash.js';
import { isHalted, type GateDeps } from '../../gate/gateway.js';
import type { Expectation } from './scenario.js';
import type { TelegramBotMock } from './telegram-mock.js';

export interface CheckResult {
  /** The expect step's name (or `end` for the closing invariants). */
  at: string;
  check: string;
  ok: boolean;
  /** What was found, when it differs (or a short confirmation). */
  detail: string;
}

/** A message a `say` step named: its sim id, the thread it is in. */
export interface Named {
  simId: string;
  channel: string;
  objectKey: string;
  threadKey: string;
  /** The thread's root message id (what a reply in this thread passes as `thread`). */
  rootId: string;
}

export interface CheckContext {
  sql: Sql;
  gate: GateDeps;
  tg: TelegramBotMock;
  mode: 'cassette' | 'live' | 'record' | 'update';
  names: ReadonlyMap<string, Named>;
  /** The knowledge repository (D-351). */
  knowledgeDir?: string;
}

/** A file of knowledge/ at a commit, or null. */
function gitShow(dir: string | undefined, rev: string, path: string): string | null {
  if (dir === undefined) return null;
  try {
    return execFileSync('git', ['show', `${rev}:${path}`], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

const show = (v: unknown): string => JSON.stringify(v) ?? 'undefined';
const same = (a: unknown, b: unknown): boolean => show(a) === show(b);
const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);
const re = (p: string): RegExp => new RegExp(p, 'i');

export async function eventIdOf(sql: Sql, n: Named): Promise<string | null> {
  const [e] = await sql<{ id: string }[]>`SELECT id FROM events WHERE source_id = 'sim' AND object_key = ${n.objectKey}`;
  return e?.id ?? null;
}

/** The proposals a named message led to: its inbound sessions' (D-327), oldest first. */
async function proposalsOf(sql: Sql, n: Named): Promise<{ id: string; status: string; what: string; why: string; recommend: string }[]> {
  return sql<{ id: string; status: string; what: string; why: string; recommend: string }[]>`
    SELECT p.id, p.status, p.what, p.why, p.recommend FROM proposals p
    WHERE p.session_id IN (SELECT r.session_id FROM runs r JOIN events e ON e.id = r.trigger_ref
                           WHERE r.trigger_kind = 'inbound' AND e.source_id = 'sim' AND e.object_key = ${n.objectKey})
    ORDER BY p.created_at, p.id`;
}

/**
 * Telegram sendMessage calls that carried an action card's buttons (a `v1:` callback): the first row is the card's
 * decision buttons, the second (M3) the feedback row. Memory cards, plain notifications and briefs are not counted.
 */
export function cardCalls(tg: TelegramBotMock): { text: string; data: string[]; buttons: string[]; feedback: string[] }[] {
  return tg.sent('sendMessage').flatMap((p) => {
    const kb = (p['reply_markup'] as { inline_keyboard?: { text: string; callback_data?: string }[][] } | undefined)?.inline_keyboard;
    const first = kb?.[0];
    if (!kb || !first || !first.some((b) => (b.callback_data ?? '').startsWith('v1:'))) return [];
    return [{ text: String(p['text'] ?? ''), data: first.map((b) => b.callback_data ?? ''), buttons: first.map((b) => b.text),
      feedback: (kb[1] ?? []).map((b) => b.text) }];
  });
}

/** sendMessage calls of every kind, with their callback data (briefs, plain notifications, memory cards). */
export function sentMessages(tg: TelegramBotMock): { text: string; data: string[] }[] {
  return tg.sent('sendMessage').map((p) => {
    const kb = (p['reply_markup'] as { inline_keyboard?: { text: string; callback_data?: string }[][] } | undefined)?.inline_keyboard;
    return { text: String(p['text'] ?? ''), data: (kb ?? []).flat().map((b) => b.callback_data ?? '') };
  });
}

/** The bot's plain messages to the owner (no buttons): command answers and help lines. */
export function botReplies(tg: TelegramBotMock): string[] {
  return tg.sent('sendMessage').filter((p) => p['reply_markup'] === undefined).map((p) => String(p['text'] ?? ''));
}

export async function checkExpectation(ctx: CheckContext, e: Expectation): Promise<CheckResult[]> {
  const { sql } = ctx;
  const out: CheckResult[] = [];
  const add = (check: string, ok: boolean, detail: string): void => {
    out.push({ at: e.name, check, ok, detail });
  };
  const cmp = (check: string, got: unknown, want: unknown): void => add(check, same(got, want), same(got, want) ? show(got) : `got ${show(got)}, want ${show(want)}`);
  const named = (name: string): Named => {
    const n = ctx.names.get(name);
    if (!n) throw new Error(`no message named ${name}`);
    return n;
  };
  const matches = (check: string, text: string | null, yes: readonly string[] = [], no: readonly string[] = []): void => {
    for (const p of yes) add(`${check} matches /${p}/i`, text !== null && re(p).test(text), text === null ? 'no text' : `text: ${show(text.slice(0, 300))}`);
    for (const p of no) add(`${check} does not match /${p}/i`, text !== null && !re(p).test(text), text === null ? 'no text' : `text: ${show(text.slice(0, 300))}`);
  };

  for (const p of [e.proposal ?? []].flat()) {
    const rows = await proposalsOf(sql, named(p.of));
    if (p.statuses !== undefined) cmp(`proposals of ${p.of}: statuses`, rows.map((r) => r.status), p.statuses);
    const last = rows.at(-1);
    if (!last) {
      if (p.status !== undefined || p.actions !== undefined || p.text_match || p.text_no_match || p.card_match) {
        add(`proposal of ${p.of}`, false, 'no proposal');
      }
      continue;
    }
    if (p.status !== undefined) cmp(`proposal of ${p.of}: status`, last.status, p.status);
    // An inbound session submits one action a call: `actions` lists them over every proposal, in order.
    const actions = await sql<{ type: string; params: Record<string, JsonValue> }[]>`
      SELECT type, params FROM actions WHERE proposal_id = ANY(${rows.map((r) => r.id)}::uuid[]) ORDER BY created_at, seq`;
    if (p.actions !== undefined) cmp(`proposal of ${p.of}: actions`, actions.map((a) => a.type), p.actions);
    const send = actions.filter((a) => a.type === 'chat.send').at(-1);
    const text = typeof send?.params['text'] === 'string' ? send.params['text'] : null;
    matches(`proposal of ${p.of}: chat.send text`, text, p.text_match, p.text_no_match);
    matches(`proposal of ${p.of}: card lines`, `${last.what}\n${last.why}\n${last.recommend}`, p.card_match);
  }
  for (const c of [e.inbound ?? []].flat()) {
    const runs = await sql<{ status: string; error: string | null }[]>`
      SELECT r.status, r.error FROM runs r JOIN events e ON e.id = r.trigger_ref
      WHERE r.trigger_kind = 'inbound' AND e.source_id = 'sim' AND e.object_key = ${named(c.of).objectKey}
      ORDER BY r.started_at, r.id`;
    cmp(`inbound session of ${c.of}: runs`, runs.map((r) => (r.error === null ? r.status : `${r.status}:${r.error}`)), c.runs);
  }
  if (e.qread) {
    const q = e.qread;
    const eventId = await eventIdOf(sql, named(q.of));
    const [s] = eventId === null ? [] : await sql<{ result: { output: { kind?: string; claimed_urgency?: string } | null;
      asks: { triage: string; reason: string }[]; skipped: string | null } }[]>`
      SELECT result FROM event_stages WHERE event_id = ${eventId} AND stage = 'qread'`;
    if (!s) add(`qread of ${q.of}`, false, 'no qread stage');
    else {
      if (q.kind !== undefined) cmp(`qread of ${q.of}: kind`, s.result.output?.kind ?? null, q.kind);
      if (q.claimed_urgency !== undefined) cmp(`qread of ${q.of}: claimed_urgency`, s.result.output?.claimed_urgency ?? null, q.claimed_urgency);
      if (q.triage !== undefined) cmp(`qread of ${q.of}: triage`, s.result.asks.map((a) => a.triage), q.triage);
      if (q.reason !== undefined) cmp(`qread of ${q.of}: reason`, s.result.asks.map((a) => a.reason), q.reason);
    }
  }
  if (e.event) {
    const ev = e.event;
    const eventId = await eventIdOf(sql, named(ev.of));
    const [s] = eventId === null ? [] : await sql<{ result: { badges: string[]; attachments: unknown[] } }[]>`
      SELECT result FROM event_stages WHERE event_id = ${eventId} AND stage = 'normalize'`;
    if (ev.badges !== undefined) cmp(`event ${ev.of}: badges`, s?.result.badges ?? null, ev.badges);
    if (ev.attachments !== undefined) cmp(`event ${ev.of}: attachments`, s?.result.attachments.length ?? null, ev.attachments);
  }
  if (e.tiers !== undefined) {
    const rows = await sql<{ tier: string }[]>`SELECT tier FROM notifications ORDER BY created_at, id`;
    cmp('notification tiers', rows.map((r) => r.tier), e.tiers);
  }
  if (e.outbox) {
    const rows = await sql<{ text: string }[]>`SELECT text FROM sim_outbox ORDER BY id`;
    cmp('sim_outbox rows', rows.length, e.outbox.count);
    const all = rows.map((r) => r.text).join('\n---\n');
    matches('sim_outbox', rows.length === 0 ? null : all, e.outbox.match, e.outbox.no_match);
  }
  if (e.commitments) {
    const rows = await sql<{ side: string; due_at: Date | null }[]>`SELECT side, due_at FROM commitments ORDER BY created_at, id`;
    cmp('commitments', rows.length, e.commitments.count);
    if (e.commitments.due !== undefined) {
      cmp('commitments: due', rows.map((r) => iso(r.due_at)), e.commitments.due.map((d) => (d === null ? null : new Date(d).toISOString())));
    }
    if (e.commitments.side !== undefined) cmp('commitments: side', [...new Set(rows.map((r) => r.side))], rows.length === 0 ? [] : [e.commitments.side]);
    if (e.commitments.followup !== undefined || e.commitments.claim !== undefined) {
      const more = await sql<{ followup_at: Date | null; claim: string | null }[]>`
        SELECT k.followup_at, CASE WHEN c.id IS NULL THEN NULL ELSE c.status || '/' || c.origin END AS claim
        FROM commitments k LEFT JOIN claims c ON c.id = k.claim_id ORDER BY k.created_at, k.id`;
      if (e.commitments.followup !== undefined) {
        cmp('commitments: followup', more.map((r) => iso(r.followup_at)), e.commitments.followup.map((d) => (d === null ? null : new Date(d).toISOString())));
      }
      if (e.commitments.claim !== undefined) cmp('commitments: claim', more.map((r) => r.claim), e.commitments.claim);
    }
  }
  if (e.claims) {
    const rows = await sql<{ k: string; n: number }[]>`
      SELECT kind || '/' || status || '/' || origin || '/' || CASE WHEN clean_chain THEN 'clean' ELSE 'unclean' END AS k,
             count(*)::int AS n
      FROM claims WHERE upper_inf(recorded) GROUP BY 1 ORDER BY 1`;
    if (e.claims.count !== undefined) cmp('claims', rows.reduce((a, r) => a + r.n, 0), e.claims.count);
    // Only the listed keys are checked (a missing one counts 0), so a scenario names what it is about.
    if (e.claims.by !== undefined) {
      const got = Object.fromEntries(rows.map((r) => [r.k, r.n]));
      cmp('claims: by kind/status/origin', Object.fromEntries(Object.keys(e.claims.by).map((k) => [k, got[k] ?? 0])), e.claims.by);
    }
  }
  if (e.l0 !== undefined) {
    const [r] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM l0_directives`;
    cmp('L0 directives', r?.n, e.l0);
  }
  if (e.ledger_rows !== undefined && ctx.mode === 'cassette') {
    const [r] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM ledger`;
    cmp('ledger rows (cassette mode)', r?.n, e.ledger_rows);
  }
  if (e.open_sessions !== undefined) {
    const [r] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM sessions WHERE closed_at IS NULL`;
    cmp('open sessions', r?.n, e.open_sessions);
  }
  if (e.cards !== undefined) cmp('cards delivered to Telegram', cardCalls(ctx.tg).length, e.cards);
  if (e.bot_replies_match) {
    const replies = botReplies(ctx.tg).join('\n---\n');
    matches('bot replies to the owner', replies.length === 0 ? null : replies, e.bot_replies_match);
  }
  if (e.messages_match) {
    const all = sentMessages(ctx.tg).map((m) => m.text).join('\n---\n');
    matches('messages the bot sent', all.length === 0 ? null : all, e.messages_match);
  }
  if (e.card_edits_match) {
    const edits = ctx.tg.sent('editMessageText').map((p) => String(p['text'] ?? '')).join('\n---\n');
    matches('edited cards', edits.length === 0 ? null : edits, e.card_edits_match);
  }
  for (const [key, want] of Object.entries(e.owner_setting ?? {})) {
    const [r] = await sql<{ value: JsonValue }[]>`SELECT value FROM owner_settings WHERE key = ${key}`;
    cmp(`owner setting ${key}`, r?.value ?? null, want);
  }
  if (e.halted !== undefined) cmp('halted', await isHalted(sql, ctx.gate), e.halted);
  if (e.notified) {
    const [c] = await sql<{ held: number; waiting: number }[]>`
      SELECT count(*) FILTER (WHERE n.delivery = 'held')::int AS held, count(*) FILTER (WHERE n.delivery = 'window')::int AS waiting
      FROM notifications n WHERE n.delivered_at IS NULL`;
    if (e.notified.held !== undefined) cmp('notifications held', c?.held ?? 0, e.notified.held);
    if (e.notified.waiting !== undefined) cmp('notifications waiting for a window', c?.waiting ?? 0, e.notified.waiting);
    if (e.notified.delivered) {
      const rows = await sql<{ kind: string }[]>`
        SELECT kind FROM notifications WHERE delivered_at IS NOT NULL ORDER BY delivered_at, telegram_msg_id, id`;
      cmp('notifications delivered, in order', rows.map((r) => r.kind), e.notified.delivered);
    }
  }
  if (e.routes) {
    const rows = await sql<{ next: string; n: number }[]>`
      SELECT result->>'next' AS next, count(*)::int AS n FROM event_stages WHERE stage = 'route' GROUP BY 1`;
    const got = Object.fromEntries(rows.map((r) => [r.next, r.n]));
    cmp('route outcomes', Object.fromEntries(Object.keys(e.routes).map((k) => [k, got[k] ?? 0])), e.routes);
  }
  if (e.brief) {
    const b = latestBrief(ctx.tg);
    matches('the brief', b?.text ?? null, e.brief.match, e.brief.no_match);
    if (e.brief.buttons) cmp('the brief\'s buttons', b?.buttons ?? null, e.brief.buttons);
  }
  for (const k of e.knowledge ?? []) {
    const text = gitShow(ctx.knowledgeDir, 'HEAD', k.path);
    if (k.exists !== undefined) cmp(`knowledge/${k.path} exists`, text !== null, k.exists);
    if (k.match || k.no_match) matches(`knowledge/${k.path}`, text, k.match, k.no_match);
  }
  for (const [kind, want] of Object.entries(e.agent_runs ?? {})) {
    const rows = await sql<{ status: string }[]>`
      SELECT status FROM runs WHERE runtime = 'agent' AND trigger_kind = ${kind} ORDER BY started_at, id`;
    cmp(`${kind} agent runs`, rows.map((r) => r.status), want);
  }
  if (e.edits) {
    const rows = await sql<{ manifest: { base?: string; tools?: Record<string, number>; numstat?: { path: string }[] } }[]>`
      SELECT context_manifest AS manifest FROM runs WHERE runtime = 'agent' AND trigger_kind = ${e.edits.of} AND status = 'ok' ORDER BY started_at`;
    const editing = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
    const tools = rows.map((r) => Object.keys(r.manifest.tools ?? {}).filter((t) => editing.has(t)));
    const shell = rows.filter((r, i) => (r.manifest.numstat ?? []).length > 0 && tools[i]?.length === 0).length;
    const used = [...new Set(tools.flat())].sort();
    add(`${e.edits.of} runs change files with ${e.edits.tools.join(', ')} only, never through the shell`,
      rows.length > 0 && shell === 0 && used.every((t) => e.edits?.tools.includes(t)),
      `${rows.length} run(s), file tools: ${show(used)}${shell > 0 ? `, ${shell} run(s) changed files with no file tool` : ''}`);
    if (e.edits.new_under !== undefined) {
      const under = e.edits.new_under;
      const fresh = rows.flatMap((r) => (r.manifest.numstat ?? []).filter((n) => r.manifest.base === undefined
        || gitShow(ctx.knowledgeDir, r.manifest.base, n.path) === null).map((n) => n.path)).filter((p) => !under.some((u) => p.startsWith(u)));
      add(`${e.edits.of} runs make new files only under ${show(under)}`, fresh.length === 0, fresh.length === 0 ? 'none elsewhere' : `new: ${show(fresh)}`);
    }
  }
  if (e.pack) {
    const [t] = await sql<{ pack: string | null }[]>`SELECT pack FROM threads WHERE agent_id = 'main' ORDER BY opened_at DESC, id DESC LIMIT 1`;
    matches('the latest main thread\'s pack', t?.pack ?? null, e.pack.match, e.pack.no_match);
  }
  if (e.threads) {
    const [t] = await sql<{ n: number; closed: number }[]>`
      SELECT count(*)::int AS n, count(closed_at)::int AS closed FROM threads WHERE agent_id = 'main'`;
    if (e.threads.count !== undefined) cmp('main threads', t?.n ?? 0, e.threads.count);
    if (e.threads.closed !== undefined) cmp('main threads closed', t?.closed ?? 0, e.threads.closed);
  }
  if (e.handoffs) {
    const rows = await sql<{ note: string }[]>`SELECT note FROM handoffs ORDER BY created_at`;
    cmp('handoffs', rows.length, e.handoffs.count);
    matches('handoff notes', rows.length === 0 ? null : rows.map((r) => r.note).join('\n---\n'), e.handoffs.match);
  }
  return out;
}

/** The daily brief as last shown in the chat: its latest sendMessage or edit (a `Brief du ` text), and its buttons. */
export function latestBrief(tg: TelegramBotMock): { text: string; buttons: string[]; data: string[] } | null {
  const call = tg.calls.filter((c) => (c.method === 'sendMessage' || c.method === 'editMessageText')
    && /(^|\n)Brief du /.test(String(c.params['text'] ?? ''))).at(-1);
  if (!call) return null;
  const kb = (call.params['reply_markup'] as { inline_keyboard?: { text: string; callback_data?: string }[][] } | undefined)?.inline_keyboard ?? [];
  return { text: String(call.params['text'] ?? ''), buttons: kb.flat().map((b) => b.text), data: kb.flat().map((b) => b.callback_data ?? '') };
}

/**
 * What every replay must end with, whatever the scenario: no job failed; each sim send is one succeeded `chat.send`
 * execution (exactly-once), no idempotency key on two executions; no action card in Telegram (D-318).
 */
export async function closingInvariants(ctx: CheckContext): Promise<CheckResult[]> {
  const { sql } = ctx;
  const out: CheckResult[] = [];
  const add = (check: string, ok: boolean, detail: string): void => {
    out.push({ at: 'end', check, ok, detail });
  };
  const failed = await sql<{ task: string; last_error: string | null }[]>`SELECT task, last_error FROM jobs WHERE status = 'failed'`;
  add('no job failed', failed.length === 0, failed.length === 0 ? 'none' : failed.map((f) => `${f.task}: ${f.last_error ?? '?'}`).join('; '));
  const [x] = await sql<{ outbox: number; sends: number; dup_idem: number }[]>`
    SELECT (SELECT count(*)::int FROM sim_outbox) AS outbox,
           (SELECT count(*)::int FROM executions x JOIN actions a ON a.id = x.action_id
             WHERE a.type = 'chat.send' AND x.status = 'succeeded') AS sends,
           (SELECT count(*)::int FROM (SELECT idem_key FROM executions GROUP BY idem_key HAVING count(*) > 1) d) AS dup_idem`;
  add('exactly once: one sim send per succeeded chat.send', x?.outbox === x?.sends, `sim_outbox ${x?.outbox}, chat.send executions ${x?.sends}`);
  add('no idempotency key on two executions', x?.dup_idem === 0, `${x?.dup_idem}`);
  add('no action card delivered (no approval cards, D-318)', cardCalls(ctx.tg).length === 0, `${cardCalls(ctx.tg).length} card(s)`);
  return out;
}
