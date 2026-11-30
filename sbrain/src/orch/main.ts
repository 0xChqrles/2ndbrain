// `sbrain orch`: trusted, deterministic orchestrator. No LLM, no secrets. Routing, case and mission state
// machines, context assembly via the gate, notifier, container launcher (ARCHITECTURE.md §3.2, §7).
// Stub: logs and exits until the unit is built (ROADMAP.md §15.5, M0).

import { createLogger } from '../core/log.js';
import type { EntryMain } from '../core/entry.js';

const log = createLogger('orch');

export const main: EntryMain = async (argv) => {
  log.warn('not implemented', { argc: argv.length });
  return 0;
};
