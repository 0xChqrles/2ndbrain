// The WhatsApp connector (D-368, D-369): runs the Go sidecar `sbrain-whatsapp run` as its child under serve's
// supervision (the stack rule: another language only as a sidecar behind a CLI contract, ARCHITECTURE §2) and stores
// what it hands over. Read-only: no sending code path exists anywhere for WhatsApp (no action type, no executor; the
// main agent can only tell the owner what to answer).
//
//   handoff     the child's stdout is JSON lines (conn/whatsapp/ingest.ts SidecarLine): `msg` records up to a `flush`
//               are stored in one transaction, then `{"ack":seq}` goes back on its stdin; the sidecar lets WhatsApp's
//               server consider those messages delivered only then, so a crash or a halt loses nothing
//   state       `state` lines go to the `wa_state` cursor, `phone` lines to `wa_phone_seen` (status line, alert 2)
//   account     the `me` line must name the source's account (the number `sbrain whatsapp login` printed)
//   halt        the child is registered with the process's child registry (core/children.ts): the halt watcher
//               SIGKILLs it within a second; while the sentinel is present no new child starts
//   restarts    paced by why the child ended: not linked → look again every minute (for `sbrain whatsapp login`);
//               replaced → 10 min; temporarily banned → the ban's length, at least an hour; client outdated → 6 h (a
//               whatsmeow bump is a deploy); crashed → 5 s doubling to 5 min. The sidecar paces its own
//               reconnections (no storm either way)
//
// Logs: ids, counts and states only, never a message's text; the sidecar's stderr is logged clipped to 200 characters
// (whatsmeow at warn level: errors with JIDs, no content).

import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { register } from '../../core/children.js';
import { REPO_ROOT } from '../../core/config.js';
import type { Sql } from '../../core/db.js';
import type { Logger } from '../../core/log.js';
import { sentinelPresent } from '../../halt/sentinel.js';
import { loadWhatsAppSource, parseLine, phoneSeen, storeRecords, writeState, type WhatsAppSource } from './ingest.js';

/** The sidecar binary: SBRAIN_WHATSAPP_BIN, else the one deploy.sh builds into the checkout. */
export function whatsappBin(env: NodeJS.ProcessEnv = process.env): string {
  const b = env['SBRAIN_WHATSAPP_BIN'];
  return b !== undefined && b !== '' ? b : join(REPO_ROOT, 'sbrain', 'sidecars', 'whatsapp', 'bin', 'sbrain-whatsapp');
}

/** The sidecar's exit codes (sbrain/sidecars/whatsapp/run.go). */
export const EXIT = { ok: 0, error: 1, usage: 2, unlinked: 3, replaced: 4, banned: 5, outdated: 6, busy: 7 } as const;

export interface WhatsAppConnectorDeps {
  sql: Sql;
  sourceId: string;
  log: Logger;
  signal: AbortSignal;
  bin: string;
  /** The device store (SQLite file) `sbrain whatsapp login` linked. */
  storeFile: string;
  haltSentinel: string;
  /** Extra environment for the child (tests). */
  env?: NodeJS.ProcessEnv;
  /** Overrides of the restart delays, in ms (tests). */
  delays?: Partial<Record<'unlinked' | 'replaced' | 'outdated' | 'busy' | 'crashMin' | 'crashMax' | 'halted' | 'bannedMin', number>>;
}

const DELAYS = { unlinked: 60_000, replaced: 10 * 60_000, outdated: 6 * 3_600_000, busy: 60_000, crashMin: 5_000,
  crashMax: 5 * 60_000, halted: 500, bannedMin: 3_600_000 };

/** How one run of the child ended. */
export interface RunEnd {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** A temporary ban's announced length (s), from its state line. */
  banSeconds?: number;
}

/** Runs until `signal` aborts. Throws when the source is not usable or the linked account is not the source's. */
export async function runWhatsAppConnector(deps: WhatsAppConnectorDeps): Promise<void> {
  const src = await loadWhatsAppSource(deps.sql, deps.sourceId);
  const d = { ...DELAYS, ...deps.delays };
  deps.log.info('whatsapp connector starting', { source: src.id });
  let crashes = 0;
  while (!deps.signal.aborted) {
    if (sentinelPresent(deps.haltSentinel)) {
      await sleep(d.halted, deps.signal); // halted: no child until the owner resumes
      continue;
    }
    const end = await runOnce(deps, src);
    if (deps.signal.aborted) break;
    let wait: number;
    if (end.signal !== null && sentinelPresent(deps.haltSentinel)) wait = d.halted; // the halt killed it
    else if (end.code === EXIT.unlinked) wait = d.unlinked;
    else if (end.code === EXIT.replaced) wait = d.replaced;
    else if (end.code === EXIT.banned) wait = Math.max(d.bannedMin, (end.banSeconds ?? 0) * 1000);
    else if (end.code === EXIT.outdated) wait = d.outdated;
    else if (end.code === EXIT.busy) wait = d.busy;
    else {
      crashes++;
      wait = Math.min(d.crashMax, d.crashMin * 2 ** Math.min(crashes - 1, 10));
    }
    if (end.code === EXIT.unlinked || end.code === EXIT.ok) crashes = 0;
    deps.log.info('whatsapp sidecar ended', { source: src.id, code: end.code ?? -1, signal: end.signal ?? '', retry_ms: wait });
    await sleep(wait, deps.signal);
  }
}

class AccountMismatch extends Error {}

/** One run of the child: spawn, hand over, until it exits. */
export async function runOnce(deps: WhatsAppConnectorDeps, src: WhatsAppSource): Promise<RunEnd> {
  const child: ChildProcess = spawn(deps.bin, ['run', '--store', deps.storeFile], {
    stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...deps.env },
  });
  register(child);
  const exited = new Promise<RunEnd>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', () => resolve({ code: EXIT.error, signal: null })); // the binary is missing or not executable
  });
  const onAbort = (): void => {
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 5_000).unref();
  };
  deps.signal.addEventListener('abort', onAbort, { once: true });
  child.stdin?.on('error', () => { /* the child is gone: its exit says why */ });
  const errLines = createInterface({ input: child.stderr! });
  errLines.on('line', (l) => deps.log.info('whatsapp sidecar', { source: src.id, line: l.slice(0, 200) }));

  let banSeconds: number | undefined;
  let mismatch: AccountMismatch | null = null;
  let batch: Record<string, unknown>[] = [];
  try {
    for await (const text of createInterface({ input: child.stdout!, crlfDelay: Infinity })) {
      if (mismatch) continue; // drained, not read: the child is being stopped
      const line = parseLine(text);
      if (line === null) {
        deps.log.warn('whatsapp sidecar: unknown line', { source: src.id, length: text.length });
        continue;
      }
      switch (line.t) {
        case 'msg':
          batch.push(line);
          break;
        case 'flush': {
          const r = await storeRecords(deps.sql, src, batch);
          batch = [];
          child.stdin?.write(`${JSON.stringify({ ack: line.seq })}\n`);
          if (r.stored + r.skipped > 0) deps.log.info('whatsapp batch', { source: src.id, ...r });
          break;
        }
        case 'state': {
          if (line.state === 'temp_ban') banSeconds = line.expire_s;
          const expire = line.state === 'temp_ban' && line.expire_s ? new Date(Date.now() + line.expire_s * 1000).toISOString() : undefined;
          await writeState(deps.sql, src.id, { state: line.state, ...(line.detail ? { detail: line.detail.slice(0, 200) } : {}),
            ...(expire ? { expire_at: expire } : {}) });
          if (line.state !== 'connecting') deps.log.info('whatsapp state', { source: src.id, state: line.state });
          break;
        }
        case 'me':
          if (line.number !== src.account) {
            mismatch = new AccountMismatch(`source ${src.id}: WhatsApp is linked to another number than the source's account`);
            await writeState(deps.sql, src.id, { state: 'wrong_account' });
            child.kill('SIGTERM');
          }
          break;
        case 'phone':
          await phoneSeen(deps.sql, src.id, line.ts);
          break;
        case 'history':
          deps.log.info('whatsapp history', { source: src.id, type: line.type, chunk: line.chunk, progress: line.progress,
            conversations: line.conversations, messages: line.messages, skipped: line.skipped });
          break;
      }
    }
  } catch (err) {
    // A database error: nothing of the open batch is acknowledged, so WhatsApp delivers it again at the next connection.
    deps.log.warn('whatsapp handoff failed', { source: src.id, error: err instanceof Error ? err.name : 'Error' });
    child.kill('SIGKILL');
  } finally {
    deps.signal.removeEventListener('abort', onAbort);
  }
  const end = await exited;
  errLines.close();
  if (mismatch) throw mismatch;
  return { ...end, ...(banSeconds !== undefined ? { banSeconds } : {}) };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done(): void {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}
