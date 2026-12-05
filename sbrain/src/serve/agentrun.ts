// The live AgentRunPort (plan A8, A9; D-281): one background session of an agent, run by serve's `cos.heartbeat`,
// `mission.run` and `mission.report` jobs, with Claude Code on the host with full tools (harness/turn.ts), the agent's
// charter and a system prompt that says the owner is not in the conversation (harness/prompt.ts backgroundSystemAppend).
//   • the working directory: a mission's workspace (given), a Project Lead's persistent worktree (fetched base, leased
//     for the run, D-273, D-274), or the agent's own directory (core/agents.ts agentWorkdir); orch takes the last two
//     with prepare() before the run's row exists, so a failure there is retried (D-282);
//   • the job's lease-lost signal kills the session (another attempt may own the activation now);
//   • a fresh engine session under a new id (returned, so a later step can resume it);
//   • a mission's workspace: a worktree of the brief's repository's local base on `mission/<id>` (harness/repo.ts
//     missionWorkspace, ensureWorktree), else a scratch directory `<data>/missions/<id>`. Never deleted here.
// Orch opens and closes the run's session, and never runs one activation twice (orch/missions.ts, orch/heartbeat.ts).

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { agentWorkdir, projectOfLead, sessionCharter } from '../core/agents.js';
import type { Sql } from '../core/db.js';
import type { Logger } from '../core/log.js';
import type { LeadEngine } from '../harness/lead.js';
import { backgroundSystemAppend } from '../harness/prompt.js';
import { ensureWorktree, fetchMirror, leadWorkspace, leaseLeadWorktree, missionWorkspace, mirrorDir, worktreeHead } from '../harness/repo.js';
import { runLeadTurn } from '../harness/turn.js';
import type { AgentRunPort, MissionWorkspace } from '../orch/ports.js';

export function createAgentRunPort(o: { sql: Sql; engine: LeadEngine; mcpUrl: string; mirrorsDir: string; worktreesDir: string;
  knowledgeDir: string; dataDir: string; systemDir: string; log?: Logger }): AgentRunPort {
  /** The agent's own directory, or a Project Lead's worktree held for the run. */
  async function ownDir(agentId: string): Promise<{ dir: string; release: () => Promise<void> }> {
    const project = projectOfLead(agentId);
    if (project === null) {
      const [a] = await o.sql<{ workdir: string | null }[]>`SELECT def->>'workdir' AS workdir FROM agents WHERE id = ${agentId}`;
      const dir = agentWorkdir(agentId, a?.workdir, { knowledgeDir: o.knowledgeDir, dataDir: o.dataDir });
      mkdirSync(dir, { recursive: true });
      return { dir, release: async () => undefined };
    }
    const [p] = await o.sql<{ repo: string | null }[]>`
      SELECT e.attrs->>'repo' AS repo FROM entity_aliases a JOIN entities e ON e.id = a.entity_id
      WHERE a.alias_kind = 'project' AND a.value = ${project} AND e.kind = 'project'`;
    if (!p?.repo) throw new Error('the project has no repo');
    const mirror = mirrorDir(o.mirrorsDir, p.repo);
    const f = await fetchMirror(mirror, { timeoutMs: 15_000 });
    if (f.status === 'failed') o.log?.warn('mirror fetch failed; using the mirror as it is', { agent: agentId });
    const lease = await leaseLeadWorktree({ base: mirror, ...leadWorkspace(o.worktreesDir, agentId), ...(o.log ? { log: o.log } : {}) });
    return { dir: lease.dir, release: () => lease.release() };
  }

  return {
    async run(i) {
      if (o.engine.kind === 'fixture') {
        const r = o.engine.agentRunReply;
        if (r === undefined) throw new Error('background agent runs need the claude-cli engine');
        const cwd = i.cwd ?? '';
        return { text: typeof r === 'function' ? await r({ agentId: i.agentId, purpose: i.purpose, prompt: i.prompt, cwd }) : r,
          engineSessionId: null };
      }
      // The session's lane (orch's pick, D-293).
      const engine = i.lane ? { ...o.engine, lane: i.lane } : o.engine;
      const charter = sessionCharter(i.agentId, o.systemDir);
      const where = i.cwd !== null ? { dir: i.cwd, release: async () => undefined } : await ownDir(i.agentId);
      const id = randomUUID();
      const t = await runLeadTurn(engine, { sessionToken: i.sessionToken, mcpUrl: o.mcpUrl, cwd: where.dir, mode: 'quick',
        timeoutMs: i.timeoutMs, session: { id, resume: false }, prompt: i.prompt, ...(i.signal ? { signal: i.signal } : {}),
        systemAppend: backgroundSystemAppend({ agentId: i.agentId, charter, workdir: where.dir, purpose: i.purpose, directives: i.directives }) })
        .finally(() => where.release());
      if (!t.ok) throw new Error(`${t.reason}: ${t.detail}`.slice(0, 300));
      return { text: t.text, engineSessionId: id, usage: t.usage ?? null };
    },

    async missionWorkspace(missionId, repo): Promise<MissionWorkspace> {
      if (repo !== null) {
        let base: string | null = null;
        try {
          base = mirrorDir(o.mirrorsDir, repo);
        } catch { /* not owner/name: a scratch directory */ }
        if (base !== null && existsSync(base)) {
          const w = await ensureWorktree({ base, ...missionWorkspace(o.worktreesDir, missionId), ...(o.log ? { log: o.log } : {}) });
          return { kind: 'worktree', dir: w.dir, branch: w.branch, commit: w.commit };
        }
      }
      const dir = join(o.dataDir, 'missions', missionId);
      mkdirSync(dir, { recursive: true });
      return { kind: 'scratch', dir, branch: null, commit: null };
    },

    head: (dir) => worktreeHead(dir),

    prepare: (agentId) => ownDir(agentId),
  };
}
