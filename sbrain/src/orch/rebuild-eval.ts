// Private known-answer fixtures never enter the extraction prompts. Run the actual
// main turn retrieval against the live index and a transaction-local candidate index.
// The transaction-local index (withIndex, withIndexAt) is shared with the cockpit's recall inspector (issue #103): a
// temporary `knowledge_files` shadows the live one for the queries of that transaction only (pg_temp comes first in
// the search path), so turnRecall reads another revision without a second store and without touching the live index.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Db, Sql, TxSql } from '../core/db.js';
import { profileIds } from '../harness/knowledge.js';
import { gitOrThrow, indexable, indexRows, readBlobs } from './knowledge.js';
import { pairPath } from './relationships.js';
import { turnRecall } from './recall.js';

const profile = z.string().regex(/^people\/[^/]+\.md$/);
const question = z.object({
  question: z.string().trim().min(1), expected: z.array(z.string().trim().min(1)).min(1),
  absent: z.array(z.string().trim().min(1)).default([]),
});
export const rebuildConfig = z.object({
  broadcasts: z.boolean(),
  mail: z.enum(['all', 'selective', 'correspondence']).default('all'),
  requiredSources: z.array(z.string().min(1)).default([]),
  questions: z.array(question.extend({ path: profile })).min(1),
  relationships: z.array(question.extend({ pair: z.tuple([profile, profile]) })).default([]),
});
type Config = z.infer<typeof rebuildConfig>;

const fold = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
async function scores(sql: Db, config: Config, now: Date, zone: string) {
  const values = [];
  for (const q of [...config.questions, ...config.relationships]) {
    const path = 'pair' in q ? pairPath(q.pair) : q.path;
    const prefix = 'pair' in q ? 'pair:' : 'profile:';
    const turn = await turnRecall(sql, { text: q.question, domain: 'personal', threadId: randomUUID(),
      messageId: randomUUID(), agentId: 'main', pack: [], clock: { now, zone } });
    const section = turn.block.split('[file ' + path + ']\n')[1]?.split(/\n(?:\[file |<\/profiles>)/)[0] ?? '';
    const body = fold(section);
    const recalled = turn.ids.some((id) => id.startsWith(prefix + path + ':'));
    const matches = q.expected.filter((term) => body.includes(fold(term))).length;
    const passed = recalled && matches === q.expected.length && !q.absent.some((term) => body.includes(fold(term)));
    values.push({ recalled, matches, total: q.expected.length, passed });
  }
  return values;
}

/** The indexable files of the repository `dir` at commit `rev`, by path (what a full reindex at `rev` would read). */
export async function filesAt(dir: string, rev: string): Promise<Map<string, string>> {
  const names = await gitOrThrow(dir, ['ls-tree', '-r', '-z', '--name-only', rev], 'candidate files');
  return readBlobs(dir, rev, names.toString().split('\0').filter(indexable));
}

/**
 * Runs `fn` with `rows` as the session's `knowledge_files`: a temporary table that shadows the live one, dropped
 * before `fn`'s result is returned. On a pool: in a transaction of its own. Inside a transaction: under a savepoint,
 * so the caller can run it more than once and still read the live index afterwards.
 */
export async function withIndex<T>(sql: Sql | TxSql, rows: ReturnType<typeof indexRows>, fn: (tx: TxSql) => Promise<T>): Promise<T> {
  const run = async (tx: TxSql): Promise<T> => {
    await tx`CREATE TEMP TABLE knowledge_files (LIKE public.knowledge_files INCLUDING ALL) ON COMMIT DROP`;
    for (let i = 0; i < rows.length; i += 500) {
      await tx`INSERT INTO pg_temp.knowledge_files ${tx(rows.slice(i, i + 500), 'path', 'section', 'heading', 'text',
        'entity_id', 'scope', 'commit', 'changed_at')}`;
    }
    // A prepared lookup on a reused connection can still target the live
    // table after a fresh temporary one shadows it. Re-resolve on this session.
    await tx`DISCARD PLANS`;
    const out = await fn(tx);
    await tx`DROP TABLE pg_temp.knowledge_files`;
    return out;
  };
  return 'savepoint' in sql ? sql.savepoint(run) as Promise<T> : sql.begin(run) as Promise<T>;
}

/**
 * Runs `fn` against the index of the repository `dir` at commit `rev` (withIndex). `time` stamps every row's
 * `changed_at`, as a full reindex at that commit does with its commit time.
 */
export async function withIndexAt<T>(sql: Sql | TxSql, dir: string, rev: string, time: string,
  fn: (tx: TxSql, files: Map<string, string>) => Promise<T>): Promise<T> {
  const files = await filesAt(dir, rev);
  return withIndex(sql, indexRows(files, rev, time), (tx) => fn(tx, files));
}

export async function compareRecall(sql: Sql, wt: string, head: string, config: Config, now: Date, zone: string,
  identities?: { redirects: Map<string, string>; resolved: Set<string> }) {
  const canonical = (path: string) => identities?.redirects.get(path) ?? path;
  const files = await filesAt(wt, head);
  const rows = indexRows(files, head, now.toISOString());
  const ids = [...files].flatMap(([path, body]) => path.startsWith('people/') ? profileIds(body) : []);
  if (new Set(ids).size !== ids.length) throw new Error('duplicate profile binding');
  const paths = [...new Set([...config.questions.map((q) => q.path), ...config.relationships.flatMap((q) => q.pair)])];
  const prior = await readBlobs(wt, head + '^', paths);
  const bindings = paths.every((path) => {
    const old = profileIds(prior.get(path) ?? '');
    const next = profileIds(files.get(canonical(path)) ?? '');
    return old.every((id) => next.includes(id)) && (!prior.get(path)?.startsWith('sbrain-mention:') || !next.length
      || identities?.resolved.has(path));
  });
  const baseline = await scores(sql, config, now, zone);
  // Only the candidate follows reviewed redirects. Keep the original questions and the live baseline intact.
  const redirected: Config = { ...config,
    questions: config.questions.map((q) => ({ ...q, path: canonical(q.path) })),
    relationships: config.relationships.map((q) => ({ ...q, pair: [canonical(q.pair[0]), canonical(q.pair[1])] })),
  };
  const candidate = await withIndex(sql, rows, (tx) => scores(tx, redirected, now, zone));
  return { baseline, candidate, bindings, passed: bindings && candidate.every((s) => s.passed) };
}
