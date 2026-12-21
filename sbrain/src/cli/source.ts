// `sbrain source …` and `sbrain route …` (plan T3, T5, T8; D-260 to D-262): register real sources and route real
// conversations without SQL.
//
//   sbrain source add <id> --connector slack|telegram_user|gmail|google_calendar|bear|whatsapp|owntracks --account <ref>
//                     --domain work|personal [--scope project:<name>] [--read-scope <json>] [--activated-at <iso>]
//   sbrain source list
//   sbrain source note <id> [<text> | --clear]                         the owner's note on it, for the agents (D-372)
//   sbrain source slack titles                                         names the Slack conversations (D-430)
//   sbrain source files <id>                                           its attachment rows by kind and status (D-443)
//   sbrain source drop-files <id> --kind <kind> | --chat <chat id> [--confirm]   removes the stored files of a kind
//                                                                      (D-443), or of one Telegram chat (D-445)
//   sbrain route set <conversation> main|project:<name>|<name>|mute   its route (D-326): one value per conversation
//   sbrain route clear <conversation>                                  back to the source's default, unmuted
//   sbrain route list

import { parseArgs } from 'node:util';
import type { Sql } from '../core/db.js';
import type { JsonValue } from '../core/hash.js';
import { skipKindsProblem } from '../core/attachments.js';
import { getOwnerSetting, setOwnerSetting } from '../gate/settings.js';
import { CHAT_RE, dropFiles, dropFilesPlan, sourceFiles, type DropError } from '../gate/files.js';
import { addSource, listSources, setSourceNote, sourceNote, SOURCE_CONNECTORS, type AddSourceInput } from '../gate/sources.js';
import { withNameLookups } from '../conn/slack/connector.js';
import { conversationName } from '../conn/slack/ingest.js';
import { slackConversationTitle } from '../conn/slack/raw.js';
import type { SlackConversation, SlackWebApi } from '../conn/slack/web.js';
import { upsertConversationTitles, type ConversationTitle } from '../orch/conversations.js';
import { listConversationRoutes, resolveRouteTarget, setConversationRoute } from '../orch/routing.js';
import { CONVERSATION_KEY } from './settings.js';

export const SOURCE_USAGE = `usage: sbrain source add <id> --connector ${SOURCE_CONNECTORS.join('|')} --account <ref> --domain work|personal
                         [--scope project:<name>] [--read-scope <json>] [--activated-at <iso>]
       sbrain source list
       sbrain source note <id> [<text> | --clear]
       sbrain source slack titles
       sbrain source files <id>
       sbrain source drop-files <id> --kind <kind> | --chat <chat id> [--confirm]
  note: what you want the agents reading the source to know about it, in your words (who else used the account, what
  to take with a grain of salt); without <text> it prints the note, --clear removes it (D-372).
  slack titles: names every Slack conversation you are in (#channel, or the people of a DM) on its conversation
  entity, from one users.conversations pass with the slack-user-token credential. Run it again at will: nothing
  changes twice, and a conversation's route is kept (D-430).
  files: the source's attachment rows by kind (the MIME top-level type: video, audio, image, application…) and status
  (stored, skipped_kind, skipped_too_large, dropped, failed), with their count, distinct files and bytes (D-443).
  drop-files: removes the source's stored files of one kind from the data dir and stops downloading that kind. Without
  --confirm it prints what it would delete (rows, files, bytes, and the files kept because another row still uses
  them) and changes nothing. With --confirm it adds the kind to the source's attachments_skip_kinds, removes each file
  unless another source or kind still uses it, and marks the rows skipped_kind (name, type, size and link kept; the
  original stays on the provider). Safe to interrupt and run again: a second run finishes what the first left. It
  works while serve runs, and a download in flight is harmless: a file of the kind stored in that gap is removed by
  running it again, and a connector about to claim a file being removed reads its message again on its next pass.
  Pausing the source first avoids that race (no source has a pause of its own: sudo systemctl stop sbrain, then
  start it again) (D-443).
  --chat <chat id> instead of --kind, on a telegram_user source: the same for the stored files on one chat's messages,
  whatever their kind (the chat's marked id, e.g. -1001700000001). With --confirm the chat is added to the source's
  scope exclude, so it is no longer read once serve restarts, and the rows are marked dropped. The chat's messages
  already stored are kept (D-445).
  --account: slack <team id>/<user id> (optional: filled from auth.test with the slack-user-token credential, and
  checked against it when given); telegram_user the Telegram user id \`sbrain telegram login\` printed; gmail and
  google_calendar the label of a sign-in \`sbrain google login <label>\` made (one account, both sources); bear a label
  for the Mac its pusher runs on (letters, digits, dot, dash, underscore; e.g. mac): notes come from the pusher
  (deploy/mac/README.md), every note is absorbed into knowledge/, none is triaged (D-360); whatsapp the
  phone number \`sbrain whatsapp login\` printed (digits only; read-only, D-368); owntracks the phone's OwnTracks
  <user>/<device> (its user and device ids): the phone posts to serve's listener (SBRAIN_OWNTRACKS_LISTEN,
  deploy/README.md "Phone setup"), every message is stored and searchable, none is triaged or absorbed (D-385).
  --scope: the default scope of its events (else main). Re-adding a source updates it and makes it active again.
  --read-scope: optional connector settings; telegram_user {"exclude": [<chat id>, …]} chats never read (every other
  chat is, broadcast channels included); any connector {"attachments_max_bytes": n} a per-file download cap (none
  by default) and {"attachments_skip_kinds": ["video", …]} the MIME top-level types never downloaded (none by
  default; not "video/mp4"; the row keeps the name, type, size and link; a re-add whose --read-scope does not name
  it keeps the list, [] clears it, D-443); gmail {"query": "<a Gmail search>"} what the import reads (default: all
  mail but spam and trash, e.g.
  "after:2024/01/01"); google_calendar {"since": "<ISO date>"} how far back calendars are read (default: all).
  --activated-at: when sbrain starts reading the source (default: now for a new or revoked source, kept on a re-add).
  Messages from before it are history: absorbed into knowledge/, never triaged or answered (D-348).`;

export const ROUTE_USAGE = `usage: sbrain route set <conversation> main|project:<name>|mute
       sbrain route clear <conversation>
       sbrain route list
  <conversation> is a connector key: slack:<team>:<channel>, telegram:<chat id>, gmail:<label>:<thread id> (one email
  thread), gcal:<label>:<calendar id>, whatsapp:<chat JID> (e.g. whatsapp:120363000000000000@g.us) (see sbrain trace on one
  of its events).
  mute: its messages are stored and searchable, never triaged. A route replaces the previous one; clear removes it.`;

interface Io {
  out: (l: string) => void;
  err: (l: string) => void;
}

export async function runSource(argv: readonly string[], sql: Sql, io: Io,
  opts: { slackAuth?: () => Promise<{ teamId: string; userId: string }>;
    /** The address of a Google sign-in label, or null when there is none (D-364). */
    googleSignIn?: (label: string) => Promise<string | null>;
    /** The Slack Web API on the instance's user token (`source slack titles`). */
    slackWeb?: () => Promise<SlackWebApi>;
    /** The instance's data dir, where attachment files live (`source drop-files`). */
    dataDir?: string } = {}): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === 'files') return files(sql, rest, io);
  if (sub === 'drop-files') return dropFilesCommand(sql, rest, io, opts.dataDir);
  if (sub === 'slack') {
    if (rest.length !== 1 || rest[0] !== 'titles' || !opts.slackWeb) {
      io.err(SOURCE_USAGE);
      return 64;
    }
    const r = await slackTitles(sql, await opts.slackWeb());
    io.out(`slack titles: ${r.conversations} conversations, ${r.created} created, ${r.updated} updated, ${r.unchanged} unchanged`
      + `${r.unnamed ? `, ${r.unnamed} without a name` : ''}`);
    return 0;
  }
  if (sub === 'list') {
    const rows = await listSources(sql);
    for (const r of rows) {
      io.out(`${r.id}  ${r.connector}  ${r.account_ref}  ${r.domain} → ${r.default_scope}  ${r.status}`
        + `  activated ${r.activated_at?.toISOString() ?? '-'}`);
    }
    if (rows.length === 0) io.out('no sources');
    return 0;
  }
  if (sub === 'note') {
    const [id, ...words] = rest;
    if (!id || (words.includes('--clear') && words.length !== 1)) {
      io.err(SOURCE_USAGE);
      return 64;
    }
    const current = await sourceNote(sql, id);
    if (current === undefined) {
      io.err(`no source ${id}`);
      return 1;
    }
    if (words.length === 0) {
      io.out(current ?? `${id}: no note`);
      return 0;
    }
    const note = words[0] === '--clear' ? null : words.join(' ').trim();
    if (note === '') {
      io.err('the note is empty: give a text, or --clear');
      return 64;
    }
    await setSourceNote(sql, id, note);
    io.out(note === null ? `${id}: note cleared` : `${id}: note set`);
    return 0;
  }
  if (sub !== 'add') {
    io.err(SOURCE_USAGE);
    return 64;
  }
  let parsed;
  try {
    parsed = parseArgs({ args: [...rest], allowPositionals: true, strict: true, options: {
      connector: { type: 'string' }, account: { type: 'string' }, domain: { type: 'string' }, scope: { type: 'string' },
      'read-scope': { type: 'string' }, 'activated-at': { type: 'string' } } });
  } catch (e) {
    io.err(`${(e as Error).message}\n${SOURCE_USAGE}`);
    return 64;
  }
  const { values: v, positionals } = parsed;
  if (positionals.length !== 1 || !v.connector || (!v.account && v.connector !== 'slack') || !v.domain) {
    io.err(SOURCE_USAGE);
    return 64;
  }
  let accountRef = v.account ?? '';
  // Slack: the connector refuses to start unless the account is exactly the token's `<team id>/<user id>`, which no
  // Slack screen shows; auth.test gives it (D-284 (15)).
  if (v.connector === 'slack') {
    const auth = opts.slackAuth ? await opts.slackAuth().catch(() => null) : null;
    const account = auth ? `${auth.teamId}/${auth.userId}` : null;
    if (account === null && !v.account) {
      io.err('--account <team id>/<user id> is needed: the slack-user-token credential could not be read or auth.test failed');
      return 64;
    }
    if (account !== null && v.account && v.account !== account) {
      io.err(`--account ${v.account} is not the token's account: auth.test says ${account}`);
      return 64;
    }
    if (account === null && opts.slackAuth) io.err('warning: auth.test could not check --account (the connector refuses a mismatch at start)');
    accountRef = account ?? accountRef;
  }
  // Gmail and Calendar: the account is a sign-in label (D-364); the connector refuses to start without its sign-in.
  if (v.connector === 'gmail' || v.connector === 'google_calendar') {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(accountRef)) {
      io.err('--account is the label of a Google sign-in (sbrain google login <label>)');
      return 64;
    }
    const address = opts.googleSignIn ? await opts.googleSignIn(accountRef).catch(() => null) : null;
    if (address === null && opts.googleSignIn) io.err(`warning: no Google sign-in ${accountRef} yet: sbrain google login ${accountRef}`);
    else if (address !== null) io.out(`${accountRef} is ${address}`);
  }
  // WhatsApp: the account is the phone number `sbrain whatsapp login` printed (D-369); the connector checks it.
  if (v.connector === 'whatsapp') {
    accountRef = accountRef.replace(/^\+/, '');
    if (!/^\d{5,20}$/.test(accountRef)) {
      io.err('--account is the phone number sbrain whatsapp login printed, digits only (e.g. 33612345678)');
      return 64;
    }
  }
  let readScope: Record<string, unknown> | undefined;
  if (v['read-scope'] !== undefined) {
    try {
      const j = JSON.parse(v['read-scope']) as unknown;
      if (j === null || typeof j !== 'object' || Array.isArray(j)) throw new Error('not an object');
      readScope = j as Record<string, unknown>;
    } catch {
      io.err('--read-scope must be a JSON object, e.g. \'{"exclude": ["-1001234567890"]}\'');
      return 64;
    }
  }
  // A skip list the connectors would ignore (a full MIME type, a string) is refused, never set as a no-op (D-443).
  const skipProblem = skipKindsProblem(readScope);
  if (skipProblem !== null) {
    io.err(`--read-scope: ${skipProblem}`);
    return 64;
  }
  let activatedAt: Date | undefined;
  if (v['activated-at'] !== undefined) {
    activatedAt = new Date(v['activated-at']);
    if (!/^\d{4}-\d{2}-\d{2}/.test(v['activated-at']) || Number.isNaN(activatedAt.getTime())) {
      io.err('--activated-at is an ISO 8601 date or time, e.g. 2026-12-05T09:00:00Z');
      return 64;
    }
  }
  const input = sourceInputOf({ id: positionals[0], connector: v.connector, accountRef, domain: v.domain,
    defaultScope: v.scope ?? null, ...(readScope ? { readScope } : {}), ...(activatedAt ? { activatedAt } : {}) });
  if (typeof input === 'string') {
    io.err(input);
    return 64;
  }
  const r = await addSource(sql, input, 'owner:cli');
  if (!r.ok) {
    io.err(`source ${input.id} exists with another connector`);
    return 1;
  }
  io.out(`${r.created ? 'added' : `updated (was ${r.was})`}: ${input.id} (${input.connector}, ${input.domain}`
    + `${input.defaultScope ? `, scope ${input.defaultScope}` : ''}).`
    + (input.connector === 'bear'
      ? ` Its notes arrive when the pusher on the Mac runs (deploy/mac/README.md): sbrain bear ingest ${input.id} on stdin.`
      : input.connector === 'owntracks'
      ? ` The phone posts to serve's listener (SBRAIN_OWNTRACKS_LISTEN, deploy/README.md "Phone setup"); sbrain location today shows it.`
      : ` A running serve --connectors starts it within 30 s`
        + ` (sbrain conn ${input.id} only when serve is not running: never both on one Telegram session).`));
  if (r.keptSkipKinds) {
    io.out(`attachments_skip_kinds kept: ${r.keptSkipKinds.join(', ')} (not in --read-scope; "attachments_skip_kinds": [] clears it).`);
  }
  return 0;
}

/**
 * The backfill of Slack conversation titles (D-430): one users.conversations pass, a DM named after its other members
 * (users.info, conversations.members), each title upserted on the conversation entity through orch. Raw rows and
 * event stages are not rewritten; new rows carry `channel_name` from the connector.
 */
export async function slackTitles(sql: Sql, web: SlackWebApi)
  : Promise<{ conversations: number; created: number; updated: number; unchanged: number; unnamed: number }> {
  const auth = await web.authTest();
  const src = withNameLookups({ id: 'slack-titles', account: `${auth.teamId}/${auth.userId}`, teamId: auth.teamId,
    ownerUserId: auth.userId, teamUrl: auth.url }, web);
  const rows: ConversationTitle[] = [];
  let conversations = 0, unnamed = 0;
  for (let cursor: string | null = null, first = true; first || cursor !== null; first = false) {
    const page: { conversations: SlackConversation[]; next: string | null } = await web.listConversations(cursor);
    cursor = page.next;
    for (const conv of page.conversations) {
      conversations++;
      const name = await conversationName(src, web, conv);
      if (name === null) unnamed++;
      else rows.push({ key: `slack:${auth.teamId}:${conv.id}`, title: slackConversationTitle(conv.type, name), type: conv.type });
    }
  }
  return { conversations, unnamed, ...(await upsertConversationTitles(sql, rows)) };
}

/** Bytes for a person: 1.5 GB, 120 MB, 900 B (decimal units). */
export function fmtBytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n, u = 0;
  while (v >= 1000 && u < units.length - 1) { v /= 1000; u++; }
  return u === 0 ? `${n} B` : `${v.toFixed(v < 10 ? 2 : 1)} ${units[u]}`;
}

/** `sbrain source files <id>` (D-443). */
async function files(sql: Sql, rest: readonly string[], io: Io): Promise<number> {
  const [id, ...extra] = rest;
  if (!id || extra.length > 0) {
    io.err(SOURCE_USAGE);
    return 64;
  }
  const lines = await sourceFiles(sql, id);
  if (lines === null) {
    io.err(`no source ${id}`);
    return 1;
  }
  for (const l of lines) {
    io.out(`${(l.kind ?? '(no type)').padEnd(12)} ${l.status.padEnd(17)} ${String(l.rows).padStart(7)} rows`
      + `${l.status === 'stored' ? ` ${String(l.files).padStart(7)} files` : ''}  ${fmtBytes(l.bytes)}`);
  }
  if (lines.length === 0) io.out(`${id}: no attachments`);
  return 0;
}

/** `sbrain source drop-files <id> --kind <kind> | --chat <chat id> [--confirm]` (D-443, D-445): a dry run without --confirm, like forget. */
async function dropFilesCommand(sql: Sql, rest: readonly string[], io: Io, dataDir: string | undefined): Promise<number> {
  let parsed;
  try {
    // A chat's marked id starts with a dash, which parseArgs takes for an option: `--chat -100…` is read as `--chat=-100…`.
    const args = rest.flatMap((a, i) => a === '--chat' && CHAT_RE.test(rest[i + 1] ?? '') ? [`--chat=${rest[i + 1]}`]
      : rest[i - 1] === '--chat' && CHAT_RE.test(a) ? [] : [a]);
    parsed = parseArgs({ args, allowPositionals: true, strict: true,
      options: { kind: { type: 'string' }, chat: { type: 'string' }, confirm: { type: 'boolean' } } });
  } catch (e) {
    io.err(`${(e as Error).message}\n${SOURCE_USAGE}`);
    return 64;
  }
  const { values: v, positionals } = parsed;
  const id = positionals[0];
  const kind = v.kind?.trim().toLowerCase();
  const chat = v.chat?.trim();
  if (positionals.length !== 1 || !id || Boolean(kind) === Boolean(chat)) {
    io.err(SOURCE_USAGE);
    return 64;
  }
  const target = chat ? { chat } : (kind ?? '');
  const flag = chat ? `--chat ${chat}` : `--kind ${kind}`;
  const said = (e: DropError): number => {
    io.err(e === 'no_source' ? `no source ${id}`
      : e === 'bad_kind' ? `--kind is a MIME top-level type, e.g. video or audio (not ${kind})`
        : e === 'bad_chat' ? `--chat is a Telegram chat's marked id, e.g. -1001700000001 (not ${chat})`
          : `--chat needs a telegram_user source (${id} is not one)`);
    return e === 'no_source' ? 1 : 64;
  };
  if (!v.confirm) {
    const p = await dropFilesPlan(sql, id, target);
    if (typeof p === 'string') return said(p);
    io.out(`drop-files ${id} ${flag} would delete ${p.files - p.kept} file(s), ${fmtBytes(p.bytes)}, of ${p.rows} stored `
      + `row(s) (${p.files} distinct file(s); ${p.kept} kept because another row still uses them); the rows become `
      + (chat ? `dropped and the chat ${p.skipped ? 'stays in' : 'is added to'} the source's exclude.`
        : `skipped_kind and ${p.skipped ? `${kind} stays` : `${kind} is added`} to the source's attachments_skip_kinds.`));
    io.out('Nothing changed. Run again with --confirm (pausing the source first avoids racing a download in flight).');
    return 64;
  }
  if (!dataDir) {
    io.err('no data dir configured: the files cannot be found');
    return 78;
  }
  const r = await dropFiles(sql, id, target, { dataDir, actor: 'owner:cli' });
  if (typeof r === 'string') return said(r);
  io.out(`drop-files ${id} ${flag}: ${r.rows} row(s) marked ${chat ? 'dropped' : 'skipped_kind'}; ${r.removed} file(s) removed `
    + `(${fmtBytes(r.bytes)}), ${r.missing} already gone, ${r.kept} kept because another row still uses them; `
    + (chat ? `the chat ${r.added ? 'added to' : 'already in'} the source's exclude (restart serve so it is no longer read).`
      : `${kind} ${r.added ? 'added to' : 'already in'} the source's attachments_skip_kinds.`));
  return 0;
}

/** Validates the CLI's strings into an AddSourceInput, or returns what is wrong. */
function sourceInputOf(o: Record<string, unknown>): AddSourceInput | string {
  if (typeof o['id'] !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(o['id'])) return 'the id is lowercase letters, digits and dashes';
  if (!(SOURCE_CONNECTORS as readonly unknown[]).includes(o['connector'])) return `--connector is one of ${SOURCE_CONNECTORS.join(', ')}`;
  if (o['domain'] !== 'work' && o['domain'] !== 'personal') return '--domain is work or personal';
  if (o['connector'] === 'bear' && (typeof o['accountRef'] !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(o['accountRef']))) {
    return '--account for bear is a label for the Mac: letters, digits, dot, dash, underscore (e.g. mac)';
  }
  if (o['connector'] === 'owntracks'
    && (typeof o['accountRef'] !== 'string' || !/^[A-Za-z0-9_.@-]{1,64}\/[A-Za-z0-9_.-]{1,64}$/.test(o['accountRef']))) {
    return '--account for owntracks is <user>/<device>, the user and device ids set in OwnTracks (e.g. me/iphone)';
  }
  const s = o['defaultScope'];
  if (s !== null && (typeof s !== 'string' || !/^project:[a-z0-9][a-z0-9_-]{0,31}$/.test(s))) {
    return '--scope is project:<name> (every source defaults to main)';
  }
  return o as unknown as AddSourceInput;
}

export async function runRoute(argv: readonly string[], sql: Sql, io: Io): Promise<number> {
  const [sub, key, target, ...extra] = argv;
  if (sub === 'list') {
    const routes = await listConversationRoutes(sql);
    for (const r of routes) io.out(`${r.key} → ${r.scope ?? '-'}${r.project ? ` (project ${r.project})` : ''}`);
    const muted = await mutedList(sql);
    for (const k of muted) io.out(`${k} → mute`);
    if (routes.length === 0 && muted.length === 0) io.out('no routing rules');
    return 0;
  }
  if ((sub !== 'set' && sub !== 'clear') || key === undefined || extra.length > 0 || (sub === 'set') !== (target !== undefined)) {
    io.err(ROUTE_USAGE);
    return 64;
  }
  if (!CONVERSATION_KEY.test(key)) {
    io.err(`not a conversation key: ${key}\n${ROUTE_USAGE}`);
    return 64;
  }
  const mute = target === 'mute';
  const t = sub === 'set' && !mute ? await resolveRouteTarget(sql, target ?? '') : null;
  if (sub === 'set' && !mute && t === null) {
    io.err(`not a route or a known project: ${target} (main, project:<name>, mute; sbrain project add registers one)`);
    return 64;
  }
  // One route per conversation: a scope rule and a mute never stand together.
  const before = await mutedList(sql);
  const after = mute ? [...new Set([...before, key])] : before.filter((k) => k !== key);
  if (after.length !== before.length) {
    const r = await setOwnerSetting(sql, { key: 'muted_conversations', value: after as JsonValue, actor: 'owner:cli', channel: 'cli' });
    if (!r.ok) {
      io.err(`not changed: ${r.reason}`);
      return 1;
    }
  }
  await setConversationRoute(sql, key, t);
  io.out(sub === 'clear' ? `${key}: route cleared (the source's default scope)`
    : mute ? `${key} → mute (stored, never triaged)` : `${key} → ${t?.scope ?? ''}`);
  return 0;
}

async function mutedList(sql: Sql): Promise<string[]> {
  const v = await getOwnerSetting(sql, 'muted_conversations');
  return Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : [];
}
