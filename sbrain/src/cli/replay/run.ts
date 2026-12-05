// The replay harness (ARCHITECTURE.md §13.2; issue #16; D-74, D-158..3): runs one scenario through the real
// `sbrain serve` composition (startServe: metering proxy, gate MCP endpoint, orch with the real ports, cockpit, halt
// watcher) on an empty database, with
//   - the step runner on recorded traffic: `cassette` replays fixtures/scenarios/cassettes/<name>/ (stable ids, D-152)
//     and fails the scenario on the first miss, never falling through to a live call; `record` runs the live models
//     through serve's metering proxy and rewrites the cassettes; `update` replays what it has and records only the
//     misses (after a charter or scenario edit); `live` runs the models without recording;
//   - the Lead as the fixture engine (D-74), answering through the real MCP endpoint with the scenario's scripted reply;
//   - a local mock of the Telegram Bot API, where the owner's taps and messages are injected as the updates Telegram
//     would deliver.
// The harness drives the outbox itself (so a scenario can hold it), moves the clock, and after every step waits until
// the system is idle (no running job, no queued job the worker may claim now, no update waiting in the mock) before the
// next one. A job a halt or a pause holds (control.ts claimableTasks) waits for the resume and is not busy.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { OffsetClock, parseOffset } from '../../core/clock.js';
import type { Sql } from '../../core/db.js';
import type { Logger } from '../../core/log.js';
import { simSay } from '../../conn/sim.js';
import { buildSyntheticRepo, mirrorDir } from '../../harness/repo.js';
import type { LeadEngine } from '../../harness/lead.js';
import { resumeAll } from '../../halt/halt.js';
import { OWNER_SETTING_KEYS, setOwnerSetting, type OwnerSettingKey } from '../../gate/settings.js';
import type { JsonValue } from '../../core/hash.js';
import { telegramBotApi, type TgMessage, type TgUpdate } from '../../cockpit/telegram.js';
import { briefDeps, briefNow } from '../../orch/brief.js';
import { claimableTasks } from '../../orch/control.js';
import { TASKS } from '../../orch/jobs.js';
import { deliverDue, notifierDeps, notify } from '../../orch/notifier.js';
import { outboxTick, sweepTick } from '../../orch/start.js';
import type { OrchDeps } from '../../orch/support.js';
import { loadWorld, seedWorld } from '../../orch/world.js';
import { cassettePath, createCassetteEngine, IdMap } from '../../runner/cassette.js';
import { createClaudeCliEngine } from '../../runner/claude-cli.js';
import { StepError, type StepAuth, type StepEngine, type StepResult, type StepSpec } from '../../runner/engine.js';
import { createGeminiEngine } from '../../runner/gemini.js';
import { createRoutedEngine } from '../../runner/routes.js';
import { startServe, type Served } from '../../serve.js';
import { DEFAULT_WORLD_DIR } from '../sim.js';
import { caseIdOf, cardCalls, sentMessages, checkExpectation, closingInvariants, latestBrief, type CheckContext, type CheckResult, type Named } from './expect.js';
import { FIXTURES_DIR, type Scenario, type Step } from './scenario.js';
import type { ClaudeCredentials } from '../../core/lanes.js';
import { MOCK_TOKEN, TelegramBotMock } from './telegram-mock.js';

export type LlmMode = 'cassette' | 'live' | 'record' | 'update';

/** The owner's Telegram id in the mock (the private chat has the same id). */
export const REPLAY_OWNER_ID = 4242;

export interface ReplayOptions {
  scenario: Scenario;
  /** An empty, migrated database; the harness seeds the synthetic world into it. */
  sql: Sql;
  mode: LlmMode;
  /** Scratch directory: repo mirrors, checkouts, the halt sentinel, the cockpit cursor. */
  workDir: string;
  /** For `live` and `record`: the credentials serve's proxy and the `claude` children use. Never logged. */
  live?: { credentials: ClaudeCredentials; geminiKey: string | null; claudeBin?: string };
  /** Tests only: the step engine to use instead of cassettes (scripted fakes); reported as cassette mode. */
  engine?: StepEngine;
  /** How long one step may take to settle. Default 60 s with cassettes, 10 min live. */
  stepTimeoutMs?: number;
  log?: Logger;
  /** Progress lines (one per step). */
  progress?: (line: string) => void;
}

export interface ReplayResult {
  scenario: string;
  mode: LlmMode;
  ok: boolean;
  checks: CheckResult[];
  /** Why the run stopped early (a cassette miss, a step that never settled, a failed job), or null. */
  aborted: string | null;
  /** Step cassettes the run could not find (cassette mode). */
  cassetteMisses: string[];
  /** Consults the fixture Lead could not answer (its scripted reply refused by the gate, or none scripted). */
  leadFailures: string[];
  cassetteDir: string;
  /** Case ids by the name of the message that opened them (for `sbrain trace`). */
  cases: Record<string, string>;
  steps: number;
}

class ReplayAbort extends Error {
  override name = 'ReplayAbort';
}

const QUIET: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function cassetteDirOf(s: Scenario): string {
  return join(FIXTURES_DIR, s.cassettes ?? join('scenarios', 'cassettes', s.name));
}

function leadReply(s: Scenario): unknown {
  if (s.lead === null) return null;
  if ('reply' in s.lead) return s.lead.reply;
  const doc = JSON.parse(readFileSync(join(FIXTURES_DIR, s.lead.reply_file), 'utf8')) as Record<string, unknown>;
  return doc['leadReply'] ?? doc;
}

/** A step engine whose live inner engine is wired once serve's proxy is listening (its port is only known then). */
function deferredEngine(): { engine: StepEngine; set(e: StepEngine): void } {
  let inner: StepEngine | null = null;
  return {
    set(e) { inner = e; },
    engine: {
      name: 'deferred-live',
      async run<O>(spec: StepSpec<O>, auth: StepAuth): Promise<StepResult<O>> {
        if (!inner) throw new StepError('engine', 'live engine not wired yet');
        return inner.run(spec, auth);
      },
    },
  };
}

export async function runScenario(o: ReplayOptions): Promise<ReplayResult> {
  const s = o.scenario;
  const { sql } = o;
  const log = o.log ?? QUIET;
  const progress = o.progress ?? (() => {});
  const timeout = o.stepTimeoutMs ?? (o.mode === 'cassette' ? 60_000 : 600_000);
  const dir = cassetteDirOf(s);
  const result: ReplayResult = { scenario: s.name, mode: o.mode, ok: false, checks: [], aborted: null, cassetteMisses: [],
    leadFailures: [], cassetteDir: dir, cases: {}, steps: 0 };
  if (o.mode !== 'cassette' && !o.live) throw new Error(`--llm ${o.mode} needs the live credentials`);

  // The synthetic world and each project's repo mirror (what `sbrain sim seed` does).
  const mirrors = join(o.workDir, 'mirrors');
  mkdirSync(mirrors, { recursive: true });
  const world = await loadWorld(DEFAULT_WORLD_DIR);
  await seedWorld(sql, world);
  for (const p of world.world.projects) {
    if (p.repo === null) continue;
    await buildSyntheticRepo(join(DEFAULT_WORLD_DIR, '..', 'repos', p.repo.split('/')[1] ?? ''), mirrorDir(mirrors, p.repo));
  }

  // The scenario's time: messages are stamped with it; the system clock runs one second ahead of it, plus the wall
  // time the run takes. Both move together on a `clock` step.
  let t = Date.parse(s.start);
  const clock = new OffsetClock(t + 1000 - Date.now());
  const writeSimClock = async (): Promise<void> => {
    await sql`INSERT INTO sim_clock (id, offset_ms) VALUES (true, ${clock.offsetMs()})
              ON CONFLICT (id) DO UPDATE SET offset_ms = EXCLUDED.offset_ms, updated_at = now()`;
  };
  await writeSimClock();

  // Step engine. Every miss is recorded: orch degrades some failures (the Writer falls back to the CoS draft), so the
  // harness, not the pipeline, is what makes a miss fail the scenario.
  const live = deferredEngine();
  if (o.mode === 'record') rmSync(dir, { recursive: true, force: true });
  const base: StepEngine = o.engine ?? (o.mode === 'cassette' ? createCassetteEngine({ dir, mode: 'replay', stableIds: true })
    : o.mode === 'record' || o.mode === 'update' ? createCassetteEngine({ dir, mode: o.mode, inner: live.engine, stableIds: true })
      : live.engine);
  const used = new Set<string>();
  const stepEngine: StepEngine = {
    name: `replay-${o.mode}`,
    async run(spec, auth) {
      used.add(cassettePath(dir, spec as StepSpec<unknown>, new IdMap()));
      try {
        return await base.run(spec, auth);
      } catch (err) {
        if (err instanceof StepError && err.code === 'cassette_miss') result.cassetteMisses.push(`${spec.agent}: ${err.message}`);
        throw err;
      }
    },
  };
  const reply = leadReply(s);
  let firstConsult = true;
  const leadEngine: LeadEngine = { kind: 'fixture', reply: () => {
    if (reply === null) throw new Error('this scenario scripts no Lead reply');
    return reply;
  }, turnReply: ({ agentId }) => `Noted (fixture ${agentId}).`, // the owner's text to an agent (D-279)
  ...(s.lead_delay_ms ? { delayMs: () => {
    const ms = firstConsult ? s.lead_delay_ms ?? 0 : 0;
    firstConsult = false;
    return ms;
  } } : {}) };
  const sentinelPath = join(o.workDir, 'halt', 'HALT');

  const tg = new TelegramBotMock(REPLAY_OWNER_ID);
  tg.pollDelayMs = 50;
  await tg.start();
  let served: Served | null = null;
  try {
    served = await startServe({
      sql, env: 'dev', log, clock, haltSentinel: join(o.workDir, 'halt', 'HALT'), dataDir: o.workDir, mirrorsDir: mirrors,
      stepEngine, leadEngine,
      onLeadResult: (_caseId, r) => {
        // A Lead a halt killed (S-halt) is the scenario's point, not a failure of the fixture.
        if (r.status !== 'replied' && !existsSync(sentinelPath)) result.leadFailures.push(`${r.status}: ${r.error ?? r.replyErrors.join('; ')}`.slice(0, 300));
      },
      proxy: { host: '127.0.0.1', port: 0, googleApiKey: o.live?.geminiKey ?? null },
      mcp: { host: '127.0.0.1', port: 0 },
      telegram: { api: telegramBotApi({ token: MOCK_TOKEN, baseUrl: tg.baseUrl }), ownerId: REPLAY_OWNER_ID,
        ownerChatId: REPLAY_OWNER_ID, pollTimeoutSec: 1 },
      // The harness runs the outbox and the sweep itself (below), so a scenario can hold the outbox.
      orch: { pollMs: 25, outboxMs: 3_600_000, sweepMs: 3_600_000,
        ...(s.consult_timeout_ms ? { consultTimeoutMs: s.consult_timeout_ms } : {}) },
    });
    if (o.live) {
      const proxyUrl = served.proxyUrl;
      live.set(createRoutedEngine({
        anthropic: createClaudeCliEngine({ proxyUrl, credentials: o.live.credentials, command: o.live.claudeBin ?? 'claude' }),
        google: createGeminiEngine({ proxyUrl }),
      }));
    }
    const gate = served.gate;
    const orchDeps: OrchDeps = { sql, gate, now: clock.now, steps: { notifier: served.notifier } as never, log };
    const names = new Map<string, Named>();
    const ctx: CheckContext = { sql, gate, tg, mode: o.mode, names };
    let outboxPaused = false;
    let updateId = 1;
    let ownerMessageId = 1;
    const pendingAnswers = new Map<string, string | null>(); // callback id → answer pattern
    let failedSeen = 0;

    const answered = (id: string): string | null | undefined => {
      const call = tg.calls.find((c) => c.method === 'answerCallbackQuery' && c.params['callback_query_id'] === id);
      return call === undefined ? undefined : String(call.params['text'] ?? '');
    };

    /**
     * Waits until no job is running or queued and claimable now (a job the halt holds waits for the resume), the mock
     * has no update waiting and every tap was answered.
     */
    const settle = async (what: string): Promise<void> => {
      const end = Date.now() + timeout;
      let quiet = 0;
      for (;;) {
        if (result.cassetteMisses.length > 0) throw new ReplayAbort(`cassette miss after ${what}: ${result.cassetteMisses[0]}`);
        if (result.leadFailures.length > 0) throw new ReplayAbort(`the fixture Lead did not answer after ${what}: ${result.leadFailures[0]}`);
        if (!outboxPaused) await outboxTick(orchDeps);
        else await deliverDue(notifierDeps(orchDeps)); // a held outbox holds actions, not notifications
        const claimable = await claimableTasks(orchDeps)(TASKS);
        const [j] = await sql<{ busy: number; failed: number }[]>`
          SELECT count(*) FILTER (WHERE status = 'running' OR (status = 'queued' AND task = ANY(${[...claimable]}::text[])))::int AS busy,
                 count(*) FILTER (WHERE status = 'failed')::int AS failed FROM jobs`;
        if ((j?.failed ?? 0) > failedSeen) {
          const rows = await sql<{ task: string; last_error: string | null }[]>`
            SELECT task, last_error FROM jobs WHERE status = 'failed' ORDER BY id`;
          failedSeen = rows.length;
          throw new ReplayAbort(`job failed after ${what}: ${rows.map((r) => `${r.task} (${r.last_error ?? '?'})`).join('; ')}`);
        }
        const unanswered = [...pendingAnswers.keys()].some((id) => answered(id) === undefined);
        const busy = (j?.busy ?? 0) > 0 || tg.queue.length > 0 || unanswered;
        quiet = busy ? 0 : quiet + 1;
        if (quiet >= 3) return;
        if (Date.now() > end) {
          const jobs = await sql<{ task: string; status: string; attempts: number }[]>`
            SELECT task, status, attempts FROM jobs WHERE status IN ('queued', 'running') ORDER BY id`;
          throw new ReplayAbort(`not idle ${Math.round(timeout / 1000)} s after ${what}: `
            + `${jobs.map((x) => `${x.task} ${x.status} (attempt ${x.attempts})`).join(', ') || 'Telegram updates pending'}`);
        }
        await sleep(40);
      }
    };

    const named = (name: string): Named => {
      const n = names.get(name);
      if (!n) throw new ReplayAbort(`no message named ${name}`);
      return n;
    };

    /** Waits until the named message's case has an open consult request: the Lead is running (S-halt). */
    const untilConsult = async (what: string, n: Named): Promise<void> => {
      const end = Date.now() + timeout;
      for (;;) {
        if (result.cassetteMisses.length > 0) throw new ReplayAbort(`cassette miss after ${what}: ${result.cassetteMisses[0]}`);
        const caseId = await caseIdOf(sql, n);
        const [r] = caseId === null ? [] : await sql`
          SELECT 1 FROM agent_messages WHERE kind = 'consult.request' AND case_id = ${caseId} AND status = 'open'`;
        if (r) return;
        if (Date.now() > end) throw new ReplayAbort(`no Lead consult started ${Math.round(timeout / 1000)} s after ${what}`);
        await sleep(20);
      }
    };

    /** The latest delivered card of the case a named message opened: its proposal, message id and buttons. */
    const latestCard = async (name: string): Promise<{ proposalId: string; messageId: number; data: string[] }> => {
      const caseId = await caseIdOf(sql, named(name));
      if (caseId === null) throw new ReplayAbort(`no case was opened by ${name}`);
      const [p] = await sql<{ id: string; telegram_msg_id: string }[]>`
        SELECT p.id, n.telegram_msg_id FROM proposals p JOIN notifications n ON n.proposal_id = p.id AND n.kind = 'proposal'
        WHERE p.case_id = ${caseId} AND n.delivered_at IS NOT NULL ORDER BY p.created_at DESC, p.id DESC LIMIT 1`;
      if (!p) throw new ReplayAbort(`no card was delivered for the case of ${name}`);
      const hex = p.id.replaceAll('-', '');
      const card = cardCalls(tg).filter((c) => c.data.some((d) => d.includes(hex))).at(-1);
      if (!card) throw new ReplayAbort(`the card for the case of ${name} is not in the Telegram chat`);
      return { proposalId: p.id, messageId: Number(p.telegram_msg_id), data: card.data };
    };

    const ownerSays = async (text: string, replyTo: number | null): Promise<void> => {
      const date = Math.floor(clock.now().getTime() / 1000);
      const chat = { id: REPLAY_OWNER_ID, type: 'private' as const };
      const message: TgMessage = { message_id: ownerMessageId++, date, chat, from: { id: REPLAY_OWNER_ID, first_name: 'Owner' }, text,
        ...(replyTo === null ? {} : { reply_to_message: { message_id: replyTo, date, chat } }) };
      tg.queue.push({ update_id: updateId++, message } satisfies TgUpdate);
    };

    const runStep = async (step: Step, i: number): Promise<void> => {
      const label = `step ${i + 1}`;
      if ('say' in step) {
        const m = step.say;
        const parent = m.thread === undefined ? null : named(m.thread);
        const files = (m.files ?? []).map((f) => ({ name: f.split('/').at(-1) ?? f, mime: f.endsWith('.md') ? 'text/markdown' : null,
          bytes: readFileSync(join(FIXTURES_DIR, f)) }));
        const at = new Date(t);
        const r = await simSay(sql, { as: m.as, channel: m.channel, ...(m.type ? { channelType: m.type } : {}),
          thread: parent?.rootId ?? null, text: m.text, at, dup: m.dup ?? false, files,
          forwardedFrom: m.forwarded_from === undefined ? null : { name: m.forwarded_from, date: at } }, { dataDir: o.workDir });
        const n: Named = { simId: r.id, channel: m.channel, objectKey: `sim:${m.channel}:${r.id}`, threadKey: r.threadKey,
          rootId: parent?.rootId ?? r.id };
        if (m.name !== undefined) names.set(m.name, n);
        if (m.dup === true) {
          result.checks.push({ at: label, check: 'the duplicate delivery is dropped by the raw UNIQUE key',
            ok: r.deliveries.length === 2 && r.deliveries[1] === null, detail: show(r.deliveries.map((d) => (d === null ? 'dropped' : 'stored'))) });
        }
        progress(`${label}: ${m.as} in #${m.channel}${m.thread ? ` (thread ${m.thread})` : ''}: ${m.text.slice(0, 70)}`);
        if (m.until === 'consult') await untilConsult(label, n);
        else await settle(label);
      } else if ('clock' in step) {
        const delta = parseOffset(step.clock) ?? 0;
        t += delta;
        clock.setOffset(clock.offsetMs() + delta);
        await writeSimClock();
        progress(`${label}: clock ${step.clock} → ${new Date(t).toISOString()}`);
        await sweepTick(orchDeps);
        await settle(label);
      } else if ('outbox' in step) {
        outboxPaused = step.outbox === 'pause';
        progress(`${label}: outbox ${step.outbox}d`);
        if (!outboxPaused) await settle(label);
      } else if ('tap' in step) {
        const card = await latestCard(step.tap.case);
        const action = { approve: 'a', reject: 'r', not_needed: 'n' }[step.tap.button];
        const data = card.data.find((d) => d.startsWith(`v1:${action}:`));
        if (!data) throw new ReplayAbort(`the card for ${step.tap.case} has no ${step.tap.button} button`);
        const id = `cq${updateId}`;
        pendingAnswers.set(id, step.tap.answer ?? null);
        tg.queue.push({ update_id: updateId++, callback_query: { id, from: { id: REPLAY_OWNER_ID, first_name: 'Owner' },
          chat_instance: 'replay', data, message: { message_id: card.messageId, date: Math.floor(clock.now().getTime() / 1000),
            chat: { id: REPLAY_OWNER_ID, type: 'private' } } } });
        progress(`${label}: owner taps ${step.tap.button} on the card for ${step.tap.case}`);
        await settle(label);
        const text = answered(id) ?? '';
        if (step.tap.answer !== undefined) {
          result.checks.push({ at: label, check: `the tap is answered /${step.tap.answer}/i`, ok: new RegExp(step.tap.answer, 'i').test(text),
            detail: show(text) });
        }
      } else if ('owner' in step) {
        const replyTo = step.owner.reply_to_case === undefined ? null : (await latestCard(step.owner.reply_to_case)).messageId;
        await ownerSays(step.owner.text, replyTo);
        progress(`${label}: owner types ${show(step.owner.text)}${replyTo === null ? '' : ' (a reply to the card)'}`);
        await settle(label);
      } else if ('halt' in step) {
        await ownerSays(`/halt${step.halt.reason ? ` ${step.halt.reason}` : ''}`, null);
        progress(`${label}: owner sends /halt`);
        await settle(label);
      } else if ('pause' in step) {
        await ownerSays(`/pause${step.pause.reason ? ` ${step.pause.reason}` : ''}`, null);
        progress(`${label}: owner sends /pause`);
        await settle(label);
      } else if ('setting' in step) {
        const key = step.setting.key;
        if (!(OWNER_SETTING_KEYS as readonly string[]).includes(key)) throw new ReplayAbort(`not an owner setting: ${key}`);
        const r = await setOwnerSetting(sql, { key: key as OwnerSettingKey, value: step.setting.value as JsonValue, actor: 'owner:cli',
          channel: 'cli' });
        if (!r.ok) throw new ReplayAbort(`setting ${key} refused: ${r.reason}`);
        progress(`${label}: owner sets ${key} = ${JSON.stringify(step.setting.value)}`);
      } else if ('unpause' in step) {
        await ownerSays('/unpause', null);
        progress(`${label}: owner sends /unpause`);
        await settle(label);
      } else if ('paused_card' in step) {
        const caseId = await caseIdOf(sql, named(step.paused_card.case));
        if (caseId === null) throw new ReplayAbort(`no case was opened by ${step.paused_card.case}`);
        const [n] = await sql<{ telegram_msg_id: string | null }[]>`
          SELECT telegram_msg_id FROM notifications WHERE kind = 'paused_cases' AND delivered_at IS NOT NULL
          ORDER BY delivered_at DESC, id DESC LIMIT 1`;
        if (!n?.telegram_msg_id) throw new ReplayAbort('no paused-cases card was delivered');
        const data = `v5:${step.paused_card.button === 'restart' ? 'r' : 'c'}:${caseId.replaceAll('-', '')}`;
        const sent = sentMessages(tg).some((m) => m.data.includes(data))
          || tg.sent('editMessageText').some((p) => JSON.stringify(p['reply_markup'] ?? null).includes(data));
        if (!sent) throw new ReplayAbort(`the paused-cases card has no ${step.paused_card.button} button for ${step.paused_card.case}`);
        const id = `cq${updateId}`;
        pendingAnswers.set(id, step.paused_card.answer ?? null);
        tg.queue.push({ update_id: updateId++, callback_query: { id, from: { id: REPLAY_OWNER_ID, first_name: 'Owner' },
          chat_instance: 'replay', data, message: { message_id: Number(n.telegram_msg_id), date: Math.floor(clock.now().getTime() / 1000),
            chat: { id: REPLAY_OWNER_ID, type: 'private' } } } });
        progress(`${label}: owner taps ${step.paused_card.button} for ${step.paused_card.case} on the paused-cases card`);
        await settle(label);
        const text = answered(id) ?? '';
        if (step.paused_card.answer !== undefined) {
          result.checks.push({ at: label, check: `the tap is answered /${step.paused_card.answer}/i`,
            ok: new RegExp(step.paused_card.answer, 'i').test(text), detail: show(text) });
        }
      } else if ('resume' in step) {
        const r = await resumeAll({ sentinel: join(o.workDir, 'halt', 'HALT'), sql }, { actor: 'owner:cli', reason: 'replay' });
        if (r.flag !== 'cleared' || r.sentinel !== 'cleared') throw new ReplayAbort(`resume failed: ${show(r)}`);
        progress(`${label}: sbrain resume --confirm`);
        await settle(label);
      } else if ('lead_reply' in step) {
        const n = names.get(step.lead_reply.case);
        const caseId = n ? await caseIdOf(sql, n) : null;
        if (!caseId) throw new ReplayAbort(`no case for ${step.lead_reply.case}`);
        const end = Date.now() + 60_000;
        for (;;) {
          const [r] = await sql`SELECT 1 FROM agent_messages WHERE case_id = ${caseId} AND kind = 'consult.reply'`;
          if (r) break;
          if (Date.now() > end) throw new ReplayAbort(`no Lead reply for ${step.lead_reply.case} within 60 s`);
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        progress(`${label}: the Lead's reply for ${step.lead_reply.case} landed`);
        await settle(label);
      } else if ('alert' in step) {
        const a = step.alert;
        const r = await notify(notifierDeps(orchDeps), { kind: 'system', tier: a.critical === true ? 'interrupt' : 'decide',
          systemCritical: a.critical === true, dedupKey: `replay:${i}`, body: { what: a.what, ...(a.why ? { why: a.why } : {}) } });
        progress(`${label}: system alert "${a.what}" → ${r?.delivery ?? 'none'}`);
        await settle(label);
      } else if ('brief' in step) {
        const b = await briefNow(briefDeps(orchDeps));
        progress(`${label}: the daily brief (${b.created ? 'built' : 'already built today'}, ${b.text.split('\n').length} lines)`);
        await settle(label);
      } else if ('brief_tap' in step) {
        const shown = latestBrief(tg);
        const data = shown?.data[shown.buttons.indexOf(step.brief_tap.button)];
        if (!shown || !data) throw new ReplayAbort(`the brief has no "${step.brief_tap.button}" button`);
        const [n] = await sql<{ telegram_msg_id: string }[]>`
          SELECT telegram_msg_id FROM notifications WHERE kind = 'brief' AND delivered_at IS NOT NULL ORDER BY delivered_at DESC LIMIT 1`;
        if (!n) throw new ReplayAbort('no brief was delivered');
        const id = `cq${updateId}`;
        pendingAnswers.set(id, step.brief_tap.answer ?? null);
        tg.queue.push({ update_id: updateId++, callback_query: { id, from: { id: REPLAY_OWNER_ID, first_name: 'Owner' },
          chat_instance: 'replay', data, message: { message_id: Number(n.telegram_msg_id), date: Math.floor(clock.now().getTime() / 1000),
            chat: { id: REPLAY_OWNER_ID, type: 'private' } } } });
        progress(`${label}: owner taps "${step.brief_tap.button}" on the brief`);
        await settle(label);
        const text = answered(id) ?? '';
        if (step.brief_tap.answer !== undefined) {
          result.checks.push({ at: label, check: `the tap is answered /${step.brief_tap.answer}/i`,
            ok: new RegExp(step.brief_tap.answer, 'i').test(text), detail: show(text) });
        }
      } else {
        const checks = await checkExpectation(ctx, step.expect);
        result.checks.push(...checks);
        const bad = checks.filter((c) => !c.ok).length;
        progress(`${label}: expect "${step.expect.name}": ${checks.length - bad}/${checks.length} ok`);
      }
    };

    try {
      for (const [i, step] of s.steps.entries()) {
        await runStep(step, i);
        result.steps = i + 1;
      }
      result.checks.push(...await closingInvariants(ctx));
      // Cassettes no step asked for are stale (a charter, input or scenario changed): `update` prunes them, a replay
      // reports them.
      const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => join(dir, f)) : [];
      const stale = files.filter((f) => !used.has(f));
      if (o.mode === 'update') for (const f of stale) rmSync(f);
      else if (o.mode === 'cassette' && !o.engine) {
        result.checks.push({ at: 'end', check: 'every cassette of the scenario was used', ok: stale.length === 0,
          detail: stale.length === 0 ? `${files.length} cassette(s)` : `stale: ${stale.map((f) => f.slice(dir.length + 1)).join(', ')}` });
      }
    } catch (err) {
      if (!(err instanceof ReplayAbort)) throw err;
      result.aborted = err.message;
    }
    for (const [name, n] of names) {
      const id = await caseIdOf(sql, n);
      if (id !== null) result.cases[name] = id;
    }
  } finally {
    await served?.stop();
    await tg.stop();
  }
  result.ok = result.aborted === null && result.cassetteMisses.length === 0 && result.leadFailures.length === 0
    && result.checks.every((c) => c.ok);
  return result;
}

function show(v: unknown): string {
  return JSON.stringify(v) ?? 'undefined';
}

/** The report as lines: every failed check, then a summary; `verbose` lists the passing checks too. */
export function formatResult(r: ReplayResult, verbose = false): string[] {
  const lines: string[] = [];
  for (const c of r.checks) {
    if (!c.ok || verbose) lines.push(`  ${c.ok ? 'ok  ' : 'FAIL'} [${c.at}] ${c.check}${c.ok && !verbose ? '' : `: ${c.detail}`}`);
  }
  if (r.aborted) lines.push(`  ABORTED after step ${r.steps}: ${r.aborted}`);
  const failed = r.checks.filter((c) => !c.ok).length;
  lines.push(`${r.ok ? 'PASS' : 'FAIL'} ${r.scenario} (--llm ${r.mode}): ${r.checks.length - failed}/${r.checks.length} checks, `
    + `${r.steps} steps${r.cassetteMisses.length ? `, ${r.cassetteMisses.length} cassette miss(es)` : ''}`);
  return lines;
}
