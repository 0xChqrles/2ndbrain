// Live links of the dev machine (issue #114, step 1). Every dev server the owner starts in a project gets
// https://<project>-<suffix>.<domain>, with nothing to configure. Caddy holds the wildcard certificate and sends every
// name here; this process finds the servers and forwards to them. It runs as the owner, on Node alone (no packages).
//
//   node live.ts serve     find servers and route to them
//   node live.ts           list the links that are up
import { execFile } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readlinkSync, renameSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Listener = { host: string; port: number; pid: number };
export type Server = Listener & { project: string };
export type Link = { name: string; server: Server };

const STATE = process.env.LIVE_STATE ?? join(homedir(), '.local/state/devbox/live.json');
const DOMAIN = process.env.LIVE_DOMAIN ?? '';
const PORT = Number(process.env.LIVE_PORT ?? 8700);

/** `ss -ltnpH` lines to listeners. A wildcard address is dialled on the loopback; one process per port is enough. */
export function parseListeners(ss: string): Listener[] {
  const out = new Map<string, Listener>();
  for (const line of ss.split('\n')) {
    const local = line.trim().split(/\s+/)[3];
    const pid = /pid=(\d+)/.exec(line)?.[1];
    const at = local?.lastIndexOf(':') ?? -1;
    if (!local || !pid || at < 0) continue;
    const addr = local.slice(0, at).replace(/^\[|\]$/g, '').replace(/%.*$/, '');
    const host = addr === '*' || addr === '0.0.0.0' ? '127.0.0.1' : addr === '::' ? '::1' : addr;
    const port = Number(local.slice(at + 1));
    if (!out.has(`${pid}:${port}`)) out.set(`${pid}:${port}`, { host, port, pid: Number(pid) });
  }
  return [...out.values()];
}

/**
 * An agent's own port is not a dev server. opencode, Codex, agy and Claude Code listen in the project's folder, and
 * opencode's port is a remote control of the machine: a public link to it would hand the machine over. Only the
 * listening process is judged, never its parents: a dev server an agent started is a dev server.
 */
export function isAgent(exe: string, argv: string[]): boolean {
  const agent = /^(claude|codex|opencode|agy|antigravity|language_server)([-_.].*)?$/i;
  const paths = [exe, ...argv.slice(0, 2)];
  return paths.some((p) => agent.test(basename(p)))
    || paths.some((p) => /\/(\.opencode|\.codex|share\/claude|antigravity[^/]*|@openai\/codex|opencode-ai|claude-code)\//i.test(p));
}

export const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'project';

/** The project a folder belongs to: its repository's name, plus the worktree's when it is one. */
export function projectOf(cwd: string, root: string): string | null {
  for (let dir = cwd; dir.startsWith(root + '/'); dir = dirname(dir)) {
    const git = join(dir, '.git');
    if (!existsSync(git)) continue;
    if (statSync(git).isDirectory()) return slug(basename(dir));
    const main = /gitdir:\s*(.+)\/\.git\/worktrees\//.exec(readFileSync(git, 'utf8'))?.[1];
    return main ? slug(`${slug(basename(main)).slice(0, 20)}-${basename(dir)}`) : slug(basename(dir));
  }
  return null;
}

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
export const newSuffix = (): string => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');

/**
 * Names for the servers that are up. A project's first server keeps the short name for as long as it runs, so a second
 * one never takes over a link already shared; the others carry their port.
 */
export function assign(servers: Server[], before: Link[], suffixes: Record<string, string>): Link[] {
  const same = (a: Server, b: Server) => a.pid === b.pid && a.port === b.port;
  const links: Link[] = [];
  for (const project of new Set(servers.map((s) => s.project))) {
    const suffix = (suffixes[project] ??= newSuffix());
    const own = servers.filter((s) => s.project === project).sort((a, b) => a.port - b.port);
    const holder = before.find((l) => l.name === `${project}-${suffix}`)?.server;
    const first = own.find((s) => holder && same(s, holder)) ?? own[0];
    for (const s of own) links.push({ name: s === first ? `${project}-${suffix}` : `${project}-${s.port}-${suffix}`, server: s });
  }
  return links;
}

const run = (cmd: string, args: string[]): Promise<string> =>
  new Promise((ok, no) => execFile(cmd, args, { maxBuffer: 8 << 20 }, (e, out) => (e ? no(e) : ok(out))));

/** Does it answer with a web page? A database, a debugger or a bare API does not. A slow first build gets another try. */
export function servesPages(l: Listener, ms = 10_000): Promise<boolean> {
  return new Promise((done) => {
    const req = http.get({ host: l.host, port: l.port, path: '/', agent: false, timeout: ms,
      headers: { host: `localhost:${l.port}`, accept: 'text/html' } }, (res) => {
      const code = res.statusCode ?? 0;
      done(/text\/html/i.test(String(res.headers['content-type'] ?? '')) || (code >= 300 && code < 400 && !!res.headers.location));
      res.destroy();
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => done(false));
  });
}

type Saved = { suffixes: Record<string, string>; links: Link[] };
const load = (): Saved => {
  if (!existsSync(STATE)) return { suffixes: {}, links: [] };
  return JSON.parse(readFileSync(STATE, 'utf8')) as Saved; // a broken file must be seen: new suffixes would kill shared links
};
const save = (s: Saved): void => {
  mkdirSync(dirname(STATE), { recursive: true });
  writeFileSync(`${STATE}.new`, JSON.stringify(s, null, 1));
  renameSync(`${STATE}.new`, STATE);
};

const page = (title: string, text: string): string => `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width">
<title>${title}</title><style>body{font:17px/1.5 system-ui;margin:20vh auto;max-width:28rem;padding:0 1.5rem}@media(prefers-color-scheme:dark){body{background:#111;color:#eee}}</style>
<h1>${title}</h1><p>${text}`;

/** Forward to the dev server as if the browser were on the machine: dev servers refuse hosts they do not know. */
export function router(find: (name: string) => Server | undefined): http.Server {
  const headers = (h: http.IncomingHttpHeaders, s: Server): http.OutgoingHttpHeaders => {
    const local = `localhost:${s.port}`;
    return { ...h, host: local, ...(h.origin ? { origin: `http://${local}` } : {}) };
  };
  const target = (req: http.IncomingMessage) => find((req.headers.host ?? '').split('.')[0]!.toLowerCase());
  const srv = http.createServer((req, res) => {
    const s = target(req);
    if (!s) {
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(page('Nothing is running here', 'This link works while its dev server is up.'));
    }
    const up = http.request({ host: s.host, port: s.port, method: req.method, path: req.url, headers: headers(req.headers, s), agent: false }, (r) => {
      const h = { ...r.headers };
      if (h.location) h.location = h.location.replace(new RegExp(`^https?://(localhost|127\\.0\\.0\\.1):${s.port}(?=/|$)`), '') || '/';
      res.writeHead(r.statusCode ?? 502, r.statusMessage, h);
      r.pipe(res);
      r.on('error', () => res.destroy());
    });
    up.on('error', () => {
      if (res.headersSent) return res.destroy();
      res.writeHead(502, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(page('The dev server did not answer', 'It may be restarting. Reload in a moment.'));
    });
    res.on('close', () => up.destroy());
    req.pipe(up);
  });
  srv.on('upgrade', (req, sock, head) => {
    const s = target(req);
    sock.on('error', () => sock.destroy());
    if (!s) return void sock.destroy();
    const up = net.connect(s.port, s.host, () => {
      const lines = Object.entries(headers(req.headers, s)).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map((x) => `${k}: ${x}`));
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`);
      if (head.length) up.write(head);
      up.pipe(sock).pipe(up);
    });
    up.on('error', () => sock.destroy());
    up.on('close', () => sock.destroy());
    sock.on('close', () => up.destroy());
  });
  return srv;
}

async function serve(): Promise<void> {
  const root = process.env.LIVE_ROOT ?? join(homedir(), 'dev');
  const saved = load();
  let links = saved.links;
  // What a listener turned out to be. A "no" is asked again for its first minute: a dev server listens before it is ready.
  const known = new Map<string, { yes: boolean; since: number; at: number; busy: boolean }>();
  const look = async (): Promise<void> => {
    const up: Server[] = [];
    const seen = new Set<string>();
    for (const l of parseListeners(await run('ss', ['-ltnpH']))) {
      let project: string | null;
      let start: string;
      try {
        const argv = readFileSync(`/proc/${l.pid}/cmdline`, 'utf8').split('\0');
        if (l.pid === process.pid || isAgent(readlinkSync(`/proc/${l.pid}/exe`), argv)) continue;
        project = projectOf(readlinkSync(`/proc/${l.pid}/cwd`), root);
        start = readFileSync(`/proc/${l.pid}/stat`, 'utf8').split(') ')[1]!.split(' ')[19]!;
      } catch { continue; } // it exited, or it is not the owner's
      if (!project) continue;
      const key = `${l.pid}:${start}:${l.port}`;
      seen.add(key);
      const now = Date.now();
      const k = known.get(key) ?? { yes: false, since: now, at: 0, busy: false };
      known.set(key, k);
      if (!k.yes && !k.busy && now - k.since < 60_000 && now - k.at > 1_500) {
        k.busy = true;
        void servesPages(l).then((yes) => Object.assign(k, { yes, at: Date.now(), busy: false }));
      }
      if (k.yes) up.push({ ...l, project });
    }
    for (const key of known.keys()) if (!seen.has(key)) known.delete(key);
    const next = assign(up, links, saved.suffixes);
    if (JSON.stringify(next) !== JSON.stringify(links)) {
      for (const n of next) if (!links.some((l) => l.name === n.name)) console.log(`up    https://${n.name}.${DOMAIN} -> ${n.server.host}:${n.server.port}`);
      for (const l of links) if (!next.some((n) => n.name === l.name)) console.log(`down  ${l.name}`);
      links = next;
      save({ suffixes: saved.suffixes, links });
    }
  };
  router((name) => links.find((l) => l.name === name)?.server).listen(PORT, '127.0.0.1');
  for (;;) {
    await look().catch((e: unknown) => console.error('look failed:', e));
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv[2] === 'serve') await serve();
  else {
    const { links } = load();
    if (!links.length) console.log('No dev server is running in a project.');
    for (const l of links) console.log(`https://${l.name}.${DOMAIN}  (port ${l.server.port})`);
  }
}
