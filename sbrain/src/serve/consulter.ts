// Orch's LeadConsulter port on the gate and the agent harness (docs/m0-runtime.md "Orch interfaces", D-137, D-138),
// and the runner of the callee of an agent's own `consult_request` (gate/mcp.ts, D-277):
//
//   gate.consultRequest (bounds, callee session, consult.request row)   (the MCP tool opens it itself)
//     → workspace                            a Project Lead: fetchMirror (real repos only: git fetch --prune origin,
//                                            short timeout; on failure the base as it is, #32), then its persistent
//                                            writable worktree on lead/<project>, fast-forwarded and held for the run
//                                            (D-273; a busy one: a side worktree, D-274). Any other agent (Lead Pro,
//                                            Lead Perso, the CoS): its working directory (core/agents.ts agentWorkdir)
//     → runLead(callee token)                Claude Code on the host with full tools, the agent's charter (L0) first in
//                                            its system prompt; answers with consult_reply
//     → gate.awaitConsultReply(hold 0)       the stored reply, or nothing
//     → closeSession(callee)                 always
// Past orch's wait the Lead keeps running in the background until its session ends (the consult deadline plus the
// gate's margin), and orch goes on with "Lead: no answer"; a reply that lands then is a late reply (S-async, D-188).
// The worktree is never removed: it is the Lead's (plan A2); the lease on it is released when the run ends.

import { mkdirSync } from 'node:fs';
import type { Now } from '../core/clock.js';
import { agentWorkdir, projectOfLead, sessionCharter } from '../core/agents.js';
import { crashPoint } from '../core/crash.js';
import type { Sql } from '../core/db.js';
import type { JsonObject } from '../core/hash.js';
import type { Logger } from '../core/log.js';
import type { ConsultRequest } from '../core/protocol.js';
import { l0Directives } from '../gate/claims.js';
import { awaitConsultReply, consultRequest, SESSION_MARGIN_MS } from '../gate/consult.js';
import { closeSession, setSessionLane, type GateDeps } from '../gate/gateway.js';
import type { ConsultToRun } from '../gate/mcp.js';
import { turnsUsage } from '../harness/claude.js';
import { runLead, type LeadEngine, type LeadResult } from '../harness/lead.js';
import type { LanePicker } from '../llmproxy/picker.js';
import { isClaudeLane, type ClaudeLane } from '../core/lanes.js';
import { fetchMirror, leadWorkspace, leaseLeadWorktree, mirrorDir } from '../harness/repo.js';
import type { ConsultInput, ConsultOutcome, LeadConsulter } from '../orch/ports.js';
import { DEFAULT_SYSTEM_DIR } from '../runner/charters.js';

/** How often a consult callee whose every lane Anthropic refuses picks again while it waits (D-316). */
const CALLEE_REPICK_MS = 60_000;

export interface LeadConsulterDeps {
  sql: Sql;
  gate: GateDeps;
  now: Now;
  engine: LeadEngine;
  /** The gate MCP endpoint. */
  mcpUrl: string;
  /** Project repos are cloned at `<mirrorsDir>/<owner>/<name>` (sbrain sim seed builds the synthetic ones). */
  mirrorsDir: string;
  /** Timeout of the pre-consult fetch (a real repo's base; synthetic ones are never fetched). Default 15 s. */
  fetchTimeoutMs?: number;
  /** The agents' worktrees (`<data dir>/worktrees`): a Lead's is `<worktreesDir>/lead/<project>`. */
  worktreesDir: string;
  /** Where an agent without a repository works (agentWorkdir): the knowledge repository and the data directory. */
  knowledgeDir: string;
  dataDir: string;
  /** Where the agents' charters are read (`<systemDir>/agents/*.md`). Default: the repo's `system/`. */
  systemDir?: string;
  log?: Logger;
  /** Observability hook (the demo record and tests): every Lead run's result, without content. */
  onLeadResult?: (caseId: string, r: LeadResult) => void;
  /**
   * The lane picker (D-293) for the callee of an agent's own consult_request, whose session the MCP tool opened: the
   * lead ladder, the callee session moved onto the lane before the run. Orch's consults are picked by runStep.
   */
  picker?: LanePicker | null;
  /** How often a waiting consult callee picks again (every Claude lane refused). Default CALLEE_REPICK_MS (tests: less). */
  calleeRepickMs?: number;
}

export interface AgentConsulter extends LeadConsulter {
  /** Runs the callee of a consult an agent opened (`consult_request`), in the background; closes its session after. */
  runCallee(c: ConsultToRun): void;
}

interface Workspace {
  cwd: string;
  /** A Project Lead's worktree. */
  repo: { commit: string; branch: string; leadBranch: string; side: boolean } | null;
  projectId: string | null;
  release(): Promise<void>;
}

export function createLeadConsulter(deps: LeadConsulterDeps): AgentConsulter {
  const { sql, gate, log } = deps;
  const systemDir = deps.systemDir ?? DEFAULT_SYSTEM_DIR;

  /** A Project Lead's repo (by the consult's project, else by the Lead's id), or null for an agent without one. */
  async function projectRepo(agentId: string, projectId: string | null)
    : Promise<{ projectId: string; repo: string | null } | null> {
    const slug = projectOfLead(agentId);
    if (slug === null) return null;
    const [p] = projectId !== null
      ? await sql<{ id: string; repo: string | null }[]>`SELECT id, attrs->>'repo' AS repo FROM entities WHERE id = ${projectId}`
      : await sql<{ id: string; repo: string | null }[]>`
          SELECT e.id, e.attrs->>'repo' AS repo FROM entity_aliases a JOIN entities e ON e.id = a.entity_id
          WHERE a.alias_kind = 'project' AND a.value = ${slug} AND e.kind = 'project'`;
    return { projectId: p?.id ?? projectId ?? '', repo: p?.repo ?? null };
  }

  async function workspace(agentId: string, project: { projectId: string; repo: string | null } | null, caseId: string | null)
    : Promise<Workspace> {
    if (project !== null) {
      if (!project.repo) throw new Error('the project has no repo');
      const mirror = mirrorDir(deps.mirrorsDir, project.repo);
      const fetched = await fetchMirror(mirror, { timeoutMs: deps.fetchTimeoutMs ?? 15_000 });
      if (fetched.status === 'failed') {
        log?.warn('mirror fetch failed; using the mirror as it is', { case: caseId, project: project.projectId, reason: fetched.reason ?? null });
      }
      const lease = await leaseLeadWorktree({ base: mirror, ...leadWorkspace(deps.worktreesDir, agentId), ...(log ? { log } : {}) });
      return { cwd: lease.dir, repo: { commit: lease.commit, branch: lease.branch, leadBranch: lease.leadBranch, side: lease.side },
        projectId: project.projectId, release: () => lease.release() };
    }
    const [a] = await sql<{ workdir: string | null }[]>`SELECT def->>'workdir' AS workdir FROM agents WHERE id = ${agentId}`;
    const dir = agentWorkdir(agentId, a?.workdir, { knowledgeDir: deps.knowledgeDir, dataDir: deps.dataDir });
    mkdirSync(dir, { recursive: true });
    return { cwd: dir, repo: null, projectId: null, release: async () => undefined };
  }

  /** One callee run in its workspace: the charter, the L0 directives of its domain (and project), the question. */
  async function startCallee(c: { agentId: string; token: string; sessionId: string; request: ConsultRequest; deadline: Date;
    from: string; charter: string; ws: Workspace; signal?: AbortSignal; caseId: string | null; lane?: ClaudeLane | undefined })
    : Promise<LeadResult> {
    const timeoutMs = Math.max(5_000, c.deadline.getTime() + SESSION_MARGIN_MS - deps.now().getTime());
    const [p] = await sql<{ domain: string }[]>`SELECT domain FROM sessions WHERE id = ${c.sessionId}`;
    const directives = (await l0Directives(sql, { domain: p?.domain ?? 'synthetic', projectId: c.ws.projectId })).map((d) => d.text);
    log?.info('lead starting', { case: c.caseId, lead: c.agentId, commit: c.ws.repo?.commit.slice(0, 12) ?? null,
      side: c.ws.repo?.side ?? false, mode: c.request.mode, want: c.request.want, timeout_ms: timeoutMs, lane: c.lane ?? null });
    // The callee's lane (the pick's, plan L7): its session carries the same one, so the proxy sheds it there.
    const engine: LeadEngine = c.lane && deps.engine.kind === 'claude-cli' ? { ...deps.engine, lane: c.lane } : deps.engine;
    const r = await runLead({ agentId: c.agentId, charter: c.charter, sessionToken: c.token, mcpUrl: deps.mcpUrl, cwd: c.ws.cwd,
      ...(c.ws.repo ? { branch: c.ws.repo.branch, leadBranch: c.ws.repo.leadBranch, repoCommit: c.ws.repo.commit } : { workdir: c.ws.cwd }),
      question: c.request.question, engine, timeoutMs, mode: c.request.mode, want: c.request.want, why: c.request.why,
      from: c.from, directives, ...(c.signal ? { signal: c.signal } : {}) });
    log?.info('lead finished', { case: c.caseId, lead: c.agentId, status: r.status, duration_ms: r.durationMs,
      tool_calls: r.toolCalls.length, reply_errors: r.replyErrors.length, error: r.error?.slice(0, 120) ?? null });
    return r;
  }

  return {
    async consult(input: ConsultInput): Promise<ConsultOutcome> {
      const project = await projectRepo(input.leadAgent, input.projectId);
      if (project !== null && !project.repo) return { status: 'failed', reason: 'the project has no repo' };
      let charter: string;
      try {
        charter = sessionCharter(input.leadAgent, systemDir);
      } catch (err) {
        return { status: 'failed', reason: `no charter: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300) };
      }
      const req = await consultRequest(sql, gate, { fromSessionId: input.fromSessionId, toAgent: input.leadAgent,
        caseId: input.caseId, request: input.request, lane: input.lane ?? null });
      if (!req.ok) {
        // A crashed attempt asked already (#17): its stored reply is the answer, without a second Lead run.
        if (req.reason === 'duplicate' && req.existing) {
          const got = await awaitConsultReply(sql, gate, { messageId: req.existing, holdMs: 0 });
          if (got.status === 'answered') return { status: 'answered', reply: got.reply as unknown as JsonObject, messageId: got.replyId };
        }
        return { status: 'failed', reason: `consult refused: ${req.reason}` };
      }
      // restart: boot recovery cancels this open request and closes its callee session; the re-run asks again
      crashPoint('orch.consult.after_request');
      let background = false;
      let ws: Workspace | null = null;
      const finish = async (): Promise<void> => {
        await ws?.release();
        await closeSession(sql, req.callee.sessionId);
      };
      try {
        ws = await workspace(input.leadAgent, project, input.caseId);
        // Orch waits until its own deadline (or the consult's, if sooner); the Lead may keep working until its session
        // ends (the consult deadline plus the gate's margin), so a late answer still lands (S-async, D-188).
        const until = Math.min(input.deadline.getTime(), req.deadline.getTime());
        const waitMs = Math.max(1_000, until - deps.now().getTime());
        const run = startCallee({ agentId: input.leadAgent, token: req.callee.token, sessionId: req.callee.sessionId,
          request: input.request, deadline: req.deadline, from: 'cos', charter, ws, signal: input.signal, caseId: input.caseId,
          lane: input.lane })
          .then((r) => {
            deps.onLeadResult?.(input.caseId, r);
            const u = r.turns ? turnsUsage(r.turns) : null;
            if (u) input.onUsage?.(u);
            return r;
          });
        let timer: NodeJS.Timeout | undefined;
        const waited = await Promise.race([run, new Promise<'waited'>((resolve) => { timer = setTimeout(() => resolve('waited'), waitMs); })]);
        clearTimeout(timer);
        if (waited === 'waited') {
          // Orch goes on without the answer ("Lead: no answer"); the Lead runs on in the background and its session
          // is closed when it ends.
          background = true;
          log?.info('lead still running past the consult wait: going on without it', { case: input.caseId, wait_ms: waitMs });
          void run.catch(() => undefined).finally(() => finish().catch((err: unknown) =>
            log?.warn('late lead cleanup failed', { case: input.caseId, error: err instanceof Error ? err.name : 'Error' })));
          return { status: 'timed_out' };
        }
        const got = await awaitConsultReply(sql, gate, { messageId: req.messageId, holdMs: 0 });
        if (got.status === 'answered') return { status: 'answered', reply: got.reply as unknown as JsonObject, messageId: got.replyId };
        if (got.status === 'timed_out' || waited.status === 'timeout') return { status: 'timed_out' };
        return { status: 'failed', reason: `lead ${waited.status}` };
      } finally {
        if (!background) await finish();
      }
    },

    runCallee(c: ConsultToRun): void {
      void (async () => {
        let ws: Workspace | null = null;
        try {
          const [m] = await sql<{ from_agent: string }[]>`SELECT from_agent FROM agent_messages WHERE id = ${c.messageId}`;
          const charter = sessionCharter(c.callee.agentId, systemDir);
          // The callee's lane (plan L7, D-293): the lead ladder (the plans, then the Console key; D-316). With every
          // lane refused by Anthropic it waits for the first reopening (re-picking at least every minute) up to the
          // consult's deadline, and only then does the consult time out, as when the callee cannot start.
          let lane: ClaudeLane | undefined;
          if (deps.picker) {
            const route = c.request.mode === 'thorough' ? 'lead_thorough' : 'lead';
            let pick = await deps.picker.pick({ route, harness: 'claude' });
            while (pick.kind === 'queue') {
              const left = c.deadline.getTime() - deps.now().getTime();
              if (left <= 0) throw new Error(`every Claude lane is refused (${pick.reasons.join('; ').slice(0, 150)})`);
              const every = deps.calleeRepickMs ?? CALLEE_REPICK_MS;
              const reopen = pick.until === null ? every : Math.max(1_000, pick.until.getTime() - Date.now());
              await new Promise<void>((res) => { setTimeout(res, Math.min(left, reopen, every)).unref(); });
              pick = await deps.picker.pick({ route, harness: 'claude' });
            }
            if (isClaudeLane(pick.lane)) {
              lane = pick.lane;
              await setSessionLane(sql, c.callee.sessionId, lane);
            }
          }
          ws = await workspace(c.callee.agentId, await projectRepo(c.callee.agentId, null), c.caseId);
          await startCallee({ agentId: c.callee.agentId, token: c.callee.token, sessionId: c.callee.sessionId, request: c.request,
            deadline: c.deadline, from: m?.from_agent ?? 'cos', charter, ws, caseId: c.caseId, lane });
        } catch (err) {
          // Nothing ran (no charter, no repo): the consult times out at its deadline and the caller reads `timed_out`.
          log?.warn('consult callee did not run', { consult: c.messageId, lead: c.callee.agentId,
            error: err instanceof Error ? err.message.slice(0, 200) : 'Error' });
        } finally {
          await ws?.release().catch(() => undefined);
          await closeSession(sql, c.callee.sessionId).catch(() => undefined);
        }
      })();
    },
  };
}
