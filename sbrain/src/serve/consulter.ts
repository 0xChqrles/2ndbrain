// Orch's LeadConsulter port on the gate and the Lead harness (docs/m0-runtime.md "Orch interfaces", D-137, D-138):
//
//   gate.consultRequest (bounds, callee session, consult.request row)
//     → fetchMirror (real mirrors only)    git fetch --prune, short timeout; on failure the mirror as it is (#32)
//     → prepareRepo(the project's mirror)   read-only checkout of one commit, no .git, no .env* (R5)
//     → runLead(callee token)                Claude Code in the agent-image container; answers with consult_reply
//     → gate.awaitConsultReply(hold 0)       the stored reply, or nothing
//     → closeSession(callee)                 always, so the child budget is refunded at close
// Past orch's wait the Lead keeps running in the background until its session ends (the consult deadline plus the
// gate's margin), and orch goes on with "Lead: no answer"; a reply that lands then is a late reply (S-async, D-188).
//
// The harness only gets the callee's session token and the MCP URL; it never sees the database (D-113).

import { mkdir } from 'node:fs/promises';
import type { Now } from '../core/clock.js';
import { crashPoint } from '../core/crash.js';
import type { Sql } from '../core/db.js';
import type { JsonObject } from '../core/hash.js';
import type { Logger } from '../core/log.js';
import { l0Directives } from '../gate/claims.js';
import { awaitConsultReply, consultRequest, SESSION_MARGIN_MS } from '../gate/consult.js';
import { closeSession, type GateDeps } from '../gate/gateway.js';
import { runLead, type LeadEngine, type LeadResult } from '../harness/lead.js';
import { fetchMirror, mirrorDir, prepareRepo } from '../harness/repo.js';
import type { ConsultInput, ConsultOutcome, LeadConsulter } from '../orch/ports.js';

export interface LeadConsulterDeps {
  sql: Sql;
  gate: GateDeps;
  now: Now;
  engine: LeadEngine;
  /** The gate MCP endpoint as this host sees it (the docker launcher rewrites loopback for the container). */
  mcpUrl: string;
  /** Project repos are mirrored at `<mirrorsDir>/<owner>/<name>` (sbrain sim seed builds the synthetic ones). */
  mirrorsDir: string;
  /** Timeout of the pre-consult mirror fetch (a real repo's mirror; synthetic ones are never fetched). Default 15 s. */
  fetchTimeoutMs?: number;
  /** Where checkouts are exported (must be shareable with the container runtime). Default: the OS temp dir. */
  checkoutDir?: string;
  log?: Logger;
  /** Observability hook (the demo record and tests): every Lead run's result, without content. */
  onLeadResult?: (caseId: string, r: LeadResult) => void;
}

export function createLeadConsulter(deps: LeadConsulterDeps): LeadConsulter {
  const { sql, gate, log } = deps;
  return {
    async consult(input: ConsultInput): Promise<ConsultOutcome> {
      const [project] = await sql<{ repo: string | null }[]>`SELECT attrs->>'repo' AS repo FROM entities WHERE id = ${input.projectId}`;
      if (!project?.repo) return { status: 'failed', reason: 'the project has no repo' };
      const req = await consultRequest(sql, gate, { fromSessionId: input.fromSessionId, toAgent: input.leadAgent,
        caseId: input.caseId, request: input.request });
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
      let cleanup: (() => Promise<void>) | null = null;
      let background = false;
      const finish = async (): Promise<void> => {
        await closeSession(sql, req.callee.sessionId);
        await cleanup?.();
      };
      try {
        if (deps.checkoutDir) await mkdir(deps.checkoutDir, { recursive: true });
        const mirror = mirrorDir(deps.mirrorsDir, project.repo);
        const fetched = await fetchMirror(mirror, { timeoutMs: deps.fetchTimeoutMs ?? 15_000 });
        if (fetched.status === 'failed') {
          log?.warn('mirror fetch failed; using the mirror as it is', { case: input.caseId, project: input.projectId, reason: fetched.reason ?? null });
        }
        const repo = await prepareRepo({ source: mirror,
          ...(deps.checkoutDir ? { parentDir: deps.checkoutDir } : {}) });
        cleanup = repo.cleanup;
        // Orch waits until its own deadline (or the consult's, if sooner); the Lead may keep working until its session
        // ends (the consult deadline plus the gate's margin), so a late answer still lands (S-async, D-188).
        const until = Math.min(input.deadline.getTime(), req.deadline.getTime());
        const waitMs = Math.max(1_000, until - deps.now().getTime());
        const timeoutMs = Math.max(5_000, req.deadline.getTime() + SESSION_MARGIN_MS - deps.now().getTime());
        log?.info('lead starting', { case: input.caseId, lead: input.leadAgent, commit: repo.commit.slice(0, 12),
          mode: input.request.mode, wait_ms: waitMs, timeout_ms: timeoutMs });
        // L0 (§5.3): the owner's confirmed directives for this project, in the Lead's system prompt.
        const [p] = await sql<{ domain: string }[]>`SELECT domain FROM sessions WHERE id = ${req.callee.sessionId}`;
        const directives = (await l0Directives(sql, { domain: p?.domain ?? 'synthetic', projectId: input.projectId })).map((d) => d.text);
        const run = runLead({ agentId: input.leadAgent, sessionToken: req.callee.token, mcpUrl: deps.mcpUrl,
          repoDir: repo.dir, question: input.request.question, engine: deps.engine, timeoutMs, mode: input.request.mode,
          want: input.request.want, why: input.request.why, repoCommit: repo.commit, directives, signal: input.signal })
          .then((r) => {
            log?.info('lead finished', { case: input.caseId, status: r.status, duration_ms: r.durationMs,
              tool_calls: r.toolCalls.length, reply_errors: r.replyErrors.length, error: r.error?.slice(0, 120) ?? null });
            deps.onLeadResult?.(input.caseId, r);
            return r;
          });
        let timer: NodeJS.Timeout | undefined;
        const waited = await Promise.race([run, new Promise<'waited'>((resolve) => { timer = setTimeout(() => resolve('waited'), waitMs); })]);
        clearTimeout(timer);
        if (waited === 'waited') {
          // Orch goes on without the answer ("Lead: no answer"); the Lead runs on in the background and its session
          // and checkout are released when it ends.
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
  };
}
