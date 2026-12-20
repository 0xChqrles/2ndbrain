// Registering a real source (plan T3; ARCHITECTURE.md §7.2; D-260): `sbrain source add` writes the `sources` row a
// connector needs to start, so the owner never writes SQL. There is no authorization step (D-239): the row says which
// connector reads which account, in which domain, and the default scope its events get (else `main`, D-261, D-326).
// The gate owns `sources` (test/writers.test.ts); revocation stays in control.ts (`sbrain revoke source`, plan G7).

import { z } from 'zod';
import type { Db, Sql } from '../core/db.js';
import { skipKindsFromScope, skipKindsProblem } from '../core/attachments.js';
import type { JsonObject } from '../core/hash.js';
import { audit } from './gateway.js';

export const SourceId = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
/** The connectors `sbrain conn` / `serve --connectors` run (the sim source is a migration seed; whatsapp runs the Go
 * sidecar as its child, D-369). */
export const RUN_CONNECTORS = ['slack', 'telegram_user', 'gmail', 'google_calendar', 'whatsapp'] as const;
/**
 * The connectors `sbrain source add` registers: those that run; bear, pushed from the Mac (`sbrain bear ingest`, D-360);
 * owntracks, posted by the owner's phone to serve's listener (D-385).
 */
export const SOURCE_CONNECTORS = [...RUN_CONNECTORS, 'bear', 'owntracks'] as const;
/**
 * The connectors of a one-shot import (D-362): `sbrain import claude|chatgpt` registers the source and stores its rows;
 * nothing runs them, their messages are absorbed, never triaged.
 */
export const EXPORT_CONNECTORS = ['claude_export', 'chatgpt_export', 'messages_export', 'instagram_export'] as const;
export const SourceConnector = z.enum([...SOURCE_CONNECTORS, ...EXPORT_CONNECTORS]);
/** True for an import's connector (D-362). */
export const isExportConnector = (c: string | null | undefined): boolean => (EXPORT_CONNECTORS as readonly string[]).includes(c ?? '');
export const SourceDomain = z.enum(['work', 'personal', 'synthetic']);
const ScopeValue = z.string().regex(/^project:[a-z0-9][a-z0-9_-]{0,31}$/);

export const AddSourceInput = z.strictObject({
  id: SourceId,
  connector: SourceConnector,
  /**
   * Slack: `<team id>/<user id>`; telegram_user: the owner's Telegram user id (what the connector checks); gmail and
   * google_calendar: the sign-in's label (`sbrain google login <label>`, D-364); bear: a label for the Mac (`mac`), part
   * of every note's key; owntracks: `<user>/<device>`, the phone's OwnTracks user and device ids (D-385); an export:
   * the owner's account id at the vendor (D-362); whatsapp: the owner's phone number, digits only (what `sbrain whatsapp
   * login` printed; D-369).
   */
  accountRef: z.string().min(1).max(200),
  domain: SourceDomain,
  /** Null: the domain's default, `main` for every domain (D-326). */
  defaultScope: ScopeValue.nullable(),
  /**
   * The connector's read scope (sources.scope, e.g. Telegram `channels` / `exclude`); undefined keeps the current one.
   * It replaces the current one, except `attachments_skip_kinds` (D-443): kept when the new scope does not name it (an
   * empty list clears it), so a re-add that changes something else never resumes the download of a dropped kind.
   */
  readScope: z.record(z.string(), z.unknown())
    .refine((s) => skipKindsProblem(s) === null, { message: 'attachments_skip_kinds is a list of MIME top-level types' })
    .optional(),
  /**
   * When sbrain starts reading the source (D-348): messages before it are absorbed, never triaged. Undefined: now on
   * insert and on a re-add from `revoked`; a re-add of a paused or active source keeps its date.
   */
  activatedAt: z.date().optional(),
});
export type AddSourceInput = z.infer<typeof AddSourceInput>;

export type AddSourceResult = { ok: true; created: boolean; was: string | null;
  /** The skip list a re-add kept because its read scope did not name it (D-443); absent when none was kept. */
  keptSkipKinds?: string[] } | { ok: false; reason: 'connector_mismatch' };

/**
 * Creates the source, or updates it (account, domain, default scope, read scope) and makes it active again: a paused,
 * imported or revoked row comes back by re-adding it. A source id names one connector for good. The activation date
 * (D-348) is set on insert and on a re-add from `revoked`, kept otherwise, unless given. Audited.
 */
export async function addSource(sql: Sql, raw: AddSourceInput, actor: string): Promise<AddSourceResult> {
  const input = AddSourceInput.parse(raw);
  return sql.begin(async (tx) => {
    const [prev] = await tx<{ connector: string; status: string; scope: unknown }[]>`
      SELECT connector, status, scope FROM sources WHERE id = ${input.id} FOR UPDATE`;
    if (prev && prev.connector !== input.connector) return { ok: false, reason: 'connector_mismatch' } as const;
    let readScope = (input.readScope ?? null) as JsonObject | null;
    // The owner's skip list survives a read scope that does not name it (D-443).
    const prevKinds = skipKindsFromScope(prev?.scope);
    const keptSkipKinds = readScope !== null && !Object.hasOwn(readScope, 'attachments_skip_kinds') && prevKinds.length > 0
      ? prevKinds : null;
    if (readScope !== null && keptSkipKinds !== null) readScope = { ...readScope, attachments_skip_kinds: keptSkipKinds };
    const at = input.activatedAt ?? null;
    if (prev) {
      await tx`
        UPDATE sources SET account_ref = ${input.accountRef}, domain = ${input.domain}, default_scope = ${input.defaultScope},
          scope = coalesce(${readScope === null ? null : tx.json(readScope)}::jsonb, scope), status = 'active',
          authorized_by = 'owner', authorized_at = now(),
          activated_at = coalesce(${at}::timestamptz, CASE WHEN status = 'revoked' THEN now() ELSE activated_at END)
        WHERE id = ${input.id}`;
    } else {
      await tx`
        INSERT INTO sources (id, connector, account_ref, domain, directions, scope, default_scope, status, authorized_by,
                             activated_at)
        VALUES (${input.id}, ${input.connector}, ${input.accountRef}, ${input.domain}, ARRAY['in', 'out'],
                ${tx.json(readScope ?? {})}, ${input.defaultScope}, 'active', 'owner', coalesce(${at}::timestamptz, now()))`;
    }
    await audit(tx, { actor, event: 'source.add', payload: { source: input.id, connector: input.connector,
      domain: input.domain, default_scope: input.defaultScope, was: prev?.status ?? null,
      ...(at ? { activated_at: at.toISOString() } : {}) } });
    return { ok: true, created: !prev, was: prev?.status ?? null, ...(keptSkipKinds ? { keptSkipKinds } : {}) };
  });
}

export interface SourceRow {
  id: string;
  connector: string;
  account_ref: string;
  domain: string;
  /** The effective default scope (the row's, else the domain's). */
  default_scope: string;
  status: string;
  authorized_at: Date;
  /** Messages before it are absorbed, not triaged (D-348); null when it has none (`-infinity`: the sim source). */
  activated_at: Date | null;
}

export async function listSources(sql: Sql): Promise<SourceRow[]> {
  return sql<SourceRow[]>`
    SELECT id, connector, account_ref, domain, coalesce(default_scope, domain_scope(domain)) AS default_scope, status,
           authorized_at, CASE WHEN isfinite(activated_at) THEN activated_at END AS activated_at
    FROM sources ORDER BY id`;
}

/** Sets a source's activation date by hand (D-348; the replay harness's `activated_at`). Audited. */
export async function setSourceActivation(sql: Sql, id: string, at: Date | null, actor: string): Promise<boolean> {
  const rows = await sql`UPDATE sources SET activated_at = coalesce(${at}::timestamptz, '-infinity') WHERE id = ${id} RETURNING id`;
  if (rows.length > 0) await audit(sql, { actor, event: 'source.activation', payload: { source: id, activated_at: at?.toISOString() ?? null } });
  return rows.length > 0;
}

/**
 * Sets the activation date of every real (non-sim) source, or of one (`sbrain absorb migrate --activated-at`, D-349).
 * Runs in the caller's transaction, which audits the migration as a whole. Returns the ids changed, sorted.
 */
export async function setRealSourcesActivation(sql: Db, at: Date, source: string | null): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    UPDATE sources SET activated_at = ${at} WHERE connector <> 'sim' AND (${source}::text IS NULL OR id = ${source}::text)
    RETURNING id`;
  return rows.map((r) => r.id).sort();
}

/** The owner's note on a source (D-372): null clears it. False when there is no such source. */
export async function setSourceNote(sql: Sql, id: string, note: string | null): Promise<boolean> {
  const r = await sql`UPDATE sources SET note = ${note} WHERE id = ${id}`;
  return r.count === 1;
}

/** The owner's note on a source (D-372); undefined when there is no such source. */
export async function sourceNote(sql: Sql, id: string): Promise<string | null | undefined> {
  const [row] = await sql<{ note: string | null }[]>`SELECT note FROM sources WHERE id = ${id}`;
  return row ? row.note : undefined;
}
