// `pao llmproxy`: the model proxy (TCB). No agent, no AI SDK. Request allowlist, virtual keys, budgets,
// domain allowlist, halt, cassettes (§9.10, ROADMAP.md §15.3 item 4).
// Stub: logs and exits until the unit is built (ROADMAP.md §15.5, M0).

import { createLogger } from '../core/log.js';
import type { EntryMain } from '../core/entry.js';

const log = createLogger('llmproxy');

export const main: EntryMain = async (argv) => {
  log.warn('not implemented', { argc: argv.length });
  return 0;
};
