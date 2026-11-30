// `sbrain <command>`: the owner/ops CLI (ARCHITECTURE.md §13.1, §13.4). So far: `migrate`, `audit` and `telegram login`.

import { createLogger } from '../core/log.js';
import type { EntryMain } from '../core/entry.js';

const log = createLogger('cli');

const USAGE = `usage: sbrain <command>

units:     gate | llmproxy | orch | runner | cockpit | conn <source>
commands:  migrate     apply pending SQL migrations (credential: db-url)
           audit verify [--anchor <seq>:<hash>]   check the audit hash chain; exit 1 if broken
           audit head [--as-of <time>]            print the chain head {seq, hash, at} to anchor off-box
           telegram login   log in to your Telegram account once, for a telegram_user source (D-127). Reads
                            TELEGRAM_API_ID / TELEGRAM_API_HASH (my.telegram.org), asks for the phone, the code and
                            the 2FA password, and writes SBRAIN_TELEGRAM_SESSION_FILE (mode 0600)
           help`;

export const main: EntryMain = async (argv) => {
  const [command] = argv;
  switch (command) {
    case 'migrate':
      return runMigrate();
    case 'audit':
      return runAuditCommand(argv.slice(1));
    case 'telegram':
      if (argv[1] === 'login' && argv.length === 2) return runTelegramLogin();
      process.stderr.write(`${USAGE}\n`);
      return 64;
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

async function runTelegramLogin(): Promise<number> {
  const { loadInstanceConfig } = await import('../core/config.js');
  const { apiCredentialsFromEnv } = await import('../conn/telegram/session.js');
  const { telegramLogin } = await import('../conn/telegram/login.js');
  const { createInterface } = await import('node:readline/promises');
  const { Writable } = await import('node:stream');
  const cfg = loadInstanceConfig();
  const creds = apiCredentialsFromEnv();
  let muted = false;
  const echo = new Writable({
    write(chunk: Buffer, _enc, cb) {
      if (!muted) process.stdout.write(chunk);
      cb();
    },
  });
  const rl = createInterface({ input: process.stdin, output: echo, terminal: process.stdin.isTTY });
  try {
    const userId = await telegramLogin({
      ...creds,
      sessionFile: cfg.telegramSessionFile,
      io: {
        async ask(question, hidden) {
          // In a terminal readline redraws the line when it starts reading, so a prompt written before
          // rl.question() is wiped: the visible prompt goes through readline; a hidden answer mutes the echo after it.
          for (;;) {
            if (hidden) process.stdout.write(question);
            muted = hidden;
            let answer: string;
            try {
              answer = (await rl.question(hidden ? '' : question)).trim();
            } finally {
              muted = false;
              if (hidden) process.stdout.write('\n');
            }
            if (answer !== '') return answer;
          }
        },
        say: (line) => process.stdout.write(`${line}\n`),
      },
    });
    process.stdout.write(`Logged in. Session written to ${cfg.telegramSessionFile} (mode 0600).\n`
      + `Authorize the source with account_ref '${userId}' (connector 'telegram_user', directions {in}), then run sbrain conn <source>.\n`);
    return 0;
  } finally {
    rl.close();
  }
}
