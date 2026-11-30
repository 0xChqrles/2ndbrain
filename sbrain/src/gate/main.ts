// `sbrain gate`: the Action Gateway (TCB). No LLM, no AI SDK. Sessions, labels, memory read API, MCP facade,
// registry, policy, approvals, executors, audit, halt (SECURITY.md §9).
// Stub: logs and exits until the unit is built (ROADMAP.md §15.5, M0).

import { createLogger } from '../core/log.js';
import type { EntryMain } from '../core/entry.js';

const log = createLogger('gate');

export const main: EntryMain = async (argv) => {
  log.warn('not implemented', { argc: argv.length });
  return 0;
};
