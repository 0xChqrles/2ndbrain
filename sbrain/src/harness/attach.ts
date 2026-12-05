// `sbrain attach pl:<p>`: the owner's interactive Claude Code session with a Project Lead (ARCHITECTURE.md §5.6;
// ROADMAP §15.6 M2; D-242, D-273). The same launch as a consult (leadProcess in ./claude.ts builds both from one option
// object): Claude Code on the host, full tools, bypassPermissions, the owner's settings and skills, the sbrain MCP
// server, cwd = the Lead's persistent worktree. What differs: the owner's terminal (the TUI stays in the terminal's
// foreground process group, so halt kills its process tree, not a group), no `-p`, and a fixed `--session-id`, so the
// JSONL transcript is found in the config dir afterwards (and stays there: Claude Code can resume it).
//
//   worktree (ports) → openSession (ports) → run the TUI (halt watcher on) → harvest the transcript
//   → onExit(transcript, ctx) → closeSession
//
// The gate session and the worktree come in through ports the CLI wires (src/cli/attach.ts).

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { register } from '../core/children.js';
import type { Logger } from '../core/log.js';
import { killTree } from '../core/proctree.js';
import { watchSentinel } from '../halt/watch.js';
import { leadProcess, type ClaudeCliEngine, type LeadProcess } from './claude.js';
import { leadOwnerSystemAppend, type LeadMode } from './prompt.js';

/** An owner session lives for hours (a deep architecture session); the gate caps any session at 24 h. */
export const ATTACH_TTL_SECONDS = 8 * 3600;
/**
 * Weighted tokens (the metering proxy's unit, D-104) one attach may spend: generous, so a long session isn't cut off,
 * and still a ceiling. [ASSUMPTION] about 12× a consult's 400k; a 2-hour Opus session with a warm cache spends roughly
 * 1–3M (each turn re-reads the cached context at 0.1×).
 */
export const ATTACH_BUDGET_TOKENS = 5_000_000;
/** The default Remote Control name (`--remote-control "<name>"`). */
export const remoteControlName = (project: string): string => `Lead: ${project}`;

/** Claude Code's project directory name for a cwd: every non-alphanumeric character becomes `-` (`/repo` → `-repo`). */
export function projectSlug(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

/**
 * Where Claude Code wrote the session's transcript: `<config>/projects/<cwd slug>/<session id>.jsonl`. The cwd's slug
 * is tried first, then every other project directory (a symlinked path slugs differently).
 */
export async function findTranscript(configDir: string, sessionId: string, cwd?: string): Promise<string | null> {
  const projects = join(configDir, 'projects');
  const name = `${sessionId}.jsonl`;
  const first = cwd ? projectSlug(cwd) : null;
  const slugs = await readdir(projects).catch(() => [] as string[]);
  for (const slug of [...(first ? [first] : []), ...slugs.filter((s) => s !== first)]) {
    const p = join(projects, slug, name);
    if (await stat(p).then((s) => s.isFile(), () => false)) return p;
  }
  return null;
}

// ─────────────────────────────── transcript ───────────────────────────────

export interface TranscriptTurn {
  role: 'owner' | 'assistant';
  text: string;
  /** The line's ISO timestamp (the first piece's, for a merged assistant message). */
  at: string | null;
}

export interface AttachTranscript {
  /** Claude Code's session id (the `--session-id` attach passed), or null when no line carried one. */
  sessionId: string | null;
  turns: TranscriptTurn[];
}

/** Text Claude Code puts in user messages that the owner didn't type: slash commands and their output, reminders. */
const INJECTED = /^\s*<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|system-reminder|bash-input|bash-stdout|bash-stderr|user-memory-input)>/;
const INTERRUPTED = /^\[Request interrupted by user[^\]]*\]$/;

type Block = { type?: unknown; text?: unknown };

/**
 * Harvests the conversation from a Claude Code JSONL transcript (2.1.332's format; pure, no I/O). Owner turns are
 * `type:"user"` lines whose content is a string or text blocks (a line with a `tool_result` block is a tool result,
 * not the owner), minus meta lines, sidechains, compaction summaries, slash commands and their output, system
 * reminders and interrupt markers. Assistant turns are the text blocks of `type:"assistant"` lines; one API response
 * is written as several lines (one per content block) sharing `message.id`, merged here in order. Lines that don't
 * parse are skipped.
 */
export function parseTranscript(jsonl: string): AttachTranscript {
  let sessionId: string | null = null;
  const turns: TranscriptTurn[] = [];
  const byMessageId = new Map<string, TranscriptTurn>();
  for (const raw of jsonl.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    let m: Record<string, unknown>;
    try {
      const v = JSON.parse(line) as unknown;
      if (v === null || typeof v !== 'object' || Array.isArray(v)) continue;
      m = v as Record<string, unknown>;
    } catch {
      continue;
    }
    if (sessionId === null && typeof m['sessionId'] === 'string') sessionId = m['sessionId'];
    if (m['isSidechain'] === true || m['isMeta'] === true || m['isCompactSummary'] === true) continue;
    const at = typeof m['timestamp'] === 'string' ? m['timestamp'] : null;
    const msg = (m['message'] ?? {}) as { id?: unknown; model?: unknown; content?: unknown };
    if (m['type'] === 'user') {
      if (m['toolUseResult'] !== undefined) continue;
      let pieces: string[];
      if (typeof msg.content === 'string') pieces = [msg.content];
      else if (Array.isArray(msg.content)) {
        const blocks = msg.content as Block[];
        if (blocks.some((b) => b.type !== 'text')) continue; // tool_result, image, document: not a typed turn
        pieces = blocks.map((b) => String(b.text ?? ''));
      } else continue;
      const text = pieces.filter((p) => !INJECTED.test(p)).join('\n').trim();
      if (text === '' || INTERRUPTED.test(text)) continue;
      turns.push({ role: 'owner', text, at });
    } else if (m['type'] === 'assistant') {
      if (msg.model === '<synthetic>' || m['isApiErrorMessage'] === true) continue; // the CLI's own notices
      const blocks = Array.isArray(msg.content) ? (msg.content as Block[]) : [];
      const text = blocks.filter((b) => b.type === 'text').map((b) => String(b.text ?? '')).join('');
      const id = typeof msg.id === 'string' ? msg.id : null;
      const prev = id === null ? undefined : byMessageId.get(id);
      if (prev) {
        if (text) prev.text = prev.text ? `${prev.text}\n\n${text}` : text;
        continue;
      }
      const turn: TranscriptTurn = { role: 'assistant', text, at };
      if (id !== null) byMessageId.set(id, turn);
      turns.push(turn);
    }
  }
  // An assistant message that was only tool calls has no text: dropped once every piece has been merged.
  return { sessionId, turns: turns.filter((t) => t.text.trim() !== '').map((t) => ({ ...t, text: t.text.trim() })) };
}

// ─────────────────────────────── attach ───────────────────────────────

export interface AttachPorts {
  /**
   * The Lead's persistent worktree (the CLI refreshes a real repo's base first), held for the session: `release` is
   * called when it ends (a side worktree when another session holds it, D-274). Never removed.
   */
  worktree(): Promise<{ dir: string; branch: string; commit: string; leadBranch?: string; release?: () => Promise<void> }>;
  /** Mints the owner's gate session for the Lead (origin `cli`, priority `owner`, ATTACH_TTL_SECONDS, ATTACH_BUDGET_TOKENS). */
  openSession(): Promise<{ sessionId: string; token: string }>;
  closeSession(sessionId: string): Promise<void>;
}

export interface AttachExitContext {
  agentId: string;
  /** The gate session (sessions.id) the Lead ran under; still open while the hook runs, closed right after. */
  gateSessionId: string;
  /** Claude Code's session id (`--session-id`). */
  claudeSessionId: string;
  repoCommit: string;
  /** The interaction mode card, when one was given. */
  mode: string | null;
  exitCode: number | null;
  startedAt: Date;
  endedAt: Date;
  /** Where the transcript is (Claude Code's own file, kept), or null if none was written. */
  transcriptPath: string | null;
}

/** Called once on exit with the harvested turns (thread storage and the recap card build on this). */
export type AttachExitHook = (transcript: AttachTranscript, ctx: AttachExitContext) => void | Promise<void>;

export interface AttachInput {
  agentId: string;
  /** The Lead's charter (sessionCharter, core/agents.ts), first in the appended system prompt. */
  charter: string;
  engine: ClaudeCliEngine;
  /** The gate MCP endpoint. */
  mcpUrl: string;
  /** Model choice: thorough (Fable, high effort; default) or quick (Opus). */
  model?: LeadMode;
  /** The interaction mode card (system/modes/<id>.md body), appended to the system prompt. */
  modeCard?: { id: string; body: string } | null;
  /** L0 (§5.3): the owner's confirmed directives for this project. */
  directives?: readonly string[];
  /** `--remote-control <name>`; null: not passed. */
  remoteControl?: string | null;
  /**
   * Direct mode (D-179, Q16): talk to api.anthropic.com on the owner's full-scope login instead of the metering proxy
   * (the only way Claude Code 2.1.332 enables Remote Control). `configDir`: the login's config directory
   * (`sbrain lead login`), which the session then runs on.
   */
  direct?: { configDir: string } | null;
  onExit?: AttachExitHook;
  /** The halt sentinel: while it is present the session's process tree is killed (within the 250 ms poll). */
  haltSentinel?: string;
  /** Default `inherit` (the owner's terminal). Tests pass `ignore`. */
  stdio?: 'inherit' | 'ignore';
  /** Default process.env (tests point CLAUDE_CONFIG_DIR somewhere). */
  parentEnv?: NodeJS.ProcessEnv;
  log?: Logger;
}

export interface AttachResult {
  exitCode: number | null;
  transcript: AttachTranscript;
  gateSessionId: string;
  claudeSessionId: string;
  repoCommit: string;
  /** Claude Code's transcript file (kept where the CLI wrote it), or null. */
  transcriptPath: string | null;
  /** The session was killed by a halt. */
  halted: boolean;
  hookError: string | null;
}

export async function attach(ports: AttachPorts, input: AttachInput): Promise<AttachResult> {
  const log = input.log;
  const repo = await ports.worktree();
  let session: { sessionId: string; token: string } | null = null;
  try {
    session = await ports.openSession();
    const claudeSessionId = randomUUID();
    const lp = leadProcess(input.engine, {
      mcpUrl: input.mcpUrl, mode: input.model ?? 'thorough',
      systemAppend: leadOwnerSystemAppend({ agentId: input.agentId, charter: input.charter, repoCommit: repo.commit, branch: repo.branch,
        ...(repo.leadBranch ? { leadBranch: repo.leadBranch } : {}),
        modeCard: input.modeCard ?? null, ...(input.directives ? { directives: input.directives } : {}) }),
      interactive: { sessionId: claudeSessionId, remoteControl: input.remoteControl ?? null, ...(input.direct ? { direct: true } : {}) },
      sessionToken: session.token, cwd: repo.dir, ...(input.parentEnv ? { parentEnv: input.parentEnv } : {}),
      ...(input.direct ? { directConfigDir: input.direct.configDir } : {}),
    });
    log?.info('attach starting', { agent: input.agentId, session: session.sessionId, claude_session: claudeSessionId,
      commit: repo.commit.slice(0, 12), mode: input.modeCard?.id ?? null, remote_control: Boolean(input.remoteControl),
      direct: Boolean(input.direct) });

    const startedAt = new Date();
    const { exitCode, halted } = await runInteractive(lp, input.stdio ?? 'inherit', input.haltSentinel);
    const endedAt = new Date();
    if (halted) log?.warn('attach: halted, the session was killed', { agent: input.agentId, session: session.sessionId });

    const transcriptPath = await findTranscript(lp.configDir, claudeSessionId, repo.dir);
    const transcript = transcriptPath ? parseTranscript(await readFile(transcriptPath, 'utf8')) : { sessionId: null, turns: [] };
    log?.info('attach ended', { agent: input.agentId, session: session.sessionId, exit_code: exitCode,
      transcript: transcriptPath !== null, owner_turns: transcript.turns.filter((t) => t.role === 'owner').length,
      assistant_turns: transcript.turns.filter((t) => t.role === 'assistant').length });
    let hookError: string | null = null;
    if (input.onExit) {
      try {
        await input.onExit(transcript, { agentId: input.agentId, gateSessionId: session.sessionId, claudeSessionId,
          repoCommit: repo.commit, mode: input.modeCard?.id ?? null, exitCode, startedAt, endedAt, transcriptPath });
      } catch (err) {
        hookError = err instanceof Error ? err.message.slice(0, 300) : 'onExit failed';
        log?.error('attach exit hook failed; the transcript stays in the config dir', { session: session.sessionId });
      }
    }
    return { exitCode, transcript, gateSessionId: session.sessionId, claudeSessionId, repoCommit: repo.commit, transcriptPath,
      halted, hookError };
  } finally {
    try {
      if (session) await ports.closeSession(session.sessionId);
    } finally {
      await repo.release?.();
    }
  }
}

/**
 * Runs the TUI with the owner's terminal, in this process's group (a new group would lose the terminal). The parent
 * ignores SIGINT while it runs (the TUI reads Ctrl-C itself); SIGTERM, SIGHUP and the halt sentinel kill the session's
 * whole process tree (sudo children included, core/proctree.ts), so the transcript is still harvested and the gate
 * session closed.
 */
function runInteractive(lp: LeadProcess, stdio: 'inherit' | 'ignore', haltSentinel: string | undefined): Promise<{ exitCode: number | null; halted: boolean }> {
  return new Promise((resolve) => {
    const proc = spawn(lp.command, lp.argv, { env: lp.env, cwd: lp.cwd, stdio });
    let halted = false;
    const pid = proc.pid;
    // The TUI shares this process's group, so once it exits nothing of its tree can be found any more (its leftovers
    // are reparented): an accepted escape (ACTIONS.md §14). Never signal its pid after the exit (it may be reused).
    const exited = (): boolean => proc.exitCode !== null || proc.signalCode !== null;
    const stop = (): void => {
      if (pid !== undefined && !exited()) killTree(pid, { group: false });
    };
    if (pid !== undefined) {
      register({ get exitCode() { return proc.exitCode; }, get signalCode() { return proc.signalCode; },
        get tree() { return { pid, group: false, exited: exited() }; }, kill: () => { stop(); return true; }, once: (e, l) => proc.once(e, l) });
    }
    const watch = haltSentinel ? watchSentinel(haltSentinel, () => { halted = true; stop(); }, { whileHalted: stop }) : null;
    const ignore = (): void => {};
    process.on('SIGINT', ignore);
    process.on('SIGTERM', stop);
    process.on('SIGHUP', stop);
    const done = (code: number | null): void => {
      watch?.stop();
      process.off('SIGINT', ignore);
      process.off('SIGTERM', stop);
      process.off('SIGHUP', stop);
      resolve({ exitCode: code, halted });
    };
    proc.once('error', () => done(null));
    proc.once('close', (code) => done(code));
  });
}
