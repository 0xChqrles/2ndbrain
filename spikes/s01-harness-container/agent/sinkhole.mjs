// DIAGNOSTIC ONLY (not part of the production topology). Started inside the agent container when
// SINKHOLE=1, with /etc/resolv.conf bind-mounted to "nameserver 127.0.0.1". It answers every DNS
// A query with 127.0.0.1 (AAAA: no answer), logs the name, and accepts TCP on 80/443 to log the
// Host header / TLS SNI. This reveals every hostname the CLI tries to reach besides ANTHROPIC_BASE_URL.
import dgram from 'node:dgram';
import net from 'node:net';

function qname(buf, off) {
  const labels = [];
  while (buf[off] !== 0) { const len = buf[off]; labels.push(buf.subarray(off + 1, off + 1 + len).toString()); off += len + 1; }
  return { name: labels.join('.'), end: off + 1 };
}

function sniOf(buf) {
  try {
    if (buf[0] !== 0x16) return null;
    let p = 5 + 4 + 2 + 32; p += 1 + buf[p]; p += 2 + buf.readUInt16BE(p); p += 1 + buf[p];
    const extEnd = p + 2 + buf.readUInt16BE(p); p += 2;
    while (p < extEnd) {
      const type = buf.readUInt16BE(p), len = buf.readUInt16BE(p + 2);
      if (type === 0) return buf.subarray(p + 9, p + 9 + buf.readUInt16BE(p + 7)).toString();
      p += 4 + len;
    }
  } catch {}
  return null;
}

export function startSinkhole(log) {
  const udp = dgram.createSocket('udp4');
  udp.on('message', (msg, rinfo) => {
    const { name, end } = qname(msg, 12);
    const qtype = msg.readUInt16BE(end);
    log({ sinkhole: 'dns', name, qtype: qtype === 1 ? 'A' : qtype === 28 ? 'AAAA' : qtype });
    const hdr = Buffer.from(msg.subarray(0, 12));
    hdr.writeUInt16BE(0x8180, 2); // response, RD, RA, NOERROR
    hdr.writeUInt16BE(1, 4);
    const question = msg.subarray(12, end + 4);
    if (qtype === 1) {
      hdr.writeUInt16BE(1, 6); hdr.writeUInt16BE(0, 8); hdr.writeUInt16BE(0, 10);
      const ans = Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 5, 0, 4, 127, 0, 0, 1]);
      udp.send(Buffer.concat([hdr, question, ans]), rinfo.port, rinfo.address);
    } else {
      hdr.writeUInt16BE(0, 6); hdr.writeUInt16BE(0, 8); hdr.writeUInt16BE(0, 10);
      udp.send(Buffer.concat([hdr, question]), rinfo.port, rinfo.address);
    }
  });
  udp.bind(53, '127.0.0.1');
  for (const port of [80, 443]) {
    net.createServer((c) => {
      c.once('data', (d) => {
        const sni = sniOf(d);
        const host = /\r\nhost: *([^\r\n]+)/i.exec(d.toString('latin1'))?.[1];
        const line = d.toString('latin1').split('\r\n')[0];
        log({ sinkhole: 'tcp', port, sni, host, firstLine: sni ? undefined : line.slice(0, 200) });
        c.destroy();
      });
      c.on('error', () => {});
    }).listen(port, '127.0.0.1');
  }
}
