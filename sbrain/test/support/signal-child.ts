// A process that runs one headless agent session the way `sbrain chat` does, with killChildrenOnSignals installed
// (test/sessions.test.ts, D-274). The session leads its own process group, so without the handler it would outlive
// this process. argv: <claude stand-in> <cwd>. Prints `started` once the session is spawned.

import { killChildrenOnSignals } from '../../src/core/children.js';
import { runHeadless } from '../../src/harness/claude.js';

const [bin = '', cwd = process.cwd()] = process.argv.slice(2);
killChildrenOnSignals((sig) => process.exit(sig === 'SIGHUP' ? 129 : 143));
void runHeadless({ command: bin, argv: [], env: { ...process.env } as Record<string, string>, cwd, configDir: cwd },
  { prompt: '', timeoutMs: 600_000, secrets: [] });
process.stdout.write('started\n');
setInterval(() => {}, 1 << 30);
