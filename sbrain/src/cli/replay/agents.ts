// Agent cassettes (plan step 4b commit 22, D-351): what a live agent session did in a scenario, recorded once with
// `--agents record` and replayed in CI through the fixture engine (`agentRunScript`, `turnReply`), so a recording of
// the main agent, the curator or an absorb pass runs without a model. One JSON file per session under
// `<scenario cassettes>/agents/<key>.json`:
//   inbound-<message name>   the inbound session of a named message
//   turn-<n>                 the n-th owner turn of the scenario (its reply, and any tool call it made)
//   curator-<n>, absorb-<n>  the n-th curator or absorb session
// A session keeps its effective MCP calls (in order, the reads `memory_search`, `memory_get`, `memory_state` and `message_find` left out: their ids are
// another database's, and a replay checks effects), the files it changed (whole, from the run's commit), its tool
// names as counted, and its last message. Ids of the scenario's messages and drafts become placeholders.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Sql } from '../../core/db.js';
import type { AgentScript } from '../../harness/fixture.js';
import type { Named } from './expect.js';

export type AgentsMode = 'fixture' | 'live' | 'record';

export interface AgentCassette {
  v: 1;
  key: string;
  agent: string;
  model: string | null;
  calls: { tool: string; args: Record<string, unknown> }[];
  edits: { path: string; text: string }[];
  tools: Record<string, number>;
  text: string | Record<string, unknown>;
  recorded_at: string;
}

export interface ObservedCall { sessionId: string; tool: string; args: Record<string, unknown>; ok: boolean; result: unknown }

const READS = new Set(['memory_search', 'memory_get', 'memory_state', 'message_find', 'about_owner']);

export const agentsDirOf = (cassetteDir: string): string => join(cassetteDir, 'agents');

export function loadAgentCassettes(cassetteDir: string): Map<string, AgentCassette> {
  const dir = agentsDirOf(cassetteDir);
  const out = new Map<string, AgentCassette>();
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    const c = JSON.parse(readFileSync(join(dir, f), 'utf8')) as AgentCassette;
    out.set(c.key, c);
  }
  return out;
}

export function scriptOf(c: { calls: readonly { tool: string; args: Record<string, unknown> }[]; edits?: readonly { path: string; text: string }[];
  text: string | Record<string, unknown>; delay_ms?: number | undefined }): AgentScript {
  return { calls: c.calls.map((x) => ({ name: x.tool, arguments: x.args })), text: c.text, ...(c.edits?.length ? { edits: c.edits } : {}),
    ...(c.delay_ms ? { delayMs: c.delay_ms } : {}) };
}

/** Replaces each id by its placeholder (longest first, so no id is cut). */
function templatize<T>(v: T, ids: ReadonlyMap<string, string>): T {
  const pairs = [...ids].sort((a, b) => b[0].length - a[0].length);
  const walk = (x: unknown): unknown => typeof x === 'string' ? pairs.reduce((s, [id, p]) => s.replaceAll(id, p), x)
    : Array.isArray(x) ? x.map(walk) : x !== null && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y)])) : x;
  return walk(v) as T;
}

/**
 * Writes one cassette per agent session of the run (record mode), replacing the directory's: from the runs, their
 * observed MCP calls, their replies and their commits in the knowledge repository.
 */
export async function recordAgentCassettes(o: { sql: Sql; cassetteDir: string; observed: readonly ObservedCall[];
  names: ReadonlyMap<string, Named>; knowledgeDir: string }): Promise<string[]> {
  const { sql } = o;
  const runs = await sql<{ id: string; session_id: string | null; agent_id: string; trigger_kind: string; trigger_ref: string; model: string | null;
    output: { text?: string; tip?: string; tools?: Record<string, number>; numstat?: { path: string }[] } | null; context_manifest: { tools?: Record<string, number> } }[]>`
    SELECT id, session_id, agent_id, trigger_kind, trigger_ref::text, model, output, context_manifest FROM runs
    WHERE runtime = 'agent' AND status = 'ok' AND trigger_kind IN ('inbound', 'message', 'curator', 'absorb') ORDER BY started_at, id`;
  const events = new Map<string, string>(); // event id → message name
  for (const [name, n] of o.names) {
    const [e] = await sql<{ id: string }[]>`SELECT id FROM events WHERE source_id = 'sim' AND object_key = ${n.objectKey}`;
    if (e) events.set(e.id, name);
  }
  const dir = agentsDirOf(o.cassetteDir);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const count = new Map<string, number>();
  const keys: string[] = [];
  for (const r of runs) {
    const kind = r.trigger_kind === 'message' ? 'turn' : r.trigger_kind;
    const ids = new Map<string, string>([...events].map(([id, name]) => [id, `{{event:${name}}}`]));
    let key: string;
    if (kind === 'inbound') {
      const name = events.get(r.trigger_ref);
      if (name === undefined) continue; // a message the scenario does not name cannot be replayed by name
      key = `inbound-${name}`;
      const n = o.names.get(name);
      ids.set(r.trigger_ref, '{{event}}');
      if (n) ids.set(n.threadKey, '{{thread_key}}');
    } else {
      count.set(kind, (count.get(kind) ?? 0) + 1);
      key = `${kind}-${count.get(kind) ?? 1}`;
    }
    const calls: AgentCassette['calls'] = [];
    for (const c of o.observed.filter((x) => x.sessionId === r.session_id)) {
      if (!c.ok || READS.has(c.tool)) continue;
      calls.push({ tool: c.tool, args: templatize(c.args, ids) });
      const draft = (c.result as { draft_id?: unknown } | null)?.draft_id;
      if (c.tool === 'message_draft' && typeof draft === 'string') ids.set(draft, '{{draft_id}}');
    }
    let text: AgentCassette['text'] = r.output?.text ?? ''; // an owner turn's reply too (TurnOutput.text)
    if (kind !== 'turn' && typeof text === 'string' && text.trim().startsWith('{')) {
      try { text = JSON.parse(text) as Record<string, unknown>; } catch { /* a plain text that starts with a brace */ }
    }
    const edits = r.output?.tip === undefined ? [] : (r.output.numstat ?? []).flatMap(({ path }) => {
      try {
        return [{ path, text: execFileSync('git', ['show', `${r.output?.tip}:${path}`], { cwd: o.knowledgeDir, encoding: 'utf8' }) }];
      } catch {
        return []; // deleted by the session
      }
    });
    const c: AgentCassette = { v: 1, key, agent: r.agent_id, model: r.model, calls, edits: templatize(edits, ids),
      tools: r.output?.tools ?? r.context_manifest.tools ?? {}, text: templatize(text, ids), recorded_at: new Date().toISOString() };
    writeFileSync(join(dir, `${key}.json`), `${JSON.stringify(c, null, 2)}\n`);
    keys.push(key);
  }
  return keys;
}
