// `sbrain attach pl:<p>`: the owner's interactive Claude Code session with a Project Lead (ARCHITECTURE.md §5.6;
// ROADMAP §15.6 M2). The same Lead container as a consult (leadProcess in ./claude.ts builds both from one option
// object): Read/Grep/Glob plus the gate's MCP tools for an owner session, `dontAsk`, no setting sources, strict MCP
// config with the session token by env reference, the explicit env base, read-only rootfs and `/repo`, cap-drop.
// What differs: a TTY (`docker run -it`, the owner's terminal attached), no `-p`, a fixed `--session-id`, and a
// per-attach host directory mounted at `/session` (HOME and CLAUDE_CONFIG_DIR) so the JSONL transcript survives exit.
//
//   checkout (ports)  → openSession (ports)  → write the first-run config → run the TUI → harvest the transcript
//   → onExit(transcript, ctx) → closeSession → remove the checkout and (unless keep) the session directory
//
// The harness holds no sbrain credential and opens no database connection (test/boundaries.test.ts): the gate session
// and the checkout come in through ports the CLI wires (src/cli/attach.ts).

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { register } from '../core/children.js';
import type { Logger } from '../core/log.js';
import { leadProcess, type ClaudeCliEngine } from './claude.js';
import { leadOwnerSystemAppend, type LeadMode } from './prompt.js';
import type { PreparedRepo } from './repo.js';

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

// ─────────────────────────────── first-run config ───────────────────────────────

/**
 * The global config (`$CLAUDE_CONFIG_DIR/.claude.json`) a fresh session dir starts from, so the TUI opens straight on
 * the prompt. Checked on CLI 2.1.332 against a mock API (test/attach.test.ts, scripts/attach-mock-check.ts): without
 * `hasCompletedOnboarding` the theme picker shows first; the folder-trust dialog is keyed by the cwd (`/repo`); the
 * marketplace keys stop the first-start clone of the official plugin marketplace (the env var does too). With
 * `CLAUDE_CODE_OAUTH_TOKEN` set there is no login prompt, and `--permission-mode dontAsk` shows no acknowledgement.
 */
export function firstRunConfig(cliVersion = '2.1.332'): Record<string, unknown> {
  return {
    hasCompletedOnboarding: true,
    lastOnboardingVersion: cliVersion,
    lastReleaseNotesSeen: cliVersion,
    theme: 'dark',
    autoUpdates: false,
    officialMarketplaceAutoInstallAttempted: true,
    officialMarketplaceAutoInstalled: true,
    projects: {
      '/repo': { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true, projectOnboardingSeenCount: 1, allowedTools: [] },
    },
  };
}

/**
 * Creates `<root>/session-XXXXXX` with `.claude/.claude.json` pre-answered. The directory is world-writable so the
 * container's uid can write on Linux without `--user`; `root` itself is 0700, so no other host user reaches it.
 */
export async function createSessionDir(root: string, extra: Record<string, unknown> = {}): Promise<string> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  const dir = await mkdtemp(join(root, 'session-'));
  await mkdir(join(dir, '.claude'));
  await writeFile(join(dir, '.claude', '.claude.json'), `${JSON.stringify({ ...firstRunConfig(), ...extra }, null, 2)}\n`);
  for (const p of [dir, join(dir, '.claude')]) await chmod(p, 0o777);
  await chmod(join(dir, '.claude', '.claude.json'), 0o666);
  return dir;
}

/** Where Claude Code wrote the session's transcript: `<config>/projects/<cwd slug>/<session id>.jsonl` (`-repo` for /repo). */
export async function findTranscript(sessionDir: string, sessionId: string): Promise<string | null> {
  const projects = join(sessionDir, '.claude', 'projects');
  const name = `${sessionId}.jsonl`;
  const slugs = await readdir(projects).catch(() => [] as string[]);
  for (const slug of ['-repo', ...slugs.filter((s) => s !== '-repo')]) {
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
  /** The read-only checkout of the project's mirror (the CLI refreshes a real mirror first). */
  checkout(): Promise<PreparedRepo>;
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
  /** Where the transcript file was (removed after the hook unless `keep`), or null if none was written. */
  transcriptPath: string | null;
}

/** Called once on exit with the harvested turns (thread storage and the recap card build on this). */
export type AttachExitHook = (transcript: AttachTranscript, ctx: AttachExitContext) => void | Promise<void>;

export interface AttachInput {
  agentId: string;
  engine: ClaudeCliEngine;
  /** The gate MCP endpoint as this host sees it (rewritten for the container). */
  mcpUrl: string;
  /** Per-attach session directories are created here (0700). */
  workDir: string;
  /** Model choice: thorough (Opus, high effort; default) or quick (Sonnet). */
  model?: LeadMode;
  /** The interaction mode card (system/modes/<id>.md body), appended to the system prompt. */
  modeCard?: { id: string; body: string } | null;
  /** L0 (§5.3): the owner's confirmed directives for this project. */
  directives?: readonly string[];
  /** `--remote-control <name>`; null: not passed. */
  remoteControl?: string | null;
  /**
   * Direct mode (D-179, Q16): talk to api.anthropic.com on the owner's full-scope login instead of the metering proxy
   * (the only way Claude Code 2.1.332 enables Remote Control). `credentials`: the host path of the login's
   * `.credentials.json` (`sbrain lead login`).
   */
  direct?: { credentials: string; account?: Record<string, unknown> | null } | null;
  /** Keep the session directory (transcript, CLI config) after exit. */
  keep?: boolean;
  onExit?: AttachExitHook;
  /** Default: the parent's TERM / COLORTERM. */
  terminal?: { term: string; colorTerm?: string };
  /** docker `--user`; default `<uid>:<gid>` on Linux, none elsewhere (OrbStack and Docker Desktop map ownership). */
  dockerUser?: string | null;
  /** Default `inherit` (the owner's terminal). Tests pass `ignore`. */
  stdio?: 'inherit' | 'ignore';
  log?: Logger;
}

export interface AttachResult {
  exitCode: number | null;
  transcript: AttachTranscript;
  gateSessionId: string;
  claudeSessionId: string;
  repoCommit: string;
  /** The session directory when kept (`keep`, or the hook failed and the transcript must not be lost); else null. */
  sessionDir: string | null;
  hookError: string | null;
}

function defaultDockerUser(): string | undefined {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function' || typeof process.getgid !== 'function') return undefined;
  return `${process.getuid()}:${process.getgid()}`;
}

export async function attach(ports: AttachPorts, input: AttachInput): Promise<AttachResult> {
  const log = input.log;
  const repo = await ports.checkout();
  let session: { sessionId: string; token: string } | null = null;
  let sessionDir: string | null = null;
  let keepDir = input.keep === true;
  try {
    session = await ports.openSession();
    // Direct mode: Remote Control needs the login's account record (organization) in the global config (D-179).
    sessionDir = await createSessionDir(input.workDir, input.direct?.account ? { oauthAccount: input.direct.account } : {});
    const claudeSessionId = randomUUID();
    const term = input.terminal ?? { term: process.env['TERM'] || 'xterm-256color',
      ...(process.env['COLORTERM'] ? { colorTerm: process.env['COLORTERM'] } : {}) };
    const user = input.dockerUser === null ? undefined : (input.dockerUser ?? defaultDockerUser());
    const lp = leadProcess(input.engine, {
      kind: 'owner', mcpUrl: input.mcpUrl, mode: input.model ?? 'thorough',
      systemAppend: leadOwnerSystemAppend({ agentId: input.agentId, repoCommit: repo.commit, modeCard: input.modeCard ?? null,
        ...(input.directives ? { directives: input.directives } : {}) }),
      interactive: { sessionId: claudeSessionId, remoteControl: input.remoteControl ?? null, ...(input.direct ? { direct: true } : {}) },
      sessionToken: session.token, repoDir: repo.dir, sessionDir, terminal: term, ...(user ? { user } : {}),
      ...(input.direct ? { loginCredentials: input.direct.credentials } : {}),
    });
    log?.info('attach starting', { agent: input.agentId, session: session.sessionId, claude_session: claudeSessionId,
      commit: repo.commit.slice(0, 12), mode: input.modeCard?.id ?? null, remote_control: Boolean(input.remoteControl),
      direct: Boolean(input.direct) });

    const startedAt = new Date();
    const exitCode = await runInteractive(lp.command, lp.argv, lp.env, lp.cwd, input.stdio ?? 'inherit', () => {
      if (lp.containerName && lp.dockerBin) spawn(lp.dockerBin, ['kill', lp.containerName], { stdio: 'ignore' }).on('error', () => {});
    });
    const endedAt = new Date();

    const transcriptPath = await findTranscript(sessionDir, claudeSessionId);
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
        keepDir = true; // the transcript is the only copy
        log?.error('attach exit hook failed; session directory kept', { session: session.sessionId });
      }
    }
    return { exitCode, transcript, gateSessionId: session.sessionId, claudeSessionId, repoCommit: repo.commit,
      sessionDir: keepDir ? sessionDir : null, hookError };
  } finally {
    if (session) await ports.closeSession(session.sessionId);
    await repo.cleanup();
    if (sessionDir && !keepDir) await rm(sessionDir, { recursive: true, force: true });
  }
}

/**
 * Runs the TUI with the owner's terminal. The parent ignores SIGINT while it runs (the TUI reads Ctrl-C itself;
 * docker puts the terminal in raw mode) and turns SIGTERM / SIGHUP into a container kill, so the transcript is still
 * harvested and the gate session closed.
 */
function runInteractive(command: string, argv: string[], env: Record<string, string>, cwd: string | undefined,
  stdio: 'inherit' | 'ignore', kill: () => void): Promise<number | null> {
  return new Promise((resolve) => {
    const proc = spawn(command, argv, { env, ...(cwd ? { cwd } : {}), stdio });
    const stop = (): void => {
      kill();
      proc.kill('SIGTERM');
    };
    register({ kill: stop, once: (e, l) => proc.once(e, l) });
    const ignore = (): void => {};
    process.on('SIGINT', ignore);
    process.on('SIGTERM', stop);
    process.on('SIGHUP', stop);
    const done = (code: number | null): void => {
      process.off('SIGINT', ignore);
      process.off('SIGTERM', stop);
      process.off('SIGHUP', stop);
      resolve(code);
    };
    proc.once('error', () => done(null));
    proc.once('close', (code) => done(code));
  });
}
