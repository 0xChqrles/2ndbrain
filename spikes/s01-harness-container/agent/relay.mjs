// Loopback relay (spec §3.2 / D-05): TCP 127.0.0.1:<port> -> unix socket <path>.
// One upstream unix connection per accepted TCP connection, opened lazily, so a recreated
// socket file (new inode after a host-side restart) is picked up on the next connection.
import net from 'node:net';

export function startLoopbackRelay(map, log = () => {}) {
  const stats = {};
  const servers = Object.entries(map).map(([port, path]) => {
    stats[port] = { accepted: 0, upstreamErrors: 0 };
    const srv = net.createServer((client) => {
      stats[port].accepted++;
      const up = net.connect({ path });
      const kill = () => { client.destroy(); up.destroy(); };
      up.on('error', (e) => { stats[port].upstreamErrors++; log({ relay: port, upstreamError: e.code ?? e.message }); kill(); });
      client.on('error', kill);
      up.on('close', () => client.destroy());
      client.on('close', () => up.destroy());
      client.pipe(up); up.pipe(client);
    });
    srv.listen(Number(port), '127.0.0.1', () => log({ relay: port, listening: `127.0.0.1:${port} -> ${path}` }));
    return srv;
  });
  return { stats, close: () => servers.forEach((s) => s.close()) };
}
