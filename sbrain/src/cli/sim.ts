// `sbrain sim`: the synthetic-world driver for the M0 demo and the scenarios (ROADMAP.md §15.1; issue #12).
//
//   sim say --as <person> --channel <c> [--thread <id>] [--type channel|group|im] [--forwarded-from <name>]
//           [--file <path>]... [--dup] "text"     store a message as source `sim` (orch picks it up)
//   sim tail [-f]                                  print what the sim `chat.send` executor sent (sim_outbox)
//   sim clock [+3h | -30m | reset | show]          dev clock offset (orch's `now` follows it)
//   sim seed [--world <dir>]                       load the synthetic world (entities, agents, owner settings) and
//                                                  build each project's synthetic repo as its mirror
//
// The CLI owns `sim_clock` and nothing else; raw rows go through src/conn/sim.ts, the world through orch.

import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { simSay, type SimFile } from '../conn/sim.js';
import { formatOffset, parseOffset } from '../core/clock.js';
import type { Db, Sql } from '../core/db.js';
import { mirrorDir, seedSyntheticRepo } from '../harness/repo.js';
import { loadWorld, seedWorld } from '../orch/world.js';

export const DEFAULT_WORLD_DIR = fileURLToPath(new URL('../../../fixtures/synthetic/world/', import.meta.url));

export const SIM_USAGE = `usage: sbrain sim <command>
  say --as <person> --channel <c> [--thread <id>] [--type channel|group|im] [--forwarded-from <name>]
      [--file <path>]... [--dup] "text"
  tail [-f]
  clock [+3h|-30m|reset|show]
  seed [--world <dir>]`;

export interface SimIo {
  out: (line: string) => void;
  err: (line: string) => void;
  env: 'dev' | 'prod';
  dataDir?: string;
  /** Where `seed` builds the projects' synthetic repos as mirrors (`<mirrors>/<owner>/<name>`). Unset: not built. */
  mirrorsDir?: string;
  /** Wall clock; the sim offset is added. Injected by tests. */
  wall?: () => Date;
  /** For `tail -f`: aborted to stop following. */
  signal?: AbortSignal;
}

export async function simOffsetMs(sql: Db): Promise<number> {
  const [row] = await sql<{ offset_ms: string }[]>`SELECT offset_ms::text FROM sim_clock WHERE id`;
  return Number(row?.offset_ms ?? 0);
}

export async function simNow(sql: Db, wall: () => Date = () => new Date()): Promise<Date> {
  return new Date(wall().getTime() + (await simOffsetMs(sql)));
}

interface Parsed {
  flags: Map<string, string[]>;
  bools: Set<string>;
  rest: string[];
}

function parseArgs(argv: readonly string[], valued: readonly string[], booleans: readonly string[]): Parsed | string {
  const flags = new Map<string, string[]>();
  const bools = new Set<string>();
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (valued.includes(a)) {
      const v = argv[++i];
      if (v === undefined) return `${a} needs a value`;
      flags.set(a, [...(flags.get(a) ?? []), v]);
    } else if (booleans.includes(a)) {
      bools.add(a);
    } else if (a.startsWith('--') || (a.startsWith('-') && a.length > 1 && !/^-\d/.test(a))) {
      return `unknown option ${a}`;
    } else {
      rest.push(a);
    }
  }
  return { flags, bools, rest };
}

const MIME: Readonly<Record<string, string>> = { '.md': 'text/markdown', '.txt': 'text/plain', '.json': 'application/json',
  '.pdf': 'application/pdf', '.csv': 'text/csv' };

export async function runSim(argv: readonly string[], sql: Sql, io: SimIo): Promise<number> {
  const [cmd, ...args] = argv;
  switch (cmd) {
    case 'say':
      return say(args, sql, io);
    case 'tail':
      return tail(args, sql, io);
    case 'clock':
      return clock(args, sql, io);
    case 'seed':
      return seed(args, sql, io);
    default:
      io.err(SIM_USAGE);
      return 64;
  }
}

async function say(argv: readonly string[], sql: Sql, io: SimIo): Promise<number> {
  const p = parseArgs(argv, ['--as', '--channel', '--thread', '--type', '--forwarded-from', '--file'], ['--dup']);
  if (typeof p === 'string') return usage(io, p);
  const as = p.flags.get('--as')?.[0];
  const channel = p.flags.get('--channel')?.[0];
  const type = p.flags.get('--type')?.[0] ?? 'channel';
  if (!as || !channel || p.rest.length !== 1 || !['channel', 'group', 'im'].includes(type)) return usage(io, 'say needs --as, --channel and one text');
  const at = await simNow(sql, io.wall);
  const files: SimFile[] = [];
  for (const path of p.flags.get('--file') ?? []) {
    files.push({ name: basename(path), mime: MIME[extname(path).toLowerCase()] ?? null, bytes: await readFile(path) });
  }
  const forwarded = p.flags.get('--forwarded-from')?.[0];
  const r = await simSay(sql, {
    as, channel, channelType: type as 'channel' | 'group' | 'im', thread: p.flags.get('--thread')?.[0] ?? null,
    text: p.rest[0] ?? '', at, forwardedFrom: forwarded ? { name: forwarded, date: at } : null, files, dup: p.bools.has('--dup'),
  }, io.dataDir === undefined ? {} : { dataDir: io.dataDir });
  const stored = r.deliveries.filter((d) => d !== null).length;
  io.out(`said ${r.id} in thread ${r.threadKey} at ${at.toISOString()}`
    + ` (${stored} stored${r.deliveries.length > stored ? `, ${r.deliveries.length - stored} duplicate dropped` : ''})`);
  return 0;
}

interface OutboxRow {
  id: string;
  channel: string;
  thread_key: string | null;
  text: string;
  sent_at: Date;
}

export function formatOutbox(r: OutboxRow): string {
  const head = `${r.sent_at.toISOString()} #${r.channel}${r.thread_key === null ? '' : ` [${r.thread_key}]`}:`;
  return [head, ...r.text.split(/\r\n|\r|\n/).map((l) => `  ${l}`)].join('\n');
}

async function tail(argv: readonly string[], sql: Sql, io: SimIo): Promise<number> {
  const p = parseArgs(argv, [], ['-f', '--follow']);
  if (typeof p === 'string' || p.rest.length > 0) return usage(io, typeof p === 'string' ? p : 'tail takes no argument');
  const follow = p.bools.has('-f') || p.bools.has('--follow');
  let last = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const rows = await sql<OutboxRow[]>`
      SELECT id, channel, thread_key, text, sent_at FROM sim_outbox WHERE id > ${last}::uuid ORDER BY id`;
    for (const r of rows) {
      io.out(formatOutbox(r));
      last = r.id;
    }
    if (!follow || io.signal?.aborted) return 0;
    await new Promise((resolve) => setTimeout(resolve, 1000));
    if (io.signal?.aborted) return 0;
  }
}

async function clock(argv: readonly string[], sql: Sql, io: SimIo): Promise<number> {
  const arg = argv[0] ?? 'show';
  if (argv.length > 1) return usage(io, 'clock takes one argument');
  if (arg !== 'show' && io.env !== 'dev') {
    io.err('sim clock only moves in dev (SBRAIN_ENV=dev)');
    return 78;
  }
  if (arg === 'reset') {
    await sql`INSERT INTO sim_clock (id, offset_ms) VALUES (true, 0)
              ON CONFLICT (id) DO UPDATE SET offset_ms = 0, updated_at = now()`;
  } else if (arg !== 'show') {
    const ms = parseOffset(arg);
    if (ms === null) return usage(io, `not an offset: ${arg} (try +3h, -30m, +1d)`);
    await sql`INSERT INTO sim_clock (id, offset_ms) VALUES (true, ${ms})
              ON CONFLICT (id) DO UPDATE SET offset_ms = sim_clock.offset_ms + EXCLUDED.offset_ms, updated_at = now()`;
  }
  const offset = await simOffsetMs(sql);
  io.out(`sim clock ${formatOffset(offset)}: now ${(await simNow(sql, io.wall)).toISOString()}`);
  return 0;
}

async function seed(argv: readonly string[], sql: Sql, io: SimIo): Promise<number> {
  const p = parseArgs(argv, ['--world'], []);
  if (typeof p === 'string' || p.rest.length > 0) return usage(io, typeof p === 'string' ? p : 'seed takes no argument');
  const dir = p.flags.get('--world')?.[0] ?? DEFAULT_WORLD_DIR;
  const world = await loadWorld(dir);
  const r = await seedWorld(sql, world);
  io.out(`seeded ${r.people} people, ${r.projects} projects, ${r.conversations} conversations, ${r.agents} agents;`
    + ` owner settings set: ${r.ownerSettings.length === 0 ? 'none (already set)' : r.ownerSettings.join(', ')}`);
  // Each project's synthetic repo (fixtures/synthetic/repos/<name>) becomes its base clone, which the Lead's worktree
  // and its lead/<project> commits live in: built when missing, never rebuilt (every `dev up` seeds, D-274).
  if (io.mirrorsDir !== undefined) {
    for (const project of world.world.projects) {
      if (project.repo === null) continue;
      const fixture = join(dir, '..', 'repos', project.repo.split('/')[1] ?? '');
      if (!existsSync(fixture)) continue;
      const built = await seedSyntheticRepo(fixture, mirrorDir(io.mirrorsDir, project.repo));
      io.out(`mirror ${project.repo}: ${built.files} files at ${built.commit.slice(0, 12)} (${built.status})`);
    }
  }
  return 0;
}

function usage(io: SimIo, why: string): number {
  io.err(`${why}\n${SIM_USAGE}`);
  return 64;
}
