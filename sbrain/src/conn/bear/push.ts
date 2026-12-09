// The Bear pusher (D-360): runs on the owner's Mac, every minute under launchd (deploy/mac/), and ships the notes that
// changed since its last successful push to the VPS over ssh, into `sbrain bear ingest <source>` (conn/bear/ingest.ts).
//
// Self-contained on purpose: node: built-ins only, erasable TypeScript, so the Mac runs it as is (`node
// bear-push.mts`, Node ≥ 23.6 strips the types) without the rest of sbrain or a build. The wire format is
// conn/bear/raw.ts's BearLine; test/bear.test.ts checks the two agree.
//
// Reading Bear: only through Bear's own CLI, `bearcli` (bundled with Bear since 2.8, inside Bear.app), read commands
// only: `list` (every note's metadata, trash and archive included), `show` (one note with its markdown), `attachments
// list|save`. bearcli is Bear's supported interface and has Bear's own access to its data, so this process never opens
// Bear's database (a private Core Data schema in another app's container) and never writes anything to Bear.
//
// One run:
//   1. `bearcli list --location all`: the metadata of every note (no text; under a second for a few hundred notes).
//   2. A note changed when its stamp (modification date, Bear's hash, length, place, lock, tags, pins, title, files)
//      differs from the one in the state file; a note in the state file and not in the list was deleted.
//   3. Nothing changed and the last push is recent (--heartbeat-min, default 10): exit. Otherwise one ssh connection,
//      stdin: a `batch` line, a `note` line per changed note (its markdown whole, the bytes of files not shipped
//      before, base64), and the `live` line with every note id.
//   4. ssh exits 0 with the ingest's JSON summary as its last line: the state file is replaced (write and rename).
//      Any failure leaves it as it was, so the next run sends the same notes again; the ingest stores nothing twice.
// No state file (the first run, or after deleting it): every note is sent, the whole history.
//
// Logs (stderr, launchd's log file): counts only, never a title or a line of a note.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const DEFAULT_BEARCLI = '/Applications/Bear.app/Contents/MacOS/bearcli';
export const DEFAULT_STATE = join(homedir(), 'Library', 'Application Support', 'sbrain-bear', 'state.json');
const META_FIELDS = 'id,title,locked,tags,hash,length,created,modified,pins,location,todos,done,attachments';

/** What `bearcli list|show --format json` prints for a note (the fields this file reads). */
export interface BearCliNote {
  id: string;
  title?: string | null;
  locked?: string | boolean | null;
  tags?: string[] | null;
  hash?: string | null;
  length?: number | null;
  created?: string | null;
  modified?: string | null;
  pins?: string[] | null;
  location?: string | null;
  todos?: number | null;
  done?: number | null;
  attachments?: string[] | null;
  content?: string | null;
}

/** The note on the wire (conn/bear/raw.ts BearNote). */
export interface WireNote {
  id: string;
  title: string;
  content: string | null;
  tags: string[];
  created: string;
  modified: string;
  location: 'notes' | 'archive' | 'trash';
  locked: boolean;
  pinned: boolean;
  todos: number;
  done: number;
  attachments: string[];
}

export interface WireFile {
  filename: string;
  size: number;
  base64: string | null;
}

export interface PushState {
  v: 1;
  /** note id → the stamp last shipped. */
  notes: Record<string, string>;
  /** `<note id>/<file name>#<size>` → shipped. */
  files: Record<string, true>;
  /** ISO time of the last successful push. */
  last_push: string | null;
}

/** Runs bearcli with these arguments and resolves to its stdout; rejects on a non-zero exit. */
export type BearCli = (args: readonly string[]) => Promise<string>;

/** Sends the lines `produce` writes to the server; resolves to the exit code and what the server printed. */
export type Ship = (produce: (write: (line: string) => Promise<void>) => Promise<void>) => Promise<{ code: number; out: string }>;

export function emptyState(): PushState {
  return { v: 1, notes: {}, files: {}, last_push: null };
}

const isLocked = (n: BearCliNote): boolean => n.locked === true || n.locked === 'yes';

/** The metadata stamp of a note: what step 2 compares. */
export function metaStamp(n: BearCliNote): string {
  const parts = [n.modified ?? null, n.hash ?? null, n.length ?? null, n.location ?? null, isLocked(n), n.tags ?? [], n.pins ?? [],
    n.title ?? null, n.todos ?? 0, n.done ?? 0, n.attachments ?? []];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}

const iso = (s: string | null | undefined, fallback: string): string => {
  const t = s ? new Date(s) : null;
  return t && Number.isFinite(t.getTime()) ? t.toISOString() : fallback;
};

/** bearcli's row → the wire note. A locked note carries no content. */
export function wireNote(n: BearCliNote, now: Date): WireNote {
  const location = n.location === 'archive' || n.location === 'trash' ? n.location : 'notes';
  const modified = iso(n.modified, now.toISOString());
  return {
    id: n.id, title: n.title ?? '', content: isLocked(n) ? null : n.content ?? '', tags: [...(n.tags ?? [])],
    created: iso(n.created, modified), modified, location, locked: isLocked(n), pinned: (n.pins ?? []).length > 0,
    todos: Math.max(0, Math.floor(n.todos ?? 0)), done: Math.max(0, Math.floor(n.done ?? 0)), attachments: [...(n.attachments ?? [])],
  };
}

export interface Plan {
  meta: BearCliNote[];
  changed: BearCliNote[];
  deleted: string[];
  stamps: Record<string, string>;
}

/** Step 2 (pure). */
export function plan(meta: readonly BearCliNote[], state: PushState): Plan {
  const stamps: Record<string, string> = {};
  const changed: BearCliNote[] = [];
  for (const n of meta) {
    const s = metaStamp(n);
    stamps[n.id] = s;
    if (state.notes[n.id] !== s) changed.push(n);
  }
  const deleted = Object.keys(state.notes).filter((id) => !(id in stamps)).sort();
  return { meta: [...meta], changed, deleted, stamps };
}

/** One wire line: JSON with U+2028 and U+2029 escaped too (the same value; some line readers split on them). */
export function jsonLine(value: unknown): string {
  return JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function parseJson<T>(text: string, what: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`bearcli ${what}: not JSON`);
  }
}

export interface RunResult {
  outcome: 'pushed' | 'unchanged' | 'failed';
  notes: number;
  changed: number;
  deleted: number;
  files: number;
  /** Notes bearcli could not show (deleted meanwhile): sent again next run. */
  skipped: number;
  server: string | null;
}

/**
 * One run (see the header). `ship` null: print the batch to `print` and keep the state (a dry run).
 * Never throws for one note; throws when bearcli cannot list the notes at all.
 */
export async function runOnce(deps: { cli: BearCli; ship: Ship | null; state: PushState; now: Date; heartbeatMs: number;
  saveState: (s: PushState) => void; log: (line: string) => void; print?: (line: string) => void }): Promise<RunResult> {
  const { cli, state, now } = deps;
  const meta = parseJson<BearCliNote[]>(await cli(['list', '--location', 'all', '--format', 'json', '--fields', META_FIELDS]), 'list');
  if (!Array.isArray(meta)) throw new Error('bearcli list: not a list');
  const p = plan(meta, state);
  const result: RunResult = { outcome: 'unchanged', notes: meta.length, changed: p.changed.length, deleted: p.deleted.length, files: 0,
    skipped: 0, server: null };
  // An empty list while notes were shipped before is a Bear that could not be read, not a library emptied in a minute:
  // nothing is sent, so nothing is marked deleted.
  if (meta.length === 0 && Object.keys(state.notes).length > 0) {
    deps.log('bearcli listed no notes while the state has some: nothing sent');
    return { ...result, outcome: 'failed' };
  }
  const lastPush = state.last_push === null ? 0 : new Date(state.last_push).getTime();
  if (deps.ship !== null && p.changed.length === 0 && p.deleted.length === 0 && now.getTime() - lastPush < deps.heartbeatMs) return result;

  const shippedFiles: string[] = [];
  const stamps = { ...p.stamps };
  const produce = async (write: (line: string) => Promise<void>): Promise<void> => {
    await write(jsonLine({ type: 'batch', v: 1, sent_at: now.toISOString(), agent: 'bear-push/1' }));
    for (const m of p.changed) {
      let full: BearCliNote = m;
      const files: WireFile[] = [];
      try {
        if (!isLocked(m)) full = { ...m, ...parseJson<BearCliNote>(await cli(['show', m.id, '--format', 'json', '--fields', 'all,content']), 'show') };
        if ((full.attachments ?? []).length > 0 && !isLocked(m)) {
          const listed = parseJson<{ filename: string; size: number }[]>(await cli(['attachments', 'list', m.id, '--format', 'json',
            '--fields', 'all']), 'attachments list');
          for (const f of listed) {
            const key = `${m.id}/${f.filename}#${f.size}`;
            let base64: string | null = null;
            if (state.files[key] !== true) {
              try {
                base64 = parseJson<{ base64: string }>(await cli(['attachments', 'save', m.id, '--filename', f.filename, '--format', 'json']),
                  'attachments save').base64;
                shippedFiles.push(key);
              } catch {
                base64 = null; // the note goes without this file's bytes; its key stays unshipped, so it is tried again
              }
            }
            files.push({ filename: f.filename, size: f.size, base64 });
          }
        }
      } catch {
        // Gone between the list and the show (deleted, or Bear busy): not sent; its old stamp stays, so it is tried again.
        result.skipped += 1;
        if (state.notes[m.id] === undefined) delete stamps[m.id];
        else stamps[m.id] = state.notes[m.id] as string;
        continue;
      }
      await write(jsonLine({ type: 'note', note: wireNote(full, now), files }));
    }
    await write(jsonLine({ type: 'live', ids: meta.map((m) => m.id) }));
  };

  if (deps.ship === null) {
    const print = deps.print ?? ((l: string) => process.stdout.write(`${l}\n`));
    await produce(async (l) => print(l));
    return { ...result, outcome: 'pushed', files: shippedFiles.length };
  }
  const shipped = await deps.ship(produce);
  const last = shipped.out.trim().split('\n').pop() ?? '';
  let ok = false;
  try {
    ok = shipped.code === 0 && (JSON.parse(last) as { ok?: unknown }).ok === true;
  } catch {
    ok = false;
  }
  if (!ok) {
    deps.log(`push failed: ssh exit ${shipped.code}`);
    return { ...result, outcome: 'failed', server: last.slice(0, 300) || null };
  }
  const files = { ...state.files };
  for (const k of shippedFiles) files[k] = true;
  deps.saveState({ v: 1, notes: stamps, files, last_push: now.toISOString() });
  return { ...result, outcome: 'pushed', files: shippedFiles.length, server: last.slice(0, 300) };
}

// ─────────────────────────────── the process ───────────────────────────────

export function spawnBearCli(path: string): BearCli {
  return (args) => new Promise((resolveRun, reject) => {
    const child = spawn(path, [...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    child.stdout.on('data', (b: Buffer) => out.push(b));
    child.stderr.resume();
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolveRun(Buffer.concat(out).toString('utf8'));
      else reject(new Error(`bearcli ${args[0] ?? ''} exited ${code ?? 'on a signal'}`));
    });
  });
}

/** ssh to `target` running `remote`, stdin the batch (with backpressure), stdout collected. */
export function sshShip(target: string, remote: string, sshOptions: readonly string[] = []): Ship {
  return (produce) => new Promise((resolveShip, reject) => {
    const child = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=15', ...sshOptions, target, remote],
      { stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (b: Buffer) => out.push(b));
    child.stderr.on('data', (b: Buffer) => err.push(b));
    let broken = false;
    child.stdin.on('error', () => { broken = true; });
    child.on('error', reject);
    const done = new Promise<number>((r) => child.on('close', (code) => r(code ?? 255)));
    const write = (line: string): Promise<void> => new Promise((r) => {
      if (broken || !child.stdin.writable) return r();
      if (child.stdin.write(`${line}\n`)) r();
      else child.stdin.once('drain', () => r());
    });
    produce(write).then(() => child.stdin.end(), () => child.stdin.destroy()).finally(async () => {
      const code = await done;
      const tail = Buffer.concat(err).toString('utf8').trim().split('\n').pop() ?? '';
      resolveShip({ code, out: Buffer.concat(out).toString('utf8') + (code === 0 || tail === '' ? '' : `\n${tail}`) });
    });
  });
}

function loadState(path: string): PushState {
  try {
    const s = JSON.parse(readFileSync(path, 'utf8')) as Partial<PushState>;
    if (s.v !== 1 || typeof s.notes !== 'object' || s.notes === null) return emptyState();
    return { v: 1, notes: s.notes, files: s.files ?? {}, last_push: s.last_push ?? null };
  } catch {
    return emptyState();
  }
}

function saveStateFile(path: string, s: PushState): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
  renameSync(tmp, path);
}

export const USAGE = `usage: node bear-push.mts --ssh <host> [--source bear] [--remote <command>] [--state <file>]
                         [--bearcli <path>] [--heartbeat-min 10] [--ssh-option <opt>]…
       node bear-push.mts --stdout [--state <file>]     print the batch it would send; the state is not changed
  --ssh: the VPS as ssh knows it (a Host of ~/.ssh/config, e.g. over Tailscale); --remote defaults to
  "sbrain bear ingest <source>". Exit 0 when the push went through or nothing changed, 1 when it failed (launchd runs
  it again in a minute; nothing is lost), 64 on a usage error.`;

export async function main(argv: readonly string[]): Promise<number> {
  let v;
  try {
    v = parseArgs({ args: [...argv], strict: true, options: {
      ssh: { type: 'string' }, source: { type: 'string', default: 'bear' }, remote: { type: 'string' },
      state: { type: 'string', default: DEFAULT_STATE }, bearcli: { type: 'string', default: DEFAULT_BEARCLI },
      'heartbeat-min': { type: 'string', default: '10' }, 'ssh-option': { type: 'string', multiple: true, default: [] },
      stdout: { type: 'boolean', default: false }, help: { type: 'boolean', default: false } } }).values;
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n${USAGE}\n`);
    return 64;
  }
  const heartbeat = Number(v['heartbeat-min']);
  if (v.help || (!v.stdout && !v.ssh) || !/^[a-z][a-z0-9-]{0,63}$/.test(v.source) || !Number.isFinite(heartbeat) || heartbeat < 0) {
    process.stderr.write(`${USAGE}\n`);
    return v.help ? 0 : 64;
  }
  const statePath = resolve(v.state);
  const log = (line: string): void => { process.stderr.write(`${new Date().toISOString()} bear-push: ${line}\n`); };
  const sshOptions = v['ssh-option'].flatMap((o) => ['-o', o]);
  try {
    const r = await runOnce({ cli: spawnBearCli(v.bearcli),
      ship: v.stdout ? null : sshShip(v.ssh ?? '', v.remote ?? `sbrain bear ingest ${v.source}`, sshOptions),
      state: loadState(statePath), now: new Date(), heartbeatMs: heartbeat * 60_000,
      saveState: (s) => saveStateFile(statePath, s), log });
    if (r.outcome !== 'unchanged' || r.skipped > 0) {
      log(`${r.outcome}: ${r.notes} notes, ${r.changed} changed, ${r.deleted} deleted, ${r.files} files, ${r.skipped} skipped`
        + (r.server === null ? '' : `; server: ${r.server}`));
    }
    return r.outcome === 'failed' ? 1 : 0;
  } catch (e) {
    log(`failed: ${e instanceof Error ? e.message.slice(0, 200) : 'error'}`);
    return 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, () => { process.exitCode = 1; });
}
