// The live AgentRunPort (plan A8, A9; D-281): one background session of an agent, run by serve's `heartbeat`, `inbound`,
// `mission.run` and `mission.report` jobs through the engine's CodingAgentDriver (harness/driver.ts, plan M1: Claude
// Code on the host with full tools, or the fixture's scripted reply), the agent's charter and a system prompt that says
// the owner is not in the conversation (harness/prompt.ts backgroundSystemAppend), and the owner's directives at the
// head of the prompt (the live tail, D-338).
//   • the working directory: a mission's workspace (given), a Project Lead's persistent worktree (fetched base, leased
//     for the run, D-273, D-274), or the agent's own directory (core/agents.ts agentWorkdir); orch takes the last two
//     with prepare() before the run's row exists, so a failure there is retried (D-282);
//   • the job's lease-lost signal kills the session (another attempt may own the activation now);
//   • a fresh engine session under a new id (returned, so a later step can resume it), or the one `resume` names (the
//     curator's follow-up turn on its reports, D-442);
//   • a mission's workspace: a worktree of the brief's repository's local base on `mission/<id>` (harness/repo.ts
//     missionWorkspace, ensureWorktree), else a scratch directory `<data>/missions/<id>`. Never deleted here;
//   • a mission pinned to a codex account (D-305): the codex driver (harness/codex/driver.ts) in that account's
//     CODEX_HOME at the pick's model and effort, with serve's metering hooks
//     (the poller merges `account/rateLimits/updated` into plan_windows; one ledger row per turn, D-303); a
//     Claude pin runs the Claude driver on its lane at the pick's model and effort. The result names the driver;
//   • the driver's events go to the caller's `onEvent` (a mission's mission_events, D-308), then the session's usage;
//   • a cross-vendor review (D-309): on codex, `review/start` against the mission's base with the review prompt in the
//     thread's instructions; on Claude, a turn with the prompt and `--json-schema` (the reviewer's answer schema).
// Orch opens and closes the run's session, and never runs one activation twice (orch/missions.ts, orch/heartbeat.ts).

import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { agentWorkdir, projectOfLead, sessionCharter } from '../core/agents.js';
import type { Sql } from '../core/db.js';
import type { Logger } from '../core/log.js';
import type { CodexLaneConfig } from '../core/lanes.js';
import { codexDriver, type CodexEngine } from '../harness/codex/driver.js';
import { runOneTurn, type CodingAgentDriver, type DriverEvent } from '../harness/driver.js';
import { driverFor, type LeadEngine } from '../harness/driver.js';
import { backgroundSystemAppend, liveTail, withLiveTail } from '../harness/prompt.js';
import { ensureWorktree, fetchMirror, leadWorkspace, leaseLeadWorktree, missionWorkspace, mirrorDir, worktreeHead } from '../harness/repo.js';
import type { AgentRunInput, AgentRunPort, MissionWorkspace } from '../orch/ports.js';

/**
 * The codex accounts a session may be pinned to (serve: core/lanes.ts) and how their engines are built: the binary,
 * the metering hooks (the poller's, D-303). Absent: a codex pin fails the run.
 */
export interface AgentRunCodex {
  accounts: readonly CodexLaneConfig[];
  bin: string;
  onRateLimits?: CodexEngine['onRateLimits'];
  onTurnUsage?: CodexEngine['onTurnUsage'];
}

export function createAgentRunPort(o: { sql: Sql; engine: LeadEngine; mcpUrl: string; mirrorsDir: string; worktreesDir: string;
  knowledgeDir: string; dataDir: string; systemDir: string; log?: Logger; codex?: AgentRunCodex | null }): AgentRunPort {
  /** The driver of a run: the codex account it is pinned to, else serve's engine on the pick's Claude lane (D-305). */
  function driverOf(i: AgentRunInput): CodingAgentDriver {
    if (!i.codex) return driverFor(o.engine, i.lane);
    const account = o.codex?.accounts.find((a) => a.account === i.codex?.account);
    if (!account || !o.codex) throw new Error(`codex account ${i.codex.account} is not configured`);
    if (!i.model) throw new Error('a codex session needs the pick\'s model');
    const c = o.codex;
    return codexDriver({ kind: 'codex', account: account.account, home: account.home, codexBin: c.bin, model: i.model.model,
      effort: i.model.effort, ...(o.log ? { log: o.log } : {}),
      ...(c.onRateLimits ? { onRateLimits: c.onRateLimits } : {}), ...(c.onTurnUsage ? { onTurnUsage: c.onTurnUsage } : {}) });
  }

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
      // The session's lane (orch's pick, D-293) or codex account (a mission's pin, D-305); the charter is read when the
      // session opens (the fixture reads none).
      const driver = driverOf(i);
      const where = i.cwd !== null ? { dir: i.cwd, release: async () => undefined } : await ownDir(i.agentId);
      // A native review takes no prompt: what to look for goes into the session's instructions (D-309).
      const native = i.review !== undefined && driver.engine === 'codex';
      // The owner's directives head the prompt (the live tail, D-338), then an inbound session's recall (D-341); its
      // frozen pack is in the system prompt, from a file for the run.
      const prompt = withLiveTail(liveTail(null, i.directives), i.prompt, i.recalled ?? '');
      const packFile = i.pack ? join(o.dataDir, 'packs', `${i.pack.key}.md`) : undefined;
      // Metadata only (D-308): the assistant's words (text, delta; the owner's live view's, D-434) are not a session event.
      const sink = i.onEvent;
      const onEvent = sink === undefined ? undefined
        : (e: DriverEvent): void => { if (e.kind !== 'text' && e.kind !== 'delta') sink(e); };
      const t = await runOneTurn(driver, { start: i.resume ? { kind: 'resume', id: i.resume } : { kind: 'fresh' }, who: { agentId: i.agentId, purpose: i.purpose },
        sessionToken: i.sessionToken, mcpUrl: o.mcpUrl, cwd: where.dir, mode: 'quick', ...(i.model ? { model: i.model } : {}),
        ...(i.outputSchema ? { outputSchema: i.outputSchema } : {}), ...(packFile !== undefined ? { systemAppendFile: packFile } : {}),
        systemAppend: () => backgroundSystemAppend({ agentId: i.agentId, charter: sessionCharter(i.agentId, o.systemDir), workdir: where.dir,
          purpose: i.purpose, pack: i.pack?.text ?? null }) + (native ? `\n\n${prompt}` : '') },
      prompt, { idleMs: i.idleMs, signal: i.signal, ...(onEvent ? { onEvent } : {}) },
      native ? i.review : undefined).finally(async () => {
        if (packFile !== undefined) rmSync(packFile, { force: true });
        await where.release();
      });
      if (t.usage) i.onEvent?.({ kind: 'usage', usage: t.usage }); // the session's tokens, whatever the outcome (D-308)
      if (!t.ok) throw new Error(`${t.reason}: ${t.detail}`.slice(0, 300));
      return { text: t.text, engineSessionId: t.engineSessionId, usage: t.usage ?? null, engine: driver.engine,
        ...(t.touched ? { touched: t.touched } : {}) };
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
