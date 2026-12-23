// Table → writer matrix (ACTIONS.md §9.2, F05), enforced in code since D-119 (one service, one DB role):
// only the gate module may write the tables that authorize or record actions, only the metering proxy its ledger,
// and only connectors what they ingest. A write anywhere else fails CI.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { listSourceFiles, rel } from './support/imports.js';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

/** Table → the only src/ directories allowed to INSERT, UPDATE or DELETE it. */
const OWNER: Readonly<Record<string, string | readonly string[]>> = {
  sessions: 'gate/', proposals: 'gate/', actions: 'gate/',
  executions: 'gate/', audit_log: 'gate/', system_flags: 'gate/', owner_settings: 'gate/',
  sim_outbox: 'gate/',
  // The owner's set-aside messages (D-451): only through migration 0058's functions, called by gate/setaside.ts.
  set_aside: [],
  // Writer drafts (D-333): stored by the `message_draft` tool (gate/drafts.ts); orch only runs the Writer.
  message_drafts: 'gate/',
  // The owner's draft reviews (D-353): written by the review card's taps (gate/review.ts) and the import.
  send_lessons: 'gate/',
  // Sources: authorized and revoked through the gate only (§7.2; revocation D-195). The sim row is a migration seed.
  sources: ['gate/', 'cli/eval/'],
  ledger: 'llmproxy/', plan_windows: 'llmproxy/',
  // Connectors (§7.2): raw rows, their files (D-128) and their own cursors. `cli/eval/`, here and below: the state
  // comparison stores its synthetic worlds in its scratch database (cli/eval/state.ts, D-425).
  // `sbrain source drop-files` (gate/files.ts, D-443) turns a source's stored rows of one kind into `skipped_kind`.
  raw_inbound: ['conn/', 'cli/eval/'], source_cursors: ['conn/', 'cli/eval/'], attachments: ['conn/', 'gate/files.ts'],
  // The notifier decides and inserts (orch); the cockpit writes only the delivery fields (docs/m0-runtime.md).
  notifications: ['orch/', 'cockpit/'],
  // Orch (docs/m0-runtime.md): its queue, the pipeline's records, the entity directory and step runs.
  jobs: 'orch/', events: ['orch/', 'cli/eval/'], event_stages: 'orch/', entities: ['orch/', 'cli/eval/'],
  entity_aliases: 'orch/',
  // Step runs: orch's; forget empties the quick answers' tool steps in its own transaction (gate/forget.ts, D-441), as
  // forget_quick_answers (migration 0052) wipes their text there.
  runs: ['orch/', 'gate/forget.ts'],
  // Agent definitions: the synthetic world's seed (orch/world.ts) and `sbrain project add` (orch/projects.ts, #32); the
  // voice eval's `judge` step agent, in its scratch database only (cli/eval/voice.ts, D-351).
  agents: ['orch/', 'cli/eval/'],
  // The CLI's dev clock (`sbrain sim clock`).
  sim_clock: 'cli/',
  // Memory (M2, §8.4): claims are written only by claim_insert / claim_transition (SQL guard trigger); bound claims
  // and their links by the gate; the owner's observed commitments (S-own) and threads, messages, recaps by orch.
  claims: [], claim_evidence: [], claim_transitions: [], proposal_claims: 'gate/', commitments: ['gate/', 'orch/'],
  threads: 'orch/', messages: 'orch/', recaps: ['orch/', 'gate/'],
  // The knowledge repository's search index (D-336): a cache orch rebuilds from git (orch/knowledge.ts); forget deletes
  // the sections that copy a forgotten fragment in its own transaction (gate/forget.ts, D-351 (6)).
  knowledge_files: ['orch/', 'gate/'], knowledge_index: 'orch/',
  // The daily brief (M3, issue #28): built, and its items decided, by orch.
  briefs: 'orch/', brief_items: 'orch/',
  // Missions (§10.1, D-277): queued by the `mission_start` MCP tool. The agent session tools (gate/mcp.ts) write no
  // orch table themselves: missions, their jobs and `notify_owner`'s notifications are
  // written by orch's hooks (orch/agenttools.ts), so the rows above keep their single writer (plan G10, updated on
  // purpose with commit 15).
  missions: 'orch/',
  // Handoffs to a Project Lead (D-340): written by the `handoff` hook, consumed by the Lead's next thread (orch/pack.ts).
  handoffs: 'orch/',
  // A mission session's driver events, metadata only (D-308): the best-effort writer orch/missionevents.ts.
  mission_events: 'orch/',
  // The CoS heartbeat's rows (D-281): written by the tick, with its job (orch/heartbeat.ts).
  heartbeats: 'orch/',
  // The cockpit's forum topics (D-279): created and recorded by `sbrain topics setup` (cockpit/topics.ts), a mission's on
  // its first line (D-281).
  telegram_topics: 'cockpit/',
  // The owner's flags and corrections from the web cockpit's Knowledge section (issue #103): written by its POST handlers
  // (cockpit/web/knowledge/feedback.ts); forget redacts their text (gate/forget.ts).
  knowledge_feedback: ['cockpit/', 'gate/'],
};

/** Which src/ directories may call the claim functions with which actor (D-21, D-67). */
const CLAIM_ACTORS: Readonly<Record<string, string>> = {
  'orch:dispatch': 'orch/', 'orch:capture': 'orch/', 'gate:agent': 'gate/', 'gate:bound': 'gate/', 'gate:owner': 'gate/',
};

const WRITE_RE = new RegExp(String.raw`\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(${Object.keys(OWNER).join('|')})\b`, 'gi');

function gateTableWrites(source: string): string[] {
  return [...source.matchAll(WRITE_RE)].map((m) => (m[1] ?? '').toLowerCase());
}

describe('writer matrix', () => {
  it('detects writes in any casing and spacing', () => {
    expect(gateTableWrites('await tx`insert   into proposals (x)`; UPDATE executions SET')).toEqual(['proposals', 'executions']);
    expect(gateTableWrites('SELECT * FROM proposals')).toEqual([]);
  });

  it('only the owning module writes each guarded table', () => {
    const name = (f: string): string => rel(SRC, [f])[0] ?? f;
    const offenders = listSourceFiles(SRC).flatMap((f) =>
      gateTableWrites(readFileSync(f, 'utf8'))
        .filter((t) => ![OWNER[t] ?? '\0'].flat().some((dir) => name(f).startsWith(dir)))
        .map((t) => `${name(f)} writes ${t}`),
    );
    expect(offenders).toEqual([]);
  });

  it('only the owning module calls claim_insert / claim_transition with its actor', () => {
    const name = (f: string): string => rel(SRC, [f])[0] ?? f;
    const CALL_RE = /claim_(?:insert|transition)\(\s*'([a-z]+:[a-z]+)'/g;
    const offenders = listSourceFiles(SRC).flatMap((f) => [...readFileSync(f, 'utf8').matchAll(CALL_RE)]
      .map((m) => m[1] ?? '')
      .filter((actor) => !name(f).startsWith(CLAIM_ACTORS[actor] ?? '\0'))
      .map((actor) => `${name(f)} uses ${actor}`));
    expect(offenders).toEqual([]);
    expect([..."claim_insert('gate:agent', x)".matchAll(CALL_RE)].map((m) => m[1])).toEqual(['gate:agent']);
  });

  it('claim_correct is called only by the gate, and only as gate:owner (M4, D-211)', () => {
    const name = (f: string): string => rel(SRC, [f])[0] ?? f;
    const offenders = listSourceFiles(SRC).flatMap((f) => [...readFileSync(f, 'utf8').matchAll(/claim_correct\(\s*'([a-z]+:[a-z]+)'/g)]
      .filter((m) => m[1] !== 'gate:owner' || !name(f).startsWith('gate/'))
      .map((m) => `${name(f)} uses claim_correct as ${m[1]}`));
    expect(offenders).toEqual([]);
  });

  it('the memory operations have one caller each, and no module raises the claim or import flags (M4, D-210, D-212)', () => {
    const name = (f: string): string => rel(SRC, [f])[0] ?? f;
    // The SQL paths that write memory outside claim_insert / claim_transition / claim_correct.
    const ONLY: Readonly<Record<string, string>> = {
      memory_forget: 'gate/forget.ts', memory_import_open: 'gate/portability.ts', memory_import_rows: 'gate/portability.ts',
      memory_import_close: 'gate/portability.ts', event_set_aside: 'gate/setaside.ts', event_put_back: 'gate/setaside.ts',
    };
    const offenders: string[] = [];
    for (const f of listSourceFiles(SRC)) {
      const src = readFileSync(f, 'utf8');
      for (const [fn, owner] of Object.entries(ONLY)) {
        if (new RegExp(String.raw`\b${fn}\s*\(`).test(src) && name(f) !== owner) offenders.push(`${name(f)} calls ${fn}`);
      }
      // The write guard and the import path trust these transaction-local settings; only migrations may set them.
      if (/sbrain\.(?:claims_fn|import)\b/.test(src)) offenders.push(`${name(f)} names a memory write flag`);
    }
    expect(offenders).toEqual([]);
  });

  it('read-only commands write no table at all', () => {
    // `sbrain trace` (src/cli/trace.ts) only reads; it also runs in a read-only transaction (test/trace.test.ts).
    const ANY_WRITE = /\b(?:INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|TRUNCATE|MERGE\s+INTO|COPY\s+\w+\s+FROM|ALTER\s+TABLE|CREATE\s+TABLE|DROP\s+TABLE)\b/i;
    for (const file of ['cli/trace.ts']) {
      expect(ANY_WRITE.test(readFileSync(`${SRC}${file}`, 'utf8')), `${file} contains a write statement`).toBe(false);
    }
    expect(ANY_WRITE.test('await tx`update cases set state = 1`')).toBe(true);
  });
});
