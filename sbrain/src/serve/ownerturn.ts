// The live OwnerTurnPort (M3, issue #44; D-203): one Lead turn of a cockpit conversation, run by serve's `lead.turn`
// job the way `sbrain chat` runs one in the terminal (src/cli/chat.ts): fetch the project's mirror (real repos only),
// a read-only checkout of one commit, then Claude Code in the agent container with the owner tool set, the mode card,
// the L0 directives and the conversation so far; the checkout is removed after the turn. Orch opens and closes the
// turn's session and validates the reply against the mode card.

import { mkdir } from 'node:fs/promises';
import { chatPrompt } from '../cli/chat.js';
import type { Sql } from '../core/db.js';
import type { Logger } from '../core/log.js';
import { loadModeCard } from '../core/modes.js';
import type { LeadEngine } from '../harness/lead.js';
import { leadOwnerSystemAppend } from '../harness/prompt.js';
import { fetchMirror, mirrorDir, prepareRepo } from '../harness/repo.js';
import { runLeadTurn } from '../harness/turn.js';
import type { OwnerTurnPort } from '../orch/ports.js';

/** Per turn [ASSUMPTION: as `sbrain chat`]. */
const TURN_TIMEOUT_MS = 5 * 60_000;

/** `workDir`: serve's Lead checkout directory (`<data dir>/checkouts`), so boot recovery removes a crashed turn's. */
export function createOwnerTurnPort(o: { sql: Sql; engine: LeadEngine; mcpUrl: string; mirrorsDir: string; workDir: string;
  systemDir: string; log?: Logger; replied?: OwnerTurnPort['replied'] }): OwnerTurnPort {
  return {
    loadMode: (id) => loadModeCard(id, o.systemDir),
    async turn(i) {
      if (o.engine.kind !== 'claude-cli') throw new Error('owner turns need the claude-cli Lead engine');
      const [p] = i.projectId === null ? [] : await o.sql<{ repo: string | null }[]>`
        SELECT attrs->>'repo' AS repo FROM entities WHERE id = ${i.projectId}`;
      if (!p?.repo) throw new Error('the project has no repo');
      await mkdir(o.workDir, { recursive: true, mode: 0o700 });
      const mirror = mirrorDir(o.mirrorsDir, p.repo);
      const f = await fetchMirror(mirror, { timeoutMs: 15_000 });
      if (f.status === 'failed') o.log?.warn('mirror fetch failed; using the mirror as it is', { project: i.projectId });
      const repo = await prepareRepo({ source: mirror, parentDir: o.workDir });
      try {
        const t = await runLeadTurn(o.engine, { sessionToken: i.sessionToken, mcpUrl: o.mcpUrl, repoDir: repo.dir, mode: 'quick',
          timeoutMs: TURN_TIMEOUT_MS,
          systemAppend: leadOwnerSystemAppend({ agentId: i.agentId, repoCommit: repo.commit, modeCard: { id: i.mode.id, body: i.mode.prompt },
            directives: i.directives }),
          prompt: chatPrompt({ history: i.history, message: i.message, redo: i.redo }) });
        if (!t.ok) throw new Error(`${t.reason}: ${t.detail}`.slice(0, 300));
        return { text: t.text };
      } finally {
        await repo.cleanup();
      }
    },
    ...(o.replied ? { replied: o.replied } : {}),
  };
}
