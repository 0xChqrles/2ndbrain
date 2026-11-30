// `sbrain cockpit`: Telegram cockpit. No LLM. Renders cards, relays owner taps to the gate (INTERFACE.md §11).
// Stub: logs and exits until the unit is built (ROADMAP.md §15.5, M0).

import { createLogger } from '../core/log.js';
import type { EntryMain } from '../core/entry.js';

const log = createLogger('cockpit');

export const main: EntryMain = async (argv) => {
  log.warn('not implemented', { argc: argv.length });
  return 0;
};
