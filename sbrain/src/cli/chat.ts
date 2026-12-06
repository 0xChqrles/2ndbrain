// `sbrain chat <pl:<project> | cos | lead:pro | lead:perso> [--mode <m>]` (M2 S-chat; ARCHITECTURE.md §5.5–5.7, D-12,
// D-13, D-277): a line-based conversation with a Project Lead, or with an agent without a repository (its engine
// session resumed from turn to turn), in the terminal. Our tables are canonical: every turn is a `messages` row as it
// happens, so owner turns are exactly what the owner typed (§5.6). Each owner turn is one activation, a run on the
// owner's message with its own gate session (D-278); a Project Lead's is fresh and seeded with the conversation so far
// (§5.5), with the mode card and the L0 directives; a reply that breaks the mode card's machine parts is redone once,
// in the same activation (§5.7). On `/done` or end of input the thread closes and serve makes the recap
// card (`thread.close`).
//
// The Lead turn itself (Claude Code on the host with full tools, in the Lead's worktree) is injected: see
// `runChatCommand` below for the live wiring (with a halt watcher, D-273) and test/chat.test.ts for a scripted one.

import type { Sql } from '../core/db.js';
import { isClaudeLane, type ClaudeLane, type Lane } from '../core/lanes.js';
import { DEFAULT_MODE, isMode, loadModeCard, redoInstruction, validateReply, type ModeCard } from '../core/modes.js';
import { l0Directives } from '../gate/claims.js';
import { exhaustedText } from '../llmproxy/picker.js';
import { StepError } from '../runner/engine.js';
import type { RunUsage } from '../orch/ports.js';
import { runStep, type StepDeps } from '../orch/support.js';
import { appendMessage, enqueueThreadClose, openThread } from '../orch/threads.js';

/** Turns of the conversation given to each activation (§5.5 "the last N turns verbatim") [ASSUMPTION: 20]. */
export const CHAT_HISTORY_TURNS = 20;

export interface ChatTurnInput {
  /** Earlier turns, oldest first (at most CHAT_HISTORY_TURNS), then the owner's new message. */
  history: { author: 'owner' | 'agent'; text: string }[];
  message: string;
  mode: ModeCard;
  /** L0: the owner's confirmed directives, placed in the system prompt (§5.3). */
  directives: string[];
  /** Set on the one redo: what the previous reply got wrong. */
  redo: string | null;
  /** The gate session of this owner turn (its activation, `activate`), or null when the loop runs without one. */
  auth: ChatTurnAuth | null;
}

export interface ChatTurnAuth {
  sessionId: string;
  sessionToken: string;
  /** The plan the turn was picked onto (D-293); absent: no picker, the default plan. */
  lane?: ClaudeLane;
  /** Reports the session's usage as Claude Code gave it: the run's tokens and model (L12, D-293 (7)). */
  onUsage?: (u: RunUsage) => void;
}

export type ChatTurn = (input: ChatTurnInput) => Promise<{ text: string; runId?: string | null }>;

/**
 * Runs one owner turn (its first try and its one redo) as one activation keyed on the owner's message (D-278): the live
 * command runs it through orch's runStep, as the web cockpit's `lead.turn` does, so the turn's gate session, consult
 * bounds and effect keys are the turn's, not the whole conversation's.
 */
export type ChatActivate = (turn: { threadId: string; messageId: string; mode: string },
  answer: (auth: ChatTurnAuth) => Promise<{ text: string }>) => Promise<{ text: string; runId: string | null }>;

export interface ChatIo {
  /** Next line the owner typed, or null at end of input. */
  read(): Promise<string | null>;
  write(text: string): void;
}

export interface ChatOptions {
  sql: Sql;
  agentId: string;
  domain: string;
  projectId: string | null;
  mode?: string;
  systemDir: string;
  turn: ChatTurn;
  /** Without it the turns run with `auth: null` (tests with a scripted Lead). */
  activate?: ChatActivate;
  io: ChatIo;
  surface?: 'chat';
}

export interface ChatResult {
  threadId: string;
  turns: number;
  redone: number;
}

const HELP = 'Type to talk. /mode <quick|discuss|explore|review|brainstorm|socratic|decide|plan> changes the mode; '
  + '/done (or Ctrl-D) ends the conversation and sends the recap card to Telegram.';

export async function runChatLoop(o: ChatOptions): Promise<ChatResult> {
  let card = loadModeCard(o.mode ?? DEFAULT_MODE, o.systemDir);
  const threadId = await openThread(o.sql, { agentId: o.agentId, surface: 'chat', mode: card.id, domain: o.domain, projectId: o.projectId });
  const history: { author: 'owner' | 'agent'; text: string }[] = [];
  let turns = 0;
  let redone = 0;
  o.io.write(`${o.agentId} · mode ${card.id}. ${HELP}`);
  try {
    for (;;) {
      const line = await o.io.read();
      if (line === null) break;
      const text = line.trim();
      if (text === '') continue;
      if (text === '/done' || text === '/exit' || text === '/quit') break;
      if (text === '/help') { o.io.write(HELP); continue; }
      const m = /^\/mode\s+(\S+)$/.exec(text);
      if (m) {
        if (!isMode(m[1] ?? '')) { o.io.write(`Unknown mode. ${HELP}`); continue; }
        card = loadModeCard(m[1] ?? '', o.systemDir);
        o.io.write(`mode: ${card.id}`);
        continue;
      }
      if (text.startsWith('/')) { o.io.write(HELP); continue; }

      const owner = await appendMessage(o.sql, threadId, { author: 'owner', text, mode: card.id });
      const directives = (await l0Directives(o.sql, { domain: o.domain, projectId: o.projectId })).map((d) => d.text);
      const base = { history: history.slice(-CHAT_HISTORY_TURNS), message: text, mode: card, directives };
      const turnCard = card;
      const answer = async (auth: ChatTurnAuth | null): Promise<{ text: string; runId: string | null }> => {
        let r = await o.turn({ ...base, redo: null, auth });
        const problems = validateReply(turnCard, r.text);
        if (problems.length > 0) {
          redone++;
          r = await o.turn({ ...base, redo: redoInstruction(turnCard, problems), auth });
          const still = validateReply(turnCard, r.text);
          if (still.length > 0) o.io.write(`(the reply still breaks the ${turnCard.id} mode: ${still.map((p) => p.detail).join('; ')})`);
        }
        return { text: r.text, runId: r.runId ?? null };
      };
      let reply: { text: string; runId: string | null };
      try {
        reply = o.activate ? await o.activate({ threadId, messageId: owner.id, mode: card.id }, answer) : await answer(null);
      } catch (err) {
        // No reply is stored for a failed turn: the owner's message stays, and the next turn sees it in the history.
        o.io.write(`(the Lead did not answer: ${err instanceof Error ? err.message.slice(0, 200) : 'error'})`);
        history.push({ author: 'owner', text });
        continue;
      }
      await appendMessage(o.sql, threadId, { author: 'agent', text: reply.text, mode: card.id, runId: reply.runId });
      history.push({ author: 'owner', text }, { author: 'agent', text: reply.text });
      turns++;
      o.io.write(reply.text);
    }
  } finally {
    await enqueueThreadClose(o.sql, threadId);
  }
  o.io.write(turns > 0 ? 'Conversation closed. The recap card will arrive in Telegram.' : 'Conversation closed.');
  return { threadId, turns, redone };
}

/**
 * The live `activate`: each owner turn is a run on the owner's message, as the web cockpit's (D-278), with its own gate
 * session (origin `cli`, priority `owner`, closed after the turn), so the consult bounds (ORGANIZATION §6.3) and the
 * effect keys (D-277) are the turn's.
 */
export function chatActivation(deps: StepDeps, o: { agentId: string; domain: string;
  /** The turn's session route by its mode card (lead, or lead_thorough for design conversations); default lead. */
  route?: (mode: string) => string;
  /** The plan the conversation's engine session lives on (kept while it has room, plan L9). */
  prefer?: () => Lane | null;
  timeZone?: string }): ChatActivate {
  return async (t, answer) => {
    let out: { text: string };
    try {
      out = await runStep(deps, { agent: o.agentId, runtime: 'agent', triggerKind: 'message', triggerRef: t.messageId,
        treeId: t.messageId, caseId: null, domain: o.domain, budgetTokens: TURN_BUDGET_TOKENS, originChannel: 'cli', priority: 'owner',
        ttlSeconds: TURN_TTL_SECONDS, crashAt: null, manifest: { thread: t.threadId, message: t.messageId, mode: t.mode },
        // The owner's terminal sessions run on the plans only (plan L7): with no room the turn says so, nothing runs.
        pick: { route: o.route?.(t.mode) ?? 'lead', only: ['claude-plans'], harness: 'claude', prefer: o.prefer?.() ?? null,
          onExhausted: 'throw' } },
      async (auth) => ({ text: (await answer({ sessionId: auth.sessionId, sessionToken: auth.sessionToken,
        ...(isClaudeLane(auth.lane) ? { lane: auth.lane } : {}), ...(auth.onUsage ? { onUsage: auth.onUsage } : {}) })).text }),
      (x) => {
        const text = (x as { text?: unknown } | null)?.text;
        if (typeof text !== 'string') throw new Error('turn output without text');
        return { text };
      });
    } catch (err) {
      if (err instanceof StepError && err.code === 'exhausted') {
        throw new Error(`both Claude plans are at their reserve (${exhaustedText(err.until, o.timeZone)}); nothing ran`);
      }
      throw err;
    }
    const [run] = await deps.sql<{ id: string }[]>`
      SELECT id FROM runs WHERE agent_id = ${o.agentId} AND trigger_kind = 'message' AND trigger_ref = ${t.messageId} AND status = 'ok'`;
    return { text: out.text, runId: run?.id ?? null };
  };
}

/** The user prompt of one chat activation: the conversation so far, then the new message (and a redo note). */
export function chatPrompt(i: Pick<ChatTurnInput, 'history' | 'message' | 'redo'>): string {
  const lines: string[] = [];
  if (i.history.length > 0) {
    lines.push('The conversation so far (oldest first):', '');
    for (const h of i.history) lines.push(`${h.author === 'owner' ? 'OWNER' : 'YOU'}: ${h.text}`, '');
  }
  lines.push('The owner now says:', '', i.message);
  if (i.redo) lines.push('', i.redo);
  return lines.join('\n');
}

// ─────────────────────────────── the live command ───────────────────────────────

export const CHAT_USAGE = 'usage: sbrain chat <pl:<project> | cos | lead:pro | lead:perso> [--mode <quick|discuss|explore|review|brainstorm|socratic|decide|plan>] [--thorough]';

/** Per turn: a quick turn answers in a few tool calls; a thorough one may read more [ASSUMPTION]. */
const TURN_TIMEOUT_MS = 5 * 60_000;
/** The turn's gate session: its two tries (first and redo) and a margin [ASSUMPTION: as the web turn, 30 min]. */
const TURN_TTL_SECONDS = 30 * 60;
const TURN_BUDGET_TOKENS = 3_000_000;

/** `sbrain chat …` from the command line (needs `sbrain serve`: its metering proxy, gate MCP endpoint and orch). */
export async function runChatCommand(argv: readonly string[], log: import('../core/log.js').Logger): Promise<number> {
  const m = /^pl:([a-z0-9][a-z0-9_-]{0,31})$/.exec(argv[0] ?? '');
  // An agent without a repository (the CoS, Lead Pro, Lead Perso; D-277): its working directory, its engine session resumed.
  const plainAgent = m === null && /^[a-z][a-z0-9_.:-]{0,63}$/.test(argv[0] ?? '') && !(argv[0] ?? '').startsWith('pl:') ? argv[0] ?? null : null;
  const modeAt = argv.indexOf('--mode');
  const mode = modeAt >= 0 ? argv[modeAt + 1] : undefined;
  if ((!m?.[1] && plainAgent === null) || (modeAt >= 0 && (!mode || !isMode(mode)))) {
    process.stderr.write(`${CHAT_USAGE}\n`);
    return 64;
  }
  const projectName = m?.[1] ?? null;
  const { loadInstanceConfig, readCredential, serviceAddresses, systemDirPath } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const { createInterface } = await import('node:readline');
  const { constants } = await import('node:os');
  const { killAll, killChildrenOnSignals } = await import('../core/children.js');
  const { join } = await import('node:path');
  const { gateRegistry } = await import('../gate/actions.js');
  const { isHalted } = await import('../gate/gateway.js');
  const { haltSentinelPath } = await import('../halt/sentinel.js');
  const { startHaltWatcher } = await import('../halt/watch.js');
  const { agentSessionSystemAppend, leadOwnerSystemAppend } = await import('../harness/prompt.js');
  const { agentWorkdir, sessionCharter } = await import('../core/agents.js');
  const { fetchMirror, leadWorkspace, leaseLeadWorktree, mirrorDir } = await import('../harness/repo.js');
  const { runLeadTurn } = await import('../harness/turn.js');
  const { runAgentTurn } = await import('../harness/session.js');
  const { claudeDriver } = await import('../harness/claude-driver.js');
  const { listProjects } = await import('../orch/projects.js');
  const { agentConversationDomain } = await import('../orch/ownerturn.js');
  const { mkdirSync } = await import('node:fs');
  const env = process.env;
  const cfg = loadInstanceConfig(env);
  // The Lead's two session routes of this instance's models.yaml (D-286): a bad file stops here, not mid-turn.
  let models: import('../runner/models.js').Models;
  try {
    models = (await import('../runner/models.js')).loadCheckedModels(systemDirPath(cfg), { sessions: true });
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return 78;
  }
  // The owner's sessions run on the plans only (plan L7), on the plan the picker names turn by turn (D-293).
  const { claudeCredentials, loadLanes, NO_CLAUDE_PLAN, poolLanes, CLAUDE_PLAN_LANES } = await import('../core/lanes.js');
  const lanes = await loadLanes(cfg, env);
  const credentials = claudeCredentials(lanes, { plansOnly: true });
  if (Object.keys(credentials).length === 0) {
    process.stderr.write(`${NO_CLAUDE_PLAN}\n`);
    return 78;
  }
  const { parseShedPolicy } = await import('../llmproxy/usage.js');
  const shed = parseShedPolicy(env['SBRAIN_PLAN_SHED']);
  if (shed === null) {
    process.stderr.write('SBRAIN_PLAN_SHED must look like event=0.95,owner=0.95,mission=0.90\n');
    return 78;
  }
  const pool = poolLanes(lanes);
  const planLanes = { ...pool, claude: pool.claude.filter((c) => CLAUDE_PLAN_LANES.includes(c.lane)), codex: [], gemini: null };
  const addr = serviceAddresses(env);
  for (const url of [addr.proxyUrl, addr.mcpUrl]) {
    const up = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(3_000) }).then(() => true, () => false);
    if (!up) {
      process.stderr.write(`sbrain serve is not reachable at ${url} (scripts/dev up)\n`);
      return 69;
    }
  }
  const sql = createPool({ url: await readCredential('db-url', cfg, env), role: 'sbrain_deploy', max: 2 });
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) });
  const lines = rl[Symbol.asyncIterator]();
  try {
    const [project] = projectName === null ? [] : await listProjects(sql, projectName);
    if (projectName !== null && !project?.repo) {
      process.stderr.write(`no project ${projectName} with a repo (sbrain project add, or sim seed for the synthetic world)\n`);
      return 1;
    }
    const [plainRow] = plainAgent === null ? [] : await sql<{ status: string; runtime: string; workdir: string | null }[]>`
      SELECT status, runtime, def->>'workdir' AS workdir FROM agents WHERE id = ${plainAgent}`;
    if (plainAgent !== null && (plainRow?.status !== 'active' || plainRow.runtime !== 'agent')) {
      process.stderr.write(`no active agent ${plainAgent} with a session (system/agents/*.md, loaded by sbrain serve)\n`);
      return 1;
    }
    const gate = { registry: gateRegistry(), timeZone: 'UTC', haltSentinel: haltSentinelPath(env) };
    if (await isHalted(sql, gate)) {
      process.stderr.write('sbrain is halted (sbrain resume --confirm)\n');
      return 1;
    }
    const agentId = plainAgent ?? `pl:${projectName}`;
    const charter = sessionCharter(agentId, systemDirPath(cfg));
    const mirror = project?.repo ? mirrorDir(cfg.mirrorsDir, project.repo) : null;
    if (mirror !== null) {
      const f = await fetchMirror(mirror, { timeoutMs: 15_000 });
      if (f.status === 'failed') log.warn('mirror fetch failed; using the mirror as it is', { project: project?.id ?? null });
    }
    const workspace = mirror === null ? null : leadWorkspace(join(cfg.dataDir, 'worktrees'), agentId);
    const plainDir = plainAgent === null ? null : agentWorkdir(plainAgent, plainRow?.workdir, cfg);
    if (plainDir !== null) mkdirSync(plainDir, { recursive: true });
    const domain = project?.domain ?? await agentConversationDomain(sql, agentId);
    // The agent's engine session, resumed turn after turn (§5.5): only the new message is sent, and only on the plan it
    // lives on; a turn picked onto the other plan seeds a fresh one with the conversation so far (plan L9).
    let engineSessionId: string | null = null;
    let engineLane: ClaudeLane | null = null;
    const { createLanePicker } = await import('../llmproxy/picker.js');
    const picker = createLanePicker({ sql, lanes: planLanes, models, policy: shed });
    const thorough = (modeId: string): boolean => argv.includes('--thorough') || modeId === 'plan' || modeId === 'decide';
    const route = (modeId: string): string => (thorough(modeId) ? 'lead_thorough' : 'lead');
    const activate = chatActivation({ sql, gate, picker, log }, { agentId, domain, route, prefer: () => engineLane, timeZone: gate.timeZone });
    {
      const now = await picker.pick({ route: route(mode ?? DEFAULT_MODE), priority: 'owner', only: ['claude-plans'], harness: 'claude' });
      if (now.kind === 'queue') process.stderr.write(`note: both Claude plans are at their reserve (${exhaustedText(now.until, gate.timeZone)}); turns are refused until then\n`);
    }
    const engine = { kind: 'claude-cli' as const, proxyUrl: addr.proxyUrl, credentials, claudeBin: env['SBRAIN_CLAUDE_BIN'] ?? 'claude', models };
    // A halt kills the running turn's whole process tree within the watcher's poll, and any turn started while halted.
    const watcher = startHaltWatcher({ sentinel: gate.haltSentinel, log });
    // The turn's session leads its own process group, so it would outlive this process: a SIGHUP (the ssh session
    // went away), SIGTERM or SIGINT kills it first, then ends the conversation as /done does (the thread and the gate
    // session are closed), with a hard exit if that hangs (D-274). Ctrl-C on a terminal (readline's) does the same.
    const stop: { signal: NodeJS.Signals | null; closing: boolean } = { signal: null, closing: false };
    const exitCode = (sig: NodeJS.Signals): number => 128 + (constants.signals[sig] ?? 15);
    const stopChat = (sig: NodeJS.Signals): void => {
      const code = exitCode(sig);
      const exit = (): never => {
        killAll(); // a turn that started meanwhile
        process.exit(code);
      };
      if (stop.signal !== null) exit(); // a second signal: now
      stop.signal = sig;
      stop.closing = true;
      process.stdout.on('error', () => {}); // a hung-up terminal
      rl.close(); // the pending read returns end of input
      setTimeout(exit, 5_000).unref();
    };
    const offSignals = killChildrenOnSignals(stopChat);
    rl.on('SIGINT', () => {
      stop.closing = true;
      killAll();
      rl.close();
    });
    try {
      const r = await runChatLoop({ sql, agentId, domain, projectId: project?.id ?? null, systemDir: systemDirPath(cfg),
        ...(mode ? { mode } : {}), activate,
        io: {
          async read() {
            process.stdout.write('\n> ');
            const n = await lines.next();
            return n.done ? null : n.value;
          },
          write: (t) => process.stdout.write(`${t}\n`),
        },
        turn: async (i) => {
          if (watcher.halted()) throw new Error('sbrain is halted (sbrain resume --confirm)');
          if (i.auth === null) throw new Error('a turn without its activation');
          const session = { token: i.auth.sessionToken };
          if (stop.closing) throw new Error('sbrain chat is stopping');
          // Design conversations (`plan`, `decide`) think on the thorough model, like --thorough (D-237).
          const turnMode = thorough(i.mode.id) ? 'thorough' : 'quick';
          const lane = i.auth.lane;
          const laneEngine = lane ? { ...engine, lane } : engine;
          if (plainDir !== null || mirror === null || workspace === null) {
            const cwd = plainDir ?? '.';
            const resume = lane === undefined || engineLane === lane ? engineSessionId : null;
            const t = await runAgentTurn(claudeDriver(laneEngine), { sessionToken: session.token, mcpUrl: addr.mcpUrl, cwd, mode: turnMode,
              timeoutMs: TURN_TIMEOUT_MS, engineSessionId: resume, halted: () => watcher.halted(),
              systemAppend: agentSessionSystemAppend({ agentId, charter, workdir: cwd, modeCard: { id: i.mode.id, body: i.mode.prompt },
                directives: i.directives }),
              prompts: { resume: chatPrompt({ history: [], message: i.message, redo: i.redo }), fresh: chatPrompt(i) } });
            if (t.usage) i.auth.onUsage?.(t.usage);
            if (!t.ok) throw new Error(`${t.reason}: ${t.detail}`);
            engineLane = lane ?? engineLane; // the session the next turn resumes lives on this plan
            engineSessionId = t.engineSessionId;
            return { text: t.text };
          }
          // The Lead's worktree is held for the turn only, so serve's consults and turns can use it between turns (D-274).
          const repo = await leaseLeadWorktree({ base: mirror, ...workspace, log });
          if (stop.closing || watcher.halted()) {
            await repo.release();
            throw new Error(stop.closing ? 'sbrain chat is stopping' : 'sbrain is halted (sbrain resume --confirm)');
          }
          const t = await runLeadTurn(laneEngine, { sessionToken: session.token, mcpUrl: addr.mcpUrl, cwd: repo.dir,
            mode: turnMode,
            timeoutMs: TURN_TIMEOUT_MS,
            systemAppend: leadOwnerSystemAppend({ agentId, charter, repoCommit: repo.commit, branch: repo.branch, leadBranch: repo.leadBranch,
              modeCard: { id: i.mode.id, body: i.mode.prompt }, directives: i.directives }),
            prompt: chatPrompt(i) }).finally(() => repo.release());
          if (t.usage) i.auth.onUsage?.(t.usage);
          if (!t.ok) throw new Error(`${t.reason}: ${t.detail}`);
          return { text: t.text };
        } });
      log.info('chat closed', { thread: r.threadId, turns: r.turns, redone: r.redone, signal: stop.signal });
      return stop.signal === null ? 0 : exitCode(stop.signal);
    } finally {
      offSignals();
      watcher.stop();
    }
  } finally {
    rl.close();
    await sql.end({ timeout: 2 });
  }
}
