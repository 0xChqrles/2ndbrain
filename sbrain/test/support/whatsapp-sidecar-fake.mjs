// A stand-in for `sbrain-whatsapp run` (sbrain/sidecars/whatsapp): speaks the same stdout/stdin contract with
// made-up data, never touches WhatsApp. Driven by env:
//   FAKE_LOG      a file: one line per start ("start") and per ack received ("ack <n>")
//   FAKE_NUMBER   the number of the `me` line (default 15550100001)
//   FAKE_MODE     stay (default: deliver, then wait to be stopped) | unlinked (state logged_out, exit 3) |
//                 banned (state temp_ban, exit 5)
//   FAKE_BATCHES  JSON array of batches (arrays of records); default: none
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const log = (l) => process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, `${l}\n`);
const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
log('start');
const mode = process.env.FAKE_MODE ?? 'stay';
const number = process.env.FAKE_NUMBER ?? '15550100001';
if (mode === 'unlinked') {
  send({ t: 'state', state: 'logged_out', detail: 'logged out from another device' });
  process.exit(3);
}
send({ t: 'me', jid: `${number}@s.whatsapp.net`, number, push_name: 'Owner' });
if (mode === 'banned') {
  send({ t: 'state', state: 'temp_ban', detail: 'sent to too many people', expire_s: 7200 });
  process.exit(5);
}
send({ t: 'state', state: 'connecting' });
send({ t: 'state', state: 'connected' });

const acks = [];
let waiting = null;
createInterface({ input: process.stdin }).on('line', (l) => {
  const a = JSON.parse(l).ack;
  log(`ack ${a}`);
  acks.push(a);
  if (waiting && a >= waiting.seq) waiting.resolve();
}).on('close', () => process.exit(0));
const deliver = (recs, seq) => new Promise((resolve) => {
  for (const r of recs) send(r);
  send({ t: 'flush', seq });
  if (acks.some((a) => a >= seq)) resolve();
  else waiting = { seq, resolve };
});

const batches = JSON.parse(process.env.FAKE_BATCHES ?? '[]');
let seq = 0;
for (const b of batches) await deliver(b, ++seq);
send({ t: 'phone', ts: 1796112000 });
send({ t: 'history', type: 'INITIAL_BOOTSTRAP', chunk: 1, progress: 100, conversations: 1, messages: 0, skipped: 0 });
process.stdout.write('not a json line\n');
setInterval(() => {}, 60_000); // stay until stopped
process.on('SIGTERM', () => process.exit(0));
