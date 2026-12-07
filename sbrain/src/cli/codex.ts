// `sbrain codex login <account>` and `sbrain codex status` (ROADMAP §16 step 4, plan C9; D-303): the codex lane's
// accounts on this host.
//   login   makes <dataDir>/codex/<account> (mode 0700, tightened when it exists: the ChatGPT tokens live there) and runs
//           `codex login --device-auth` with it as CODEX_HOME, in the terminal (a URL and a one-time code to open
//           elsewhere). A login that fails (a code that expired, Ctrl-C, no binary) removes a home this call made, since
//           serve takes every home as a configured account; a re-login's existing home stays. While the login runs,
//           Ctrl-C and a hangup reach codex (the terminal's group) and not this process, and a SIGTERM is passed on to
//           codex, so the cleanup runs after it exits. On the VPS itself: a home copied from another machine shares its
//           refresh token, and the two copies break each other. The home is not in the restic backup (ops/backup.ts DATA_PATHS): after a restore,
//           sign in again. A running serve sees a new account at its next restart (core/lanes.ts reads the homes).
//   status  each account: its home and mode, whether it is signed in (`codex login status`, which only reads the home),
//           and its last plan_windows rows (the poller's, D-303); every codex child gets the parent's env minus vendor credentials (D-243, D-323).

import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { codexAccounts, codexHome, CODEX_ACCOUNT_RE } from '../core/lanes.js';
import { codexHomeEnv } from '../harness/codex/driver.js';

export const CODEX_USAGE = `usage: sbrain codex login <account> | status
  login <account>   sign a codex account in on this host: <data dir>/codex/<account> (mode 0700) becomes its
                    CODEX_HOME and \`codex login --device-auth\` runs there (open the URL it prints, enter the code).
                    The account name is a short label (${CODEX_ACCOUNT_RE.source}), never an email. Restart serve to use it.
                    Not backed up: after a restore, sign in again
  status            each account: home, mode, signed in or not, and its last rate-limit windows`;

export interface CodexWindowRow {
  account: string;
  window_name: string;
  status: string | null;
  utilization: number | null;
  resets_at: Date | null;
  observed_at: Date;
}

export interface CodexCliDeps {
  dataDir: string;
  codexBin: string;
  /** The env the child inherits (minus vendor credentials); default process.env. */
  parentEnv?: NodeJS.ProcessEnv;
  /** The codex rows of plan_windows; null when there is no database to read. */
  windows?: () => Promise<readonly CodexWindowRow[] | null>;
  now?: () => Date;
}

interface Io { out: (l: string) => void; err: (l: string) => void }

/** Runs `<bin> <args>` with CODEX_HOME = home; `inherit`: in the terminal. Resolves with the exit code (127: no binary). */
function runCodex(deps: CodexCliDeps, home: string, args: readonly string[], inherit: boolean,
  onChild?: (child: ReturnType<typeof spawn>) => void): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(deps.codexBin, args, { env: codexHomeEnv({ parentEnv: deps.parentEnv ?? process.env, home }), cwd: home,
      stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'] });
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

export async function runCodexCli(argv: readonly string[], deps: CodexCliDeps, io: Io): Promise<number> {
  const [command, ...rest] = argv;
  if (command === 'login') {
    const account = rest[0];
    if (account === undefined || rest.length !== 1) {
      io.err(CODEX_USAGE);
      return 64;
    }
    let home: string;
    try {
      home = codexHome(deps.dataDir, account);
    } catch (e) {
      io.err(e instanceof Error ? e.message : String(e));
      return 64;
    }
    const made = !existsSync(home);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    chmodSync(home, 0o700);
    io.out(`codex account ${account}: CODEX_HOME=${home} (mode 0700). Signing in with a device code…`);
    // Ctrl-C and a hangup go to the terminal's whole group, codex included: this process outlives them to clean up.
    let child: ReturnType<typeof spawn> | null = null;
    const keep = (): void => undefined;
    const pass = (): void => { child?.kill('SIGTERM'); };
    process.on('SIGINT', keep);
    process.on('SIGHUP', keep);
    process.on('SIGTERM', pass);
    let r: { code: number; out: string };
    try {
      r = await runCodex(deps, home, ['login', '--device-auth'], true, (c) => { child = c; });
    } finally {
      process.off('SIGINT', keep);
      process.off('SIGHUP', keep);
      process.off('SIGTERM', pass);
    }
    // A home made for a login that failed is no account: serve would poll it and the pool would list it (core/lanes.ts).
    if (r.code !== 0 && made) rmSync(home, { recursive: true, force: true });
    if (r.code === 127) {
      io.err(`codex not found (${deps.codexBin}): set SBRAIN_CODEX_BIN, or run deploy.sh to install the pinned CLI (deploy/codex)`);
      return 1;
    }
    if (r.code !== 0) {
      io.err(`codex login exited ${r.code}: the account is not signed in${made ? ` (${home} removed)` : ''}`);
      return r.code;
    }
    io.out(`signed in. Restart serve (sudo systemctl restart sbrain) so it polls and uses codex account ${account}.`);
    return 0;
  }
  if (command === 'status' && rest.length === 0) {
    const accounts = codexAccounts(deps.dataDir);
    if (accounts.length === 0) {
      io.out(`no codex account (none under ${deps.dataDir}/codex); add one with: sbrain codex login <account>`);
      return 0;
    }
    let rows: readonly CodexWindowRow[] | null = null;
    try {
      rows = (await deps.windows?.()) ?? null;
    } catch (e) {
      io.err(`plan windows not read: ${e instanceof Error ? e.message.slice(0, 200) : 'error'}`);
    }
    const now = deps.now?.() ?? new Date();
    let signedOut = 0;
    for (const a of accounts) {
      const mode = (statSync(a.home).mode & 0o777).toString(8).padStart(4, '0');
      const s = await runCodex(deps, a.home, ['login', 'status'], false);
      const state = s.code === 0 ? 'signed in' : s.code === 127 ? `codex not found (${deps.codexBin})` : 'not signed in';
      if (s.code !== 0) signedOut++;
      io.out(`codex/${a.account}  ${state}  ${a.home}  mode ${mode}${mode === '0700' ? '' : ' (expected 0700)'}`);
      const mine = (rows ?? []).filter((r) => r.account === a.account);
      if (rows === null) io.out('  windows: no database');
      else if (mine.length === 0) io.out('  windows: none observed yet');
      for (const r of mine) {
        const reset = r.resets_at === null ? '' : `  resets ${utc(r.resets_at)}`;
        const age = Math.max(0, Math.round((now.getTime() - r.observed_at.getTime()) / 60_000));
        io.out(`  ${r.window_name.padEnd(7)} ${pct(r.utilization).padStart(4)}  ${r.status ?? '—'}${reset}  (observed ${age} min ago)`);
      }
    }
    return signedOut === 0 ? 0 : 1;
  }
  if (command === undefined || command === 'help') {
    io.out(CODEX_USAGE);
    return command === undefined ? 64 : 0;
  }
  io.err(CODEX_USAGE);
  return 64;
}
