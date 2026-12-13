// D-400. Offline archive intake. Only read provider data and normalize/route it.
// No live connectors, outbox, Q-reader, model worker or other jobs run here.
import { existsSync } from 'node:fs';
import { linesOf } from '../conn/bear/ingest.js';
import { loadGoogleAccount, loadGoogleSource } from '../conn/google/account.js';
import { importMailbox, markOfflineImport } from '../conn/google/gmail-connector.js';
import { GoogleLabel } from '../conn/google/oauth.js';
import { instagramArchive, storeInstagram } from '../conn/instagram.js';
import { storeMessages } from '../conn/messages.js';
import { loadInstanceConfig, readCredential } from '../core/config.js';
import { createPool } from '../core/db.js';
import { createLogger } from '../core/log.js';
import { gateRegistry } from '../gate/actions.js';
import { controlLevel } from '../gate/halt.js';
import { haltSentinelPath } from '../halt/sentinel.js';
import { watchSentinel } from '../halt/watch.js';
import { dropRowJobs } from '../orch/imports.js';
import { normalizeStage, routeStage } from '../orch/stages.js';
import type { OrchDeps } from '../orch/support.js';
import { holdServeLock } from '../serve.js';

export async function routeHistory(deps: OrchDeps, source: string, signal: AbortSignal) {
  const { sql } = deps;
  let routed = 0;
  for (;;) {
    signal.throwIfAborted();
    const rows = await sql<{ id: string }[]>`SELECT r.id FROM raw_inbound r
      JOIN jobs j ON j.job_key='raw:'||r.id||':normalize' AND j.task='normalize' AND j.status='queued'
      WHERE r.source_id=${source} ORDER BY r.id LIMIT 250`;
    if (!rows.length) return routed;
    for (const row of rows) {
      signal.throwIfAborted();
      const id = await normalizeStage(deps, row.id, { enqueueRoute: false });
      if (!id) throw new Error('archive row was not normalized');
      await routeStage(deps, id, { contextOnly: true });
    }
    await dropRowJobs(sql, rows.map((r) => r.id));
    routed += rows.length;
  }
}

export async function historyCommand(args: string[]) {
  const [kind, label] = args;
  const mail = kind === 'gmail' && label && GoogleLabel.safeParse(label).success && args.length === 2;
  const instagram = kind === 'instagram' && label && args.length >= 3;
  const inputs = args.slice(2).filter((a) => a !== '--dry-run');
  if (instagram && args.includes('--dry-run')) {
    console.log(JSON.stringify(await instagramArchive(inputs, label!, async () => {})));
    return 0;
  }
  if (!mail && !instagram && !(kind === 'messages' && args.length === 1)) {
    console.error('usage: sbrain history messages < messages.jsonl | sbrain history gmail <source> | sbrain history instagram <owner-name> <zip…> [--dry-run]');
    return 64;
  }
  const cfg = loadInstanceConfig();
  const read = (name: string) => readCredential(name, cfg);
  const sql = createPool({ url: await read('db-url'), role: 'sbrain_serve' });
  const log = createLogger('history');
  const stop = new AbortController();
  const haltSentinel = haltSentinelPath();
  const abort = () => { stop.abort(); process.exit(75); };
  const watcher = watchSentinel(haltSentinel, abort);
  try {
    const unlock = await holdServeLock(sql, { lockWaitMs: 0, onLockLost: abort }, log);
    try {
      if (existsSync(haltSentinel) || await controlLevel(sql, haltSentinel) === 'hard') return 75;
      const source = mail ? label! : instagram ? 'instagram-export' : 'apple-messages';
      let counts;
      if (mail) {
        const [row] = await sql<{ label: string }[]>`SELECT account_ref AS label FROM sources
          WHERE id=${source} AND connector='gmail' AND status='active'`;
        if (!row) throw new Error('register Gmail source first');
        const account = await loadGoogleAccount(cfg.googleTokenDir, row.label, read);
        const src = await loadGoogleSource(sql, source, 'gmail', account);
        const profile = await account.gmail.profile();
        if (profile.emailAddress.toLowerCase() !== src.email.toLowerCase()) throw new Error('wrong mailbox');
        counts = await importMailbox(sql, src, account.gmail, { signal: stop.signal });
      } else if (instagram) counts = await storeInstagram(sql, inputs, label!, stop.signal);
      else counts = await storeMessages(sql, linesOf(process.stdin), stop.signal);
      const now = () => new Date();
      const unwired = async (): Promise<never> => { throw new Error('history only'); };
      const deps: OrchDeps = { sql, now, log, gate: { registry: gateRegistry({}), timeZone: 'UTC', now, haltSentinel },
        steps: { qreader: { classify: unwired }, writer: { draft: unwired }, notifier: { deliver: unwired } } };
      const routed = await routeHistory(deps, source, stop.signal);
      if (mail) await markOfflineImport(sql, source, counts.listed);
      log.info('history imported', { source, ...counts, routed });
      return 0;
    } finally { await unlock(); }
  } finally { watcher.stop(); await sql.end(); }
}
