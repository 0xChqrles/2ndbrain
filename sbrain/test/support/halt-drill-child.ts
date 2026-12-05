// `sbrain serve` as the S-halt drill's child process (test/halt.drill.test.ts): startServe, the same composition as
// `sbrain serve`, with the CI engines, no Telegram, the metering proxy pointed at the drill's slow mock upstream, and
// the database reached through the drill's TCP link (so the drill can stall it). Once serving it starts one agent
// session the way the Lead harness does (runClaudeCli: a host process leading its own process group, registered for
// halt) with a stand-in `claude` that starts a tool child in a process group of its own (as a Bash tool command may)
// and stays up; that grandchild holds a TCP connection to the drill, whose close tells the drill when it died. Halt
// must reach it through the session's process tree (core/proctree.ts, D-273).
//
//   DRILL_DB_URL          the drill's database, through its TCP link
//   DRILL_DATA_DIR        data dir; the halt sentinel is <dir>/halt/HALT
//   DRILL_UPSTREAM        the mock Anthropic upstream for the metering proxy
//   DRILL_HEARTBEAT_PORT  where the stand-in connects
//
// Prints `ready <proxy url> <grandchild pid>` on stdout once serving; SIGTERM stops it cleanly (exit 0).

import { planACredentials } from '../../src/core/lanes.js';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { killAll } from '../../src/core/children.js';
import { createPool } from '../../src/core/db.js';
import { createLogger } from '../../src/core/log.js';
import { runClaudeCli } from '../../src/harness/claude.js';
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
const pidFile = join(dataDir, 'grandchild.pid');
const hold = `const s = require('node:net').connect(${Number(need('DRILL_HEARTBEAT_PORT'))}, '127.0.0.1'); s.on('error', () => {}); setInterval(() => {}, 1 << 30);`;
const script = join(dataDir, 'claude-standin.cjs');
writeFileSync(script, `const c = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(hold)}], { stdio: 'ignore', detached: true });
c.unref(); require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); setInterval(() => {}, 1 << 30);\n`);
const claudeBin = join(dataDir, 'claude');
writeFileSync(claudeBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)}\n`);
chmodSync(claudeBin, 0o755);
void runClaudeCli({ kind: 'claude-cli', proxyUrl: served.proxyUrl, credentials: planACredentials('sk-ant-oat01-drill-placeholder'), claudeBin }, {
  agentId: 'pl:runtime', charter: 'charter', question: 'stand-in', mode: 'quick', sessionToken: 'drill-session-token', mcpUrl: served.mcpUrl, cwd: dataDir,
  timeoutMs: 600_000 });
while (!existsSync(pidFile) || readFileSync(pidFile, 'utf8') === '') await new Promise((r) => setTimeout(r, 20));
process.stdout.write(`ready ${served.proxyUrl} ${readFileSync(pidFile, 'utf8').trim()}\n`);
await new Promise<void>((resolve) => process.once('SIGTERM', () => resolve()));
killAll(); // a drill that never halted leaves no session behind
await served.stop();
await sql.end({ timeout: 5 });
process.exit(0);
