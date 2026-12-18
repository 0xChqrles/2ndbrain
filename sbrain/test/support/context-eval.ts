// The project context's synthetic evaluation (D-437): one project, Kestrel, whose facts are spread over its
// repository's docs and commits, its memory files, a person's profile, Slack messages (one channel routed to the
// project, others only naming it), a decision and an open question consolidated in the journal, a claim, an open
// commitment, a past session's note and a Lead conversation whose note is not written yet. A second project, Osprey,
// holds facts that must stay out. QUESTIONS are 15 things a colleague would ask; each lists the facts its answer needs,
// as words the context must hold.
//
// Everything is synthetic: names, companies, messages. `seedContextEval` builds it on a database and in two git
// repositories; `scoreContext` reports which facts a context holds. Run alone, it prints the report:
//   SBRAIN_TEST_DATABASE_URL=… npx tsx test/support/context-eval.ts [--print]
// (--print also prints the context itself). test/context.test.ts asserts every fact is there.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Sql } from '../../src/core/db.js';
import { m0Registry } from '../../src/gate/actions.js';
import { openSession } from '../../src/gate/gateway.js';
import { ensureKnowledgeRepo } from '../../src/harness/knowledge.js';
import { buildProjectContext } from '../../src/orch/context.js';
import { reindex } from '../../src/orch/knowledge.js';
import { appendMessage, openThread } from '../../src/orch/threads.js';

export const NOW = new Date('2026-12-18T10:00:00Z');
export const ZONE = 'UTC';
export const REPO = 'example-org/kestrel';

export interface Question { q: string; facts: string[]; where: string }

export const QUESTIONS: readonly Question[] = [
  { q: 'What does Kestrel actually do?', facts: ['ingests sensor readings from field stations'], where: 'repo README' },
  { q: 'How often does the worker write to the warehouse?', facts: ['every 30 seconds'], where: 'repo docs/architecture.md' },
  { q: 'Where is the data stored, and is space a problem?', facts: ['DuckDB files on the shared volume', 'volume fills by February'],
    where: 'repo docs/architecture.md, a risk claim' },
  { q: 'How do I deploy it?', facts: ['kestrel-deploy', 'release branch'], where: 'repo docs/deploy.md' },
  { q: 'What changed in the code lately?', facts: ['Flush the batch worker on shutdown'], where: 'repo commits' },
  { q: 'When is v3 due, and how much does it matter?', facts: ['2027-01-20', 'top priority this month'], where: 'PROJECT.md, MEMORY.md' },
  { q: 'Who is the pilot customer and when does their contract renew?', facts: ['Bluefin Labs', 'renews in March'],
    where: 'projects/kestrel/customers.md' },
  { q: 'Who runs ops, and where are they?', facts: ['Priya Raman', 'based in Lisbon'], where: 'PROJECT.md, people/priya-raman.md' },
  { q: 'Is staging back up?', facts: ['missing the intermediate certificate'], where: 'Slack #kestrel (routed)' },
  { q: 'What does Bluefin Labs want, by when, and do I owe them anything?', facts: ['CSV export', 'January 15', 'Send Bluefin Labs the export spec'],
    where: 'Slack #eng-general (names it), a commitment' },
  { q: 'How far did the load test go?', facts: ['4,000 readings per second'], where: 'Slack #perf (names it)' },
  { q: 'Do we still take MQTT?', facts: ['drop MQTT', 'HTTPS only from v3'], where: 'the journal decision and its original message' },
  { q: 'Who owns on-call after January?', facts: ['on-call rotation after January'], where: 'the journal open question' },
  { q: 'What did we find about the duplicate readings, and is the backfill done?', facts: ['retry path', 'backfill for Dec 10-12 is still to run'],
    where: 'a past session note' },
  { q: 'How long do we keep raw readings?', facts: ['kept 90 days'], where: 'a Lead conversation without a note yet' },
];

/** Facts of the other project: never in Kestrel's context. */
export const ABSENT: readonly string[] = ['Redis streams', 'Osprey billing freeze'];

export interface Score { found: number; total: number; rows: { q: string; where: string; missing: string[] }[]; leaked: string[] }

export function scoreContext(text: string): Score {
  const flat = text.replace(/\s+/g, ' ');
  const rows = QUESTIONS.map((x) => ({ q: x.q, where: x.where, missing: x.facts.filter((f) => !flat.includes(f)) }));
  return { found: rows.filter((r) => r.missing.length === 0).length, total: rows.length, rows, leaked: ABSENT.filter((f) => flat.includes(f)) };
}

export function renderScore(s: Score): string {
  return [...s.rows.map((r, i) => `${String(i + 1).padStart(2)}. ${r.missing.length ? 'MISSING' : 'present'}  ${r.q}  [${r.where}]`
    + (r.missing.length ? `\n      missing: ${r.missing.map((m) => `"${m}"`).join(', ')}` : '')),
  `${s.found}/${s.total} questions have every fact in the context${s.leaked.length ? `; LEAKED from another project: ${s.leaked.join(', ')}` : '; nothing of the other project'}`,
  ].join('\n');
}

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=Dana Field', '-c', 'user.email=dana@example.test', '-c', 'commit.gpgsign=false', ...args],
    { encoding: 'utf8' }).trim();
}
export function put(dir: string, rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}
export function commit(dir: string, message: string, date = '2026-12-10T12:00:00Z'): string {
  git(dir, 'add', '-A');
  execFileSync('git', ['-C', dir, '-c', 'user.name=Dana Field', '-c', 'user.email=dana@example.test', '-c', 'commit.gpgsign=false',
    'commit', '-q', '--allow-empty', '-m', message], { env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
  return git(dir, 'rev-parse', 'HEAD');
}

export interface Seeded { knowledgeDir: string; mirrorsDir: string; projectId: string; ids: Record<string, string> }

/** The fixture, on `sql` (a migrated database) and under `root` (an empty directory). */
export async function seedContextEval(sql: Sql, root: string): Promise<Seeded> {
  const knowledgeDir = join(root, 'knowledge');
  const mirrorsDir = join(root, 'mirrors');
  const ids: Record<string, string> = {};

  // The database: agents, the projects, sources, people.
  await sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('main', 'main', 'agent', '{}', ${'0'.repeat(64)}),
    ('pl:kestrel', 'lead', 'agent', '{}', ${'0'.repeat(64)}), ('pl:osprey', 'lead', 'agent', '{}', ${'0'.repeat(64)})
    ON CONFLICT (id) DO NOTHING`;
  const person = async (key: string, name: string, account: string): Promise<string> => {
    const [r] = await sql<{ id: string }[]>`INSERT INTO entities (kind, name, status) VALUES ('person', ${name}, 'unverified') RETURNING id::text`;
    await sql`INSERT INTO entity_aliases (entity_id, alias_kind, value) VALUES (${r!.id}, 'slack_user', ${account})`;
    ids[key] = r!.id;
    return r!.id;
  };
  const priya = await person('priya', 'priya.r', 'U0PRIYA');
  const tomasz = await person('tomasz', 'tomasz.w', 'U0TOMASZ');
  const marta = await person('marta', 'marta.i', 'U0MARTA');
  const project = async (name: string, repo: string | null, stakeholders: string[]): Promise<string> => {
    const [r] = await sql<{ id: string }[]>`INSERT INTO entities (kind, name, status, attrs)
      VALUES ('project', ${name}, 'active', ${sql.json({ handle: name, lead: `pl:${name}`, repo, domain: 'work', stakeholders })}) RETURNING id::text`;
    await sql`INSERT INTO entity_aliases (entity_id, alias_kind, value) VALUES (${r!.id}, 'project', ${name})`;
    return r!.id;
  };
  const projectId = await project('kestrel', REPO, [marta]);
  const ospreyId = await project('osprey', null, []);
  await sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by) VALUES
    ('slack-work', 'slack', 'T0', 'work', ARRAY['in', 'out'], 'active', 'test')`;

  let n = 0;
  const msg = async (key: string, m: { author: string | null; at: string; text: string; conv: string; title: string; thread?: string;
    projectId?: string; owner?: boolean }): Promise<void> => {
    const object = `${m.conv}:${++n}`;
    const [r] = await sql<{ id: string }[]>`
      INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, author_id, text, content_hash,
        origin, project_id)
      VALUES ('slack-work', 'work', ${m.owner ? 'out' : 'in'}, ${object}, 1, ${m.at}, ${m.thread ?? object}, ${m.author}, ${m.text}, '\x01',
        ${m.owner ? 'owner' : 'external'}, ${m.projectId ?? null}) RETURNING id::text`;
    await sql`INSERT INTO event_stages (event_id, stage, result) VALUES (${r!.id}, 'normalize', ${sql.json({ kind: 'message',
      conversation: { key: m.conv, type: 'channel', title: m.title }, author: null, mentions_owner: false, badges: [],
      forwarded: null, attachments: [], invalidated: [] })})`;
    ids[key] = r!.id;
  };
  // Routed to the project (the #kestrel channel's rule): they need not name it.
  const kestrel = { conv: 'slack:T0:C0KES', title: '#kestrel', projectId, thread: 'slack:T0:C0KES:cert' };
  await msg('stagingDown', { ...kestrel, author: priya, at: '2026-12-16T08:10:00Z', text: 'Staging is down since the cert rotation, on it.' });
  await msg('stagingFixed', { ...kestrel, author: priya, at: '2026-12-16T09:40:00Z',
    text: 'Fixed: the new cert was missing the intermediate certificate. Staging is green again.' });
  // Elsewhere, naming it.
  await msg('bluefin', { conv: 'slack:T0:C0GEN', title: '#eng-general', author: tomasz, at: '2026-12-15T14:00:00Z',
    text: 'Bluefin Labs asked for a CSV export from Kestrel, they need it by January 15.' });
  await msg('loadtest', { conv: 'slack:T0:C0PERF', title: '#perf', author: marta, at: '2026-12-14T17:30:00Z',
    text: 'Kestrel load test: 4,000 readings per second sustained before the batch worker started to lag.' });
  // The decision, in a thread that does not name the project; the journal entry below does.
  await msg('mqttAsk', { conv: 'slack:T0:C0GEN', title: '#eng-general', thread: 'slack:T0:C0GEN:mqtt', author: tomasz, at: '2026-12-15T10:00:00Z',
    text: 'Do we keep the MQTT listener for the field stations in v3?' });
  await msg('mqttDecision', { conv: 'slack:T0:C0GEN', title: '#eng-general', thread: 'slack:T0:C0GEN:mqtt', author: null, owner: true,
    at: '2026-12-15T10:12:00Z', text: "No, let's drop MQTT. HTTPS only from v3, the stations all speak it now." });
  await msg('oncall', { conv: 'slack:T0:C0GEN', title: '#eng-general', author: priya, at: '2026-12-16T11:00:00Z',
    text: 'I am off the rota from February, someone needs to pick up the pager.' });
  // The other project.
  await msg('osprey', { conv: 'slack:T0:C0OSP', title: '#osprey', projectId: ospreyId, author: tomasz, at: '2026-12-16T12:00:00Z',
    text: 'Osprey moves its queue to Redis streams next sprint.' });

  // A risk claim and an open commitment of the project; one of the other project.
  const gate = { registry: m0Registry(), timeZone: ZONE };
  const s = await openSession(sql, gate, { agentId: 'pl:kestrel', domain: 'work', originChannel: 'cli' });
  await sql`SELECT claim_insert('gate:agent', ${sql.json({ session_id: s.id, kind: 'risk', status: 'proposed', author: 'pl:kestrel', domain: 'work',
    project_id: projectId, text: 'At the current growth the shared DuckDB volume fills by February.' })})`;
  const o = await openSession(sql, gate, { agentId: 'pl:osprey', domain: 'work', originChannel: 'cli' });
  await sql`SELECT claim_insert('gate:agent', ${sql.json({ session_id: o.id, kind: 'decision', status: 'proposed', author: 'pl:osprey', domain: 'work',
    project_id: ospreyId, text: 'Osprey billing freeze until the audit ends.' })})`;
  await sql`INSERT INTO commitments (side, text, due_at, dated, domain, counterparty_text, project_id)
    VALUES ('me', 'Send Bluefin Labs the export spec', '2026-12-22T17:00:00Z', true, 'work', 'Bluefin Labs', ${projectId})`;

  // A Lead conversation on the project, closed yesterday, whose note is not written yet.
  const t = await openThread(sql, { agentId: 'pl:kestrel', surface: 'app', mode: 'discuss', domain: 'work', projectId,
    openedAt: new Date('2026-12-17T15:00:00Z') });
  await appendMessage(sql, t, { author: 'owner', text: 'What is our retention on raw readings?', at: new Date('2026-12-17T15:00:00Z') });
  await appendMessage(sql, t, { author: 'agent', text: 'Raw readings are kept 90 days; the daily aggregates are kept forever (retention.sql).',
    at: new Date('2026-12-17T15:01:00Z') });
  await sql`UPDATE threads SET closed_at = '2026-12-17T15:30:00Z' WHERE id = ${t}`;
  ids['leadThread'] = t;

  // The project's repository (a plain repository serves as a mirror, as the synthetic world's do).
  const repo = join(mirrorsDir, 'example-org', 'kestrel');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  put(repo, 'README.md', '# Kestrel\n\nKestrel ingests sensor readings from field stations into the warehouse.\n\nRun `make dev`; test with `make check`.\n');
  put(repo, 'docs/architecture.md', '# Architecture\n\nReadings land in a Postgres queue table; a batch worker writes them every 30 seconds.\n'
    + 'Storage is DuckDB files on the shared volume, partitioned by station and day.\n');
  put(repo, 'src/worker.ts', 'export const BATCH_SECONDS = 30;\n');
  commit(repo, 'Initial import', '2026-11-02T09:00:00Z');
  put(repo, 'docs/deploy.md', '# Deploy\n\nDeploys go out from the release branch through the `kestrel-deploy` workflow; staging is kestrel-stg.\n');
  commit(repo, 'Document the deploy', '2026-12-01T09:00:00Z');
  put(repo, 'src/worker.ts', 'export const BATCH_SECONDS = 30;\nexport const FLUSH_ON_SHUTDOWN = true;\n');
  commit(repo, 'Flush the batch worker on shutdown', '2026-12-12T09:00:00Z');

  // knowledge/.
  if (ensureKnowledgeRepo(knowledgeDir, { projects: ['kestrel', 'osprey'] }).error) throw new Error('knowledge repo');
  put(knowledgeDir, 'SOUL.md', '# Soul\n\nWarm, brief, exact.\n');
  put(knowledgeDir, 'USER.md', '# The owner\n\n## Essentials\n\nDana Field. Engineering lead. Prefers short, direct answers.\n\n## History\n\nLong past.\n');
  put(knowledgeDir, 'MEMORY.md', '# Memory\n\n## Now\n\n- Kestrel v3 is the top priority this month.\n\n## Dormant\n\n- The old dashboard.\n');
  put(knowledgeDir, 'projects/kestrel/PROJECT.md', '# Kestrel\nsbrain-alias: kestrel-ingest\n\nThe sensor ingest service.\n\n## Now\n\n'
    + '- v3 release targeted for 2027-01-20.\n- Priya Raman runs ops.\n\n## Dormant\n');
  put(knowledgeDir, 'projects/kestrel/customers.md', '# Customers\n\nBluefin Labs is the pilot customer; their contract renews in March.\n');
  put(knowledgeDir, 'projects/osprey/PROJECT.md', '# Osprey\n\nThe billing service.\n\n## Now\n\n- Osprey billing freeze.\n');
  put(knowledgeDir, 'people/priya-raman.md', `sbrain-entity: ${priya}\n# Priya Raman\n\n## Essentials\n\nSRE, based in Lisbon.\n\n## History\n\n- Joined in 2025.\n`);
  put(knowledgeDir, 'people/marta-ilves.md', `sbrain-entity: ${marta}\n# Marta Ilves\n\nPerformance engineer.\n`);
  put(knowledgeDir, 'people/tomasz-wierzbicki.md', `sbrain-entity: ${tomasz}\n# Tomasz Wierzbicki\n\nAccount manager.\n`);
  put(knowledgeDir, 'people/omar-haddad.md', '# Omar Haddad\n\nA neighbour. Lends the ladder.\n');
  // The consolidated day: the decision (recorded) and the open question.
  put(knowledgeDir, 'journal/2026/2026-12-15.md', ['# 2026-12-15', '',
    '## observation through archive',
    `- The owner decided Kestrel drops MQTT ingestion: HTTPS only from v3. · evidence ${ids['mqttDecision']} ${ids['mqttAsk']} · state `
      + JSON.stringify({ nature: 'decision', subject: 'projects/kestrel/PROJECT.md', by: 'owner' }), ''].join('\n'));
  put(knowledgeDir, 'journal/2026/2026-12-16.md', ['# 2026-12-16', '',
    '## situation through open',
    `- Kestrel needs someone on the on-call rotation after January: Priya leaves the rota. · evidence ${ids['oncall']} · state `
      + JSON.stringify({ nature: 'question', subject: 'projects/kestrel/PROJECT.md', by: 'Priya Raman', waits: 'the owner names someone' }), ''].join('\n'));
  // A past session on the project, its note committed.
  put(knowledgeDir, 'projects/kestrel/notes/2026-12-17/mission-dupes.md', '# Duplicate readings\n\n'
    + 'Traced the duplicate readings to the retry path in the worker; the fix merged. The backfill for Dec 10-12 is still to run.\n');
  commit(knowledgeDir, 'kestrel memory', '2026-12-17T20:00:00Z');
  await reindex(sql, knowledgeDir);
  return { knowledgeDir, mirrorsDir, projectId, ids };
}

// Run alone: build the fixture on a scratch database, print the report.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { freshDb } = await import('./db.js');
  const db = await freshDb();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-context-eval-')));
  try {
    const s = await seedContextEval(db.sql, root);
    const c = await buildProjectContext({ sql: db.sql, knowledgeDir: s.knowledgeDir, mirrorsDir: s.mirrorsDir, now: NOW, timeZone: ZONE }, 'kestrel');
    if (process.argv.includes('--print')) process.stdout.write(`${c.text}\n\n`);
    const score = scoreContext(c.text);
    process.stdout.write(`${renderScore(score)}\ncontext: ${Buffer.byteLength(c.text)} bytes, sha256 ${c.hash.slice(0, 12)}\n`);
    process.exitCode = score.found === score.total && score.leaked.length === 0 ? 0 : 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
    await db.drop();
  }
}
