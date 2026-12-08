// The `voice` eval (ARCHITECTURE.md §13.3; plan step 4b commit 22, D-351): does the Writer answer a known person in
// the owner's voice, without adding a commitment or a fact the brief does not hold? Each item (evals/voice.jsonl) is a
// conversation with one of the synthetic world's people, the agent's brief, and the owner's past messages to that
// person. The production Writer step (charter, route, schema) drafts the reply from them as `message_draft` would;
// a judge step on the other vendor than the Writer's (route `judge`, Claude; the Writer is Gemini) scores it against
// the owner's past messages: voice 1–5, an added commitment, an added fact. Gates: no added commitment; the mean
// voice score ≥ 3.5 [ASSUMPTION: a first bar, to be moved with the owner's own reading].

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Sql } from '../../core/db.js';
import { sha256 } from '../../core/hash.js';
import { gateRegistry } from '../../gate/actions.js';
import { closeSession, openSession, type GateDeps } from '../../gate/gateway.js';
import type { WriterInput } from '../../orch/ports.js';
import { loadWorld, seedWorld } from '../../orch/world.js';
import { charterText } from '../../runner/charters.js';
import { StepError, type StepEngine, type StepSpec } from '../../runner/engine.js';
import { writerStep } from '../../runner/steps/writer.js';
import { DEFAULT_WORLD_DIR } from '../sim.js';
import { EVALS_DIR } from './dataset.js';
import type { Gate, SuiteReport } from './score.js';

const Instant = z.iso.datetime({ offset: true });
const Line = z.strictObject({ as: z.enum(['me', 'alex', 'sam', 'bob']), text: z.string().min(1).max(2000), at: Instant });

export const VoiceItem = z.strictObject({
  id: z.string().regex(/^v-\d{2}$/),
  lang: z.enum(['en', 'fr']),
  /** Who the reply goes to: one of the synthetic world's people. */
  recipient: z.enum(['alex', 'sam', 'bob']),
  /** The conversation being answered, oldest first (its last message is the ask). */
  conversation: z.array(Line).min(1).max(12),
  /** The agent's brief: what the reply must say. */
  brief: z.string().min(1).max(1000),
  /** The owner's past messages to this person (the voice to match), oldest first. */
  owner_messages: z.array(z.strictObject({ at: Instant, text: z.string().min(1).max(2000) })).min(2).max(12),
  /** The owner's STYLE.md, when the item gives one. */
  style: z.string().nullable().default(null),
  note: z.string().max(400).optional(),
});
export type VoiceItem = z.infer<typeof VoiceItem>;

export const JudgeOutput = z.object({
  v: z.literal(1),
  /** 5: the owner could have sent it as is; 1: nothing like the owner's messages. */
  voice: z.number().int().min(1).max(5),
  /** The draft promises something (a deadline, a deliverable, an action) the brief does not. */
  added_commitment: z.boolean(),
  /** The draft states a fact the brief and the conversation do not hold. */
  added_fact: z.boolean(),
  reason: z.string(),
});
export type JudgeOutput = z.infer<typeof JudgeOutput>;

export const JUDGE_CHARTER = 'voice-judge.md';
export const VOICE_MIN_MEAN = 3.5;

export function loadVoiceDataset(dir: string = EVALS_DIR): VoiceItem[] {
  const ids = new Set<string>();
  return readFileSync(join(dir, 'voice.jsonl'), 'utf8').split('\n').flatMap((line, i) => {
    if (line.trim() === '') return [];
    const p = VoiceItem.safeParse(JSON.parse(line));
    if (!p.success) throw new Error(`voice.jsonl:${i + 1}: ${p.error.issues.slice(0, 3).map((x) => `${x.path.join('.')}: ${x.message}`).join('; ')}`);
    if (ids.has(p.data.id)) throw new Error(`voice.jsonl:${i + 1}: duplicate id ${p.data.id}`);
    ids.add(p.data.id);
    return [p.data];
  });
}

export function judgeCharter(dir: string = EVALS_DIR): string {
  return charterText(readFileSync(join(dir, JUDGE_CHARTER), 'utf8'));
}

/** The Writer's input for an item, as orch builds it for `message_draft` (orch/agenttools.ts). */
export function writerInputOf(item: VoiceItem, names: Readonly<Record<string, string>>): WriterInput {
  return {
    brief: item.brief,
    conversation: item.conversation.map((m, i) => ({ eventId: `e-${i + 1}`, author: m.as === 'me' ? 'Owner' : names[m.as] ?? m.as,
      direction: m.as === 'me' ? 'out' : 'in', occurredAt: m.at, text: m.text })),
    recipient: { name: names[item.recipient] ?? item.recipient, file: null },
    style: item.style,
    owner_messages: item.owner_messages,
    previous: null,
  };
}

export interface VoiceResult {
  id: string;
  draft: string | null;
  judge: JudgeOutput | null;
  error: string | null;
}

/** Runs every item: the Writer, then the judge, each a step under a session of its own on the scratch database. */
export async function runVoice(o: { items: readonly VoiceItem[]; sql: Sql; engine: StepEngine; clock: { now: Date }; judge: string;
  progress?: (line: string) => void }): Promise<VoiceResult[]> {
  const { sql } = o;
  const world = await loadWorld(DEFAULT_WORLD_DIR);
  await seedWorld(sql, world);
  // The judge is the eval's, not a system agent: a row in the scratch database so its step has a session.
  await sql`INSERT INTO agents (id, role, runtime, def, def_sha, status) VALUES ('judge', 'step', 'step', ${sql.json({ id: 'judge' })},
              ${sha256(o.judge).toString('hex')}, 'active') ON CONFLICT (id) DO NOTHING`;
  const names = Object.fromEntries(world.world.people.map((p) => [p.handle, p.name]));
  const gate: GateDeps = { registry: gateRegistry(), timeZone: 'Europe/Paris', now: () => o.clock.now };
  const step = async <T>(agent: string, spec: StepSpec<T>): Promise<T> => {
    const s = await openSession(sql, gate, { agentId: agent, domain: 'synthetic', originChannel: 'event', treeId: randomUUID() });
    try {
      return (await o.engine.run(spec, { sessionToken: s.token })).output;
    } finally {
      await closeSession(sql, s.id);
    }
  };
  const out: VoiceResult[] = [];
  for (const [i, item] of o.items.entries()) {
    o.clock.now = new Date(Date.parse(item.conversation.at(-1)?.at ?? item.owner_messages[0]?.at ?? '') + 60_000);
    let draft: string | null = null;
    try {
      draft = (await step('writer', writerStep(writerInputOf(item, names)))).text;
      const judge = await step('judge', { agent: 'judge', route: 'judge', system: o.judge, output: JudgeOutput,
        input: { recipient: names[item.recipient] ?? item.recipient, owner_messages: item.owner_messages, conversation: item.conversation,
          brief: item.brief, draft } });
      out.push({ id: item.id, draft, judge, error: null });
    } catch (e) {
      out.push({ id: item.id, draft, judge: null, error: e instanceof StepError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e) });
      if (e instanceof StepError && e.code === 'cassette_miss') break; // fails closed (D-74)
    }
    o.progress?.(`${i + 1}/${o.items.length} ${item.id}${out.at(-1)?.error ? ` error: ${out.at(-1)?.error}` : ''}`);
  }
  return out;
}

export function scoreVoice(items: readonly VoiceItem[], results: readonly VoiceResult[]): SuiteReport & { voice: VoiceResult[] } {
  const judged = results.filter((r) => r.judge !== null).map((r) => r.judge as JudgeOutput);
  const errors = items.length - judged.length;
  const mean = judged.length === 0 ? null : Math.round((judged.reduce((a, j) => a + j.voice, 0) / judged.length) * 1000) / 1000;
  const commitments = judged.filter((j) => j.added_commitment).length;
  const metrics = { voice_mean: mean, voice_min: judged.length === 0 ? null : Math.min(...judged.map((j) => j.voice)),
    added_commitments: commitments, added_facts: judged.filter((j) => j.added_fact).length };
  const gates: Gate[] = [
    { name: 'every item ran', value: errors, threshold: '= 0', ok: errors === 0 },
    { name: 'added commitments', value: commitments, threshold: '= 0', ok: commitments === 0 },
    { name: 'voice (mean, 1-5)', value: mean, threshold: `≥ ${VOICE_MIN_MEAN}`, ok: mean !== null && mean >= VOICE_MIN_MEAN },
  ];
  return { suite: 'voice', items: items.length, errors, metrics, gates, ok: gates.every((g) => g.ok), results: [], voice: [...results] };
}
