// `sbrain runner`: UNTRUSTED step/loop agent runtime. No DB, no credentials, no network (PrivateNetwork=yes,
// AF_UNIX only). Talks only to gate-agent.sock and llm.sock (ARCHITECTURE.md §5.1).
// Stub: logs and exits until the unit is built (ROADMAP.md §15.5, M0).

import { createLogger } from '../core/log.js';
import type { EntryMain } from '../core/entry.js';

const log = createLogger('runner');

export const main: EntryMain = async (argv) => {
  log.warn('not implemented', { argc: argv.length });
  return 0;
};
