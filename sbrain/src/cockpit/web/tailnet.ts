// `sbrain cockpit expose [--off | --check]` (D-413): publishes the web cockpit on the owner's tailnet with
// `tailscale serve` and records the URL as SBRAIN_COCKPIT_URL in the service's environment file, so a VPS install
// reaches pairing and every page from a phone or laptop signed in to the same tailnet, with one command.
//
//   expose          https://<node>.<tailnet>.ts.net (443) → http://127.0.0.1:<SBRAIN_WEB_PORT>, in the background (the
//                   mapping is kept across reboots by tailscaled), then SBRAIN_COCKPIT_URL=<url> in /etc/sbrain/sbrain.env
//                   (the line replaced in place, every other line, the owner and the mode kept). Idempotent: an
//                   existing mapping and an equal line change nothing.
//   expose --check  the state (Tailscale running, the mapping, the env URL, whether they agree); changes nothing; exit 0
//                   only when all agree.
//   expose --off    removes exactly that mapping (`/` on 443 for this node); the env line stays.
//
// Reads (`tailscale status --json`, `tailscale serve status --json`) need no privilege (tailscaled's socket is 0666);
// changes need root or the operator, so they go through sudo unless this process is root (the `sbrain` user has
// passwordless sudo, deploy/provision.sh). From the tailscale v1.106.4 CLI source (D-413): `serve` keeps the browser's
// Host; `serve` without HTTPS on the tailnet can exit 0 having served nothing, so the HTTPS capability is checked first
// and the mapping is read back after; `serve --https=443 off` without --set-path drops every handler on the port.

import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, writeFileSync } from 'node:fs';

export const DEFAULT_ENV_FILE = '/etc/sbrain/sbrain.env';
const KEY = 'SBRAIN_COCKPIT_URL';

export interface RunResult {
  /** Exit code; null when the program could not be started. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** The program does not exist (ENOENT). */
  missing: boolean;
}

export type Runner = (cmd: string, args: readonly string[], input?: string) => RunResult;

export interface TailnetDeps {
  /** The tailscale CLI (SBRAIN_TAILSCALE_BIN, default `tailscale` on PATH). */
  tailscale: string;
  /** The sudo used for changes; null runs them directly (root, or tests). */
  sudo: string | null;
  /** The environment file serve reads (SBRAIN_ENV_FILE, default /etc/sbrain/sbrain.env). */
  envFile: string;
  /** The web cockpit's local listener. */
  host: string;
  port: number;
  run: Runner;
  out(line: string): void;
  err(line: string): void;
}

export const spawnRunner: Runner = (cmd, args, input) => {
  const r = spawnSync(cmd, [...args], { encoding: 'utf8', input: input ?? '',
    stdio: ['pipe', 'pipe', 'pipe'] });
  const missing = (r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
  return { code: r.error ? null : r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? (r.error?.message ?? ''), missing };
};

export function tailnetDepsFromEnv(env: NodeJS.ProcessEnv, io: { out(l: string): void; err(l: string): void }): TailnetDeps {
  const port = Number(env['SBRAIN_WEB_PORT'] ?? 8792);
  const root = typeof process.getuid === 'function' && process.getuid() === 0;
  return { tailscale: env['SBRAIN_TAILSCALE_BIN'] ?? 'tailscale', sudo: root ? null : 'sudo',
    envFile: env['SBRAIN_ENV_FILE'] ?? DEFAULT_ENV_FILE, host: env['SBRAIN_WEB_HOST'] ?? '127.0.0.1',
    port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : 8792, run: spawnRunner, out: io.out, err: io.err };
}

export const EXPOSE_USAGE = 'usage: sbrain cockpit expose [--off | --check]';

/** The local target tailscale serve proxies to. A wildcard listener is reached on loopback. */
export function localTarget(host: string, port: number): string {
  const h = host === '' || host === '0.0.0.0' || host === '::' || host === 'localhost' ? '127.0.0.1' : host;
  return `http://${h.includes(':') && !h.startsWith('[') ? `[${h}]` : h}:${port}`;
}

/** A serve Proxy value as an origin (`8792`, `127.0.0.1:8792`, `http://localhost:8792/` → `http://127.0.0.1:8792`). */
function proxyOrigin(p: string): string | null {
  const s = /^\d+$/.test(p) ? `http://127.0.0.1:${p}` : /^[a-z+]+:\/\//i.test(p) ? p : `http://${p}`;
  try {
    const u = new URL(s);
    if (u.hostname === 'localhost') u.hostname = '127.0.0.1';
    return u.origin;
  } catch {
    return null;
  }
}

interface NodeState {
  state: string;
  authUrl: string;
  /** The node's MagicDNS name, without the trailing dot, lowercased ('' when logged out). */
  name: string;
  https: boolean;
  magicDns: boolean;
}

type Probe = { ok: true; node: NodeState } | { ok: false; lines: string[] };

function probe(d: TailnetDeps): Probe {
  const r = d.run(d.tailscale, ['status', '--json']);
  if (r.missing) {
    return { ok: false, lines: ['Tailscale is not installed on this server (no `' + d.tailscale + '` command).',
      'Install it (deploy/provision.sh --tailscale, or deploy/README.md, "Reach the cockpit over Tailscale"), run `sudo tailscale up`, then run this again.'] };
  }
  let j: { BackendState?: string; AuthURL?: string; Self?: { DNSName?: string; CapMap?: Record<string, unknown> | null } | null;
    CertDomains?: string[] | null; CurrentTailnet?: { MagicDNSEnabled?: boolean } | null };
  try {
    j = JSON.parse(r.stdout) as typeof j;
  } catch {
    const why = (r.stderr.trim().split('\n')[0] ?? '').slice(0, 200) || `exit ${r.code}`;
    return { ok: false, lines: [`tailscale does not answer (${why}).`,
      'Start its daemon with `sudo systemctl enable --now tailscaled`, run `sudo tailscale up`, then run this again.'] };
  }
  const node: NodeState = { state: j.BackendState ?? 'NoState', authUrl: j.AuthURL ?? '',
    name: (j.Self?.DNSName ?? '').replace(/\.$/, '').toLowerCase(),
    https: Object.prototype.hasOwnProperty.call(j.Self?.CapMap ?? {}, 'https') || (j.CertDomains?.length ?? 0) > 0,
    magicDns: j.CurrentTailnet?.MagicDNSEnabled === true };
  if (node.state !== 'Running') {
    return { ok: false, lines: [`Tailscale is not connected on this server (state ${node.state}).`,
      node.authUrl ? `A sign-in is pending: open ${node.authUrl}, then run this again.`
        : 'Run `sudo tailscale up` and open the link it prints to add this server to your tailnet, then run this again.'] };
  }
  if (node.name === '') return { ok: false, lines: ['Tailscale is running but this node has no MagicDNS name yet; run this again in a moment.'] };
  return { ok: true, node };
}

const HTTPS_OFF = (n: NodeState): string[] => [
  `HTTPS certificates are not enabled on this tailnet, so tailscale serve cannot publish https://${n.name}.`,
  `In the Tailscale admin console, DNS page (https://login.tailscale.com/admin/dns): ${n.magicDns ? '' : 'turn on MagicDNS, then '}`
    + 'under HTTPS Certificates, Enable HTTPS (machine names then appear in public Certificate Transparency logs).',
  'Then run this again. Nothing was changed.',
];

interface ServeState {
  /** The Proxy of the `/` handler on <name>:443, if any. */
  proxy: string | null;
  /** That handler proxies to the cockpit's listener. */
  ours: boolean;
}

function serveState(d: TailnetDeps, name: string): ServeState | { error: string } {
  const r = d.run(d.tailscale, ['serve', 'status', '--json']);
  let j: { Web?: Record<string, { Handlers?: Record<string, { Proxy?: string; Path?: string; Text?: string }> }> | null };
  const why = (): string => (r.stderr.trim().split('\n')[0] ?? '').slice(0, 200) || `exit ${r.code}`;
  if (r.code !== 0) return { error: why() };
  try {
    j = (JSON.parse(r.stdout) as typeof j | null) ?? {};
  } catch {
    return { error: why() };
  }
  const h = j.Web?.[`${name}:443`]?.Handlers?.['/'];
  if (!h) return { proxy: null, ours: false };
  const proxy = h.Proxy ?? (h.Path ? `path ${h.Path}` : 'text');
  return { proxy, ours: h.Proxy !== undefined && proxyOrigin(h.Proxy) === proxyOrigin(localTarget(d.host, d.port)) };
}

/** Runs a change, through sudo unless root. */
function change(d: TailnetDeps, args: readonly string[]): RunResult {
  return d.sudo === null ? d.run(d.tailscale, args) : d.run(d.sudo, [d.tailscale, ...args]);
}

const firstLines = (r: RunResult): string => `${r.stderr}\n${r.stdout}`.trim().split('\n').slice(0, 4).join(' / ').slice(0, 400);

// ─────────────────────────────── the environment file ───────────────────────────────

const ACTIVE = new RegExp(`^\\s*(?:export\\s+)?${KEY}=(.*)$`);
const COMMENTED = new RegExp(`^\\s*#\\s*(?:export\\s+)?${KEY}=`);

const unquote = (v: string): string => {
  const t = v.trim();
  return /^(['"]).*\1$/.test(t) ? t.slice(1, -1) : t.replace(/\s+#.*$/, '');
};

/** SBRAIN_COCKPIT_URL in an env file's text (the last active line, as `sh` would see it); null when unset. */
export function envUrl(text: string): string | null {
  let v: string | null = null;
  for (const l of text.split('\n')) {
    const m = ACTIVE.exec(l);
    if (m) v = unquote(m[1] ?? '');
  }
  return v === '' ? null : v;
}

/**
 * The env file's text with SBRAIN_COCKPIT_URL=<url>: every active line of the key is replaced by it (the first in
 * place, later duplicates dropped); else the first commented one; else it is appended. Every other line is kept.
 */
export function withEnvUrl(text: string, url: string): string {
  const line = `${KEY}=${url}`;
  const lines = text.split('\n');
  if (lines.some((l) => ACTIVE.test(l))) {
    let done = false;
    const outLines: string[] = [];
    for (const l of lines) {
      if (!ACTIVE.test(l)) outLines.push(l);
      else if (!done) {
        outLines.push(line);
        done = true;
      }
    }
    return outLines.join('\n');
  }
  const c = lines.findIndex((l) => COMMENTED.test(l));
  if (c >= 0) {
    lines[c] = line;
    return lines.join('\n');
  }
  const body = text === '' || text.endsWith('\n') ? text : `${text}\n`;
  return `${body}${line}\n`;
}

/** Writes the env file in place (same inode: owner and mode kept); through `sudo tee` when this user cannot. */
function writeEnvFile(d: TailnetDeps, text: string): string | null {
  let writable = true;
  try {
    accessSync(d.envFile, constants.W_OK);
  } catch {
    writable = false;
  }
  if (writable || d.sudo === null) {
    try {
      writeFileSync(d.envFile, text);
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }
  const r = d.run(d.sudo, ['tee', d.envFile], text);
  return r.code === 0 ? null : firstLines(r) || `sudo tee exit ${r.code}`;
}

// ─────────────────────────────── the command ───────────────────────────────

export function runExpose(argv: readonly string[], d: TailnetDeps): number {
  const flag = argv[0];
  if (argv.length > 1 || (flag !== undefined && flag !== '--off' && flag !== '--check')) {
    d.err(EXPOSE_USAGE);
    return 64;
  }
  if (flag === '--check') return check(d);
  const p = probe(d);
  if (!p.ok) {
    for (const l of p.lines) d.err(l);
    return 1;
  }
  const n = p.node;
  const url = `https://${n.name}`;
  const target = localTarget(d.host, d.port);
  const s = serveState(d, n.name);
  if ('error' in s) {
    d.err(`tailscale serve status failed (${s.error}). Nothing was changed.`);
    return 1;
  }
  if (flag === '--off') {
    if (!s.ours) {
      d.out(s.proxy === null ? `${url} is not published: nothing to remove.`
        : `${url}/ serves ${s.proxy}, not the web cockpit (${target}): left as it is.`);
      return 0;
    }
    const r = change(d, ['serve', '--https=443', '--set-path=/', 'off']);
    if (r.code !== 0) {
      d.err(`tailscale serve --https=443 --set-path=/ off failed: ${firstLines(r)}`);
      return 1;
    }
    d.out(`removed: ${url} no longer reaches the web cockpit (${target}). Other tailscale serve mappings are untouched.`);
    d.out(`${KEY} stays in ${d.envFile}; \`sudo sbrain cockpit expose\` publishes it again.`);
    return 0;
  }

  if (!n.https) {
    for (const l of HTTPS_OFF(n)) d.err(l);
    return 1;
  }
  if (s.proxy !== null && !s.ours) {
    d.err(`${url}/ already serves ${s.proxy} (another tailscale serve mapping). sbrain does not replace it.`);
    d.err('Remove it with `sudo tailscale serve --https=443 --set-path=/ off` if the cockpit should take its place, then run this again.');
    return 1;
  }
  if (s.ours) {
    d.out(`already published: ${url} -> ${target} (tailscale serve)`);
  } else {
    const r = change(d, ['serve', '--bg', '--https=443', target]);
    const after = serveState(d, n.name);
    if (r.code !== 0 || 'error' in after || !after.ours) {
      d.err(`tailscale serve did not publish ${url} -> ${target}${r.code !== 0 ? ` (exit ${r.code})` : ''}: ${firstLines(r) || 'no output'}`);
      d.err(`Nothing was written to ${d.envFile}.`);
      return 1;
    }
    d.out(`published: ${url} -> ${target} (tailscale serve, in the background; kept across reboots)`);
  }

  let envChanged = false;
  if (!existsSync(d.envFile)) {
    d.err(`${d.envFile} does not exist: set ${KEY}=${url} where sbrain serve reads its environment.`);
    return 1;
  }
  let text: string;
  try {
    text = readFileSync(d.envFile, 'utf8');
  } catch (e) {
    d.err(`cannot read ${d.envFile} (${e instanceof Error ? e.message : String(e)}): set ${KEY}=${url} there yourself.`);
    return 1;
  }
  if (envUrl(text)?.replace(/\/+$/, '').toLowerCase() === url) {
    d.out(`${KEY}=${url} already in ${d.envFile}`);
  } else {
    const failed = writeEnvFile(d, withEnvUrl(text, url));
    if (failed !== null) {
      d.err(`could not write ${d.envFile} (${failed}): set ${KEY}=${url} there yourself.`);
      return 1;
    }
    envChanged = true;
    d.out(`${KEY}=${url} written to ${d.envFile}`);
  }
  d.out('next:');
  if (envChanged) d.out('  sudo systemctl restart sbrain   sbrain serve reads the URL when it starts');
  d.out('  sudo sbrain cockpit pair        then open the link it prints on a phone or laptop signed in to the same tailnet');
  return 0;
}

function check(d: TailnetDeps): number {
  const p = probe(d);
  let ok = true;
  let url: string | null = null;
  const target = localTarget(d.host, d.port);
  if (!p.ok) {
    d.out(`tailscale  NOT READY: ${p.lines.join(' ')}`);
    ok = false;
  } else {
    url = `https://${p.node.name}`;
    d.out(`tailscale  running as ${p.node.name}; HTTPS certificates ${p.node.https ? 'on' : 'OFF'}`);
    if (!p.node.https) ok = false;
    const s = serveState(d, p.node.name);
    if ('error' in s) {
      d.out(`serve      UNKNOWN: tailscale serve status failed (${s.error})`);
      ok = false;
    } else if (s.ours) {
      d.out(`serve      ${url} -> ${target}`);
    } else {
      d.out(s.proxy === null ? `serve      NOT PUBLISHED (${url} has no mapping)` : `serve      ${url}/ serves ${s.proxy}, NOT the web cockpit (${target})`);
      ok = false;
    }
  }
  let fromFile: string | null = null;
  let source = d.envFile;
  try {
    fromFile = envUrl(readFileSync(d.envFile, 'utf8'));
  } catch {
    source = `${d.envFile} (unreadable or missing)`;
  }
  const envValue = fromFile?.replace(/\/+$/, '') ?? null;
  if (envValue === null) {
    d.out(`env        ${KEY} not set in ${source}`);
    ok = false;
  } else if (url !== null && envValue.toLowerCase() !== url) {
    d.out(`env        ${KEY}=${envValue} in ${source}, but this node is ${url}`);
    ok = false;
  } else {
    d.out(`env        ${KEY}=${envValue} in ${source}`);
  }
  d.out(ok ? `ok: the web cockpit is published at ${url}` : 'not ready: `sudo sbrain cockpit expose` sets it up (and says what is missing)');
  return ok ? 0 : 1;
}
