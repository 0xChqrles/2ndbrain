// `sbrain agy login` and `sbrain agy status` (D-354): the gemini-plan lane on this host, the owner's Google AI plan held
// by the official Antigravity CLI in its own home (SBRAIN_AGY_HOME, default <data dir>/agy).
//   login   makes the home (mode 0700, tightened when it exists) and runs the unmodified `agy` in the terminal, with that
//           home and the env every agy child gets (runner/agy.ts agyEnv): agy's own sign-in (over SSH it prints a URL and
//           asks for the code the browser shows). Sign in, then leave agy (/exit). Then `agy usage`. While agy runs,
//           Ctrl-C and a hangup reach it (the terminal's group) and not this process; a SIGTERM is passed on. sbrain never
//           reads what agy stores there. Not in the restic backup (ops/backup.ts DATA_PATHS): sign in again after a
//           restore. A serve started before the home existed sees the lane at its next restart; one that already had it
//           reads the plan again within 5 minutes (llmproxy/agy-poller.ts).
//   status  the binary and its version, the home and its mode, whether agy says it is signed in (`agy usage`), and the
//           lane's last plan_windows rows (the poller's).

import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { agyRuntime } from '../core/lanes.js';
import { readAgyUsage } from '../llmproxy/agy-poller.js';
import { agyEnv } from '../runner/agy.js';

export const AGY_USAGE = `usage: sbrain agy login | status
  login    sign the owner's Google AI plan in on this host: SBRAIN_AGY_HOME (default <data dir>/agy, mode 0700) becomes
           agy's home and the unmodified agy runs there in the terminal (open the URL it prints, paste the code, then
           /exit). Not backed up: after a restore, sign in again
  status   the binary, the home, signed in or not, and the plan's last usage windows`;

export interface AgyWindowRow {
  window_name: string;
  status: string | null;
  utilization: number | null;
  resets_at: Date | null;
  observed_at: Date;
}

export interface AgyCliDeps {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  /** The gemini-plan rows of plan_windows; null when there is no database to read. */
  windows?: () => Promise<readonly AgyWindowRow[] | null>;
  now?: () => Date;
}

interface Io { out: (l: string) => void; err: (l: string) => void }

/** Runs `<bin> <args>` with the lane's home; `inherit`: in the terminal. Resolves with the exit code (127: no binary). */
function runAgyCli(bin: string, home: string, env: NodeJS.ProcessEnv, args: readonly string[], inherit: boolean,
  onChild?: (child: ReturnType<typeof spawn>) => void): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { env: agyEnv(home, env), cwd: home, stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'] });
    onChild?.(child);
    let out = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (c: string) => { out += c; });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (c: string) => { out += c; });
    child.once('error', (e: NodeJS.ErrnoException) => resolve({ code: e.code === 'ENOENT' ? 127 : 1, out: e.message }));
    child.once('close', (code, signal) => resolve({ code: code ?? (signal ? 128 : 1), out }));
  });
}

const pct = (u: number | null): string => (u === null ? '—' : `${Math.round(u * 100)}%`);
const utc = (d: Date): string => `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;

export async function runAgyCommand(argv: readonly string[], deps: AgyCliDeps, io: Io): Promise<number> {
  const env = deps.env ?? process.env;
  const { bin, home } = agyRuntime(deps.dataDir, env);
  const [command, ...rest] = argv;
  const noBinary = `agy not found (${bin}): set SBRAIN_AGY_BIN, or run deploy.sh to install the pinned CLI (deploy/agy)`;
  if (command === 'login' && rest.length === 0) {
    if (!existsSync(bin)) {
      io.err(noBinary);
      return 1;
    }
    mkdirSync(home, { recursive: true, mode: 0o700 });
    chmodSync(home, 0o700);
    io.out(`gemini-plan: agy home ${home} (mode 0700). Sign in to the owner's Google AI plan, then leave agy with /exit.`);
    let child: ReturnType<typeof spawn> | null = null;
    const keep = (): void => undefined;
    const pass = (): void => { child?.kill('SIGTERM'); };
    process.on('SIGINT', keep);
    process.on('SIGHUP', keep);
    process.on('SIGTERM', pass);
    try {
      const r = await runAgyCli(bin, home, env, [], true, (c) => { child = c; });
      if (r.code === 127) {
        io.err(noBinary);
        return 1;
      }
    } finally {
      process.off('SIGINT', keep);
      process.off('SIGHUP', keep);
      process.off('SIGTERM', pass);
    }
    const u = await runAgyCli(bin, home, env, ['usage'], true);
    if (u.code !== 0) {
      io.err('agy is not signed in: run sbrain agy login again');
      return u.code;
    }
    io.out('signed in. Restart serve (sudo systemctl restart sbrain) if it ran before this home existed; otherwise it reads the plan within 5 minutes.');
    return 0;
  }
  if (command === 'status' && rest.length === 0) {
    const version = existsSync(bin) ? (await runAgyCli(bin, existsSync(home) ? home : deps.dataDir, env, ['--version'], false)).out.trim() : null;
    io.out(`agy        ${version === null ? `not installed (${bin})` : `${bin} ${version}`}`);
    if (!existsSync(home)) {
      io.out(`home       ${home} missing: sudo sbrain agy login`);
      return 1;
    }
    const mode = (statSync(home).mode & 0o777).toString(8).padStart(4, '0');
    io.out(`home       ${home} mode ${mode}${mode === '0700' ? '' : ' (expected 0700)'}`);
    let signedIn = false;
    if (version !== null) {
      try {
        const r = await readAgyUsage({ lane: { lane: 'gemini-plan', account: 'default', bin, home }, parentEnv: env });
        signedIn = r.kind === 'windows';
        io.out(`plan       ${signedIn ? 'signed in' : 'not signed in: sudo sbrain agy login'}`);
        if (r.kind === 'windows') {
          for (const w of r.windows) {
            io.out(`  now ${w.window.padEnd(7)} ${pct(w.utilization).padStart(4)} used  ${w.status ?? '—'}${w.resetsAt ? `  resets ${utc(w.resetsAt)}` : ''}`);
          }
        }
      } catch (e) {
        io.out(`plan       unknown (${e instanceof Error ? e.message.slice(0, 200) : 'error'})`);
      }
    }
    let rows: readonly AgyWindowRow[] | null = null;
    try {
      rows = (await deps.windows?.()) ?? null;
    } catch (e) {
      io.err(`plan windows not read: ${e instanceof Error ? e.message.slice(0, 200) : 'error'}`);
    }
    const now = deps.now?.() ?? new Date();
    if (rows === null) io.out('windows    no database');
    else if (rows.length === 0) io.out('windows    none observed yet');
    for (const r of rows ?? []) {
      const reset = r.resets_at === null ? '' : `  resets ${utc(r.resets_at)}`;
      const age = Math.max(0, Math.round((now.getTime() - r.observed_at.getTime()) / 60_000));
      io.out(`  ${r.window_name.padEnd(7)} ${pct(r.utilization).padStart(4)}  ${r.status ?? '—'}${reset}  (observed ${age} min ago)`);
    }
    return signedIn ? 0 : 1;
  }
  if (command === undefined || command === 'help') {
    io.out(AGY_USAGE);
    return command === undefined ? 64 : 0;
  }
  io.err(AGY_USAGE);
  return 64;
}
