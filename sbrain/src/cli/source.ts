// `sbrain source …` and `sbrain route …` (plan T3, T5, T8; D-260 to D-262): register real sources and route real
// conversations without SQL.
//
//   sbrain source add <id> --connector slack|telegram_user --account <ref> --domain work|personal
//                     [--scope pro|perso|project:<name>] [--read-scope <json>]
//   sbrain source list
//   sbrain route set <conversation> pro|perso|project:<name>|<name>   scope (and project) of one conversation
//   sbrain route clear <conversation>                                  back to the source's default
//   sbrain route mute|unmute <conversation>                            never triage it (owner setting muted_conversations)
//   sbrain route list

import { parseArgs } from 'node:util';
import type { Sql } from '../core/db.js';
import type { JsonValue } from '../core/hash.js';
import { getOwnerSetting, setOwnerSetting } from '../gate/settings.js';
import { addSource, listSources, SOURCE_CONNECTORS, type AddSourceInput } from '../gate/sources.js';
import { listConversationRoutes, resolveRouteTarget, setConversationRoute } from '../orch/routing.js';
import { CONVERSATION_KEY } from './settings.js';

export const SOURCE_USAGE = `usage: sbrain source add <id> --connector ${SOURCE_CONNECTORS.join('|')} --account <ref> --domain work|personal
                         [--scope pro|perso|project:<name>] [--read-scope <json>]
       sbrain source list
  --account: slack <team id>/<user id> (optional: filled from auth.test with the slack-user-token credential, and
  checked against it when given); telegram_user the Telegram user id \`sbrain telegram login\` printed.
  --scope: the default scope of its events (else work → pro, personal → perso). Re-adding a source updates it and
  makes it active again.
  --read-scope: optional connector settings; telegram_user {"exclude": [<chat id>, …]} chats never read (every other
  chat is, broadcast channels included); any connector {"attachments_max_bytes": n} a per-file download cap (none
  by default).`;

export const ROUTE_USAGE = `usage: sbrain route set <conversation> pro|perso|project:<name>
       sbrain route clear <conversation>
       sbrain route mute|unmute <conversation>
       sbrain route list
  <conversation> is a connector key: slack:<team>:<channel>, telegram:<chat id> (see sbrain trace on one of its events).`;

interface Io {
  out: (l: string) => void;
  err: (l: string) => void;
}

export async function runSource(argv: readonly string[], sql: Sql, io: Io,
  opts: { slackAuth?: () => Promise<{ teamId: string; userId: string }> } = {}): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === 'list') {
    const rows = await listSources(sql);
    for (const r of rows) {
      io.out(`${r.id}  ${r.connector}  ${r.account_ref}  ${r.domain} → ${r.default_scope}  ${r.status}`);
    }
    if (rows.length === 0) io.out('no sources');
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
      'read-scope': { type: 'string' } } });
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
  const input = sourceInputOf({ id: positionals[0], connector: v.connector, accountRef, domain: v.domain,
    defaultScope: v.scope ?? null, ...(readScope ? { readScope } : {}) });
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
    + `${input.defaultScope ? `, scope ${input.defaultScope}` : ''}). A running serve --connectors starts it within 30 s`
    + ` (sbrain conn ${input.id} only when serve is not running: never both on one Telegram session).`);
  return 0;
}

/** Validates the CLI's strings into an AddSourceInput, or returns what is wrong. */
function sourceInputOf(o: Record<string, unknown>): AddSourceInput | string {
  if (typeof o['id'] !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(o['id'])) return 'the id is lowercase letters, digits and dashes';
  if (!(SOURCE_CONNECTORS as readonly unknown[]).includes(o['connector'])) return `--connector is one of ${SOURCE_CONNECTORS.join(', ')}`;
  if (o['domain'] !== 'work' && o['domain'] !== 'personal') return '--domain is work or personal';
  const s = o['defaultScope'];
  if (s !== null && (typeof s !== 'string' || !/^(pro|perso|project:[a-z0-9][a-z0-9_-]{0,31})$/.test(s))) {
    return '--scope is pro, perso or project:<name>';
  }
  return o as unknown as AddSourceInput;
}

export async function runRoute(argv: readonly string[], sql: Sql, io: Io): Promise<number> {
  const [sub, key, target, ...extra] = argv;
  if (sub === 'list') {
    const routes = await listConversationRoutes(sql);
    for (const r of routes) io.out(`${r.key} → ${r.scope ?? '-'}${r.project ? ` (project ${r.project})` : ''}`);
    const muted = await mutedList(sql);
    for (const k of muted) io.out(`${k} muted`);
    if (routes.length === 0 && muted.length === 0) io.out('no routing rules');
    return 0;
  }
  const arity = sub === 'set' ? 1 : 0;
  if (!['set', 'clear', 'mute', 'unmute'].includes(sub ?? '') || key === undefined || extra.length > 0
    || (arity === 1) !== (target !== undefined)) {
    io.err(ROUTE_USAGE);
    return 64;
  }
  if (!CONVERSATION_KEY.test(key)) {
    io.err(`not a conversation key: ${key}\n${ROUTE_USAGE}`);
    return 64;
  }
  if (sub === 'set' || sub === 'clear') {
    const t = sub === 'set' ? await resolveRouteTarget(sql, target ?? '') : null;
    if (sub === 'set' && t === null) {
      io.err(`not a scope or a known project: ${target} (pro, perso, project:<name>; sbrain project add registers one)`);
      return 64;
    }
    await setConversationRoute(sql, key, t);
    io.out(t === null ? `${key}: rule cleared (the source's default scope)` : `${key} → ${t.scope}`);
    return 0;
  }
  const before = await mutedList(sql);
  const after = sub === 'mute' ? [...new Set([...before, key])] : before.filter((k) => k !== key);
  if (after.length === before.length && after.every((k, i) => k === before[i])) {
    io.out(`${key}: already ${sub === 'mute' ? 'muted' : 'not muted'}`);
    return 0;
  }
  const r = await setOwnerSetting(sql, { key: 'muted_conversations', value: after as JsonValue, actor: 'owner:cli', channel: 'cli' });
  if (!r.ok) {
    io.err(`not changed: ${r.reason}`);
    return 1;
  }
  io.out(`${key}: ${sub === 'mute' ? 'muted (stored, never triaged)' : 'unmuted'}`);
  return 0;
}

async function mutedList(sql: Sql): Promise<string[]> {
  const v = await getOwnerSetting(sql, 'muted_conversations');
  return Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : [];
}
