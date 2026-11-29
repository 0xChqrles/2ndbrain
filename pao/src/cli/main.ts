// `pao <command>`: the owner/ops CLI (ARCHITECTURE.md §13.1, §13.4). Only `migrate` exists so far.

import { createLogger } from '../core/log.js';
import type { EntryMain } from '../core/entry.js';

const log = createLogger('cli');

const USAGE = `usage: pao <command>

units:     gate | llmproxy | orch | runner | cockpit | conn <source>
commands:  migrate     apply pending SQL migrations (credential: db-url)
           help`;

export const main: EntryMain = async (argv) => {
  const [command] = argv;
  switch (command) {
    case 'migrate':
      return runMigrate();
    case undefined:
    case 'help':
    case '--help':
      process.stdout.write(`${USAGE}\n`);
      return command === undefined ? 64 : 0;
    default:
      log.error('unknown command', { command });
      process.stderr.write(`${USAGE}\n`);
      return 64; // EX_USAGE
  }
};

async function runMigrate(): Promise<number> {
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const { migrate } = await import('../core/migrate.js');
  const cfg = loadInstanceConfig();
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'pao_deploy', max: 1 });
  try {
    const applied = await migrate(sql);
    log.info('migrations applied', { count: applied.length, last: applied.at(-1) ?? null });
    return 0;
  } finally {
    await sql.end();
  }
}
