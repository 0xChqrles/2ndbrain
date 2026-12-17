// `sbrain cockpit expose [--off | --check]` (D-413) against a fake `tailscale` (and a fake `sudo`) that keep their
// state in a scratch directory: the serve mapping, the env line, idempotence, the HTTPS-off path that changes nothing,
// the not-installed / not-running messages, --check's exit code and --off removing exactly the cockpit's mapping.

import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { envUrl, localTarget, runExpose, spawnRunner, tailnetDepsFromEnv, withEnvUrl, type TailnetDeps }
  from '../src/cockpit/web/tailnet.js';
import { webStatusText } from '../src/ops/status.js';

const scratch = mkdtempSync(join(tmpdir(), 'sbrain-tailnet-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const NAME = 'box.tail1234.ts.net';
const URL_ = `https://${NAME}`;
const TARGET = 'http://127.0.0.1:8792';

/** A stand-in `tailscale`: `status --json` and `serve status --json` print <dir>/status.json and <dir>/serve.json;
 * `serve --bg --https=443 <target>` sets the `/` handler (unless <dir>/silent: exits 0 having served nothing, as the
 * real CLI does when control says HTTPS needs enabling); `serve --https=443 --set-path=/ off` removes it. Every call
 * is logged to <dir>/calls.log. */
const FAKE_TAILSCALE = (dir: string): string => `#!${process.execPath}
const fs = require('node:fs');
const dir = ${JSON.stringify(dir)};
const args = process.argv.slice(2);
fs.appendFileSync(dir + '/calls.log', JSON.stringify(args) + '\\n');
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(dir + '/' + f, 'utf8')); } catch { return d; } };
if (fs.existsSync(dir + '/down')) { process.stderr.write('failed to connect to local Tailscale daemon\\n'); process.exit(1); }
const name = (read('status.json', {}).Self?.DNSName ?? '').replace(/\\.$/, '');
const key = name + ':443';
const k = args.join(' ');
if (k === 'status --json') { process.stdout.write(JSON.stringify(read('status.json', {}))); process.exit(0); }
if (k === 'serve status --json') { process.stdout.write(JSON.stringify(read('serve.json', {}))); process.exit(0); }
const sc = read('serve.json', {});
if (args[0] === 'serve' && args[1] === '--bg' && args[2] === '--https=443' && args.length === 4) {
  if (fs.existsSync(dir + '/silent')) { process.stdout.write('To enable HTTPS, visit https://login.tailscale.com/f/serve\\n'); process.exit(0); }
  sc.TCP = { ...(sc.TCP ?? {}), '443': { HTTPS: true } };
  sc.Web = sc.Web ?? {};
  sc.Web[key] = { Handlers: { ...(sc.Web[key]?.Handlers ?? {}), '/': { Proxy: args[3] } } };
  fs.writeFileSync(dir + '/serve.json', JSON.stringify(sc));
  process.stdout.write('Available within your tailnet:\\n\\nhttps://' + name + '/\\n|-- proxy ' + args[3] + '\\n');
  process.exit(0);
}
if (k === 'serve --https=443 --set-path=/ off') {
  if (!sc.Web?.[key]?.Handlers?.['/']) { process.stderr.write('error: failed to remove web serve: handler does not exist\\n'); process.exit(1); }
  delete sc.Web[key].Handlers['/'];
  if (Object.keys(sc.Web[key].Handlers).length === 0) { delete sc.Web[key]; delete sc.TCP['443']; }
  fs.writeFileSync(dir + '/serve.json', JSON.stringify(sc));
  process.exit(0);
}
process.stderr.write('fake tailscale: unexpected ' + k + '\\n');
process.exit(2);
`;

/** A stand-in `sudo`: logs its argv to <dir>/sudo.log and runs the command; for `tee <file>` on a read-only file it
 * plays root (makes it writable for the write, then restores the mode). */
const FAKE_SUDO = (dir: string): string => `#!${process.execPath}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(dir)} + '/sudo.log', JSON.stringify(args) + '\\n');
let mode = null;
if (args[0] === 'tee') { mode = fs.statSync(args[1]).mode & 0o777; fs.chmodSync(args[1], 0o600); }
const r = spawnSync(args[0], args.slice(1), { stdio: 'inherit' });
if (mode !== null) fs.chmodSync(args[1], mode);
process.exit(r.status ?? 1);
`;

const ENV_TEXT = ['# /etc/sbrain/sbrain.env', 'SBRAIN_ENV=prod', '# The web cockpit',
  'SBRAIN_WEB_HOST=127.0.0.1', 'SBRAIN_WEB_PORT=8792', '# SBRAIN_COCKPIT_URL=https://<host>.<tailnet>.ts.net', 'TZ=UTC', ''].join('\n');

const running = (o: { https?: boolean; magicDns?: boolean; name?: string } = {}) => ({
  BackendState: 'Running', AuthURL: '',
  Self: { DNSName: `${o.name ?? NAME}.`, CapMap: o.https === false ? { 'funnel-ports?ports=443': null } : { https: null } },
  CertDomains: o.https === false ? null : [o.name ?? NAME],
  CurrentTailnet: { Name: 'example', MagicDNSSuffix: 'tail1234.ts.net', MagicDNSEnabled: o.magicDns ?? true },
});

let n = 0;
interface World {
  dir: string;
  deps: TailnetDeps;
  out: string[];
  err: string[];
  calls(): string[][];
  sudoCalls(): string[][];
  serve(): { Web?: Record<string, { Handlers: Record<string, { Proxy?: string }> }>; TCP?: Record<string, unknown> };
  env(): string;
}

function world(o: { status?: unknown; serve?: unknown; env?: string | null; sudo?: boolean; envMode?: number } = {}): World {
  const dir = mkdtempSync(join(scratch, `w${++n}-`));
  const bin = join(dir, 'tailscale');
  writeFileSync(bin, FAKE_TAILSCALE(dir));
  chmodSync(bin, 0o755);
  const sudo = join(dir, 'sudo');
  writeFileSync(sudo, FAKE_SUDO(dir));
  chmodSync(sudo, 0o755);
  writeFileSync(join(dir, 'status.json'), JSON.stringify(o.status ?? running()));
  if (o.serve !== undefined) writeFileSync(join(dir, 'serve.json'), JSON.stringify(o.serve));
  const envFile = join(dir, 'sbrain.env');
  if (o.env !== null) {
    writeFileSync(envFile, o.env ?? ENV_TEXT);
    chmodSync(envFile, o.envMode ?? 0o640);
  }
  const out: string[] = [];
  const err: string[] = [];
  const lines = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8').trim().split('\n').filter(Boolean)
    .map((l) => JSON.parse(l) as string[]) : []);
  return {
    dir, out, err,
    deps: { tailscale: bin, sudo: o.sudo === false ? null : sudo, envFile, host: '127.0.0.1', port: 8792, run: spawnRunner,
      out: (l) => out.push(l), err: (l) => err.push(l) },
    calls: () => lines('calls.log'),
    sudoCalls: () => lines('sudo.log'),
    serve: () => (existsSync(join(dir, 'serve.json')) ? JSON.parse(readFileSync(join(dir, 'serve.json'), 'utf8')) as ReturnType<World['serve']> : {}),
    env: () => readFileSync(envFile, 'utf8'),
  };
}

const changes = (w: World) => w.calls().filter((c) => c[0] === 'serve' && c[1] !== 'status');

describe('sbrain cockpit expose (D-413)', () => {
  let w: World;
  beforeEach(() => {
    w = world();
  });

  it('from scratch: publishes 443 -> 127.0.0.1:8792 through sudo, writes SBRAIN_COCKPIT_URL in place of the commented line, keeps every other line and the mode', () => {
    expect(runExpose([], w.deps)).toBe(0);
    expect(w.err).toEqual([]);
    expect(w.sudoCalls()).toEqual([[w.deps.tailscale, 'serve', '--bg', '--https=443', TARGET]]);
    expect(changes(w)).toEqual([['serve', '--bg', '--https=443', TARGET]]);
    expect(w.serve().Web?.[`${NAME}:443`]?.Handlers['/']?.Proxy).toBe(TARGET);
    expect(w.env()).toBe(ENV_TEXT.replace('# SBRAIN_COCKPIT_URL=https://<host>.<tailnet>.ts.net', `SBRAIN_COCKPIT_URL=${URL_}`));
    expect(statSync(w.deps.envFile).mode & 0o777).toBe(0o640);
    expect(w.out).toEqual([
      `published: ${URL_} -> ${TARGET} (tailscale serve, in the background; kept across reboots)`,
      `SBRAIN_COCKPIT_URL=${URL_} written to ${w.deps.envFile}`,
      'next:',
      '  sudo systemctl restart sbrain   sbrain serve reads the URL when it starts',
      '  sudo sbrain cockpit pair        then open the link it prints on a phone or laptop signed in to the same tailnet',
    ]);
  });

  it('a second run changes nothing: no serve call, the env file untouched', () => {
    expect(runExpose([], w.deps)).toBe(0);
    const before = w.env();
    const mtime = statSync(w.deps.envFile).mtimeMs;
    w.out.length = 0;
    const nCalls = changes(w).length;
    expect(runExpose([], w.deps)).toBe(0);
    expect(changes(w)).toHaveLength(nCalls);
    expect(w.sudoCalls()).toHaveLength(1);
    expect(w.env()).toBe(before);
    expect(statSync(w.deps.envFile).mtimeMs).toBe(mtime);
    expect(w.out).toEqual([
      `already published: ${URL_} -> ${TARGET} (tailscale serve)`,
      `SBRAIN_COCKPIT_URL=${URL_} already in ${w.deps.envFile}`,
      'next:',
      '  sudo sbrain cockpit pair        then open the link it prints on a phone or laptop signed in to the same tailnet',
    ]);
  });

  it('an existing mapping with a stale env line: only the line is rewritten (an active line replaced, its duplicates dropped)', () => {
    const v = world({ serve: { TCP: { '443': { HTTPS: true } }, Web: { [`${NAME}:443`]: { Handlers: { '/': { Proxy: TARGET } } } } },
      env: 'A=1\nSBRAIN_COCKPIT_URL=https://old.example.ts.net\nB=2\nexport SBRAIN_COCKPIT_URL="https://older.example.ts.net"\n' });
    expect(runExpose([], v.deps)).toBe(0);
    expect(changes(v)).toEqual([]);
    expect(v.env()).toBe(`A=1\nSBRAIN_COCKPIT_URL=${URL_}\nB=2\n`);
    expect(v.out[0]).toBe(`already published: ${URL_} -> ${TARGET} (tailscale serve)`);
  });

  it('HTTPS certificates off on the tailnet: says what to turn on in the admin console and changes nothing', () => {
    const v = world({ status: running({ https: false, magicDns: false }) });
    expect(runExpose([], v.deps)).toBe(1);
    expect(changes(v)).toEqual([]);
    expect(v.sudoCalls()).toEqual([]);
    expect(v.env()).toBe(ENV_TEXT);
    expect(v.err).toEqual([
      `HTTPS certificates are not enabled on this tailnet, so tailscale serve cannot publish ${URL_}.`,
      'In the Tailscale admin console, DNS page (https://login.tailscale.com/admin/dns): turn on MagicDNS, then under HTTPS '
        + 'Certificates, Enable HTTPS (machine names then appear in public Certificate Transparency logs).',
      'Then run this again. Nothing was changed.',
    ]);
  });

  it('serve exits 0 without serving (control wants HTTPS enabled): reads the mapping back, writes no env line', () => {
    writeFileSync(join(w.dir, 'silent'), '');
    expect(runExpose([], w.deps)).toBe(1);
    expect(w.env()).toBe(ENV_TEXT);
    expect(w.err[0]).toContain(`tailscale serve did not publish ${URL_} -> ${TARGET}: To enable HTTPS`);
    expect(w.err[1]).toBe(`Nothing was written to ${w.deps.envFile}.`);
  });

  it('another service on / of 443 is not replaced', () => {
    const v = world({ serve: { TCP: { '443': { HTTPS: true } }, Web: { [`${NAME}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } } } });
    expect(runExpose([], v.deps)).toBe(1);
    expect(changes(v)).toEqual([]);
    expect(v.err[0]).toBe(`${URL_}/ already serves http://127.0.0.1:3000 (another tailscale serve mapping). sbrain does not replace it.`);
    expect(v.env()).toBe(ENV_TEXT);
  });

  it('not installed, daemon down, not signed in: says exactly what to run', () => {
    const missing = world();
    missing.deps.tailscale = join(missing.dir, 'no-such-tailscale');
    expect(runExpose([], missing.deps)).toBe(1);
    expect(missing.err).toEqual([`Tailscale is not installed on this server (no \`${missing.deps.tailscale}\` command).`,
      'Install it (deploy/provision.sh --tailscale, or deploy/README.md, "Reach the cockpit over Tailscale"), run `sudo tailscale up`, then run this again.']);
    const down = world();
    writeFileSync(join(down.dir, 'down'), '');
    expect(runExpose([], down.deps)).toBe(1);
    expect(down.err).toEqual(['tailscale does not answer (failed to connect to local Tailscale daemon).',
      'Start its daemon with `sudo systemctl enable --now tailscaled`, run `sudo tailscale up`, then run this again.']);
    const out = world({ status: { BackendState: 'NeedsLogin', AuthURL: '', Self: { DNSName: '' }, CertDomains: null, CurrentTailnet: null } });
    expect(runExpose([], out.deps)).toBe(1);
    expect(out.err).toEqual(['Tailscale is not connected on this server (state NeedsLogin).',
      'Run `sudo tailscale up` and open the link it prints to add this server to your tailnet, then run this again.']);
    const pending = world({ status: { BackendState: 'NeedsLogin', AuthURL: 'https://login.tailscale.com/a/abc123', Self: { DNSName: '' } } });
    expect(runExpose([], pending.deps)).toBe(1);
    expect(pending.err[1]).toBe('A sign-in is pending: open https://login.tailscale.com/a/abc123, then run this again.');
    for (const v of [missing, down, out, pending]) {
      expect(changes(v)).toEqual([]);
      expect(v.env()).toBe(ENV_TEXT);
    }
  });

  it('--check: exit 1 until tailscale, the mapping and the env line agree, exit 0 after; it never changes anything', () => {
    expect(runExpose(['--check'], w.deps)).toBe(1);
    expect(w.out).toEqual([
      `tailscale  running as ${NAME}; HTTPS certificates on`,
      `serve      NOT PUBLISHED (${URL_} has no mapping)`,
      `env        SBRAIN_COCKPIT_URL not set in ${w.deps.envFile}`,
      'not ready: `sudo sbrain cockpit expose` sets it up (and says what is missing)',
    ]);
    expect(changes(w)).toEqual([]);
    expect(runExpose([], w.deps)).toBe(0);
    w.out.length = 0;
    expect(runExpose(['--check'], w.deps)).toBe(0);
    expect(w.out).toEqual([
      `tailscale  running as ${NAME}; HTTPS certificates on`,
      `serve      ${URL_} -> ${TARGET}`,
      `env        SBRAIN_COCKPIT_URL=${URL_} in ${w.deps.envFile}`,
      `ok: the web cockpit is published at ${URL_}`,
    ]);
    // The node was renamed: the env URL no longer agrees.
    writeFileSync(join(w.dir, 'status.json'), JSON.stringify(running({ name: 'vps.tail1234.ts.net' })));
    w.out.length = 0;
    expect(runExpose(['--check'], w.deps)).toBe(1);
    expect(w.out).toContain(`env        SBRAIN_COCKPIT_URL=${URL_} in ${w.deps.envFile}, but this node is https://vps.tail1234.ts.net`);
    expect(changes(w)).toHaveLength(1);
    expect(w.sudoCalls()).toHaveLength(1);
    const missing = world();
    missing.deps.tailscale = join(missing.dir, 'nope');
    expect(runExpose(['--check'], missing.deps)).toBe(1);
    expect(missing.out[0]).toMatch(/^tailscale {2}NOT READY: Tailscale is not installed/);
  });

  it('--off removes exactly the cockpit\'s mapping (other handlers and ports stay) and leaves the env line', () => {
    const other = { Proxy: 'http://127.0.0.1:9000' };
    const v = world({ serve: { TCP: { '443': { HTTPS: true }, '8443': { HTTPS: true } }, Web: {
      [`${NAME}:443`]: { Handlers: { '/': { Proxy: TARGET }, '/grafana': other } },
      [`${NAME}:8443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:8793' } } } } },
    env: `SBRAIN_COCKPIT_URL=${URL_}\n` });
    expect(runExpose(['--off'], v.deps)).toBe(0);
    expect(v.sudoCalls()).toEqual([[v.deps.tailscale, 'serve', '--https=443', '--set-path=/', 'off']]);
    expect(v.serve().Web).toEqual({ [`${NAME}:443`]: { Handlers: { '/grafana': other } },
      [`${NAME}:8443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:8793' } } } });
    expect(v.env()).toBe(`SBRAIN_COCKPIT_URL=${URL_}\n`);
    expect(v.out).toEqual([
      `removed: ${URL_} no longer reaches the web cockpit (${TARGET}). Other tailscale serve mappings are untouched.`,
      `SBRAIN_COCKPIT_URL stays in ${v.deps.envFile}; \`sudo sbrain cockpit expose\` publishes it again.`,
    ]);
    v.out.length = 0;
    expect(runExpose(['--off'], v.deps)).toBe(0);
    expect(v.out).toEqual([`${URL_} is not published: nothing to remove.`]);
    expect(v.sudoCalls()).toHaveLength(1);
  });

  it.skipIf(process.getuid?.() === 0)('a read-only env file (root-owned 0640 on the VPS) is rewritten through sudo tee, mode kept', () => {
    const v = world({ envMode: 0o440 });
    expect(runExpose([], v.deps)).toBe(0);
    expect(v.sudoCalls()[1]).toEqual(['tee', v.deps.envFile]);
    expect(envUrl(v.env())).toBe(URL_);
    expect(statSync(v.deps.envFile).mode & 0o777).toBe(0o440);
  });

  it('as root (no sudo) the changes run directly; usage errors exit 64', () => {
    const v = world({ sudo: false });
    expect(runExpose([], v.deps)).toBe(0);
    expect(v.sudoCalls()).toEqual([]);
    expect(changes(v)).toEqual([['serve', '--bg', '--https=443', TARGET]]);
    expect(runExpose(['--bogus'], v.deps)).toBe(64);
    expect(runExpose(['--off', '--check'], v.deps)).toBe(64);
    expect(v.err).toEqual(['usage: sbrain cockpit expose [--off | --check]', 'usage: sbrain cockpit expose [--off | --check]']);
  });

  it('the listener port and host come from the environment', () => {
    const d = tailnetDepsFromEnv({ SBRAIN_WEB_PORT: '9900', SBRAIN_WEB_HOST: '0.0.0.0', SBRAIN_ENV_FILE: '/x/env', SBRAIN_TAILSCALE_BIN: '/x/ts' },
      { out: () => {}, err: () => {} });
    expect([d.port, d.envFile, d.tailscale]).toEqual([9900, '/x/env', '/x/ts']);
    expect(localTarget(d.host, d.port)).toBe('http://127.0.0.1:9900');
    expect(localTarget('::1', 8792)).toBe('http://[::1]:8792');
    expect(tailnetDepsFromEnv({}, { out: () => {}, err: () => {} }).envFile).toBe('/etc/sbrain/sbrain.env');
  });
});

describe('the env line and the status line', () => {
  it('withEnvUrl keeps every other line; appends when the key is absent', () => {
    expect(withEnvUrl('A=1\nB=2', URL_)).toBe(`A=1\nB=2\nSBRAIN_COCKPIT_URL=${URL_}\n`);
    expect(withEnvUrl('', URL_)).toBe(`SBRAIN_COCKPIT_URL=${URL_}\n`);
    expect(withEnvUrl('# SBRAIN_COCKPIT_URL=x\nSBRAIN_COCKPIT_URL=y\n', URL_)).toBe(`# SBRAIN_COCKPIT_URL=x\nSBRAIN_COCKPIT_URL=${URL_}\n`);
    expect(envUrl('SBRAIN_COCKPIT_URL=\n')).toBeNull();
    expect(envUrl("SBRAIN_COCKPIT_URL='https://a.ts.net'  \n")).toBe('https://a.ts.net');
    expect(envUrl('# SBRAIN_COCKPIT_URL=https://a.ts.net')).toBeNull();
  });

  it('sbrain status shows the tailnet URL from the environment, or the command that sets it', () => {
    expect(webStatusText({ SBRAIN_COCKPIT_URL: `${URL_}/` })).toBe(`${URL_} -> 127.0.0.1:8792 (sbrain cockpit expose --check verifies it)`);
    expect(webStatusText({})).toBe('127.0.0.1:8792 only, not on the tailnet (sudo sbrain cockpit expose)');
    expect(webStatusText({ SBRAIN_WEB: 'off' })).toBe('off (SBRAIN_WEB=off)');
  });
});
