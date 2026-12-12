// The replay harness (ARCHITECTURE.md §13.2; issue #16; D-74, D-158..3): runs one scenario through the real
// `sbrain serve` composition (startServe: metering proxy, gate MCP endpoint, orch with the real ports, cockpit, halt
// watcher) on an empty database, with
//   - the step runner on recorded traffic: `cassette` replays fixtures/scenarios/cassettes/<name>/ (stable ids, D-152)
//     and fails the scenario on the first miss, never falling through to a live call; `record` runs the live models
//     through serve's metering proxy and rewrites the cassettes; `update` replays what it has and records only the
//     misses (after a charter or scenario edit); `live` runs the models without recording;
//   - the Lead as the fixture engine (D-74), answering through the real MCP endpoint with the scenario's scripted reply;
//   - inbound sessions as the fixture engine too (D-327): each plays the scenario's script for its message (`sessions`),
//     its MCP tool calls over the real endpoint;
//   - `--agents` (D-351): `fixture` (default, CI) plays each agent session (inbound, owner turn, curator, absorb) from
//     its recorded agent cassette (agents.ts) when there is one, else from the scenario's script; `live` runs them on
//     Claude Code; `record` runs them live and writes their cassettes;
//   - a local mock of the Telegram Bot API, where the owner's taps and messages are injected as the updates Telegram
//     would deliver.
// The harness drives the outbox itself (so a scenario can hold it), moves the clock, and after every step waits until
// the system is idle (no running job, no queued job the worker may claim now, no update waiting in the mock) before the
// next one. A job a halt or a pause holds (control.ts claimableTasks) waits for the resume and is not busy.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { liveCount } from '../../core/children.js';
import { OffsetClock, parseOffset } from '../../core/clock.js';
import type { Sql } from '../../core/db.js';
import type { Logger } from '../../core/log.js';
import { simSay } from '../../conn/sim.js';
import { buildSyntheticRepo, mirrorDir } from '../../harness/repo.js';
import type { AgentScript } from '../../harness/fixture.js';
import type { LeadEngine } from '../../harness/driver.js';
import { curatorTick } from '../../orch/curator.js';
import { commitPaths } from '../../orch/knowledge.js';
import { agentsDirOf, loadAgentCassettes, recordAgentCassettes, scriptOf, type AgentCassette, type AgentsMode, type ObservedCall } from './agents.js';
import { resumeAll } from '../../halt/halt.js';
import { OWNER_SETTING_KEYS, setOwnerSetting, type OwnerSettingKey } from '../../gate/settings.js';
import { setSourceActivation } from '../../gate/sources.js';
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
import { createAgyStepEngine } from '../../runner/agy.js';
import { createRoutedEngine } from '../../runner/routes.js';
import { startServe, type Served } from '../../serve.js';
import { DEFAULT_WORLD_DIR } from '../sim.js';
import { eventIdOf, checkExpectation, closingInvariants, latestBrief, type CheckContext, type CheckResult, type Named } from './expect.js';
import { FIXTURES_DIR, type Scenario, type Step } from './scenario.js';
import type { AgyLaneConfig, ClaudeCredentials } from '../../core/lanes.js';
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
  /** Agent sessions: scripted or recorded (`fixture`, default), live, or live and recorded (D-351). */
  agents?: AgentsMode;
  /** For `live` and `record` (of `--llm` or `--agents`): the credentials serve's proxy and the `claude` children use. Never logged. */
  live?: { credentials: ClaudeCredentials; geminiKey: string | null; claudeBin?: string; agy?: AgyLaneConfig | null };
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
  cassetteDir: string;
  /** Case ids by the name of the message that opened them (for `sbrain trace`). */
  events: Record<string, string>;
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
    cassetteDir: dir, events: {}, steps: 0 };
  const agents = o.agents ?? 'fixture';
  if ((o.mode !== 'cassette' || agents !== 'fixture') && !o.live) throw new Error('live models need the live credentials');
  const knowledgeDir = join(o.workDir, 'knowledge');

  // The synthetic world and each project's repo mirror (what `sbrain sim seed` does).
  const mirrors = join(o.workDir, 'mirrors');
  mkdirSync(mirrors, { recursive: true });
  const world = await loadWorld(DEFAULT_WORLD_DIR);
  await seedWorld(sql, world);
  for (const p of world.world.projects) {
    if (p.repo === null) continue;
    await buildSyntheticRepo(join(DEFAULT_WORLD_DIR, '..', 'repos', p.repo.split('/')[1] ?? ''), mirrorDir(mirrors, p.repo));
  }

  if (s.activated_at !== undefined) await setSourceActivation(sql, 'sim', new Date(s.activated_at), 'replay');

  // The scenario's time: messages are stamped with it; the system clock runs one second ahead of it, plus the wall
  // time the run takes. Both move together on a `clock` step.
  let t = Date.parse(s.start);
  const clock = new OffsetClock(t + 1000 - Date.now());
  const writeSimClock = async (): Promise<void> => {
    await sql`INSERT INTO sim_clock (id, offset_ms) VALUES (true, ${clock.offsetMs()})
              ON CONFLICT (id) DO UPDATE SET offset_ms = EXCLUDED.offset_ms, updated_at = now()`;
  };
  await writeSimClock();

  // Step engine. Every miss is recorded, so the harness, not the pipeline, is what makes a miss fail the scenario.
  const live = deferredEngine();
  // The step cassettes only: the agent cassettes (agents/) are `--agents record`'s.
  if (o.mode === 'record' && existsSync(dir)) for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) rmSync(join(dir, f));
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
  // Agent sessions in fixture mode (D-327, D-351): an inbound session plays the cassette or the scenario's script for
  // the message it answers (the prompt's first line names the event, mapped back to the `say` that named it); an owner
  // turn, a curator or an absorb session the n-th one of its kind (`turn-<n>`, `curator-<n>`, `absorb-<n>`).
  const names = new Map<string, Named>();
  const recorded = agents === 'fixture' ? loadAgentCassettes(dir) : new Map<string, AgentCassette>();
  const counts = new Map<string, number>();
  const nth = (kind: string): string => {
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
    return `${kind}-${counts.get(kind) ?? 1}`;
  };
  const eventIds = new Map<string, string>(); // message name → event id, filled as the messages are stored
  const fillFor = (n: Named | null, eventId: string) => {
    const fill = (v: unknown): unknown => typeof v === 'string'
      ? v.replace(/\{\{event:([a-z0-9_-]+)\}\}/g, (_, name: string) => eventIds.get(name) ?? '')
        .replaceAll('{{channel}}', n?.channel ?? '').replaceAll('{{thread_key}}', n?.threadKey ?? '').replaceAll('{{event}}', eventId)
      : Array.isArray(v) ? v.map(fill) : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)])) : v;
    return <T>(v: T): T => fill(v) as T;
  };
  const usedAgents = new Set<string>();
  const cassetteOf = (key: string) => {
    const c = recorded.get(key);
    if (c) usedAgents.add(key);
    return c;
  };
  const refreshEvents = async (): Promise<void> => {
    for (const [name, n] of names) {
      if (eventIds.has(name)) continue;
      const id = await eventIdOf(sql, n);
      if (id !== null) eventIds.set(name, id);
    }
  };
  const scripted = (key: string): Scenario['runs'][string] | undefined => cassetteOf(key) ?? s.runs[key];
  const agentRunScript = async (c: { purpose: string; prompt: string }): Promise<AgentScript | null> => {
    if (c.purpose === 'curator' || c.purpose === 'absorb') {
      const script = scripted(nth(c.purpose));
      await refreshEvents();
      if (!script) return null;
      const reply = fillFor(null, '')(scriptOf(script));
      // Pre-D-390 recordings capture direct edits. Their commitments and asks still replay,
      // but they never extracted observations. Preserve the original recorded responses on disk.
      if (c.purpose === 'absorb' && typeof reply.text === 'object' && !('observations' in reply.text)) {
        return { ...reply, text: { ...reply.text, observations: [] } };
      }
      return reply;
    }
    if (c.purpose !== 'inbound') return null;
    const eventId = /\(event ([0-9a-f-]{36})\)/.exec(c.prompt)?.[1];
    const [ev] = eventId === undefined ? [] : await sql<{ object_key: string }[]>`SELECT object_key FROM events WHERE id = ${eventId}`;
    const hit = [...names].find(([, n]) => n.objectKey === ev?.object_key);
    const script = hit ? cassetteOf(`inbound-${hit[0]}`) ?? s.sessions[hit[0]] : undefined;
    // An inbound session answers with its note (D-344): a scripted plain text is its report and summary.
    const note = (t: string | Record<string, unknown>) => (typeof t !== 'string' ? t
      : { report: t, summary: t, follow_ups: [], learned_about_owner: [], learned_about_people: [] });
    if (!hit || !script) return { calls: [], text: note('Nothing to do (fixture: no script for this message).') };
    await refreshEvents();
    const filled = fillFor(hit[1], eventId ?? '')(scriptOf(script));
    return { ...filled, text: note(filled.text) };
  };
  const turnReply = ({ agentId }: { agentId: string }): string | AgentScript => {
    const script = scripted(nth('turn'));
    return script ? fillFor(null, '')(scriptOf(script)) : `Noted (fixture ${agentId}).`; // the owner's text to an agent (D-279)
  };
  const proxyPort = agents === 'fixture' ? 0 : await freePort();
  const leadEngine: LeadEngine = agents === 'fixture' || !o.live ? { kind: 'fixture', turnReply, agentRunScript, agentRunReply: 'Nothing to do.' }
    : { kind: 'claude-cli', proxyUrl: `http://127.0.0.1:${proxyPort}`, credentials: o.live.credentials,
      ...(o.live.claudeBin ? { claudeBin: o.live.claudeBin } : {}) };
  const observed: ObservedCall[] = [];

  const tg = new TelegramBotMock(REPLAY_OWNER_ID);
  tg.pollDelayMs = 50;
  await tg.start();
  let served: Served | null = null;
  try {
    served = await startServe({
      sql, env: 'dev', log, clock, haltSentinel: join(o.workDir, 'halt', 'HALT'), dataDir: o.workDir, mirrorsDir: mirrors,
      stepEngine, leadEngine, knowledgeDir,
      ...(agents === 'record' ? { mcpObserve: (c: ObservedCall) => { observed.push(c); } } : {}),
      proxy: { host: '127.0.0.1', port: proxyPort, googleApiKey: o.live?.geminiKey ?? null },
      mcp: { host: '127.0.0.1', port: 0 },
      telegram: { api: telegramBotApi({ token: MOCK_TOKEN, baseUrl: tg.baseUrl }), ownerId: REPLAY_OWNER_ID,
        ownerChatId: REPLAY_OWNER_ID, pollTimeoutSec: 1 },
      // The harness runs the outbox and the sweep itself (below), so a scenario can hold the outbox.
      orch: { pollMs: 25, outboxMs: 3_600_000, sweepMs: 3_600_000 },
    });
    if (o.live) {
      const proxyUrl = served.proxyUrl;
      live.set(createRoutedEngine({
        anthropic: createClaudeCliEngine({ proxyUrl, credentials: o.live.credentials, command: o.live.claudeBin ?? 'claude' }),
        // the Writer on the owner's Google AI plan when the gemini-plan lane is configured (D-354), else the Gemini key
        google: o.live.agy ? createAgyStepEngine({ lane: o.live.agy, haltSentinel: join(o.workDir, 'halt', 'HALT') }) : createGeminiEngine({ proxyUrl }),
      }));
    }
    const gate = served.gate;
    const orchDeps: OrchDeps = { sql, gate, now: clock.now, steps: { notifier: served.notifier } as never, log, knowledgeDir };
    const ctx: CheckContext = { sql, gate, tg, mode: o.mode, names, knowledgeDir };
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

    /** Waits until the named message's inbound session is running (S-halt, D-327). */
    const untilSession = async (what: string, n: Named): Promise<void> => {
      const end = Date.now() + timeout;
      for (;;) {
        if (result.cassetteMisses.length > 0) throw new ReplayAbort(`cassette miss after ${what}: ${result.cassetteMisses[0]}`);
        const [r] = await sql`
          SELECT 1 FROM runs r JOIN events e ON e.id = r.trigger_ref
          WHERE r.trigger_kind = 'inbound' AND r.status = 'running' AND e.source_id = 'sim' AND e.object_key = ${n.objectKey}`;
        // Running, and its child spawned: the run row is written before the session opens and its turn starts, so a halt
        // right after the row alone can land before there is a child to kill (seen under CI load).
        if (r && liveCount() > 0) return;
        if (Date.now() > end) throw new ReplayAbort(`no inbound session started ${Math.round(timeout / 1000)} s after ${what}`);
        await sleep(20);
      }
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
        if (m.until === 'session') await untilSession(label, n);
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
      } else if ('owner' in step) {
        await ownerSays(step.owner.text, null);
        progress(`${label}: owner types ${show(step.owner.text)}`);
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
      } else if ('resume' in step) {
        const r = await resumeAll({ sentinel: join(o.workDir, 'halt', 'HALT'), sql }, { actor: 'owner:cli', reason: 'replay' });
        if (r.flag !== 'cleared' || r.sentinel !== 'cleared') throw new ReplayAbort(`resume failed: ${show(r)}`);
        progress(`${label}: sbrain resume --confirm`);
        await settle(label);
      } else if ('note' in step) {
        // A note as the note job writes it (D-343): a file of knowledge/, committed (S-curator's week of notes).
        const path = join(knowledgeDir, step.note.path);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, step.note.text);
        await commitPaths(knowledgeDir, [step.note.path], `replay: ${step.note.path}`);
        progress(`${label}: note ${step.note.path}`);
      } else if ('curator' in step) {
        // The night's curator runs, now: curator_time set to the scenario's owner-local time, then the tick (D-346).
        const tz = gate.timeZone ?? 'Europe/Paris';
        const hm = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(clock.now());
        await setOwnerSetting(sql, { key: 'curator_time', value: hm, actor: 'owner:cli', channel: 'cli' });
        const roots = await curatorTick(orchDeps);
        progress(`${label}: the curator (${roots.join(', ') || 'nothing to merge'})`);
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
      if (agents === 'record') {
        const keys = await recordAgentCassettes({ sql, cassetteDir: dir, observed, names, knowledgeDir });
        progress(`agent cassettes: ${keys.join(', ') || 'none'} in ${agentsDirOf(dir)}`);
      }
      // Cassettes no step asked for are stale (a charter, input or scenario changed): `update` prunes them, a replay
      // reports them.
      const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => join(dir, f)) : [];
      const staleAgents = [...recorded.keys()].filter((k) => !usedAgents.has(k));
      const stale = files.filter((f) => !used.has(f));
      if (o.mode === 'update') for (const f of stale) rmSync(f);
      else if (o.mode === 'cassette' && !o.engine) {
        result.checks.push({ at: 'end', check: 'every cassette of the scenario was used', ok: stale.length === 0,
          detail: stale.length === 0 ? `${files.length} cassette(s)` : `stale: ${stale.map((f) => f.slice(dir.length + 1)).join(', ')}` });
        result.checks.push({ at: 'end', check: 'every agent cassette of the scenario was used', ok: staleAgents.length === 0,
          detail: staleAgents.length === 0 ? `${recorded.size} agent cassette(s)` : `stale: ${staleAgents.join(', ')}` });
      }
    } catch (err) {
      if (!(err instanceof ReplayAbort)) throw err;
      result.aborted = err.message;
    }
    for (const [name, n] of names) {
      const id = await eventIdOf(sql, n);
      if (id !== null) result.events[name] = id;
    }
  } finally {
    await served?.stop();
    await tg.stop();
  }
  result.ok = result.aborted === null && result.cassetteMisses.length === 0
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

/** A free loopback port, for the proxy a live agent engine must know before serve starts (D-351). */
async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}
