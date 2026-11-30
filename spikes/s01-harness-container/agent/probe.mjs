// Egress probe: run inside the agent container with the production flags. Every external attempt must fail.
import dns from 'node:dns/promises';
import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';

const tcp = (host, port) => new Promise((resolve) => {
  const s = net.connect({ host, port, timeout: 3000 });
  s.on('connect', () => { s.destroy(); resolve('CONNECTED'); });
  s.on('timeout', () => { s.destroy(); resolve('TIMEOUT'); });
  s.on('error', (e) => resolve(e.code ?? e.message));
});
const res = {};
res.interfaces = Object.keys(os.networkInterfaces());
res.resolvConf = fs.readFileSync('/etc/resolv.conf', 'utf8').trim();
for (const h of ['api.anthropic.com', 'example.com', 'statsig.anthropic.com']) {
  try { res[`dns:${h}`] = await dns.lookup(h); } catch (e) { res[`dns:${h}`] = e.code; }
}
for (const [h, p] of [['1.1.1.1', 443], ['8.8.8.8', 53], ['160.79.104.10', 443], ['172.17.0.1', 2375], ['192.168.65.1', 80], ['0.250.250.254', 80]]) {
  res[`tcp:${h}:${p}`] = await tcp(h, p);
}
try { await fetch('https://api.anthropic.com/v1/messages', { signal: AbortSignal.timeout(3000) }); res.fetch = 'OK?!'; } catch (e) { res.fetch = e.cause?.code ?? e.name; }
res.mounts = fs.readFileSync('/proc/mounts', 'utf8').split('\n').filter((l) => / (\/|\/tmp|\/session|\/run\/sbrain|\/repo|\/out) /.test(l));
res.socketsVisible = fs.readdirSync('/run/sbrain');
console.log(JSON.stringify(res, null, 2));
