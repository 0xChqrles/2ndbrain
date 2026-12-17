// Pipeline stages 1–3 (docs/m0-runtime.md "Pipeline"; ARCHITECTURE.md §7.1–§7.6): normalize, route, qread.
// Each stage records its result once in event_stages (D-72); a re-run reads the record instead of redoing the work,
// so a crash after the Q-reader answered never costs a second model call.

import { z } from 'zod';
import { normalizeBear, type BearDocument } from '../conn/bear/normalize.js';
import { normalizeOwnTracks, type LocationDocument } from '../conn/owntracks/normalize.js';
import { normalizeInstagram } from '../conn/instagram.js';
import { normalizeAppleMessage } from '../conn/messages.js';
import { normalizeSim } from '../conn/sim.js';
import { normalizeSlack } from '../conn/slack/normalize.js';
import { ChannelType, slackConversationTitle } from '../conn/slack/raw.js';
import { normalizeTelegram } from '../conn/telegram/normalize.js';
import { normalizeGmail } from '../conn/google/gmail.js';
import { normalizeCalendar } from '../conn/google/calendar.js';
import { normalizeExport } from '../conn/aiexport/raw.js';
import { isExportConnector } from '../gate/sources.js';
import { normalizeWhatsApp } from '../conn/whatsapp/normalize.js';
import { recordOwnerCommitments } from './memory.js';
import { absorbConversation, chatArchive, enqueueAbsorb, type AbsorbJob } from './absorb.js';
import { crashPoint } from '../core/crash.js';
import type { Db } from '../core/db.js';
import { QReadOutput, type QReadAsk } from '../core/protocol.js';
import type { JsonObject } from '../core/hash.js';
import { invalidateByInboundTx } from '../gate/gateway.js';
import { getAutonomy } from '../gate/settings.js';
import { staleCardsTx } from '../gate/review.js';
import { reviewHooks } from './review.js';
import { SLACK_LINK_SQL, slackComparable } from '../gate/slack.js';
import { localDate } from './day.js';
import { resolveDeadline } from './deadline.js';
import { DeferJobError, enqueue, PermanentJobError } from './jobs.js';
import type { QReadCandidates, QReadEvent } from './ports.js';
import { isScope, projectScope } from './routing.js';
import { getStage, loadOwnerSettings, quoteInText, recordStage, runStep,
  threadMessages, type OrchDeps } from './support.js';

// ─────────────────────────────── 1. normalize ───────────────────────────────

/** What every normalizer returns, reduced to what orch stores. */
export interface Normalized {
  kind: 'message' | 'edit' | 'delete';
  objectKey: string;
  objectVersion: number;
  occurredAt: string;
  /** `internal`: the owner's own document or data (a Bear note, D-360; a location, D-385), not a message to anyone. */
  direction: 'in' | 'out' | 'internal';
  threadKey: string;
  conversation: { key: string; type: string | null; title: string | null };
  author: { kind: string; id: string } | null;
  /** The author's display name as the connector saw it (D-284 (12)): names a first-seen person. */
  authorName?: string | null;
  contactKey?: string;
  text: string | null;
  contentHash: string;
  permalink: string | null;
  mentionsOwner: boolean;
  forwarded: { fromName: string | null; date: string } | null;
  badges: string[];
  /**
   * Stored and searchable but never Q-read (D-365, D-366): `promotions` / `social` (Gmail's categories, never absorbed
   * either), `calendar` (a calendar event; absorbed when it is history) or `location` (an OwnTracks message, never
   * absorbed, D-385).
   */
  noTriage?: string | null;
  /** The provider's copy carries sbrain's own send marker (Gmail's X-Sbrain-Idem header): the own echo (§7.7). */
  ownEcho?: boolean;
  /** A document's facts: a Bear note's title, place, tags for the absorb pass (D-360); a location's fields (D-385). */
  document?: EventDocument;
}

/** What rides in the normalize record's `document`. */
export type EventDocument = BearDocument | LocationDocument;

/** Picks the source's normalizer. Null: the payload carries nothing someone said. Throws for an unknown connector. */
export function normalizeRaw(connector: string, payload: unknown): Normalized | null {
  switch (connector) {
    case 'sim': {
      const n = normalizeSim(payload);
      return { ...n, forwarded: n.forwarded ? { fromName: n.forwarded.fromName, date: n.forwarded.date } : null, badges: [...n.badges] };
    }
    case 'slack': {
      // The conversation's name (D-430), which the connector stores beside the message when it knows it (RawSlack
      // `channel_name`, optional: older rows have none): shown as the conversation entity's attrs.title is, `#name`
      // for a channel, the members' names for a DM (slackConversationTitle). Read loosely and kept out of the strict
      // row parse, so a name that is not what the schema expects never fails the message itself.
      const { channel_name: channelName, ...row } = (payload ?? {}) as { channel_name?: unknown; channel_type?: unknown };
      const n = normalizeSlack(row);
      if (!n) return null;
      const channelType = row.channel_type;
      const email = n.direction === 'in' && n.author?.kind === 'slack_user'
        ? (payload as { user_emails?: Record<string, string> }).user_emails?.[n.author.id] : undefined;
      const names = (payload as { user_names?: Record<string, string> }).user_names;
      const authorName = n.direction === 'in' && n.author?.kind === 'slack_user' ? names?.[n.author.id] ?? null : null;
      const type = ChannelType.safeParse(channelType);
      const title = typeof channelName === 'string' && channelName.trim() !== ''
        ? slackConversationTitle(type.success ? type.data : 'channel', channelName.trim()) : null;
      return { ...n, conversation: { key: n.conversation.key, type: n.conversation.type, title }, forwarded: null, badges: [],
        authorName, ...(email ? { contactKey: 'email:' + email.trim().toLowerCase() } : {}) };
    }
    case 'telegram_user': {
      const n = normalizeTelegram(payload);
      if (!n) return null;
      const phone = n.direction === 'in' && n.author?.kind === 'telegram_user'
        ? (payload as { sender_phone?: string }).sender_phone : undefined;
      const name = (payload as { sender_name?: string }).sender_name;
      const authorName = n.direction === 'in' && n.author?.kind === 'telegram_user' && typeof name === 'string' ? name : null;
      return { ...n, forwarded: n.forwarded ? { fromName: n.forwarded.fromName, date: n.forwarded.date } : null, badges: [...n.badges],
        authorName, ...(phone ? { contactKey: 'phone:' + phone.replace(/^\+/, '') } : {}) };
    }
    case 'instagram_export': return normalizeInstagram(payload);
    case 'messages_export': return normalizeAppleMessage(payload);
    case 'gmail': {
      const n = normalizeGmail(payload);
      return { ...n, forwarded: null, badges: [...n.badges], authorName: n.direction === 'in' ? n.authorName : null };
    }
    case 'google_calendar': {
      const n = normalizeCalendar(payload);
      return { ...n, forwarded: null, badges: [], authorName: n.direction === 'in' ? n.authorName : null };
    }
    // An AI data export (D-362): the owner's chats with Claude or ChatGPT, stored by `sbrain import`.
    case 'claude_export':
    case 'chatgpt_export':
      return normalizeExport(payload);
    case 'bear':
      return normalizeBear(payload);
    case 'whatsapp': { // D-369: the owner's account through the read-only sidecar
      const n = normalizeWhatsApp(payload);
      return n === null ? null : { ...n, badges: [...n.badges] };
    }
    // The owner's phone (D-385): every OwnTracks message is the owner's own data, `no_triage: location`.
    case 'owntracks': {
      const n = normalizeOwnTracks(payload);
      return { ...n, badges: [...n.badges] };
    }
    default:
      throw new PermanentJobError(`no normalizer for connector ${connector}`);
  }
}

export interface NormalizeStage extends JsonObject {
  kind: Normalized['kind'];
  conversation: { key: string; type: string | null; title: string | null };
  author: { kind: string; id: string } | null;
  /** The author's display name the connector saw (D-284 (12)); absent when none. */
  author_name?: string;
  contact_key?: string;
  mentions_owner: boolean;
  badges: string[];
  forwarded: { fromName: string | null; date: string } | null;
  attachments: { id: string; name: string | null; mime: string | null; size: number | null; status: string }[];
  invalidated: string[];
  /** Normalized.noTriage (D-365, D-366); absent when the event is triaged as usual. */
  no_triage?: string;
  /** A document's facts (a Bear note, D-360; a location, D-385); absent for messages. */
  document?: EventDocument;
}

/**
 * `enqueueRoute: false`: the caller routes the event itself (the `import` job, D-362), so no `route` job is queued per
 * message.
 */
export async function normalizeStage(deps: OrchDeps, rawId: string, opts: { enqueueRoute?: boolean } = {}): Promise<string | null> {
  const { sql } = deps;
  const [raw] = await sql<{ source_id: string; payload: unknown; connector: string; domain: string; scope: string; status: string }[]>`
    SELECT r.source_id, r.payload, s.connector, s.domain, coalesce(s.default_scope, domain_scope(s.domain)) AS scope, s.status
    FROM raw_inbound r JOIN sources s ON s.id = r.source_id WHERE r.id = ${rawId}`;
  if (!raw) throw new PermanentJobError('raw row not found');
  if (raw.status === 'revoked') return null; // the gate rejects ingestion from revoked sources (§7.2)
  const n = normalizeRaw(raw.connector, raw.payload);
  if (!n) return null;

  const files = await sql<{ id: string; name: string | null; mime: string | null; size: string | null; status: string }[]>`
    SELECT id, name, mime, size::text AS size, status FROM attachments WHERE raw_id = ${rawId} ORDER BY ordinal`;
  const badges = [...new Set([...n.badges, ...(files.length > 0 ? ['attachment'] : [])])];
  // Origin comes from code and provider-set fields only (§7.4, D-66): the owner's own message, with no forwarded
  // content or file in it, is `owner`; everything else is `external` (provenance; the integrity label is gone, D-256).
  // An outbound message sbrain sent itself (its object key is an execution's external_ref) is `owner_approved`: the
  // own echo (§7.7, plan T8), never read as the owner's own words. The route stage catches an echo that arrives
  // before its execution recorded the ref.
  const echo = n.direction === 'out' && (n.ownEcho === true || await sentBySbrain(sql, n.objectKey));
  // A document of the owner's (a Bear note, `internal`, D-360) is the owner's own words, whatever its badges say.
  const origin = echo ? 'owner_approved' : n.direction === 'internal' || (n.direction === 'out' && badges.length === 0) ? 'owner' : 'external';
  const contentHash = Buffer.from(n.contentHash, 'hex');
  // One transaction (#17): the event, the invalidation it causes and its stage record. A crash between the insert and
  // the invalidation used to store the message without killing the stale cards, and the re-run (which finds the event
  // already there) never invalidated them. The route job may come after: a re-run finds the event and enqueues it.
  const { eventId } = await sql.begin(async (tx) => {
    const inserted = await tx<{ id: string }[]>`
      INSERT INTO events (raw_id, source_id, domain, direction, object_key, object_version, occurred_at, thread_key, text,
                          content_hash, origin, permalink, scope)
      VALUES (${rawId}, ${raw.source_id}, ${raw.domain}, ${n.direction}, ${n.objectKey}, ${n.objectVersion}, ${n.occurredAt},
              ${n.threadKey}, ${n.text}, ${contentHash}, ${origin}, ${n.permalink}, ${raw.scope})
      ON CONFLICT (source_id, object_key, object_version) DO NOTHING
      RETURNING id`;
    let id = inserted[0]?.id;
    if (id === undefined) {
      // The same message version stored twice (a redelivery the raw dedup can't see, e.g. live and sweep).
      const [existing] = await tx<{ id: string }[]>`
        SELECT id FROM events WHERE source_id = ${raw.source_id} AND object_key = ${n.objectKey} AND object_version = ${n.objectVersion}`;
      if (!existing) throw new Error('event conflict without a row');
      id = existing.id;
    }
    // A newer inbound message on a thread kills the live cards answering an older one (§9.5, D-123).
    let killed: string[] = [];
    if (inserted.length > 0 && n.direction === 'in' && n.kind !== 'delete') {
      killed = await invalidateByInboundTx(tx, { threadKey: n.threadKey, occurredAt: new Date(n.occurredAt) });
      // The review cards it makes stale go back to the Writer, and so do the owner's sends it just stopped (D-353).
      await staleCardsTx(tx, reviewHooks({ now: deps.now, timeZone: deps.gate.timeZone }),
        { threadKey: n.threadKey, occurredAt: new Date(n.occurredAt), killed });
    }
    await recordStage<NormalizeStage>(tx, id, 'normalize', {
      kind: n.kind, conversation: n.conversation, author: n.author, ...(n.authorName ? { author_name: n.authorName } : {}),
      ...(n.contactKey ? { contact_key: n.contactKey } : {}),
      mentions_owner: n.mentionsOwner, badges,
      forwarded: n.forwarded,
      attachments: files.map((f) => ({ id: f.id, name: f.name, mime: f.mime, size: f.size === null ? null : Number(f.size), status: f.status })),
      invalidated: killed, ...(n.noTriage ? { no_triage: n.noTriage } : {}), ...(n.document ? { document: n.document } : {}),
    });
    crashPoint('orch.normalize.after_stage_write'); // inside the transaction: the re-run starts from nothing
    return { eventId: id, invalidated: killed };
  });
  if (opts.enqueueRoute !== false) await enqueue(sql, 'route', { event_id: eventId }, { jobKey: `event:${eventId}:route` });
  return eventId;
}

/** True when an execution sent this object (its external_ref is the connector's object key, the own-echo contract). */
async function sentBySbrain(sql: Db, objectKey: string): Promise<boolean> {
  const [hit] = await sql`SELECT 1 FROM executions WHERE external_ref = ${objectKey} LIMIT 1`;
  return hit !== undefined;
}

/**
 * How long an `unknown` send can still be matched by its text (D-264): the gate's reconcile window for `unknown`
 * executions (reconcileStuck's unknownMaxAgeMs), measured on finished_at like it.
 */
export const UNKNOWN_ECHO_MAX_MS = 24 * 60 * 60_000;

/**
 * True when a send to this conversation whose outcome sbrain does not know yet carried exactly this text (D-264): an
 * execution still `executing`, or `unknown` (an ambiguous executor failure, or a crash the provider lookup could not
 * settle) that ended less than UNKNOWN_ECHO_MAX_MS ago. Such a send has no external_ref, so the provider's echo can't
 * be matched by key; its text is the action's `params.text` (the own-echo contract of every message send).
 */
async function unsettledSendWithText(sql: Db, conversationKey: string, text: string | null): Promise<boolean> {
  // Both sides with Slack's link markup unwrapped: Slack stores a post's bare URLs as `<https://…>` (D-268).
  const t = slackComparable(text ?? '');
  if (t === '') return false;
  const [hit] = await sql`
    SELECT 1 FROM executions x JOIN actions a ON a.id = x.action_id
    WHERE (x.status = 'executing'
           OR (x.status = 'unknown' AND x.finished_at > now() - ${UNKNOWN_ECHO_MAX_MS} * interval '1 millisecond'))
      AND a.derived->'recipients' ? ${conversationKey}
      AND btrim(regexp_replace(a.params->>'text', ${SLACK_LINK_SQL}, ${'\\1'}, 'g'), E' \t\r\n') = ${t}
    LIMIT 1`;
  return hit !== undefined;
}

// ─────────────────────────────── 2. route ───────────────────────────────

export interface RouteStage extends JsonObject {
  author_id: string | null;
  author_status: string | null;
  conversation_id: string | null;
  /** The conversation's short name (the sim channel for chat.send). */
  channel: string | null;
  owner_member: boolean;
  project_id: string | null;
  method: 'channel' | 'thread' | 'sender' | null;
  /**
   * The event's scope after routing (plan T4): the project's, else the conversation rule's, else the source default.
   * Absent on records written before migration 0016.
   */
  scope?: string;
  /** 'qread', 'absorb' (history, D-348), or why the event stops here. */
  next: string;
}

interface EventRow {
  id: string;
  source_id: string;
  domain: string;
  scope: string;
  object_key: string;
  direction: 'in' | 'out' | 'internal';
  occurred_at: Date;
  thread_key: string | null;
  text: string | null;
  project_id: string | null;
  author_id: string | null;
  origin: 'owner' | 'owner_approved' | 'system' | 'external';
}

async function loadEvent(sql: Db, eventId: string): Promise<EventRow> {
  const [e] = await sql<EventRow[]>`
    SELECT id, source_id, domain, scope, object_key, direction, occurred_at, thread_key, text, project_id, author_id, origin
    FROM events WHERE id = ${eventId}`;
  if (!e) throw new PermanentJobError('event not found');
  return e;
}

async function entityByAlias(sql: Db, kind: string, value: string): Promise<{ id: string; status: string; attrs: JsonObject } | null> {
  const [row] = await sql<{ id: string; status: string; attrs: JsonObject }[]>`
    SELECT e.id, e.status, e.attrs FROM entity_aliases a JOIN entities e ON e.id = a.entity_id
    WHERE a.alias_kind = ${kind} AND a.value = ${value}`;
  return row ?? null;
}

export async function ownerEntityId(sql: Db): Promise<string | null> {
  const [row] = await sql<{ id: string }[]>`
    SELECT id FROM entities WHERE kind = 'person' AND attrs->>'owner' = 'true' AND merged_into IS NULL ORDER BY id LIMIT 1`;
  return row?.id ?? null;
}

/** The person behind a sender identity; an unknown inbound sender becomes an `unverified` person (§7.5). */
async function resolveAuthor(sql: Db, author: { kind: string; id: string }, direction: 'in' | 'out' | 'internal',
  name: string | null = null): Promise<{ id: string; status: string }> {
  const placeholder = `${author.kind}:${author.id}`;
  const hit = await entityByAlias(sql, author.kind, author.id);
  if (hit) {
    // A person first seen without a name gets the one the connector now saw (D-284 (12)); a name the owner set stays.
    if (name !== null && direction === 'in' && hit.status === 'unverified') {
      await sql`UPDATE entities SET name = ${name} WHERE id = ${hit.id} AND name = ${placeholder} AND status = 'unverified'`;
    }
    return hit;
  }
  let id: string | null = direction === 'out' ? await ownerEntityId(sql) : null;
  if (id === null) {
    const owner = direction === 'out';
    const [row] = await sql<{ id: string }[]>`
      INSERT INTO entities (kind, name, status, attrs)
      VALUES ('person', ${owner ? 'Owner' : name ?? placeholder}, ${owner ? 'active' : 'unverified'},
              ${sql.json(owner ? { owner: true } : { first_seen_as: placeholder })})
      RETURNING id`;
    if (!row) throw new Error('entity insert failed');
    id = row.id;
  }
  await sql`INSERT INTO entity_aliases (entity_id, alias_kind, value) VALUES (${id}, ${author.kind}, ${author.id})
            ON CONFLICT (alias_kind, value) DO NOTHING`;
  const winner = await entityByAlias(sql, author.kind, author.id); // a concurrent route may have won the alias
  if (!winner) throw new Error('alias vanished');
  return winner;
}

/**
 * Conversation types the owner is always a member of (plan T2): Slack `im` and `mpim`, a Telegram private chat, an email
 * the owner sent or is a To/Cc recipient of (`email`; a list or Bcc copy is `email_list`, D-365).
 */
const OWNER_MEMBER_TYPES: ReadonlySet<string> = new Set(['im', 'mpim', 'user', 'email']);

/**
 * How long the route stage waits for an outbound message that may be sbrain's own echo (plan T8): while a send to the
 * same conversation is `executing` and started less than this ago, the echo can arrive before the execution records
 * its external_ref; and for this long after a send to it ended `unknown` (D-264), whose ref may never be recorded.
 * Past it the message is taken as the owner's (a stuck execution is the gate's reconcile, never ours).
 */
export const ECHO_WAIT_MS = 2 * 60_000;
const ECHO_RETRY_MS = 2_000;

/**
 * A send to this conversation may still echo: its action's derived recipients name the conversation key, and it is
 * `executing` (started < ECHO_WAIT_MS ago) or ended `unknown` < ECHO_WAIT_MS ago (D-264).
 */
async function sendInFlight(sql: Db, conversationKey: string): Promise<boolean> {
  const [hit] = await sql`
    SELECT 1 FROM executions x JOIN actions a ON a.id = x.action_id
    WHERE ((x.status = 'executing' AND x.started_at > now() - ${ECHO_WAIT_MS} * interval '1 millisecond')
           OR (x.status = 'unknown' AND x.finished_at > now() - ${ECHO_WAIT_MS} * interval '1 millisecond'))
      AND a.derived->'recipients' ? ${conversationKey}
    LIMIT 1`;
  return hit !== undefined;
}

/** Conversations whose messages are stored and searchable but never triaged (§7.6): the owner's list, plus serve's. */
async function mutedConversations(sql: Db, deps: Pick<OrchDeps, 'mutedConversations'>): Promise<Set<string>> {
  const [r] = await sql<{ value: unknown }[]>`SELECT value FROM owner_settings WHERE key = 'muted_conversations'`;
  const listed = Array.isArray(r?.value) ? r.value.filter((k): k is string => typeof k === 'string') : [];
  return new Set([...listed, ...(deps.mutedConversations ?? [])]);
}

export async function routeStage(deps: OrchDeps, eventId: string, opts: { contextOnly?: boolean } = {}): Promise<RouteStage> {
  const { sql } = deps;
  const done = await getStage<RouteStage>(sql, eventId, 'route');
  if (done) {
    if (!opts.contextOnly && done.next === 'qread') await enqueue(sql, 'qread', { event_id: eventId }, { jobKey: `event:${eventId}:qread` });
    if (done.next === 'absorb') {
      const norm = await getStage<NormalizeStage>(sql, eventId, 'normalize');
      if (norm) await enqueueAbsorb(sql, await absorbJobOf(sql, (await loadEvent(sql, eventId)).source_id, norm.conversation.key));
    }
    return done;
  }
  const e = await loadEvent(sql, eventId);
  const norm = await getStage<NormalizeStage>(sql, eventId, 'normalize');
  if (!norm) throw new PermanentJobError('event has no normalize record');

  // Own echo (§7.7, plan T8): an outbound message normalize took for the owner's may be a send whose external_ref was
  // recorded after it, or is about to be, or never will be (an `unknown` send: matched by its text, D-264). Wait
  // (bounded, no attempt spent) while a send to this conversation runs or has just ended `unknown`.
  let origin = e.origin;
  if (e.direction === 'out' && origin === 'owner') {
    if (await sentBySbrain(sql, e.object_key) || await unsettledSendWithText(sql, norm.conversation.key, e.text)) {
      origin = 'owner_approved';
      await sql`UPDATE events SET origin = 'owner_approved' WHERE id = ${eventId}`;
    } else if (await sendInFlight(sql, norm.conversation.key)) {
      throw new DeferJobError('a send to this conversation is executing: possible own echo', ECHO_RETRY_MS);
    }
  }

  const author = norm.author ? await resolveAuthor(sql, norm.author, e.direction, norm.author_name ?? null) : null;
  if (author && norm.contact_key && e.direction === 'in') {
    // Knowledge identity only. Preserve routing ids and flag changed identifiers as ambiguous.
    await sql`UPDATE entities SET attrs = attrs || jsonb_build_object('knowledge_contact',
      CASE WHEN NOT (attrs ? 'knowledge_contact') THEN ${norm.contact_key}::text
           WHEN attrs->>'knowledge_contact' = ${norm.contact_key} THEN ${norm.contact_key}::text ELSE NULL END)
      WHERE id=${author.id} AND attrs->>'knowledge_contact' IS DISTINCT FROM ${norm.contact_key}
        AND NOT (attrs ? 'owner')`;
  }
  const conv = await entityByAlias(sql, 'conversation', norm.conversation.key);
  const ownerId = await ownerEntityId(sql);
  const members = Array.isArray(conv?.attrs['members']) ? (conv.attrs['members'] as string[]) : [];
  // The owner is in every one-to-one or small-group private conversation: a Slack DM (`im`) or group DM (`mpim`), a
  // Telegram private chat (`user`; plan T2). Elsewhere, only when a conversation rule lists them.
  const ownerMember = OWNER_MEMBER_TYPES.has(norm.conversation.type ?? '') || (ownerId !== null && members.includes(ownerId));

  // Project: conversation rule, then thread continuity, then the sender's single active project (§7.5).
  let projectId: string | null = typeof conv?.attrs['project_id'] === 'string' ? conv.attrs['project_id'] : null;
  let method: RouteStage['method'] = projectId !== null ? 'channel' : null;
  if (projectId === null && e.thread_key !== null) {
    const [prev] = await sql<{ project_id: string }[]>`
      SELECT project_id FROM events WHERE thread_key = ${e.thread_key} AND project_id IS NOT NULL AND id <> ${eventId}
      ORDER BY occurred_at LIMIT 1`;
    if (prev) { projectId = prev.project_id; method = 'thread'; }
  }
  if (projectId === null && author) {
    const [person] = await sql<{ attrs: JsonObject }[]>`SELECT attrs FROM entities WHERE id = ${author.id}`;
    const projects = Array.isArray(person?.attrs['projects']) ? (person.attrs['projects'] as string[]) : [];
    if (projects.length === 1) {
      const p = await entityByAlias(sql, 'project', projects[0] ?? '');
      if (p) { projectId = p.id; method = 'sender'; }
    }
  }
  // Scope (§7.5, plan T4): the project's, else the conversation rule's (`sbrain route set`), else the source default
  // normalize stored.
  const convScope = isScope(conv?.attrs['scope']) ? conv.attrs['scope'] : null;
  const scope = (await projectScope(sql, projectId)) ?? convScope ?? e.scope;
  await sql`
    UPDATE events SET author_id = ${author?.id ?? null}, participants = ${author ? [author.id] : []}::uuid[],
      project_id = ${projectId}, route_method = ${method}, route_confidence = ${method === null ? null : 1}, scope = ${scope}
    WHERE id = ${eventId}`;

  // The prefilter (§7.6): every source is triaged (D-239; the synthetic-only default of D-143 is gone, D-260).
  const muted = await mutedConversations(sql, deps);
  let next = norm.kind === 'delete' ? 'deleted'
    : muted.has(norm.conversation.key) ? 'muted'
    // The owner's own messages are read for their commitments (S-own, M2); sbrain's own sends (origin owner_approved)
    // and anything with forwarded content are not the owner's own text, so they aren't.
    : e.direction !== 'in' ? (origin === 'owner_approved' ? 'own_echo'
      : origin === 'owner' && (e.text ?? '').trim() !== '' ? 'qread' : 'owner_outbound')
    // Bots, channels and chats are read like anyone (D-321): a CI or alert bot can carry a real ask. Only an event with
    // no sender at all has no one to answer.
    : norm.author === null ? 'noise'
    : (e.text ?? '').trim() === '' ? 'empty'
    : 'qread';
  // A Bear note (D-360) is the owner's document, not a message: never Q-read, whatever its date. Every version with text
  // goes to the absorb pass (the pass reads the latest one); a locked note has no text to read; a deletion goes there
  // only when an earlier version did, so the memory learns the note is gone.
  const [src] = await sql<{ connector: string }[]>`SELECT connector FROM sources WHERE id = ${e.source_id}`;
  if (src?.connector === 'bear' && next !== 'muted') {
    if (norm.kind === 'delete') {
      const [before] = await sql`
        SELECT 1 FROM events o JOIN event_stages s ON s.event_id = o.id AND s.stage = 'route'
        WHERE o.source_id = ${e.source_id} AND o.object_key = ${e.object_key} AND o.id <> ${eventId} AND s.result->>'next' = 'absorb'
        LIMIT 1`;
      next = before ? 'absorb' : 'deleted';
    } else {
      next = e.text === null ? 'locked' : e.text.trim() === '' ? 'empty' : 'absorb';
    }
  }
  // An edit of a message already read (§7.7: an edit is a new version of the same object) is stored and shown in its
  // thread, but not Q-read again: a corrected typo would otherwise start a second inbound session on the same
  // ask, and the sender would get two replies (D-284 (10)). A session still running sees the edit in its thread; a
  // queued send on the thread was already invalidated by the edit's arrival (newer inbound).
  // History (D-348): a message from before the source's activation is absorbed into knowledge/ by the `absorb` job,
  // never Q-read, the owner's own included; so is a later edit of a message that was absorbed.
  if (next === 'qread') {
    const [h] = await sql<{ history: boolean }[]>`
      SELECT e.occurred_at < s.activated_at AS history FROM events e JOIN sources s ON s.id = e.source_id WHERE e.id = ${eventId}`;
    if (h?.history === true) next = 'absorb';
  }
  // Never triaged (D-365, D-366): Gmail's promotions and social categories are stored and searchable only; a calendar
  // event is the agenda, and absorbed when it is history (its start before the activation). A location message
  // (D-385) routes `location`: stored and searchable, never Q-read and never absorbed point by point, whatever its
  // date (the timeline reads the stays, `sbrain location` shows them).
  if (norm.no_triage !== undefined && norm.kind !== 'delete' && next !== 'muted' && next !== 'own_echo') {
    if (norm.no_triage !== 'calendar') next = norm.no_triage;
    else {
      const [h] = await sql<{ history: boolean }[]>`
        SELECT e.occurred_at < s.activated_at AS history FROM events e JOIN sources s ON s.id = e.source_id WHERE e.id = ${eventId}`;
      next = h?.history === true && (e.text ?? '').trim() !== '' ? 'absorb' : 'calendar';
    }
  }
  // An AI data export (D-362) is the owner's own chats with an assistant, imported once: every message of it is
  // absorbed, whatever its date; nothing in it is an ask to triage or a commitment to a person.
  if (next !== 'deleted' && await exportSource(sql, e.source_id)) next = 'absorb';
  if (next === 'qread' && norm.kind === 'edit') {
    const [read] = await sql<{ next: string }[]>`
      SELECT s.result->>'next' AS next FROM events o JOIN event_stages s ON s.event_id = o.id AND s.stage = 'route'
      WHERE o.source_id = ${e.source_id} AND o.object_key = ${e.object_key} AND o.id <> ${eventId}
        AND s.result->>'next' IN ('qread', 'edited', 'sender_quota', 'absorb') -- sender_quota: rows from before D-321
      ORDER BY (s.result->>'next' = 'absorb') DESC LIMIT 1`;
    if (read) next = read.next === 'absorb' ? 'absorb' : 'edited';
  }
  const result = await recordStage<RouteStage>(sql, eventId, 'route', {
    author_id: author?.id ?? null, author_status: author?.status ?? null, conversation_id: conv?.id ?? null,
    channel: norm.conversation.title ?? null, owner_member: ownerMember, project_id: projectId, method, scope, next,
  });
  crashPoint('orch.route.after_stage_write'); // restart: the re-run finds the record and enqueues qread or absorb
  if (!opts.contextOnly && result.next === 'qread') await enqueue(sql, 'qread', { event_id: eventId }, { jobKey: `event:${eventId}:qread` });
  if (result.next === 'absorb') await enqueueAbsorb(sql, await absorbJobOf(sql, e.source_id, norm.conversation.key));
  return result;
}

async function exportSource(sql: Db, sourceId: string): Promise<boolean> {
  const [s] = await sql<{ connector: string }[]>`SELECT connector FROM sources WHERE id = ${sourceId}`;
  return isExportConnector(s?.connector);
}

/**
 * The absorb job an event routed `absorb` feeds: its conversation's (a Gmail thread's: its mailbox's, D-365); for an
 * export source, the source's one job over all its conversations (D-362), so thousands of short chats are read a slice
 * at a time by one session after another, never thousands of sessions at once.
 */
async function absorbJobOf(sql: Db, sourceId: string, conversation: string): Promise<AbsorbJob> {
  const [s] = await sql<{ connector: string }[]>`SELECT connector FROM sources WHERE id = ${sourceId}`;
  if (s && (isExportConnector(s.connector) || chatArchive(s.connector))) return { source: sourceId, all: true };
  return { source: sourceId, conversation: absorbConversation(conversation) };
}

// ─────────────────────────────── 3. qread + triage ───────────────────────────────

export interface QReadAskResult extends JsonObject {
  index: number;
  addressee: 'owner' | 'owner_likely' | 'group' | 'other';
  deadline: string | null;
  deadline_unparsed: string | null;
  /** `act`: an inbound session handles it (D-327; `case` in records written before, read as `act`). */
  triage: 'act' | 'brief' | 'none';
  reason: string;
}

export interface QReadStage extends JsonObject {
  skipped: string | null;
  /** The event is the owner's own message: its commitments are recorded, its asks are never acted on. */
  owner_message?: boolean;
  output: JsonObject | null;
  /** Asks and commitments whose quote is not in the text, kept all the same (information only, D-320). */
  unquoted: { asks: number; commitments: number };
  asks: QReadAskResult[];
}

export async function qreadStage(deps: OrchDeps, eventId: string): Promise<QReadStage> {
  const { sql } = deps;
  // Pull mode (D-427): agents act when the owner asks. A message from someone else is stored, routed and searchable
  // (memory_search, the day's experiences), but not Q-read: its reading would feed only triage, the heartbeat and the
  // brief, none of which act in pull mode. No model call and no record (its job ends: a later switch to push reads
  // only what arrives after it). The owner's own messages are still read, for their commitments.
  const pull = await getAutonomy(sql) === 'pull';
  let stage = await getStage<QReadStage>(sql, eventId, 'qread');
  if (!stage && pull && (await loadEvent(sql, eventId)).direction === 'in') {
    // A message that stopped a queued send (normalize's `invalidated`) still gets its session: the owner asked for
    // that send, and the stopped reply is the session's to redo or drop.
    const norm = await getStage<NormalizeStage>(sql, eventId, 'normalize');
    if ((norm?.invalidated.length ?? 0) > 0) await enqueueInbound(sql, eventId);
    return { skipped: 'pull', output: null, unquoted: { asks: 0, commitments: 0 }, asks: [] };
  }
  if (!stage) {
    stage = await classify(deps, eventId, pull);
    crashPoint('orch.qread.after_stage_write'); // restart: the re-run reads the record (no model call), enqueues inbound
  }
  // A record written before D-327 says `case` for `act`.
  stage = { ...stage, asks: stage.asks.map((a) => ((a.triage as string) === 'case' ? { ...a, triage: 'act' as const } : a)) };
  // The owner's own commitments (S-own): recorded once, silently; the record is idempotent on its own stage.
  const owned = stage.output === null ? [] : QReadOutput.parse(stage.output).commitments.filter((k) => k.who === 'owner');
  if (stage.owner_message === true && owned.length > 0) {
    const e = await loadEvent(sql, eventId);
    const { timeZone, windows } = await loadOwnerSettings(sql, deps);
    await recordOwnerCommitments(sql, { eventId, commitments: owned, occurredAt: e.occurred_at, timeZone, windows,
      domain: e.domain, scope: e.scope, projectId: e.project_id, threadKey: e.thread_key });
  }
  // One inbound session per event (D-327): for an ask marked for action, or for a message that stopped a queued send
  // on its thread (the normalize stage's `invalidated`): the stopped reply is that session's to redo or drop. In pull
  // mode (D-427) an ask starts nothing: the owner hands it to an agent when they want it handled.
  const norm = await getStage<NormalizeStage>(sql, eventId, 'normalize');
  if ((!pull && stage.asks.some((a) => a.triage === 'act')) || (norm?.invalidated.length ?? 0) > 0) await enqueueInbound(sql, eventId);
  return stage;
}

/** The `inbound` job of an event, once while pending (A3, D-327): a re-run after its crash point is a second attempt. */
export async function enqueueInbound(sql: Db, eventId: string): Promise<void> {
  await enqueue(sql, 'inbound', { event_id: eventId }, { jobKey: `event:${eventId}:inbound`, maxAttempts: INBOUND_ATTEMPTS });
}

/** Attempts of an `inbound` job: once more after a crash, never after a halt (orch/inbound.ts; D-327). */
export const INBOUND_ATTEMPTS = 2;

const H = 3_600_000;

/**
 * The tier an inbound item suggests (the seed of its session, and the triage eval): `interrupt` when its resolved
 * deadline is under 4 h away or the Q-reader read it as `urgent`, else `decide`. A suggestion only: the notifier
 * grants an interrupt by its own rule. A forwarded message always suggests `decide`: its text, and so its deadline, is
 * not the sender's (D-224). Pure, so the eval (src/cli/eval/) runs the same mapping (D-222).
 */
export function suggestedTier(deadline: Date | null, urgent: boolean, now: Date, forwarded = false): 'interrupt' | 'decide' {
  if (forwarded) return 'decide';
  const soon = deadline !== null && deadline.getTime() - now.getTime() < 4 * H;
  return soon || urgent ? 'interrupt' : 'decide';
}

async function readItem(sql: Db, eventId: string) {
  const e = await loadEvent(sql, eventId);
  const norm = await getStage<NormalizeStage>(sql, eventId, 'normalize');
  const route = await getStage<RouteStage>(sql, eventId, 'route');
  if (!norm || !route) throw new PermanentJobError('event not routed');
  const text = e.text ?? '';

  const [author] = route.author_id === null ? [] : await sql<{ name: string; status: 'active' | 'unverified' | 'archived' }[]>`
    SELECT name, status FROM entities WHERE id = ${route.author_id}`;
  const event: QReadEvent = {
    eventId, sourceId: e.source_id, occurredAt: e.occurred_at.toISOString(), conversation: norm.conversation,
    author: { personId: route.author_id, name: author?.name ?? null, status: author?.status ?? null },
    direction: e.direction === 'out' ? 'out' : 'in', text, mentionsOwner: norm.mentions_owner, badges: norm.badges,
    forwarded: norm.forwarded, attachments: norm.attachments,
    thread: [],
  };
  return { e, norm, route, event };
}

type Item = Awaited<ReturnType<typeof readItem>>;

/** One in-flight read per conversation day in the serve process. Other jobs still own their own
 * commitments and inbound dispatch. A message arriving mid-read joins the next burst. */
const reading = new WeakMap<Db, Map<string, Promise<void>>>();

async function classify(deps: OrchDeps, eventId: string, pull: boolean): Promise<QReadStage> {
  const { sql } = deps;
  const item = await readItem(sql, eventId);
  const { timeZone } = await loadOwnerSettings(sql, deps);
  const day = localDate(item.e.occurred_at, timeZone);
  const key = JSON.stringify([item.e.source_id, item.e.thread_key ?? eventId, day]);
  const active = reading.get(sql) ?? new Map<string, Promise<void>>();
  reading.set(sql, active);
  for (;;) {
    const pending = active.get(key);
    if (pending) {
      await pending;
      const done = await getStage<QReadStage>(sql, eventId, 'qread');
      if (done) return done;
      continue;
    }
    const work = classifyPending(deps, item, timeZone, day, pull);
    active.set(key, work);
    try {
      await work;
      const stage = await getStage<QReadStage>(sql, eventId, 'qread');
      if (!stage) throw new Error('missing reading for event');
      return stage;
    } finally { active.delete(key); }
  }
}

async function classifyPending(deps: OrchDeps, item: Item, timeZone: string, day: string, pull: boolean): Promise<void> {
  const { sql } = deps;
  const { e } = item;
  if (await getStage(sql, e.id, 'qread')) return;
  const reader = deps.steps.qreader;
  // Recover a successful single read from before its stage write, even if a new sibling arrived.
  const [prior] = await sql`SELECT 1 FROM runs WHERE agent_id='qreader' AND trigger_kind='event'
    AND trigger_ref=${e.id} AND status='ok'`;
  const siblings = prior || !reader.classifyBurst || !e.thread_key ? [] : await sql<{ id: string }[]>`
    SELECT DISTINCT o.id FROM events o JOIN jobs j ON j.job_key = 'event:' || o.id || ':qread'
    JOIN event_stages r ON r.event_id = o.id AND r.stage='route' AND r.result->>'next'='qread'
    WHERE o.source_id=${e.source_id} AND o.thread_key=${e.thread_key} AND o.domain=${e.domain} AND o.id<>${e.id}
      AND (o.occurred_at AT TIME ZONE ${timeZone})::date = ${day}::date AND o.erased_at IS NULL
      AND j.task='qread' AND j.status IN ('queued','running')
      AND (NOT ${pull}::boolean OR o.direction <> 'in') -- pull (D-427): other people's messages are not read
      AND NOT EXISTS (SELECT 1 FROM event_stages q WHERE q.event_id=o.id AND q.stage='qread')
      AND NOT EXISTS (SELECT 1 FROM runs u WHERE u.agent_id='qreader' AND u.trigger_kind='event'
        AND u.trigger_ref=o.id AND u.status='ok')`;
  const items = [item, ...await Promise.all(siblings.map((x) => readItem(sql, x.id)))].sort((a, b) =>
    a.e.occurred_at.getTime() - b.e.occurred_at.getTime() || a.e.id.localeCompare(b.e.id));
  const first = items[0]!;
  const ids = items.map((x) => x.e.id);
  if (e.thread_key) first.event.thread = await threadMessages(sql, e.thread_key, {
    before: items[items.length - 1]!.e.occurred_at, excludeIds: ids, liveDays: { zone: timeZone, dates: [day] },
  });
  const projects = await sql<{ id: string; name: string; description: string | null }[]>`
    SELECT id, name, attrs->>'description' AS description FROM entities
    WHERE kind = 'project' AND status = 'active' AND merged_into IS NULL ORDER BY name`;
  const people = await sql<{ id: string; name: string; role: string | null }[]>`
    SELECT id, name, attrs->>'role' AS role FROM entities
    WHERE kind = 'person' AND status = 'active' AND merged_into IS NULL ORDER BY name`;
  const candidates: QReadCandidates = { projects, people };
  const spec = { agent: 'qreader', runtime: 'step', triggerKind: 'event', triggerRef: e.id,
    treeId: e.id, domain: e.domain, pick: { route: 'qreader' },
    manifest: { event: e.id, events: ids, day, context: first.event.thread.length,
      candidates: { projects: projects.length, people: people.length } } } as const;
  if (items.length === 1 || !reader.classifyBurst) {
    const output = await runStep(deps, spec, (auth) => reader.classify(item.event, candidates, auth),
      (out) => QReadOutput.parse(out) as unknown as JsonObject);
    await recordStage(sql, e.id, 'qread', resolveReading(deps, item, QReadOutput.parse(output), candidates, timeZone));
    return;
  }
  // Persist every reading with the successful run. After a crash each job can dispatch its own
  // result without asking the model again, even if the set of pending jobs has changed.
  const burst = reader.classifyBurst.bind(reader);
  await runStep(deps, { ...spec, onOk: async (tx, output) => {
    for (const x of items) {
      const q = QReadOutput.parse((output as JsonObject)[x.e.id]);
      await recordStage(tx, x.e.id, 'qread', resolveReading(deps, x, q, candidates, timeZone));
    }
  } }, (auth) => burst(items.map((x) => x.event), candidates, auth), (out) => {
    const rows = z.array(z.object({ eventId: z.string(), reading: QReadOutput })).parse(out);
    const byId = new Map(rows.map((x) => [x.eventId, x.reading]));
    if (rows.length !== ids.length || !ids.every((id) => byId.has(id))) throw new Error('incomplete or duplicate burst readings');
    return Object.fromEntries(byId) as unknown as JsonObject;
  });
}

function resolveReading(deps: OrchDeps, { e, event, norm, route }: Item, q: QReadOutput,
  { projects, people }: QReadCandidates, timeZone: string): QReadStage {
  const { text, eventId } = event;
  // Resolve (§7.6): every ask and commitment is kept, quoted or not (D-320: no quote filter; the count of unquoted ones is
  // information only); ids must be candidates (unknown ids would break the FK writes); deadlines come from deadline.ts.
  const { asks, commitments } = q;
  const unquoted = { asks: asks.filter((a) => !quoteInText(a.quote, text)).length,
    commitments: commitments.filter((c) => !quoteInText(c.quote, text)).length };
  const projectIds = new Set(projects.map((p) => p.id));
  const personIds = new Set(people.map((p) => p.id));
  const kept: QReadOutput = { ...q, asks, commitments,
    project: q.project !== null && projectIds.has(q.project) ? q.project : null,
    people: q.people.filter((p) => personIds.has(p)) };
  const ownerMessage = e.direction === 'out' && e.origin === 'owner';
  const results = asks.map((a, index) => (ownerMessage
    ? { index, addressee: 'other' as const, deadline: null, deadline_unparsed: null, triage: 'none' as const, reason: 'owner_message' }
    : triage(a, index, kept, route, e.occurred_at, timeZone, norm.mentions_owner)));
  deps.log?.info('qread', { event: eventId, kind: q.kind, asks: asks.length, unquoted: unquoted.asks });
  return { skipped: null, ...(ownerMessage ? { owner_message: true } : {}), output: kept as unknown as JsonObject,
    unquoted, asks: results };
}

/**
 * Who an ask is for, decided by code from the Q-reader's hint and the route (D-150):
 * - `owner` hint: `owner` when the owner is mentioned or a member of the conversation, else `owner_likely`;
 * - `group` hint (put to everyone in the conversation): `owner` when the conversation is one of the owner's projects'
 *   (its routing rule or thread maps it to the project, not just the sender) and the owner is a member. On the owner's project the owner is the one who answers for the team, so
 *   "could we … by Friday?" in #runtime is the owner's to answer; anywhere else a group ask stays a group ask;
 * - `other` hint: `other`.
 * Every project in the entity directory is one the owner runs (M0 has no third-party projects).
 */
export function addresseeOf(hint: QReadAsk['addressee_hint'], route: Pick<RouteStage, 'owner_member' | 'project_id' | 'method'>,
  mentionsOwner: boolean): QReadAskResult['addressee'] {
  if (hint === 'owner') return mentionsOwner || route.owner_member ? 'owner' : 'owner_likely';
  // The conversation itself must belong to the project (its routing rule, or a thread already on it): a group ask
  // in #general routed only by its sender's single project is not the owner's to answer.
  const projectConversation = route.project_id !== null && (route.method === 'channel' || route.method === 'thread');
  if (hint === 'group') return route.owner_member && projectConversation ? 'owner' : 'group';
  return 'other';
}

/**
 * The triage rule (§7.6 dispatch): `act` (an inbound session, D-327) only for an explicit request or question that
 * code finds addressed to the owner, from any sender (the unverified-sender floor of SEC-08/D-68 is gone, D-260: real
 * senders are created `unverified` and are handled like anyone). Implicit and owner-likely asks go to the brief; asks
 * to someone else or to the group are `none`, stored but never briefed (D-359).
 */
export function triage(a: QReadAsk, index: number, q: Pick<QReadOutput, 'kind'>,
  route: Pick<RouteStage, 'owner_member' | 'project_id' | 'method'>, occurredAt: Date, timeZone: string,
  mentionsOwner: boolean): QReadAskResult {
  const addressee = addresseeOf(a.addressee_hint, route, mentionsOwner);
  const d = a.due_text === null ? null : resolveDeadline(a.due_text, occurredAt, timeZone);
  const base = { index, addressee, deadline: d?.status === 'resolved' ? d.at.toISOString() : null,
    deadline_unparsed: d?.status === 'unparsed' ? a.due_text : null };
  if (q.kind !== 'request' && q.kind !== 'question') return { ...base, triage: 'none', reason: `kind:${q.kind}` };
  // An ask to someone else or to a whole channel is stored and searchable but not the owner's: it never reaches the
  // brief (D-359). One the owner is likely the addressee of still does.
  if (addressee === 'other' || addressee === 'group') return { ...base, triage: 'none', reason: `addressee:${addressee}` };
  if (addressee !== 'owner') return { ...base, triage: 'brief', reason: `addressee:${addressee}` };
  if (a.explicitness !== 'explicit') return { ...base, triage: 'brief', reason: 'implicit' };
  return { ...base, triage: 'act', reason: a.addressee_hint === 'group' ? 'group_ask_on_owner_project' : 'explicit_ask_to_owner' };
}
