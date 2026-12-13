// Private known-answer fixtures never enter the extraction prompts. Run the actual
// main turn retrieval against the live index and a transaction-local candidate index.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Db, Sql } from '../core/db.js';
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

export async function compareRecall(sql: Sql, wt: string, head: string, config: Config, now: Date, zone: string) {
  const names = await gitOrThrow(wt, ['ls-tree', '-r', '-z', '--name-only', head], 'candidate files');
  const files = await readBlobs(wt, head, names.toString().split('\0').filter(indexable));
  const rows = indexRows(files, head, now.toISOString());
  const ids = [...files].flatMap(([path, body]) => path.startsWith('people/') ? profileIds(body) : []);
  if (new Set(ids).size !== ids.length) throw new Error('duplicate profile binding');
  const paths = [...new Set([...config.questions.map((q) => q.path), ...config.relationships.flatMap((q) => q.pair)])];
  const prior = await readBlobs(wt, head + '^', paths);
  const bindings = paths.every((path) => {
    const old = profileIds(prior.get(path) ?? '');
    const next = profileIds(files.get(path) ?? '');
    return old.every((id) => next.includes(id)) && (!prior.get(path)?.startsWith('sbrain-mention:') || !next.length);
  });
  const baseline = await scores(sql, config, now, zone);
  const candidate = await sql.begin(async (tx) => {
    await tx`CREATE TEMP TABLE knowledge_files (LIKE public.knowledge_files INCLUDING ALL) ON COMMIT DROP`;
    for (let i = 0; i < rows.length; i += 500) {
      await tx`INSERT INTO pg_temp.knowledge_files ${tx(rows.slice(i, i + 500), 'path', 'section', 'heading', 'text',
        'entity_id', 'scope', 'commit', 'changed_at')}`;
    }
    return scores(tx, config, now, zone);
  });
  return { baseline, candidate, bindings, passed: bindings && candidate.every((s) => s.passed) };
}
