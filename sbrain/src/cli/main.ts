// `sbrain <command>`: the owner/ops CLI (ARCHITECTURE.md §13.1, §13.4). So far: `migrate` and `audit`.

import { createLogger } from '../core/log.js';
import type { EntryMain } from '../core/entry.js';

const log = createLogger('cli');

const USAGE = `usage: sbrain <command>

units:     gate | llmproxy | orch | runner | cockpit | conn <source>
commands:  migrate     apply pending SQL migrations (credential: db-url)
           audit verify [--anchor <seq>:<hash>]   check the audit hash chain; exit 1 if broken
           audit head [--as-of <time>]            print the chain head {seq, hash, at} to anchor off-box
           help`;

export const main: EntryMain = async (argv) => {
  const [command] = argv;
  switch (command) {
    case 'migrate':
      return runMigrate();
    case 'audit':
      return runAuditCommand(argv.slice(1));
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
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_deploy', max: 1 });
  try {
    const applied = await migrate(sql);
    log.info('migrations applied', { count: applied.length, last: applied.at(-1) ?? null });
    return 0;
  } finally {
    await sql.end();
  }
}

async function runAuditCommand(argv: readonly string[]): Promise<number> {
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const { runAudit } = await import('./audit.js');
  const cfg = loadInstanceConfig();
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_deploy', max: 1 });
  try {
    return await runAudit(argv, sql, (line) => process.stdout.write(`${line}\n`));
  } finally {
    await sql.end();
  }
}
