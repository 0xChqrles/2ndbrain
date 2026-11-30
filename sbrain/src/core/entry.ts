// Shared shape of every `sbrain <entrypoint>` module. Kept dependency-free: src/main.ts imports it statically,
// so whatever it imports is loaded by every unit, including the untrusted runner.

/** An entrypoint receives the arguments after its name and resolves to a process exit code. */
export type EntryMain = (argv: readonly string[]) => Promise<number>;

export const UNITS = ['gate', 'llmproxy', 'orch', 'runner', 'cockpit', 'conn', 'serve'] as const;
export type Unit = (typeof UNITS)[number];
