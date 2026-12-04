// `sbrain serve` as the S-halt drill's child process (test/halt.drill.test.ts): startServe, the same composition as
// `sbrain serve`, with the CI engines, no Telegram, the metering proxy pointed at the drill's slow mock upstream, and
// the database reached through the drill's TCP link (so the drill can stall it). Once serving it starts one stand-in
// for a Lead or step `claude` process and registers it for halt, as the step runner and the Lead harness do; the
// stand-in holds a TCP connection to the drill, whose close tells the drill when it died.
//
//   DRILL_DB_URL          the drill's database, through its TCP link
//   DRILL_DATA_DIR        data dir; the halt sentinel is <dir>/halt/HALT
//   DRILL_UPSTREAM        the mock Anthropic upstream for the metering proxy
//   DRILL_HEARTBEAT_PORT  where the stand-in connects
//
// Prints `ready <proxy url> <stand-in pid>` on stdout once serving; SIGTERM stops it cleanly (exit 0).

import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { register } from '../../src/core/children.js';
import { createPool } from '../../src/core/db.js';
import { createLogger } from '../../src/core/log.js';
import { startServe } from '../../src/serve.js';
import { crashStepEngine, LEAD_REPLY } from './crash-flow.js';

const env = process.env;
const need = (k: string): string => {
  const v = env[k];
  if (!v) throw new Error(`${k} is not set`);
  return v;
};
const dataDir = need('DRILL_DATA_DIR');
const log = createLogger('serve');
const sql = createPool({ url: need('DRILL_DB_URL'), role: 'sbrain_serve', max: 10 });
const served = await startServe({
  sql, env: 'dev', log, haltSentinel: join(dataDir, 'halt', 'HALT'), dataDir, mirrorsDir: join(dataDir, 'mirrors'),
  stepEngine: crashStepEngine(), leadEngine: { kind: 'fixture', reply: LEAD_REPLY },
  proxy: { host: '127.0.0.1', port: 0, googleApiKey: null, upstream: new URL(need('DRILL_UPSTREAM')) },
  mcp: { host: '127.0.0.1', port: 0 }, telegram: null,
  orch: { pollMs: 25, outboxMs: 100, sweepMs: 3_600_000 },
});
const standIn = spawn(process.execPath, ['-e',
  "const s = require('node:net').connect(Number(process.env.HB), '127.0.0.1'); s.on('error', () => {}); setInterval(() => {}, 1 << 30);"],
{ env: { HB: need('DRILL_HEARTBEAT_PORT') }, stdio: 'ignore' });
register(standIn);
process.stdout.write(`ready ${served.proxyUrl} ${standIn.pid}\n`);
await new Promise<void>((resolve) => process.once('SIGTERM', () => resolve()));
await served.stop();
await sql.end({ timeout: 5 });
process.exit(0);
