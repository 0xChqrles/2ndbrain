// Table → writer matrix (SECURITY.md §9.2, F05), enforced in code since D-119 (one service, one DB role):
// only the gate module may write the tables that authorize or record actions. A write anywhere else fails CI.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { listSourceFiles, rel } from './support/imports.js';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

/** Tables only src/gate may INSERT, UPDATE or DELETE. */
const GATE_ONLY = [
  'sessions', 'agent_messages', 'proposals', 'actions', 'approvals', 'approval_uses', 'executions', 'audit_log',
  'system_flags', 'owner_settings', 'sim_outbox', 'known_recipients',
] as const;

const WRITE_RE = new RegExp(String.raw`\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(${GATE_ONLY.join('|')})\b`, 'gi');

function gateTableWrites(source: string): string[] {
  return [...source.matchAll(WRITE_RE)].map((m) => (m[1] ?? '').toLowerCase());
}

describe('writer matrix', () => {
  it('detects writes in any casing and spacing', () => {
    expect(gateTableWrites('await tx`insert   into approvals (x)`; UPDATE executions SET')).toEqual(['approvals', 'executions']);
    expect(gateTableWrites('SELECT * FROM approvals')).toEqual([]);
  });

  it('only src/gate writes the gate-owned tables', () => {
    const name = (f: string): string => rel(SRC, [f])[0] ?? f;
    const offenders = listSourceFiles(SRC)
      .filter((f) => !name(f).startsWith('gate/'))
      .flatMap((f) => gateTableWrites(readFileSync(f, 'utf8')).map((t) => `${name(f)} writes ${t}`));
    expect(offenders).toEqual([]);
  });
});
