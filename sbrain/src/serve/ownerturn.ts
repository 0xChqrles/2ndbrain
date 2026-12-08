// The live OwnerTurnPort (M3, issue #44; D-203, D-277): one agent turn of a cockpit conversation, run by serve's
// `lead.turn` job the way `sbrain chat` runs one in the terminal (src/cli/chat.ts), with Claude Code on the host with
// full tools, the agent's charter, the mode card and the L0 directives.
//   • A Project Lead: fetch the project's base (real repos only), the Lead's persistent worktree held for the turn
//     (D-273, D-274), a fresh activation seeded with the conversation so far.
//   • An agent without a repository (the main agent; plan A7, D-325): its working directory (agentWorkdir),
//     and the thread's engine session resumed through the Claude driver (harness/session.ts, plan M1), so only the new
//     message is sent. The system addition holds the thread's frozen pack and is passed from `<data>/packs/<thread
//     id>.md`, byte-identical every turn; the mode card and the directives head the user turn (D-338).
// Orch opens and closes the turn's session and validates the reply against the mode card.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chatPrompt } from '../cli/chat.js';
import { agentWorkdir, projectOfLead, sessionCharter } from '../core/agents.js';
import type { Sql } from '../core/db.js';
import type { Logger } from '../core/log.js';
import { loadModeCard } from '../core/modes.js';
import type { LeadEngine } from '../harness/driver.js';
import { agentSessionSystemAppend, leadOwnerSystemAppend, liveTail, withLiveTail } from '../harness/prompt.js';
import { fetchMirror, leadWorkspace, leaseLeadWorktree, mirrorDir } from '../harness/repo.js';
import { claudeDriver } from '../harness/claude-driver.js';
import { SESSION_IDLE_MS } from '../harness/driver.js';
import { runAgentTurn } from '../harness/session.js';
import { runLeadTurn } from '../harness/turn.js';
import type { OwnerTurnPort } from '../orch/ports.js';

/** `worktreesDir`: the agents' worktrees (`<data dir>/worktrees`); the Lead's is kept between turns. */
export function createOwnerTurnPort(o: { sql: Sql; engine: LeadEngine; mcpUrl: string; mirrorsDir: string; worktreesDir: string;
  knowledgeDir: string; dataDir: string; systemDir: string; log?: Logger; replied?: OwnerTurnPort['replied'];
  /** The process's halt watcher: no fallback run starts after a halt killed a resumed turn (harness/session.ts). */
  halted?: () => boolean; }): OwnerTurnPort {
  return {
    loadMode: (id) => loadModeCard(id, o.systemDir),
    async turn(i) {
      if (o.engine.kind === 'fixture' && o.engine.turnReply !== undefined) { // the replay harness (D-279)
        const r = o.engine.turnReply;
        return { text: typeof r === 'function' ? r({ agentId: i.agentId, message: i.message }) : r };
      }
      if (o.engine.kind !== 'claude-cli') throw new Error('owner turns need the claude-cli Lead engine');
      // The turn's lane (orch's pick, plan L7, D-293); the engine session orch passes lives on it.
      const engine = i.lane ? { ...o.engine, lane: i.lane } : o.engine;
      const charter = sessionCharter(i.agentId, o.systemDir);
      const modeCard = { id: i.mode.id, body: i.mode.prompt };
      if (projectOfLead(i.agentId) === null) {
        const [a] = await o.sql<{ workdir: string | null }[]>`SELECT def->>'workdir' AS workdir FROM agents WHERE id = ${i.agentId}`;
        const cwd = agentWorkdir(i.agentId, a?.workdir, { knowledgeDir: o.knowledgeDir, dataDir: o.dataDir });
        mkdirSync(cwd, { recursive: true });
        // The frozen part (charter, directory, the thread's pack) from a file, the same bytes every turn; the mode card and
        // the directives head the user turn (D-338).
        const tail = liveTail(modeCard, i.directives);
        const t = await runAgentTurn(claudeDriver(engine), { sessionToken: i.sessionToken, mcpUrl: o.mcpUrl, cwd, mode: 'quick',
          idleMs: SESSION_IDLE_MS, engineSessionId: i.engineSessionId, ...(o.halted ? { halted: o.halted } : {}),
          systemAppend: agentSessionSystemAppend({ agentId: i.agentId, charter, workdir: cwd, pack: i.pack?.text ?? null }),
          systemAppendFile: join(o.dataDir, 'packs', `${i.threadId}.md`),
          prompts: { resume: withLiveTail(tail, chatPrompt({ history: [], message: i.message, redo: i.redo })),
            fresh: withLiveTail(tail, chatPrompt({ history: i.history, message: i.message, redo: i.redo })) } });
        if (!t.ok) throw new Error(`${t.reason}: ${t.detail}`.slice(0, 300));
        return { text: t.text, engineSessionId: t.engineSessionId, usage: t.usage ?? null };
      }
      const [p] = i.projectId === null ? [] : await o.sql<{ repo: string | null }[]>`
        SELECT attrs->>'repo' AS repo FROM entities WHERE id = ${i.projectId}`;
      if (!p?.repo) throw new Error('the project has no repo');
      const mirror = mirrorDir(o.mirrorsDir, p.repo);
      const f = await fetchMirror(mirror, { timeoutMs: 15_000 });
      if (f.status === 'failed') o.log?.warn('mirror fetch failed; using the mirror as it is', { project: i.projectId });
      const repo = await leaseLeadWorktree({ base: mirror, ...leadWorkspace(o.worktreesDir, i.agentId), ...(o.log ? { log: o.log } : {}) });
      const t = await runLeadTurn(engine, { sessionToken: i.sessionToken, mcpUrl: o.mcpUrl, cwd: repo.dir, mode: 'quick',
        idleMs: SESSION_IDLE_MS,
        systemAppend: leadOwnerSystemAppend({ agentId: i.agentId, charter, repoCommit: repo.commit, branch: repo.branch, leadBranch: repo.leadBranch,
          modeCard, directives: i.directives }),
        prompt: chatPrompt({ history: i.history, message: i.message, redo: i.redo }) }).finally(() => repo.release());
      if (!t.ok) throw new Error(`${t.reason}: ${t.detail}`.slice(0, 300));
      return { text: t.text, usage: t.usage ?? null };
    },
    ...(o.replied ? { replied: o.replied } : {}),
  };
}
