// `pao conn <source>`: one connector per source (pao-conn@<source>.service, from P1). INSERT into raw_inbound
// only, with that source's read credential only (ARCHITECTURE.md §3.2, §7.2).
// Stub: logs and exits until the unit is built.

import { createLogger } from '../core/log.js';
import type { EntryMain } from '../core/entry.js';

const log = createLogger('conn');

export const main: EntryMain = async (argv) => {
  const source = argv[0];
  if (!source || !/^[a-z][a-z0-9-]*$/.test(source)) {
    log.error('usage: pao conn <source>');
    return 64; // EX_USAGE
  }
  log.warn('not implemented', { source });
  return 0;
};
