// D-399. A new private Git candidate, never a reset of the live tree. Successful
// runs are the checkpoints. Delivery challenges are fresh and excluded from the key.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { sha256, type JsonValue } from '../core/hash.js';
import { uuidOf } from '../gate/drafts.js';
import { profileIds } from '../harness/knowledge.js';
import { outputJsonSchema } from '../runner/engine.js';
import { verifiedCall, type ArchiveCall } from './archive-input.js';
import { JOURNAL, localDate } from './day.js';
import { DeferJobError } from './jobs.js';
import { commitPaths, gitOrThrow, readBlobs } from './knowledge.js';
import { reviewArchive } from './neon-review.js';
import { reviewCloseness } from './rebuild-closeness.js';
import { compareRecall, rebuildConfig } from './rebuild-eval.js';
import { extractPage, extractionPages, replayRecords, type Observation } from './rebuild-history.js';
import { resolvePeople } from './rebuild-identities.js';
import { selectMail } from './rebuild-mail.js';
import { buildPairs } from './rebuild-pairs.js';
import { buildPeople } from './rebuild-people.js';
import { pairFile } from './relationships.js';
import { finishReview, prepareReview, type Review } from './retrospective.js';
import { runOutput, runStep, type OrchDeps } from './support.js';
import { directory, finishSynthesis } from './synthesis.js';

function checkpointed(deps: OrchDeps, signal: AbortSignal): ArchiveCall {
  const engine = deps.steps.extract;
  if (!engine || !deps.picker) throw new Error('missing rebuild engine');
  return async (page) => {
    const { phase, route, system, input, schema } = page;
    const shape = outputJsonSchema(schema);
    const ref = (prompt: string) => uuidOf(sha256(JSON.stringify(['rebuild-v1', phase, route, prompt, input, shape])));
    const triggerRef = ref(system);
    // Only intermediate observations can cross the language change. Never execute a legacy prompt
    // or reuse a synthesis. Prefer a current checkpoint and recheck citations against this page.
    if (phase === 'extraction' && page.legacyExtractionSystem) {
      signal.throwIfAborted();
      const saved = await runOutput(deps.sql, 'curator', 'curator', triggerRef)
        ?? await runOutput(deps.sql, 'curator', 'curator', ref(page.legacyExtractionSystem));
      if (saved !== null) {
        const result = schema.parse(saved);
        page.check?.(result);
        return result;
      }
    }
    for (;;) {
      signal.throwIfAborted();
      try {
        const data = await runStep(deps, { agent: 'curator', runtime: 'step', triggerKind: 'curator', triggerRef,
          treeId: randomUUID(), domain: 'personal', manifest: { rebuild: phase, memory_language: 'fr' },
          crashAt: null, pick: { route, harness: 'agy' } },
        async (auth) => verifiedCall(engine, auth)(page), (raw) => schema.parse(raw) as JsonValue);
        const result = schema.parse(data);
        page.check?.(result);
        return result;
      } catch (e) {
        if (!(e instanceof DeferJobError)) throw e;
        deps.log?.info('rebuild deferred', { phase, delay: e.delayMs });
        await sleep(e.delayMs, undefined, { signal });
      }
    }
  };
}

export async function rebuild(deps: OrchDeps, signal: AbortSignal) {
  const { sql, knowledgeDir: live, dataDir, log } = deps;
  if (!live || !dataDir) throw new Error('missing rebuild directories');
  const root = join(dataDir, 'rebuild');
  const config = rebuildConfig.parse(JSON.parse(readFileSync(join(root, 'checks.json'), 'utf8')));
  const git = async (...args: string[]) => (await gitOrThrow(live, args, 'rebuild ' + args[0])).toString().trim();
  if (await git('status', '--porcelain')) throw new Error('live knowledge has uncommitted changes');
  const base = await git('rev-parse', 'HEAD');
  const backup = join(root, base + '.bundle');
  if (!existsSync(backup)) await git('bundle', 'create', backup, 'HEAD');
  await git('bundle', 'verify', backup);
  if (!(await git('bundle', 'list-heads', backup)).startsWith(base + ' ')) throw new Error('wrong backup');
  const [work] = await sql`SELECT 1 FROM jobs WHERE task IN ('normalize','route','import')
    AND status IN ('queued','running') LIMIT 1`;
  if (work) throw new Error('ingestion still pending');
  const paths = (await git('ls-tree', '-r', '-z', '--name-only', base)).split('\0');
  const previous = await readBlobs(live, base, paths.filter((p) => /^people\/[^/]+\.md$/.test(p)));
  const people = await directory(sql, [...previous.values()].map(profileIds));
  const snapshot = await replayRecords(sql, config.broadcasts);
  // A completely filtered mailbox is still a present source. Check import
  // completeness against the snapshot before selection.
  const available = new Map(snapshot.map((r) => [r.source, r.connector]));
  const { records, counts } = selectMail(snapshot, config.mail);
  if (!records.length) throw new Error('no archive records');
  const core = await readBlobs(live, base, ['USER.md', 'STYLE.md', 'MEMORY.md']);
  for (const [path, body] of core) {
    core.set(path, body.split('\n').filter((l) => !l.includes(' · evidence ')).join('\n').replace(/\n{3,}/g, '\n\n'));
  }
  const ownerNotes = await readBlobs(live, base, paths.filter((p) => /^archive\/owner-.*\.md$/.test(p)));
  const corrections = [core.get('USER.md')?.split('## Evidence')[0], ...ownerNotes.values()].join('\n');
  const pages = extractionPages(records, people, corrections);
  const totals = Object.fromEntries([...Map.groupBy(records, (r) => r.source)].map(([key, rows]) => [key, rows.length]));
  const status = (state: object) => {
    writeFileSync(join(root, 'status.tmp'), JSON.stringify({ base, totals, mail: config.mail, mailCounts: counts,
      pages: pages.length, ...state }));
    renameSync(join(root, 'status.tmp'), join(root, 'status.json'));
  };
  const observations: Observation[] = [];
  const call = checkpointed(deps, signal);
  log?.info('rebuild snapshot', { records: records.length, pages: pages.length, base });
  for (const [i, page] of pages.entries()) {
    status({ phase: 'extraction', complete: i, observations: observations.length });
    observations.push(...await extractPage(page, call));
  }
  if (!observations.length) throw new Error('no supported observations');
  const completeMail = await sql<{ id: string }[]>`SELECT id FROM sources s WHERE connector='gmail'
    AND EXISTS (SELECT 1 FROM source_cursors c WHERE c.source_id=s.id AND c.cursor_key IN ('_import_done','rebuild:mail'))`;
  const missing = config.requiredSources.filter((s) => !available.has(s) || (available.get(s) === 'gmail'
    && !completeMail.some((m) => m.id === s)));
  if (missing.length) {
    status({ phase: 'awaiting sources', observations: observations.length, missing, complete: pages.length });
    log?.info('retrospective deferred for missing sources', { missing: missing.join(',') });
    return 75;
  }
  const wt = mkdtempSync(join(root, 'candidate-'));
  await git('worktree', 'add', '-q', '--detach', wt, base);
  status({ phase: 'relationships', observations: observations.length, wt });
  for (const [path, body] of core) writeFileSync(join(wt, path), body);
  for (const path of paths) {
    if (previous.has(path) || pairFile.test(path)
      || path === 'archive/retrospectives/initial.md' || (/^topics\/[^/]+\.md$/.test(path)
      && readFileSync(join(wt, path), 'utf8').includes(' · evidence '))) rmSync(join(wt, path));
  }
  const drafts = await buildPeople(wt, previous, people, records, observations, corrections, call);
  status({ phase: 'pairs', profiles: drafts, observations: observations.length, wt });
  const connections = await buildPairs(wt, people, records, observations, corrections, call);
  status({ phase: 'identities', profiles: drafts, pairs: connections, observations: observations.length, wt });
  const result = await resolvePeople(wt, previous, people, records, corrections, call);
  const { profiles, pairs, candidates, reviewed, redirects } = result;
  const identities = { candidates, reviewed, merged: redirects.size };
  status({ phase: 'closeness', profiles, pairs, identities, observations: observations.length, wt });
  const closeness = await reviewCloseness(wt, records, corrections, call);
  status({ phase: 'retrospective', profiles, pairs, identities, closeness, observations: observations.length, wt });
  const zone = deps.gate.timeZone ?? 'UTC';
  const date = localDate(deps.now(), zone);
  const review: Review = { kind: 'initial', period: 'initial', date,
    journals: paths.filter((p) => JOURNAL.test(p) && JOURNAL.exec(p)![1]! < date) };
  mkdirSync(join(wt, '.sbrain'), { recursive: true });
  await prepareReview(sql, wt, review);
  const lines = observations.sort((a,b) => (a.subject || a.topic).localeCompare(b.subject || b.topic)
    || a.evidence[0]!.at.getTime() - b.evidence[0]!.at.getTime()).map((o) => JSON.stringify({
      topic: o.subject ? o.subject + ' / ' + o.topic : o.topic, text: o.text, evidence: o.evidence, source: o.source,
    }));
  writeFileSync(join(wt, '.sbrain/observations.jsonl'), lines.join('\n'));
  await reviewArchive(wt, result.directory, call, true);
  await finishReview(sql, wt, review);
  await finishSynthesis(sql, wt, [], people);
  signal.throwIfAborted();
  const head = await commitPaths(wt, ['.'], 'Reconstruct memory from verified archive pages');
  if (!head) throw new Error('empty knowledge candidate');
  const scores = await compareRecall(sql, wt, head, config, deps.now(), zone, result);
  const unchanged = base === await git('rev-parse', 'HEAD') && !(await git('status', '--porcelain'));
  const ready = unchanged && scores.passed;
  status({ phase: ready ? 'ready' : 'compare', profiles, pairs, identities, closeness, observations: observations.length, wt, head, scores, unchanged });
  log?.info('candidate evaluated', { profiles, pairs, ready, head });
  return ready ? 0 : 1;
}
