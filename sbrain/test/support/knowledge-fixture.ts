// Synthetic knowledge instances for the explorer and recall inspector tests (issue #103). One call builds a temporary
// knowledge repository (git, with dated commits by sbrain and by the owner), the database rows its files cite, and the
// search index (`reindex`), the way the running system leaves them:
//   release       the issue's example: a project decision ("release moved to June") citing a message that only
//                 proposed June, a later note recording July as agreed; namesakes, a mention-only profile, a renamed
//                 person, a person with two linked accounts, a third-party report and a relationship file (written by
//                 orch/relationships.ts storePairs), erased and unavailable citations, a compact citation, a claim
//                 lineage corrected by the owner, a journal day with archived / active / open entries, a session
//                 archive, an owner conversation whose recorded turn recalled ids (orch/recall.ts turnRecall), and an
//                 unpublished rebuild candidate (`<dataDir>/rebuild/status.json` and its worktree);
//   empty         the boot layout only (harness/knowledge.ts ensureKnowledgeRepo), no rows;
//   project-only  only `projects/<slug>/` files and one source of its own;
//   multilingual  French and English, Japanese and Greek scripts, accents, the same display name for two people on
//                 two apps, one person under two spellings.
// Every name, address and text is invented. Rows are synthetic (`domain = 'synthetic'`, every source synthetic), so
// memory_search sees them with no scope (the owner) and with the main agent's synthetic session scope alike.
// Erasure is shown both ways a record can be gone: a row with `erased_at` set and its text wiped, and an event
// deleted by the real `forget` (gate/forget.ts), which leaves only its id in the `memory.forget` audit row. The
// fixture writes nothing outside its temporary directory; the caller drops the database (`freshDb().drop()`).

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { KnowledgeDeps } from '../../src/cockpit/web/knowledge/context.js';
import type { Sql } from '../../src/core/db.js';
import { sha256 } from '../../src/core/hash.js';
import { gateRegistry } from '../../src/gate/actions.js';
import { forget } from '../../src/gate/forget.js';
import { openSession, type GateDeps } from '../../src/gate/gateway.js';
import { ensureKnowledgeRepo } from '../../src/harness/knowledge.js';
import { COMMIT_IDENTITY, reindex } from '../../src/orch/knowledge.js';
import { threadPack } from '../../src/orch/pack.js';
import { turnRecall } from '../../src/orch/recall.js';
import { pairPath, storePairs, type Pair } from '../../src/orch/relationships.js';
import { appendMessage, openThread } from '../../src/orch/threads.js';

export type KnowledgeVariant = 'release' | 'empty' | 'project-only' | 'multilingual';

/** An owner commit: any author email other than `sbrain@localhost` is the owner's (orch/curator.ts ownerEdits). */
export const OWNER_IDENTITY = ['-c', 'user.name=Owner', '-c', 'user.email=owner@example.test', '-c', 'commit.gpgsign=false'];

/** The fixture's clock: pass it as `deps.now` and to turnRecall so journal and today blocks are stable. */
export const FIXTURE_NOW = new Date('2026-12-10T09:00:00Z');
export const FIXTURE_ZONE = 'Europe/Paris';

/** What every variant returns. */
export interface FixtureBase {
  variant: KnowledgeVariant;
  sql: Sql;
  /** Temporary root (removed by cleanup); holds `knowledge/` and `data/`. */
  root: string;
  /** The knowledge repository (git). */
  dir: string;
  /** The instance data directory (`<dataDir>/rebuild/status.json` in `release`). */
  dataDir: string;
  /** The live HEAD after the fixture's last commit; knowledge_index.head equals it. */
  head: string;
  /** FIXTURE_NOW and FIXTURE_ZONE. */
  now: Date;
  timeZone: string;
  gate: GateDeps;
  /** KnowledgeDeps for the section's handlers: this sql, gate, clock, repository and data directory. */
  deps(): KnowledgeDeps;
  /** Removes the temporary directory (the database is the caller's to drop). */
  cleanup(): void;
}

export interface ReleaseFixture extends FixtureBase {
  variant: 'release';
  project: { slug: 'aurora'; entityId: string };
  sources: { slack: 'slack-demo'; mail: 'mail-demo'; whatsapp: 'whatsapp-demo' };
  /** Entity ids (all kind `person`, each with one alias). */
  entities: {
    /** "Sam Rivera" on Slack (Aurora product manager): bound by people/sam-rivera.md. */
    samA: string;
    /** "Sam Rivera" by email (a different person, the tax accountant): bound by people/sam-rivera-2.md. */
    samB: string;
    /** Now named "Alex Martin"; people/alex-moreau.md is still titled "Alex Moreau". */
    alex: string;
    /** "Lina Park" on Slack (first binding of people/lina-park.md). */
    linaSlack: string;
    /** "Lina P." on WhatsApp (second binding of people/lina-park.md). */
    linaWhatsapp: string;
    /** An older "Lina Park" record merged into linaSlack (`merged_into`); bound by no profile. */
    linaMerged: string;
  };
  events: {
    /** E1, Slack, 2026-11-18: Sam *proposes* June. Cited by the PROJECT.md decision "Release moved to June". */
    proposedJune: string;
    /** E2, Slack, 2026-12-02: Alex says July is agreed. Cited by the note and PROJECT.md (second commit). */
    agreedJuly: string;
    /** Erased in place: `erased_at` set, text NULL. Cited by people/sam-rivera.md. */
    erased: string;
    /** Deleted by gate/forget.ts `forget`: no row; its id is the target of a `memory.forget` audit row. Cited by people/sam-rivera.md. */
    forgotten: string;
    /** Same thread_key as E1 and E2, around them (neighbours, in time order). */
    context: string[];
    /** Sam's message naming Noa Keller: the anchor of the mention-only profile. */
    mention: string;
    /** Sam's private report about Lina (the `[indirect · Sam Rivera]` line and the `reported` relationship entry). */
    report: string;
    /** Lina and Sam exchanging on the QA plan (the `observed` entry): [Lina's ask, Sam's reply]. */
    exchange: [string, string];
    /** samB's email (the namesake's only evidence). */
    namesake: string;
    /** Lina's WhatsApp message and Sam's QA message of 2026-12-08 (the journal's evidence). */
    journal: { badge: string; qaClosed: string };
    /** An event on FIXTURE_NOW's local day (turnRecall's `<today>` block). */
    today: string;
  };
  /** A random uuid cited by people/sam-rivera.md and found nowhere in the database. */
  unavailableId: string;
  /** The compact citation (`· evidence <id> (+2 in file)`) on people/sam-rivera.md: the line text and the id shown. */
  compact: { path: string; line: string; id: string };
  profiles: {
    /** people/sam-rivera.md, "Sam Rivera", bound to samA. */
    samA: string;
    /** people/sam-rivera-2.md, "Sam Rivera" too, bound to samB (namesake). */
    samB: string;
    /** people/noa-keller.md: `sbrain-mention:` only. */
    mentionOnly: string;
    /** people/alex-moreau.md: titled "Alex Moreau", entity named "Alex Martin". */
    renamed: string;
    /** people/lina-park.md: two `sbrain-entity:` lines. */
    linked: string;
    /** Who reported (samA's profile). */
    reporter: string;
    /** Who the report is about (lina's profile, which carries the `[indirect · Sam Rivera]` line). */
    subject: string;
  };
  /** The relationship file of [linked, samA] (orch/relationships.ts pairPath): observed, reported and inferred entries. */
  pairPath: string;
  projectPath: string;
  /** projects/aurora/notes/2026-12-02/release-review.md: July agreed, citing E2. */
  notePath: string;
  /** topics/release-process.md, links to the project file. */
  topicPath: string;
  /** archive/retrospectives/2026-11.md (French), citing E1. */
  archivePath: string;
  /** journal/2026/2026-12-08.md and its section ids at FIXTURE_NOW: summary archived, observation active, situation open. */
  journalPath: string;
  journal: { archived: string; active: string; open: string };
  commits: {
    /** The boot layout (ensureKnowledgeRepo), 2026-11-01, sbrain. */
    boot: string;
    /** 2026-11-18, sbrain: PROJECT.md with the June decision, the profiles, the topic, the archive. */
    first: string;
    /** 2026-12-02, sbrain: PROJECT.md gains the July decision; the note, the relationship file, the journal. */
    second: string;
    /** 2026-12-03, owner (owner@example.test): MEMORY.md `## Now`. The live HEAD. */
    owner: string;
  };
  thread: {
    /** The owner's open thread with the main agent (surface app, domain synthetic) with a frozen pack. */
    id: string;
    /** [owner question, agent reply, owner follow-up (no run yet)]. */
    messageIds: string[];
    /** The run (status ok, trigger message = messageIds[0]) whose context_manifest records the turn. */
    runId: string;
    /** That run's `context_manifest.recalled`: what turnRecall returned for messageIds[0] (non-empty). */
    recalledIds: string[];
    /** The thread's frozen pack items (threads.pack_items). */
    packItems: string[];
    /** An older, closed owner thread and its messages (searchable conversation records). */
    closedId: string;
    closedMessageIds: string[];
  };
  claims: {
    /** A current inferred fact (Aurora QA closed), citing events.journal.qaClosed. */
    active: string;
    /** "The Aurora release moves to June" (proposed), superseded by the owner's correction. */
    superseded: string;
    /** The owner's correction (confirmed, `attrs.corrects` = superseded, same lineage). */
    current: string;
  };
  /** The unpublished rebuild candidate: a detached worktree commit on top of the live HEAD. */
  candidate: { wt: string; base: string; head: string; statusPath: string; changed: string[] };
}

export interface EmptyFixture extends FixtureBase {
  variant: 'empty';
}

export interface ProjectOnlyFixture extends FixtureBase {
  variant: 'project-only';
  project: { slug: 'harbor'; entityId: string };
  source: 'github-demo';
  projectPath: string;
  notePath: string;
  /** [the issue opened, the decision comment]: both scoped `project:harbor`. */
  events: string[];
}

export interface MultilingualFixture extends FixtureBase {
  variant: 'multilingual';
  sources: { whatsapp: 'whatsapp-demo'; mail: 'mail-demo'; telegram: 'telegram-demo'; slack: 'slack-demo' };
  entities: {
    /** "Camille" on WhatsApp and "Camille" on Slack: two different people (two profiles, Camille Durand and Camille Roux). */
    camilleWhatsapp: string;
    camilleSlack: string;
    /** "Zoé Dubois" (WhatsApp) and "Zoe Dubois" (email): one person, one profile with two bindings. */
    zoeAccent: string;
    zoePlain: string;
    /** "佐藤 健" on Telegram. */
    ken: string;
    /** "Ελένη Παππά" by email. */
    eleni: string;
  };
  events: {
    /** Zoé (French): the launch pushed to June. */
    juin: string;
    /** Ken (Japanese): the release postponed to June. */
    japanese: string;
    /** Eleni (Greek): the release moves to June. */
    greek: string;
    /** Camille (WhatsApp, French) and Camille (Slack, English). */
    camilleFr: string;
    camilleEn: string;
    /** "Zoe Dubois" by email (the plain spelling) confirming June: the claim's evidence. */
    confirmed: string;
  };
  profiles: { camilleDurand: string; camilleRoux: string; zoe: string; ken: string; eleni: string };
  topicPath: string;
  /** A current proposed claim in French. */
  claim: string;
  /** Exact stored quotes (assert they are shown byte for byte). */
  quotes: { japanese: string; greek: string; french: string };
}

export interface FixtureMap {
  release: ReleaseFixture;
  empty: EmptyFixture;
  'project-only': ProjectOnlyFixture;
  multilingual: MultilingualFixture;
}
export type KnowledgeFixture = FixtureMap[KnowledgeVariant];

// ───────────────────────────── helpers ─────────────────────────────

function gitAt(dir: string, identity: readonly string[], at: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...identity, '-c', 'core.hooksPath=/dev/null', ...args], {
    encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at },
  }).trim();
}

/** Commits everything in the working tree at `at` with `identity`; returns the new commit. */
function commitAll(dir: string, identity: readonly string[], at: string, message: string): string {
  gitAt(dir, identity, at, 'add', '-A');
  gitAt(dir, identity, at, 'commit', '-q', '--no-verify', '-m', message);
  return gitAt(dir, identity, at, 'rev-parse', 'HEAD');
}

function put(dir: string, rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

/** ensureKnowledgeRepo with its first commit dated `at` (it inherits the environment). */
function bootRepo(dir: string, at: string, projects: string[] = []): string {
  const saved = [process.env['GIT_AUTHOR_DATE'], process.env['GIT_COMMITTER_DATE']] as const;
  process.env['GIT_AUTHOR_DATE'] = at;
  process.env['GIT_COMMITTER_DATE'] = at;
  try {
    const r = ensureKnowledgeRepo(dir, { projects });
    if (r.error) throw new Error(r.error);
  } finally {
    if (saved[0] === undefined) delete process.env['GIT_AUTHOR_DATE']; else process.env['GIT_AUTHOR_DATE'] = saved[0];
    if (saved[1] === undefined) delete process.env['GIT_COMMITTER_DATE']; else process.env['GIT_COMMITTER_DATE'] = saved[1];
  }
  return gitAt(dir, COMMIT_IDENTITY, at, 'rev-parse', 'HEAD');
}

async function mainAgent(sql: Sql): Promise<void> {
  await sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES
    ('main', 'main', 'agent', ${sql.json({ workdir: 'knowledge', default_mode: 'quick' })}, ${'0'.repeat(64)})
    ON CONFLICT (id) DO NOTHING`;
}

async function source(sql: Sql, id: string, connector: string): Promise<void> {
  await sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by)
    VALUES (${id}, ${connector}, ${`${id}-account`}, 'synthetic', ARRAY['in', 'out'], 'active', 'owner')`;
}

async function person(sql: Sql, name: string, alias: [string, string], extra: { mergedInto?: string } = {}): Promise<string> {
  const [e] = await sql<{ id: string }[]>`
    INSERT INTO entities (kind, name, status, merged_into) VALUES ('person', ${name}, 'active', ${extra.mergedInto ?? null})
    RETURNING id::text`;
  if (!e) throw new Error('entity insert failed');
  await sql`INSERT INTO entity_aliases (entity_id, alias_kind, value) VALUES (${e.id}, ${alias[0]}, ${alias[1]})`;
  return e.id;
}

async function project(sql: Sql, slug: string): Promise<string> {
  const [p] = await sql<{ id: string }[]>`INSERT INTO entities (kind, name) VALUES ('project', ${slug}) RETURNING id::text`;
  if (!p) throw new Error('project insert failed');
  await sql`INSERT INTO entity_aliases (entity_id, alias_kind, value) VALUES (${p.id}, 'project', ${slug})`;
  return p.id;
}

let seq = 0;
/** An event as normalize stores it (domain from its synthetic source), routed to qread like a live message. */
async function event(sql: Sql, e: { source: string; at: string; thread: string; author: string | null; text: string;
  direction?: 'in' | 'out'; project?: string | null; permalink?: string }): Promise<string> {
  const key = `${e.source}:${++seq}:${sha256(e.text).toString('hex').slice(0, 12)}`;
  const [r] = await sql<{ id: string }[]>`
    INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, author_id, text,
                        content_hash, origin, project_id, permalink)
    VALUES (${e.source}, 'synthetic', ${e.direction ?? 'in'}, ${key}, 1, ${e.at}, ${e.thread}, ${e.author}, ${e.text},
            ${sha256(e.text)}, ${e.direction === 'out' ? 'owner' : 'external'}, ${e.project ?? null}, ${e.permalink ?? null})
    RETURNING id::text`;
  if (!r) throw new Error('event insert failed');
  await sql`INSERT INTO event_stages (event_id, stage, result) VALUES (${r.id}, 'route', ${sql.json({ next: 'qread' })})`;
  return r.id;
}

function scaffold(variant: KnowledgeVariant, sql: Sql) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `sbrain-kfx-${variant}-`)));
  const dir = join(root, 'knowledge');
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const gate: GateDeps = { registry: gateRegistry(), timeZone: FIXTURE_ZONE, now: () => FIXTURE_NOW };
  const base = (head: string) => ({
    sql, root, dir, dataDir, head, now: FIXTURE_NOW, timeZone: FIXTURE_ZONE, gate,
    deps: (): KnowledgeDeps => ({ sql, gate, now: () => FIXTURE_NOW, knowledgeDir: dir, dataDir }),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  });
  return { root, dir, dataDir, gate, base };
}

async function indexed(sql: Sql, dir: string): Promise<string> {
  const r = await reindex(sql, dir);
  if (r.head === null) throw new Error('reindex found no commit');
  return r.head;
}

// ───────────────────────────── variants ─────────────────────────────

export async function buildKnowledgeFixture<V extends KnowledgeVariant>(sql: Sql, opts: { variant: V }): Promise<FixtureMap[V]> {
  const build = { release, empty, 'project-only': projectOnly, multilingual }[opts.variant] as
    (sql: Sql) => Promise<FixtureMap[V]>;
  return build(sql);
}

async function empty(sql: Sql): Promise<EmptyFixture> {
  const s = scaffold('empty', sql);
  bootRepo(s.dir, '2026-11-01T08:00:00Z');
  return { variant: 'empty', ...s.base(await indexed(sql, s.dir)) };
}

async function projectOnly(sql: Sql): Promise<ProjectOnlyFixture> {
  const s = scaffold('project-only', sql);
  const slug = 'harbor';
  const pid = await project(sql, slug);
  await source(sql, 'github-demo', 'github');
  const opened = await event(sql, { source: 'github-demo', at: '2026-12-04T10:00:00Z', thread: 'github-demo:harbor#12',
    author: null, project: pid, text: 'Harbor: the nightly import fails on files above 2 GB.',
    permalink: 'https://example.test/harbor/issues/12' });
  const decided = await event(sql, { source: 'github-demo', at: '2026-12-05T09:00:00Z', thread: 'github-demo:harbor#12',
    author: null, project: pid, text: 'Decision: Harbor streams the import in chunks instead of loading whole files.',
    permalink: 'https://example.test/harbor/issues/12#c2' });
  mkdirSync(s.dir, { recursive: true });
  gitAt(s.dir, COMMIT_IDENTITY, '2026-12-05T18:00:00Z', 'init', '-q');
  const projectPath = `projects/${slug}/PROJECT.md`;
  const notePath = `projects/${slug}/notes/2026-12-05/import-chunks.md`;
  put(s.dir, projectPath, `# ${slug}\n\nHarbor: the nightly data import.\n\n## Now\n\n- Chunked import rollout\n\n`
    + `## Decisions\n\n- 2026-12-05 · Stream the import in chunks · evidence ${decided}\n\n## Dormant\n`);
  put(s.dir, notePath, `# Import in chunks\n\n- The nightly import failed above 2 GB · evidence ${opened}\n`
    + `- Chunked streaming chosen · evidence ${decided}\n`);
  commitAll(s.dir, COMMIT_IDENTITY, '2026-12-05T18:00:00Z', 'Harbor: chunked import');
  return { variant: 'project-only', ...s.base(await indexed(sql, s.dir)), project: { slug, entityId: pid },
    source: 'github-demo', projectPath, notePath, events: [opened, decided] };
}

async function release(sql: Sql): Promise<ReleaseFixture> {
  const s = scaffold('release', sql);
  const slug = 'aurora' as const;
  await mainAgent(sql);
  const pid = await project(sql, slug);
  await source(sql, 'slack-demo', 'slack');
  await source(sql, 'mail-demo', 'gmail');
  await source(sql, 'whatsapp-demo', 'whatsapp');

  const samA = await person(sql, 'Sam Rivera', ['slack_user', 'U0SAMRIV']);
  const samB = await person(sql, 'Sam Rivera', ['email', 'sam.rivera@ledger-office.example.test']);
  const alex = await person(sql, 'Alex Martin', ['slack_user', 'U0ALEXMA']);
  const linaSlack = await person(sql, 'Lina Park', ['slack_user', 'U0LINAPK']);
  const linaWhatsapp = await person(sql, 'Lina P.', ['whatsapp_user', '15555550142@s.whatsapp.net']);
  const linaMerged = await person(sql, 'Lina Park', ['imessage_user', '+15555550142'], { mergedInto: linaSlack });

  const ch = 'slack-demo:C0AURORA';
  const dm = 'slack-demo:D0SAMRIV';
  const link = (n: number) => `https://example.test/slack/aurora/p${n}`;
  const slack = (at: string, author: string, text: string, thread = ch, n?: number) =>
    event(sql, { source: 'slack-demo', at, thread, author, text, project: thread === ch ? pid : null,
      ...(n === undefined ? {} : { permalink: link(n) }) });
  const qaStatus = await slack('2026-11-17T09:00:00Z', samA, 'Aurora QA status: two blockers left before the release.', ch, 1);
  const proposedJune = await slack('2026-11-18T09:30:00Z', samA,
    'Proposal: we could move the Aurora release to June, if QA agrees.', ch, 2);
  const afterProposal = await slack('2026-11-18T09:42:00Z', alex, 'June might be tight, let us decide at the review.', ch, 3);
  const mention = await slack('2026-11-19T10:00:00Z', samA, 'Noa Keller from the vendor will join the release call on Thursday.', ch, 4);
  const erased = await slack('2026-11-20T12:00:00Z', samA, 'Personal: family appointment on Friday, I will be offline.', dm);
  const forgottenId = await slack('2026-11-21T12:00:00Z', samA, 'I plan to take two weeks off in January.', dm);
  const qaAsk = await slack('2026-11-25T14:00:00Z', linaSlack, 'Sam, can you review the QA plan for Aurora before Friday?', ch, 5);
  const qaReply = await slack('2026-11-25T14:20:00Z', samA, 'Reviewed it, Lina: looks good, two comments inline.', ch, 6);
  const report = await slack('2026-11-26T08:00:00Z', samA, 'FYI Lina told me she is moving to the Berlin office in January.', dm);
  const namesake = await event(sql, { source: 'mail-demo', at: '2026-11-28T07:30:00Z', thread: 'mail-demo:vat-q4', author: samB,
    text: 'Please find the quarterly VAT summary attached. Sam Rivera, Ledger Office.' });
  const agreedJuly = await slack('2026-12-02T16:00:00Z', alex,
    'Agreed in today\'s review: the Aurora release ships in July, not June.', ch, 7);
  const afterAgreement = await slack('2026-12-02T16:05:00Z', linaSlack, 'Ok for July, I will update the QA plan.', ch, 8);
  const badge = await event(sql, { source: 'whatsapp-demo', at: '2026-12-08T10:00:00Z', thread: 'whatsapp-demo:lina',
    author: linaWhatsapp, text: 'Le badge pour le bureau de Berlin arrive lundi.' });
  const qaClosed = await slack('2026-12-08T15:00:00Z', samA, 'All Aurora QA blockers are closed.', ch, 9);
  const today = await slack('2026-12-10T07:30:00Z', alex, 'The July release notes draft for Aurora is up for review.', ch, 10);

  // Erased in place (the row stays, its text is wiped); and forgotten through the real path (the row is deleted).
  await sql`UPDATE events SET erased_at = '2026-11-22T09:00:00Z', text = NULL WHERE id = ${erased}`;
  const f = await forget(sql, s.gate, { kind: 'event', target: forgottenId, channel: 'cli' });
  if (!f.ok) throw new Error(`forget: ${f.error}`);
  const unavailableId = randomUUID();

  // The repository.
  const boot = bootRepo(s.dir, '2026-11-01T08:00:00Z', [slug]);
  const projectPath = `projects/${slug}/PROJECT.md`;
  const notePath = `projects/${slug}/notes/2026-12-02/release-review.md`;
  const topicPath = 'topics/release-process.md';
  const archivePath = 'archive/retrospectives/2026-11.md';
  const journalPath = 'journal/2026/2026-12-08.md';
  const profiles = { samA: 'people/sam-rivera.md', samB: 'people/sam-rivera-2.md', mentionOnly: 'people/noa-keller.md',
    renamed: 'people/alex-moreau.md', linked: 'people/lina-park.md', reporter: 'people/sam-rivera.md',
    subject: 'people/lina-park.md' };
  const head1 = `# ${slug}\n\nAurora: the customer portal release.\n\n## Now\n\n- Release preparation with QA and the vendor\n\n`;
  const juneLine = `- 2026-11-18 · Release moved to June · evidence ${proposedJune}`;
  put(s.dir, projectPath, `${head1}## Decisions\n\n${juneLine}\n\n## Dormant\n`);
  const compactLine = `- Coordinates Aurora QA with the vendor · evidence ${qaStatus} (+2 in file)`;
  put(s.dir, profiles.samA, `sbrain-entity: ${samA}\n# Sam Rivera\n\nProduct manager on Aurora (Slack).\n\n## Essentials\n\n`
    + `- Proposed moving the Aurora release to June · evidence ${proposedJune}\n${compactLine}\n\n## History\n\n`
    + `- Mentioned a family appointment · evidence ${erased}\n- Talked about time off · evidence ${forgottenId}\n`
    + `- Said the vendor contract renews in March · evidence ${unavailableId}\n`);
  put(s.dir, profiles.samB, `sbrain-entity: ${samB}\n# Sam Rivera\n\nAccountant at the Ledger Office (email). Not the Aurora `
    + `product manager.\n\n## Essentials\n\n- Sends the quarterly VAT summary · evidence ${namesake}\n`);
  put(s.dir, profiles.mentionOnly, `sbrain-mention: ${mention}\n# Noa Keller\n\n- Vendor contact who joins the Aurora release `
    + `call (named by Sam Rivera) · evidence ${mention}\n`);
  put(s.dir, profiles.renamed, `sbrain-entity: ${alex}\n# Alex Moreau\n\nRelease manager on Aurora.\n\n## Essentials\n\n`
    + `- Asked to decide the release date at the review · evidence ${afterProposal}\n`);
  put(s.dir, profiles.linked, `sbrain-entity: ${linaSlack}\nsbrain-entity: ${linaWhatsapp}\n# Lina Park\n\nQA lead on Aurora `
    + `(Slack, WhatsApp).\n\n## Essentials\n\n- Owns the Aurora QA plan · evidence ${qaAsk}\n`
    + `- [indirect · Sam Rivera] Is moving to the Berlin office in January · evidence ${report}\n`);
  put(s.dir, 'MEMORY.md', '# Memory\n\nThe index of this repository.\n\n## Now\n\n- Aurora release date under discussion: see '
    + `${projectPath}\n\n## Dormant\n`);
  put(s.dir, topicPath, `# Release process\n\nHow releases are coordinated: dates are proposed in the project channel and `
    + `agreed at the review. See ${projectPath}.\n`);
  put(s.dir, archivePath, `# Rétrospective · 2026-11\n\nBilan du 2026-12-01\n\n- La date de release d'Aurora a été discutée : `
    + `juin proposé par Sam, à confirmer. · evidence ${proposedJune}\n`);
  const first = commitAll(s.dir, COMMIT_IDENTITY, '2026-11-18T18:00:00Z', 'Aurora: the June proposal, profiles');

  put(s.dir, projectPath, `# ${slug}\n\nAurora: the customer portal release.\n\n## Now\n\n- Release preparation for July; QA `
    + `blockers being closed\n\n## Decisions\n\n${juneLine}\n- 2026-12-02 · Release agreed for July; June was only proposed `
    + `(see ${notePath}) · evidence ${agreedJuly}\n\n## Dormant\n`);
  put(s.dir, notePath, `# Release review\n\n- July agreed as the Aurora release date; June was only a proposal · evidence `
    + `${agreedJuly}\n- Lina updates the QA plan for July · evidence ${afterAgreement}\n`);
  const dates = new Map<string, Date>([[qaAsk, new Date('2026-11-25T14:00:00Z')], [qaReply, new Date('2026-11-25T14:20:00Z')],
    [report, new Date('2026-11-26T08:00:00Z')]]);
  const pair: Pair = [profiles.linked, profiles.samA];
  storePairs(s.dir, [
    { pair, kind: 'observed', text: 'Lina Park asked Sam Rivera to review the Aurora QA plan; he reviewed it.', evidence: [qaAsk, qaReply] },
    { pair, kind: 'reported', text: 'Sam Rivera reports that Lina Park is moving to the Berlin office.', evidence: [report] },
    { pair, kind: 'inferred', text: 'Sam Rivera and Lina Park appear to work closely on Aurora QA.', evidence: [qaAsk] },
  ], dates);
  put(s.dir, journalPath, `# 2026-12-08\n<!-- sleep fixture -->\n\n## summary through archive\n- Journée centrée sur la `
    + `préparation de la release Aurora. · evidence ${qaClosed}\n\n## observation through 2026-12-12\n- Les bloquants QA `
    + `d'Aurora sont levés. · evidence ${qaClosed}\n\n## situation through open\n- Lina attend son badge pour le bureau de `
    + `Berlin. · evidence ${badge}\n`);
  const second = commitAll(s.dir, COMMIT_IDENTITY, '2026-12-02T18:00:00Z', 'Aurora: July agreed');

  put(s.dir, 'MEMORY.md', '# Memory\n\nThe index of this repository.\n\n## Now\n\n- Aurora ships in July (my call, agreed '
    + `with Alex): see ${projectPath}\n\n## Dormant\n`);
  const owner = commitAll(s.dir, OWNER_IDENTITY, '2026-12-03T08:00:00Z', 'Owner: Aurora in July');
  const head = await indexed(sql, s.dir);

  // Claims: one current fact; a proposed decision the owner corrected (superseded → confirmed, same lineage).
  const session = await openSession(sql, s.gate, { agentId: 'main', domain: 'synthetic', originChannel: 'cli' });
  const claim = async (p: Record<string, unknown>) => {
    const [r] = await sql<{ id: string }[]>`SELECT claim_insert('gate:agent', ${sql.json({ session_id: session.id,
      author: 'main', domain: 'synthetic', scope: `project:${slug}`, project_id: pid, ...p } as never)})::text AS id`;
    if (!r) throw new Error('claim insert failed');
    return r.id;
  };
  const active = await claim({ kind: 'fact', status: 'inferred', text: 'All Aurora QA blockers were closed on 2026-12-08.',
    evidence: [{ event_id: qaClosed, quote: 'All Aurora QA blockers are closed.' }] });
  const superseded = await claim({ kind: 'decision', status: 'proposed', text: 'The Aurora release moves to June.',
    evidence: [{ event_id: proposedJune, quote: 'move the Aurora release to June' }] });
  const [corr] = await sql<{ id: string }[]>`
    SELECT claim_correct('gate:owner', ${superseded}::uuid, 'The Aurora release ships in July; June was only proposed.',
      uuidv7(), 'owner correction')::text AS id`;
  if (!corr) throw new Error('claim correction failed');

  // An older closed conversation, then the open one: a recorded turn (frozen pack, turnRecall, run) and a follow-up.
  const closed = await openThread(sql, { agentId: 'main', surface: 'app', mode: 'quick', domain: 'synthetic', projectId: null,
    openedAt: new Date('2026-11-19T19:00:00Z') });
  const c1 = await appendMessage(sql, closed, { author: 'owner', at: new Date('2026-11-19T19:00:00Z'),
    text: 'Note for later: the June date for Aurora is only Sam\'s proposal.' });
  const c2 = await appendMessage(sql, closed, { author: 'agent', at: new Date('2026-11-19T19:00:30Z'),
    text: 'Noted: June is a proposal, not a decision.' });
  await sql`UPDATE threads SET closed_at = '2026-11-19T20:00:00Z' WHERE id = ${closed}`;

  const asked = new Date('2026-12-10T08:00:00Z');
  const thread = await openThread(sql, { agentId: 'main', surface: 'app', mode: 'quick', domain: 'synthetic', projectId: null,
    openedAt: asked });
  const question = 'When does the Aurora release ship, June or July?';
  const m1 = await appendMessage(sql, thread, { author: 'owner', text: question, at: asked });
  const pack = await threadPack({ sql, knowledgeDir: s.dir, now: asked, timeZone: FIXTURE_ZONE }, thread);
  const recall = await turnRecall(sql, { threadId: thread, agentId: 'main', domain: 'synthetic', messageId: m1.id, text: question,
    pack: pack.items, clock: { now: asked, zone: FIXTURE_ZONE } });
  if (recall.ids.length === 0) throw new Error('fixture: the recorded turn recalled nothing');
  const [run] = await sql<{ id: string }[]>`
    INSERT INTO runs (agent_id, runtime, trigger_kind, trigger_ref, tree_id, prompt_bundle_sha, context_manifest, status,
                      mode, started_at, ended_at)
    VALUES ('main', 'agent', 'message', ${m1.id}, ${m1.id}, ${'0'.repeat(64)},
            ${sql.json({ thread, message: m1.id, mode: 'quick', history: 0, pack_hash: pack.hash, pack: pack.items,
              recalled: recall.ids, parts: 0 })}, 'ok', 'quick', ${asked}, ${new Date(asked.getTime() + 60_000)})
    RETURNING id::text`;
  if (!run) throw new Error('run insert failed');
  const m2 = await appendMessage(sql, thread, { author: 'agent', runId: run.id, at: new Date(asked.getTime() + 60_000),
    text: 'July: Alex confirmed it at the 2 December review; June was only Sam\'s proposal.' });
  const m3 = await appendMessage(sql, thread, { author: 'owner', at: new Date('2026-12-10T08:30:00Z'),
    text: 'Who agreed on July, and is Lina still on the QA plan?' });

  // The rebuild candidate (orch/rebuild.ts): a detached worktree under <dataDir>/rebuild, one commit, never published.
  const rebuild = join(s.dataDir, 'rebuild');
  mkdirSync(rebuild, { recursive: true });
  const wt = join(rebuild, 'candidate-fixture');
  gitAt(s.dir, COMMIT_IDENTITY, '2026-12-09T03:00:00Z', 'worktree', 'add', '-q', '--detach', wt, owner);
  put(wt, profiles.renamed, `sbrain-entity: ${alex}\n# Alex Martin\n\nRelease manager on Aurora.\n\n## Essentials\n\n`
    + `- Confirmed the July release date at the review · evidence ${agreedJuly}\n`);
  put(wt, 'topics/vendor.md', `# Vendor\n\nThe Aurora vendor; Noa Keller is the contact · evidence ${mention}\n`);
  const candHead = commitAll(wt, COMMIT_IDENTITY, '2026-12-09T03:00:00Z', 'Reconstruct memory from verified archive pages');
  const statusPath = join(rebuild, 'status.json');
  writeFileSync(statusPath, JSON.stringify({ base: owner, totals: { 'slack-demo': 13 }, pages: 1, phase: 'compare', profiles: 5,
    pairs: 1, observations: 12, wt, head: candHead, unchanged: true,
    scores: { baseline: [], candidate: [], bindings: true, passed: false } }));

  return {
    variant: 'release', ...s.base(head), project: { slug, entityId: pid },
    sources: { slack: 'slack-demo', mail: 'mail-demo', whatsapp: 'whatsapp-demo' },
    entities: { samA, samB, alex, linaSlack, linaWhatsapp, linaMerged },
    events: { proposedJune, agreedJuly, erased, forgotten: forgottenId,
      context: [qaStatus, proposedJune, afterProposal, mention, qaAsk, qaReply, agreedJuly, afterAgreement, qaClosed, today],
      mention, report, exchange: [qaAsk, qaReply], namesake, journal: { badge, qaClosed }, today },
    unavailableId, compact: { path: profiles.samA, line: compactLine, id: qaStatus }, profiles,
    pairPath: pairPath(pair), projectPath, notePath, topicPath, archivePath, journalPath,
    journal: { archived: `${journalPath}#1`, active: `${journalPath}#2`, open: `${journalPath}#3` },
    commits: { boot, first, second, owner },
    thread: { id: thread, messageIds: [m1.id, m2.id, m3.id], runId: run.id, recalledIds: recall.ids, packItems: pack.items,
      closedId: closed, closedMessageIds: [c1.id, c2.id] },
    claims: { active, superseded, current: corr.id },
    candidate: { wt, base: owner, head: candHead, statusPath, changed: [profiles.renamed, 'topics/vendor.md'] },
  };
}

async function multilingual(sql: Sql): Promise<MultilingualFixture> {
  const s = scaffold('multilingual', sql);
  await mainAgent(sql);
  await source(sql, 'whatsapp-demo', 'whatsapp');
  await source(sql, 'mail-demo', 'gmail');
  await source(sql, 'telegram-demo', 'telegram');
  await source(sql, 'slack-demo', 'slack');
  const camilleWhatsapp = await person(sql, 'Camille', ['whatsapp_user', '33600000001@s.whatsapp.net']);
  const camilleSlack = await person(sql, 'Camille', ['slack_user', 'U0CAMILL']);
  const zoeAccent = await person(sql, 'Zoé Dubois', ['whatsapp_user', '33600000002@s.whatsapp.net']);
  const zoePlain = await person(sql, 'Zoe Dubois', ['email', 'zoe.dubois@example.test']);
  const ken = await person(sql, '佐藤 健', ['telegram_user', '700000001']);
  const eleni = await person(sql, 'Ελένη Παππά', ['email', 'eleni.pappa@example.test']);
  const quotes = { french: 'Le lancement du site est repoussé à juin, c\'est confirmé ?',
    japanese: 'リリースは六月に延期されました。', greek: 'Η κυκλοφορία μετατίθεται τον Ιούνιο.' };
  const juin = await event(sql, { source: 'whatsapp-demo', at: '2026-12-03T09:00:00Z', thread: 'whatsapp-demo:zoe',
    author: zoeAccent, text: quotes.french });
  const japanese = await event(sql, { source: 'telegram-demo', at: '2026-12-03T10:00:00Z', thread: 'telegram-demo:ken',
    author: ken, text: `${quotes.japanese} (June)` });
  const greek = await event(sql, { source: 'mail-demo', at: '2026-12-04T08:00:00Z', thread: 'mail-demo:eleni', author: eleni,
    text: quotes.greek });
  const camilleFr = await event(sql, { source: 'whatsapp-demo', at: '2026-12-05T18:00:00Z', thread: 'whatsapp-demo:camille',
    author: camilleWhatsapp, text: 'Je serai à Lyon jeudi, on se voit ?' });
  const camilleEn = await event(sql, { source: 'slack-demo', at: '2026-12-05T18:05:00Z', thread: 'slack-demo:C0SITE',
    author: camilleSlack, text: 'I will be in London on Thursday for the site launch prep.' });
  const zoeMail = await event(sql, { source: 'mail-demo', at: '2026-12-06T08:00:00Z', thread: 'mail-demo:zoe',
    author: zoePlain, text: 'Bonjour, je confirme : lancement en juin, pas en mai. Zoe' });

  bootRepo(s.dir, '2026-11-01T08:00:00Z');
  const topicPath = 'topics/lancement-site.md';
  const profiles = { camilleDurand: 'people/camille-durand.md', camilleRoux: 'people/camille-roux.md',
    zoe: 'people/zoe-dubois.md', ken: 'people/sato-ken.md', eleni: 'people/eleni-pappa.md' };
  put(s.dir, profiles.camilleDurand, `sbrain-entity: ${camilleWhatsapp}\n# Camille Durand\n\nAmie, à Lyon (WhatsApp : « Camille »).`
    + `\n\n- Sera à Lyon jeudi · evidence ${camilleFr}\n`);
  put(s.dir, profiles.camilleRoux, `sbrain-entity: ${camilleSlack}\n# Camille Roux\n\nColleague in London (Slack: "Camille").`
    + `\n\n- In London on Thursday for the launch prep · evidence ${camilleEn}\n`);
  put(s.dir, profiles.zoe, `sbrain-entity: ${zoeAccent}\nsbrain-entity: ${zoePlain}\n# Zoé Dubois\n\nCheffe de projet du site `
    + `(WhatsApp « Zoé Dubois », e-mail « Zoe Dubois »).\n\n## Essentials\n\n- A confirmé le lancement en juin · evidence ${zoeMail}\n`);
  put(s.dir, profiles.ken, `sbrain-entity: ${ken}\n# 佐藤 健 (Ken)\n\nPartenaire à Kyoto (Telegram).\n\n- « ${quotes.japanese} » `
    + `· evidence ${japanese}\n`);
  put(s.dir, profiles.eleni, `sbrain-entity: ${eleni}\n# Ελένη Παππά\n\nTraductrice (e-mail).\n\n- « ${quotes.greek} » · evidence `
    + `${greek}\n`);
  put(s.dir, topicPath, `# Lancement du site\n\n## Calendrier\n\n- Lancement repoussé à juin (June), confirmé par Zoé · evidence `
    + `${juin} ${zoeMail}\n- Côté Kyoto : « ${quotes.japanese} » · evidence ${japanese}\n- Côté Athènes : « ${quotes.greek} » `
    + `· evidence ${greek}\n`);
  put(s.dir, 'MEMORY.md', `# Mémoire\n\n## Now\n\n- Lancement du site en juin : voir ${topicPath}\n\n## Dormant\n`);
  commitAll(s.dir, COMMIT_IDENTITY, '2026-12-06T18:00:00Z', 'Lancement du site : juin');
  const head = await indexed(sql, s.dir);

  const session = await openSession(sql, s.gate, { agentId: 'main', domain: 'synthetic', originChannel: 'cli' });
  const [c] = await sql<{ id: string }[]>`SELECT claim_insert('gate:agent', ${sql.json({ session_id: session.id, author: 'main',
    domain: 'synthetic', kind: 'fact', status: 'proposed', text: 'Le lancement du site est prévu en juin.',
    evidence: [{ event_id: zoeMail, quote: 'lancement en juin' }] })})::text AS id`;
  if (!c) throw new Error('claim insert failed');

  return { variant: 'multilingual', ...s.base(head),
    sources: { whatsapp: 'whatsapp-demo', mail: 'mail-demo', telegram: 'telegram-demo', slack: 'slack-demo' },
    entities: { camilleWhatsapp, camilleSlack, zoeAccent, zoePlain, ken, eleni },
    events: { juin, japanese, greek, camilleFr, camilleEn, confirmed: zoeMail }, profiles, topicPath, claim: c.id, quotes };
}
