// The live OwnerTurnPort (M3, issue #44; D-203, D-277, D-339): one agent turn of a cockpit conversation, run by serve's
// `lead.turn` job the way `sbrain chat` runs one in the terminal (src/cli/chat.ts), with Claude Code on the host with
// full tools and the agent's charter. One path for every agent: the thread's engine session is resumed through the
// Claude driver (harness/session.ts), so only the new message is sent; the system addition holds the thread's frozen
// pack and is passed from `<data>/packs/<thread id>.md`, byte-identical every turn; the mode card and the directives
// head the user turn (D-338). A fresh session (the first turn, a rollover, a lane switch, a lost transcript) is seeded
// with the thread's part notes and the turns since the last part (D-345). Where it runs:
//   • the main agent (and any agent without a repository; plan A7, D-325): its working directory (agentWorkdir);
//   • a Project Lead: its persistent worktree, held for the turn after a fetch of the project's base (D-273, D-274).
//     A side worktree (the Lead's own is busy) has no transcript to resume, so the turn starts a fresh session seeded
//     with the conversation so far.
// Orch opens and closes the turn's session and validates the reply against the mode card. The turn's live view and the
// owner's Stop (D-434): orch's signal goes to the driver (an abort kills the session's whole tree), and the driver's
// text blocks and tool calls go to orch's live view (orch/turnlive.ts) as text and labels.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chatPrompt } from '../cli/chat.js';
import { agentWorkdir, projectOfLead, sessionCharter } from '../core/agents.js';
import type { Sql } from '../core/db.js';
import type { Logger } from '../core/log.js';
import { loadModeCard } from '../core/modes.js';
import type { DriverEvent, LeadEngine } from '../harness/driver.js';
import { toolLabel } from '../harness/claude.js';
import { agentSessionSystemAppend, leadOwnerSystemAppend, liveTail, withLiveTail } from '../harness/prompt.js';
import { fetchMirror, leadWorkspace, leaseLeadWorktree, mirrorDir } from '../harness/repo.js';
import { claudeDriver } from '../harness/claude-driver.js';
import { fixtureDriver } from '../harness/fixture.js';
import { SESSION_IDLE_MS } from '../harness/driver.js';
import { runAgentTurn } from '../harness/session.js';
import type { OwnerTurnInput, OwnerTurnPort } from '../orch/ports.js';
import type { LiveEvent, TurnLive } from '../orch/turnlive.js';

/**
 * A driver event as the owner's live view shows it (D-434): a text block, or a tool call by its label (else the file
 * it edits after its name, else its name). Deltas (the warm process's) and the session's bookkeeping are not shown.
 */
export function liveEventOf(e: DriverEvent): Exclude<LiveEvent, { kind: 'done' }> | null {
  if (e.kind === 'text') return { kind: 'text', text: e.text };
  if (e.kind !== 'tool_call') return null;
  const path = e.paths?.[0];
  return { kind: 'tool', label: e.label ?? toolLabel(e.name, path === undefined ? undefined : { file_path: path }) ?? e.name };
}

/** The driver's onEvent for a turn with a live view; undefined without one. */
function liveSink(i: OwnerTurnInput): ((e: DriverEvent) => void) | undefined {
  const sink = i.onEvent;
  if (sink === undefined) return undefined;
  return (e) => {
    const l = liveEventOf(e);
    if (l !== null) sink(l);
  };
}

/** `worktreesDir`: the agents' worktrees (`<data dir>/worktrees`); the Lead's is kept between turns. */
export function createOwnerTurnPort(o: { sql: Sql; engine: LeadEngine; mcpUrl: string; mirrorsDir: string; worktreesDir: string;
  knowledgeDir: string; dataDir: string; systemDir: string; log?: Logger; replied?: OwnerTurnPort['replied'];
  /** The process's halt watcher: no fallback run starts after a halt killed a resumed turn (harness/session.ts). */
  halted?: () => boolean;
  /** The running turns' live views and Stop, shared with the cockpit (orch/turnlive.ts, D-434). */
  live?: TurnLive; }): OwnerTurnPort {
  return {
    loadMode: (id) => loadModeCard(id, o.systemDir),
    ...(o.live ? { live: o.live } : {}),
    async turn(i) {
      if (o.engine.kind === 'fixture' && o.engine.turnReply !== undefined) { // the replay harness (D-279)
        const r = o.engine.turnReply;
        const reply = typeof r === 'function' ? r({ agentId: i.agentId, message: i.message }) : r;
        if (typeof reply === 'string') return { text: reply };
        // A scripted turn (D-351): its tool calls over the real endpoint, in the agent's knowledge checkout.
        const s = await fixtureDriver({ kind: 'fixture', agentRunScript: () => reply }).open({ start: { kind: 'once' },
          sessionToken: i.sessionToken, mcpUrl: o.mcpUrl, cwd: o.knowledgeDir, mode: 'quick', systemAppend: '',
          who: { agentId: i.agentId, purpose: 'turn' } });
        const onEvent = liveSink(i);
        const t = await s.turn(i.message, { signal: i.signal, ...(onEvent ? { onEvent } : {}) });
        if (!t.ok) throw new Error('fixture turn failed');
        return { text: t.text, ...(t.touched ? { touched: t.touched } : {}) };
      }
      if (o.engine.kind !== 'claude-cli') throw new Error('owner turns need the claude-cli Lead engine');
      // The turn's lane (orch's pick, plan L7, D-293); the engine session orch passes lives on it.
      const engine = i.lane ? { ...o.engine, lane: i.lane } : o.engine;
      const charter = sessionCharter(i.agentId, o.systemDir);
      const pack = i.pack?.text ?? null;
      // Where the turn runs: the agent's own directory, or the Lead's worktree leased for the turn.
      let cwd: string;
      let systemAppend: string;
      let release = async (): Promise<void> => {};
      if (projectOfLead(i.agentId) === null) {
        const [a] = await o.sql<{ workdir: string | null }[]>`SELECT def->>'workdir' AS workdir FROM agents WHERE id = ${i.agentId}`;
        cwd = agentWorkdir(i.agentId, a?.workdir, { knowledgeDir: o.knowledgeDir, dataDir: o.dataDir });
        mkdirSync(cwd, { recursive: true });
        systemAppend = agentSessionSystemAppend({ agentId: i.agentId, charter, workdir: cwd, pack });
      } else {
        const [p] = i.projectId === null ? [] : await o.sql<{ repo: string | null }[]>`
          SELECT attrs->>'repo' AS repo FROM entities WHERE id = ${i.projectId}`;
        if (!p?.repo) throw new Error('the project has no repo');
        const mirror = mirrorDir(o.mirrorsDir, p.repo);
        const f = await fetchMirror(mirror, { timeoutMs: 15_000 });
        if (f.status === 'failed') o.log?.warn('mirror fetch failed; using the mirror as it is', { project: i.projectId });
        const repo = await leaseLeadWorktree({ base: mirror, ...leadWorkspace(o.worktreesDir, i.agentId), ...(o.log ? { log: o.log } : {}) });
        cwd = repo.dir;
        release = () => repo.release();
        systemAppend = leadOwnerSystemAppend({ agentId: i.agentId, charter, branch: repo.branch, leadBranch: repo.leadBranch, pack });
      }
      const tail = liveTail({ id: i.mode.id, body: i.mode.prompt }, i.directives);
      const onEvent = liveSink(i);
      const t = await runAgentTurn(claudeDriver(engine), { sessionToken: i.sessionToken, mcpUrl: o.mcpUrl, cwd, mode: 'quick',
        idleMs: SESSION_IDLE_MS, engineSessionId: i.engineSessionId, ...(o.halted ? { halted: o.halted } : {}),
        ...(i.signal ? { signal: i.signal } : {}), ...(onEvent ? { onEvent } : {}),
        systemAppend, systemAppendFile: join(o.dataDir, 'packs', `${i.threadId}.md`),
        prompts: { resume: withLiveTail(tail, chatPrompt({ history: [], message: i.message, redo: i.redo }), i.recalled),
          fresh: withLiveTail(tail, chatPrompt({ parts: i.parts, history: i.history, message: i.message, redo: i.redo }), i.freshRecall ?? i.recalled) } })
        .finally(release);
      if (!t.ok) throw new Error(`${t.reason}: ${t.detail}`.slice(0, 300));
      return { text: t.text, engineSessionId: t.engineSessionId, usage: t.usage ?? null, ...(t.touched ? { touched: t.touched } : {}),
        ...(t.compactions !== undefined ? { compactions: t.compactions } : {}) };
    },
    ...(o.replied ? { replied: o.replied } : {}),
  };
}
