// Minimal structured logger: one JSON object per line on stderr (journald picks it up).
// Placeholder for pino (ARCHITECTURE.md §2.2). Rule from §13.1: log ids, hashes and counts only, never content.

export type LogFields = Readonly<Record<string, string | number | boolean | null>>;
type Level = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
}

export function createLogger(unit: string): Logger {
  const write = (level: Level, msg: string, fields?: LogFields): void => {
    process.stderr.write(`${JSON.stringify({ t: new Date().toISOString(), level, unit, msg, ...fields })}\n`);
  };
  return {
    debug: (msg, fields) => write('debug', msg, fields),
    info: (msg, fields) => write('info', msg, fields),
    warn: (msg, fields) => write('warn', msg, fields),
    error: (msg, fields) => write('error', msg, fields),
  };
}
