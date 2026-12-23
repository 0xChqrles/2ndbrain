import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assign, isAgent, parseListeners, projectOf, router, servesPages, type Server } from './live.ts';

const up = async (s: http.Server | net.Server): Promise<number> => { await new Promise<void>((r) => s.listen(0, '127.0.0.1', r)); return (s.address() as AddressInfo).port; };
const get = (port: number, host: string, path = '/', headers = {}): Promise<{ code: number; body: string; headers: http.IncomingHttpHeaders }> =>
  new Promise((ok, no) => http.get({ port, path, host: '127.0.0.1', headers: { host, ...headers } }, (r) => { let b = ''; r.on('data', (d) => (b += d)).on('end', () => ok({ code: r.statusCode!, body: b, headers: r.headers })); }).on('error', no));

test('listeners: wildcard and IPv6 addresses are dialled on the loopback', () => {
  const ss = `LISTEN 0 511 [::1]:4321 [::]:* users:(("node",pid=10,fd=20))
LISTEN 0 511 *:3000 *:* users:(("node",pid=11,fd=20))
LISTEN 0 511 0.0.0.0:8000 0.0.0.0:* users:(("python3",pid=12,fd=3))
LISTEN 0 4096 127.0.0.53%lo:53 0.0.0.0:*`;
  assert.deepEqual(parseListeners(ss), [{ host: '::1', port: 4321, pid: 10 }, { host: '127.0.0.1', port: 3000, pid: 11 }, { host: '127.0.0.1', port: 8000, pid: 12 }]);
});

test("an agent's own port is never a dev server; a server run by node or python is", () => {
  const h = '/Users/me';
  for (const [exe, argv] of [
    [`${h}/.local/share/claude/versions/2.1.357`, ['claude']], [`${h}/.opencode/bin/opencode`, ['opencode', 'serve']],
    [`${h}/.local/share/mise/installs/node/24/lib/node_modules/@openai/codex/vendor/x/codex`, ['codex', 'app-server']],
    [`${h}/.local/bin/agy`, ['agy']], ['/usr/bin/node', ['node', `${h}/.local/bin/codex`, 'app-server']],
    ['/usr/bin/bun', ['bun', '/x/node_modules/opencode-ai/bin/run.js']],
  ] as [string, string[]][]) assert.equal(isAgent(exe, argv), true, exe);
  for (const [exe, argv] of [
    ['/usr/bin/node', ['node', `${h}/dev/site/node_modules/.bin/astro`, 'dev']], ['/usr/bin/python3', ['python3', '-m', 'http.server']],
    ['/usr/bin/node', ['node', `${h}/dev/claude-notes/server.js`]],
  ] as [string, string[]][]) assert.equal(isAgent(exe, argv), false, argv.join(' '));
});

test('projects: the repository, a folder inside it, a worktree, and nothing outside', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'live-')));
  const repo = join(root, 'work', 'My Site');
  mkdirSync(join(repo, 'apps/web'), { recursive: true });
  const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'ignore' });
  git('init'); git('commit', '--allow-empty', '-m', 'x'); git('worktree', 'add', '-b', 'hero', join(repo, '.claude/worktrees/hero'));
  assert.equal(projectOf(repo, root), 'my-site');
  assert.equal(projectOf(join(repo, 'apps/web'), root), 'my-site');
  assert.equal(projectOf(join(repo, '.claude/worktrees/hero'), root), 'my-site-hero');
  assert.equal(projectOf(root, root), null);
  assert.equal(projectOf('/etc', root), null);
});

test('names: stable across restarts, and a second server never takes over a shared link', () => {
  const s = (port: number, pid = port): Server => ({ host: '127.0.0.1', port, pid, project: 'site' });
  const suffixes: Record<string, string> = {};
  const one = assign([s(4321)], [], suffixes);
  const x = suffixes.site!;
  assert.match(x, /^[a-z2-9]{4}$/);
  assert.equal(one[0]!.name, `site-${x}`);
  const two = assign([s(3000), s(4321)], one, suffixes);
  assert.deepEqual(two.map((l) => [l.name, l.server.port]), [[`site-3000-${x}`, 3000], [`site-${x}`, 4321]]);
  assert.deepEqual(assign([s(4321, 99)], [], suffixes).map((l) => l.name), [`site-${x}`]);
});

test('pages: html yes, json and a silent socket no', async () => {
  const html = http.createServer((_q, r) => r.setHeader('content-type', 'text/html').end('<p>'));
  const json = http.createServer((_q, r) => r.setHeader('content-type', 'application/json').end('{}'));
  const mute = net.createServer(() => {});
  const at = async (x: http.Server | net.Server) => ({ host: '127.0.0.1', port: await up(x), pid: 1 });
  assert.equal(await servesPages(await at(html)), true);
  assert.equal(await servesPages(await at(json)), false);
  assert.equal(await servesPages(await at(mute), 200), false);
  html.close(); json.close(); mute.close();
});

test('routing: local host and origin, redirects, unknown names, a dead server, websockets', async () => {
  const app = http.createServer((q, r) => {
    if (q.url === '/go') return r.writeHead(302, { location: `http://localhost:${port}/there?a=1` }).end();
    r.end(JSON.stringify([q.headers.host, q.headers.origin, q.url]));
  });
  app.on('upgrade', (q, sock) => { sock.write(`HTTP/1.1 101 Switching Protocols\r\nx-host: ${q.headers.host}\r\n\r\n`); sock.pipe(sock); });
  const port = await up(app);
  const s: Server = { host: '127.0.0.1', port, pid: 1, project: 'site' };
  const r = router((n) => (n === 'site-ab12' ? s : n === 'dead-ab12' ? { ...s, port: 1 } : undefined));
  const at = await up(r);
  assert.deepEqual(JSON.parse((await get(at, 'site-ab12.live.test', '/x?y=1', { origin: 'https://site-ab12.live.test' })).body), [`localhost:${port}`, `http://localhost:${port}`, '/x?y=1']);
  assert.equal((await get(at, 'site-ab12.live.test', '/go')).headers.location, '/there?a=1');
  assert.equal((await get(at, 'site.live.test')).code, 404);
  assert.equal((await get(at, 'dead-ab12.live.test')).code, 502);
  const echoed = await new Promise<string>((ok, no) => {
    const c = net.connect(at, '127.0.0.1', () => c.write('GET /hmr HTTP/1.1\r\nHost: site-ab12.live.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'));
    let b = ''; let sent = false;
    c.on('error', no).on('data', (d) => { b += d; if (!sent && b.includes('\r\n\r\n')) { sent = true; c.write('ping'); } if (b.endsWith('ping')) { c.destroy(); ok(b); } });
  });
  assert.match(echoed, new RegExp(`x-host: localhost:${port}`));
  r.close(); app.close(); app.closeAllConnections();
});
