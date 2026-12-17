// Inbound sessions (plan step 4b commit 3; D-327, D-328): an ask the Q-reader marks for action is handled by one main
// agent session; sessions on one thread run one at a time, in order, and a later one is a no-op when an earlier
// session already saw its message; a crashed session runs once more with a seed listing what the first attempt did; a
// halted one never runs again and is listed for the owner once. Runs only with SBRAIN_TEST_DATABASE_URL.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { simSay } from '../src/conn/sim.js';
import type { QReadOutput } from '../src/core/protocol.js';
import { gateRegistry } from '../src/gate/actions.js';
import { propose, runOutbox, sessionByToken, type GateDeps } from '../src/gate/gateway.js';
import { ensureKnowledgeRepo } from '../src/harness/knowledge.js';
import { inboundStage, sendOutcomes, stoppedByHalt } from '../src/orch/inbound.js';
import { DeferJobError, drainJobs } from '../src/orch/jobs.js';
import type { AgentRunInput, AgentRunPort, QReadEvent } from '../src/orch/ports.js';
import { pipelineHandlers } from '../src/orch/start.js';
import type { OrchDeps } from '../src/orch/support.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { drafting } from './support/drafts.js';

const T0 = new Date('2026-12-01T09:02:00Z');
const ask = (text: string): QReadOutput => ({ v: 1, kind: 'request', topic: 'other', project: null, project_confidence: 0, people: [],
  asks: [{ text, quote: text, explicitness: 'explicit', addressee_hint: 'owner', due_text: null }], commitments: [],
  claimed_urgency: 'normal', gist: 'an ask' });

/** The seed in an inbound prompt (orch/inbound.ts inboundPrompt). */
function seedOf(prompt: string): { item: { event: string }; thread: { eventId: string }[]; reply: { type: string; params: Record<string, unknown> };
  earlier_attempt: { runs: number; actions: { type: string; status: string; text: string | null }[] } | null } {
  return JSON.parse(/```json\n([\s\S]*?)\n```/.exec(prompt)?.[1] ?? 'null') as ReturnType<typeof seedOf>;
}

describe.skipIf(!TEST_DB_URL)('inbound sessions (live database)', () => {
  let db: FreshDb;
  let dataDir: string;
  let now = T0;
  const gate: GateDeps = { registry: gateRegistry(), timeZone: 'Europe/Paris', now: () => now };
  const runs: AgentRunInput[] = [];
  let act: (i: AgentRunInput) => Promise<void> = async () => undefined;
  let final = 'handled';
  let deps: OrchDeps;
  const agentRun: AgentRunPort = {
    run: async (i) => {
      runs.push(i);
      await act(i);
      return { text: final, engineSessionId: null };
    },
    missionWorkspace: async () => { throw new Error('no missions here'); },
  };
  const say = (text: string, thread: string | null = null) => simSay(db.sql, { as: 'alex', channel: 'general', text, at: now, thread });
  const drain = () => drainJobs(db.sql, { handlers: pipelineHandlers(deps), backoffMs: () => 0 });
  const eventOf = async (text: string): Promise<string> => {
    const [e] = await db.sql<{ id: string }[]>`SELECT id FROM events WHERE text = ${text}`;
    return e?.id ?? '';
  };
  /** The session replies through the gate, as message_send would (one proposal of a drafted text). */
  const reply = async (i: AgentRunInput, text: string): Promise<void> => {
    const sid = await sessionByToken(db.sql, gate, i.sessionToken);
    const seed = seedOf(i.prompt);
    const r = await propose(db.sql, gate, { sessionId: sid ?? '', what: 'Reply', why: 'Asked', recommend: 'Send',
      idem: `reply:${text}`, actions: await drafting(db.sql, sid ?? '', [{ type: seed.reply.type, params: { ...seed.reply.params, text } }]) });
    expect(r.ok).toBe(true);
  };

  beforeAll(async () => {
    db = await freshDb();
    dataDir = mkdtempSync(join(tmpdir(), 'sbrain-inbound-'));
    await seedWorld(db.sql, await loadWorld(DEFAULT_WORLD_DIR));
    deps = { sql: db.sql, gate, now: () => now, steps: {
      qreader: { classify: async (e: QReadEvent) => (e.text.endsWith('?') ? ask(e.text) : { ...ask(e.text), kind: 'fyi', asks: [] }) },
      notifier: { deliver: async () => ({ status: 'sent' as const }) },
      agentRun,
    } as never };
  });
  afterAll(async () => {
    rmSync(dataDir, { recursive: true, force: true });
    await db.drop();
  });
  beforeEach(() => {
    runs.length = 0;
    act = async () => undefined;
    final = 'handled';
    now = new Date(now.getTime() + 3_600_000);
  });

  it('one session per event marked for action, with the reply target and the thread; a re-run changes nothing', async () => {
    const text = `Can you review the rollout plan ${now.getTime()}?`;
    act = (i) => reply(i, 'On it.');
    await say(text);
    await drain();
    expect(runs.map((r) => [r.agentId, r.purpose])).toEqual([['main', 'inbound']]);
    const ev = await eventOf(text);
    expect(runs[0]?.prompt).toContain(`(event ${ev})`);
    const seed = seedOf(runs[0]?.prompt ?? '');
    expect(seed.reply).toEqual({ type: 'chat.send', params: { channel: 'general', thread_key: expect.any(String) } });
    expect(seed.thread.map((m) => m.eventId)).toEqual([ev]);
    const [run] = await db.sql<{ status: string; manifest: { thread_seen: string[] } }[]>`
      SELECT status, context_manifest AS manifest FROM runs WHERE trigger_kind = 'inbound' AND trigger_ref = ${ev}`;
    expect(run).toEqual({ status: 'ok', manifest: expect.objectContaining({ thread_seen: [ev], pack_hash: expect.stringMatching(/^[0-9a-f]{64}$/) }) });
    // Its frozen pack (D-338): the main agent's, in the system prompt from a file of its own for the run.
    expect(runs[0]?.pack).toEqual({ key: `inbound-${ev}`, text: expect.stringContaining('<memory_pack') });
    // The proposal carries the thread (A7), so a newer message there would stop it before it runs.
    const [p] = await db.sql<{ thread_key: string | null }[]>`
      SELECT p.thread_key FROM proposals p JOIN runs r ON r.session_id = p.session_id WHERE r.trigger_ref = ${ev}`;
    expect(p?.thread_key).toBe(seed.reply.params['thread_key']);
    await inboundStage(deps, ev);
    expect(runs).toHaveLength(1);
  });

  it('one note per inbound session (D-344): its last message, rendered and committed once under notes/', async () => {
    const kdir = join(dataDir, 'knowledge');
    expect(ensureKnowledgeRepo(kdir).error).toBeNull();
    const git = (...args: string[]): string => execFileSync('git', ['-C', kdir, ...args], { encoding: 'utf8' }).trim();
    final = JSON.stringify({ report: 'Told Alex the venue is booked.', summary: 'Alex asked about the venue; it is booked.',
      follow_ups: [], learned_about_owner: [], learned_about_people: [{ who: 'Alex', text: 'Organises the offsite.' }] });
    deps.knowledgeDir = kdir;
    try {
      const text = `Is the venue booked ${now.getTime()}?`;
      await say(text);
      await drain();
      const ev = await eventOf(text);
      expect(runs.map((r) => r.outputSchema)).toEqual([expect.objectContaining({ type: 'object' })]);
      const paths = git('ls-files', 'notes/').split('\n').filter((p) => p.endsWith(`inbound-${ev}.md`));
      expect(paths).toEqual([expect.stringMatching(new RegExp(`^notes/\\d{4}-\\d{2}-\\d{2}/inbound-${ev}\\.md$`))]);
      expect(git('log', '--format=%s', '--', paths[0] ?? '')).toBe(`inbound ${ev} note`);
      const note = git('show', `HEAD:${paths[0] ?? ''}`);
      expect(note).toMatch(/^# Inbound message from .+ on sim, /);
      expect(note).toContain(`event: ${ev} · handled: `);
      expect(note).toContain('## Learned about people\n\n- Alex: Organises the offsite.');
      // Again (a re-run, a re-enqueue): no second note job, no second commit.
      await inboundStage(deps, ev);
      await db.sql`INSERT INTO jobs (task, payload, job_key) SELECT task, payload, NULL FROM jobs WHERE job_key = ${`inbound:${ev}:note`}`;
      await drain();
      expect(git('log', '--format=%s', '--', paths[0] ?? '').split('\n')).toHaveLength(1);
      expect(await db.sql`SELECT count(*)::int AS n FROM jobs WHERE task = 'note' AND payload->>'id' = ${ev} AND job_key IS NOT NULL`).toEqual([{ n: 1 }]);
      expect(await db.sql`SELECT task, last_error FROM jobs WHERE status <> 'done'`).toEqual([]);
    } finally {
      delete deps.knowledgeDir;
    }
  });

  it('recall on the item, once: an earlier message elsewhere comes in <recalled>; the item itself does not (D-341)', async () => {
    const word = `quokka${now.getTime()}`;
    const earlierText = `The ${word} budget got approved.`;
    await say(earlierText); // no question: not for action
    await drain();
    now = new Date(now.getTime() + 60_000);
    const text = `Where is the ${word} budget?`;
    await say(text);
    await drain();
    const [ev, earlier] = [await eventOf(text), await eventOf(earlierText)];
    expect(runs).toHaveLength(1);
    expect(runs[0]?.recalled).toContain(`[event ${earlier}]`);
    expect(runs[0]?.recalled).not.toContain(`[event ${ev}]`);
    const [run] = await db.sql<{ recalled: string[] }[]>`
      SELECT context_manifest->'recalled' AS recalled FROM runs WHERE trigger_kind = 'inbound' AND trigger_ref = ${ev}`;
    expect(run?.recalled).toContain(earlier);
    expect(run?.recalled).not.toContain(ev);
  });

  it('two messages on one thread: the second waits for the first, then is a no-op when the first saw it', async () => {
    const first = await say(`Is the deploy still on ${now.getTime()}?`);
    const second = await say(`And can you check the logs ${now.getTime()}?`, first.id);
    // Both read; the first's job is still queued: the second defers behind it.
    await drainJobs(db.sql, { handlers: Object.fromEntries(Object.entries(pipelineHandlers(deps)).filter(([t]) => t !== 'inbound')) });
    const ids = (await db.sql<{ id: string }[]>`SELECT id FROM events WHERE thread_key = ${first.threadKey} ORDER BY occurred_at, id`).map((e) => e.id);
    expect(ids).toHaveLength(2);
    await expect(inboundStage(deps, ids[1] ?? '')).rejects.toBeInstanceOf(DeferJobError);
    expect(runs).toHaveLength(0);
    // The first session sees both messages: the second's own job then does nothing.
    await drain();
    expect(runs).toHaveLength(1);
    expect(seedOf(runs[0]?.prompt ?? '').thread.map((m) => m.eventId)).toEqual(ids);
    expect(second.threadKey).toBe(first.threadKey);
    expect((await db.sql`SELECT status FROM runs WHERE trigger_kind = 'inbound' AND trigger_ref = ${ids[1] ?? ''}`)).toEqual([]);
  });

  it('a crashed session runs once more, its seed listing what the first attempt did; never a third time', async () => {
    const text = `Could you send the invoice ${now.getTime()}?`;
    let attempt = 0;
    act = async (i) => {
      attempt++;
      if (attempt === 1) {
        await reply(i, 'Sending it now.');
        throw new Error('the session died'); // as a crash after its tool call would leave it
      }
    };
    await say(text);
    await drain();
    const ev = await eventOf(text);
    expect(runs).toHaveLength(2);
    const seed = seedOf(runs[1]?.prompt ?? '');
    expect(seed.earlier_attempt).toEqual({ runs: 1, drafts: [{ draft_id: expect.any(String), version: 1, text: 'Sending it now.' }],
      actions: [{ type: 'chat.send', status: 'approved', text: 'Sending it now.' }],
      notifications: [], missions: [] });
    expect((await db.sql<{ status: string }[]>`SELECT status FROM runs WHERE trigger_kind = 'inbound' AND trigger_ref = ${ev} ORDER BY started_at`)
      .map((r) => r.status)).toEqual(['failed', 'ok']);
    // Two failed attempts: a third job does nothing.
    await db.sql`UPDATE runs SET status = 'failed', error = 'Error' WHERE trigger_kind = 'inbound' AND trigger_ref = ${ev}`;
    await inboundStage(deps, ev);
    expect(runs).toHaveLength(2);
  });

  it('a session a halt stopped never runs again and is listed once for the owner after the resume (D-328)', async () => {
    const text = `Can we move the demo ${now.getTime()}?`;
    act = async () => {
      await db.sql`UPDATE system_flags SET value = '{"level": "hard"}' WHERE key = 'halt'`;
      throw new Error('killed by a halt');
    };
    await say(text);
    await drain(); // the run ends `halted`, the job waits for the resume
    const ev = await eventOf(text);
    expect((await db.sql`SELECT status, error FROM runs WHERE trigger_kind = 'inbound' AND trigger_ref = ${ev}`))
      .toEqual([{ status: 'failed', error: 'halted' }]);
    expect(await stoppedByHalt(deps)).toBe(0); // still halted: nothing listed yet
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
    await drain();
    expect(runs).toHaveLength(1); // never run again
    // Pull mode (D-427): an item the owner did not start is not pushed to them; back in push, it is listed.
    await db.sql`INSERT INTO owner_settings (key, value) VALUES ('autonomy', '"pull"')`;
    expect(await stoppedByHalt(deps)).toBe(0);
    expect(await db.sql`SELECT 1 FROM notifications WHERE dedup_key LIKE 'inbound-stopped:%'`).toEqual([]);
    await db.sql`DELETE FROM owner_settings WHERE key = 'autonomy'`;
    expect(await stoppedByHalt(deps)).toBe(1);
    expect(await stoppedByHalt(deps)).toBe(0); // listed once
    const [n] = await db.sql<{ kind: string; body: { what: string; text: string; items: string[] } }[]>`
      SELECT kind, body FROM notifications WHERE dedup_key LIKE 'inbound-stopped:%'`;
    expect(n?.kind).toBe('system');
    expect(n?.body.what).toBe('1 inbound item stopped by the halt');
    expect(n?.body.items).toEqual([ev]);
    expect(n?.body.text).toContain(text);
  });

  it('a message to a person that failed is told to the owner once, by code (D-335)', async () => {
    const text = `Can you send me the slides ${now.getTime()}?`;
    // The session queues a send whose text is not its draft's: the executor refuses it (not_sent).
    act = async (i) => {
      const sid = (await sessionByToken(db.sql, gate, i.sessionToken)) ?? '';
      const seed = seedOf(i.prompt);
      const [a] = await drafting(db.sql, sid, [{ type: seed.reply.type, params: { ...seed.reply.params, text: 'The slides.' } }]);
      await propose(db.sql, gate, { sessionId: sid, what: 'Reply', why: 'Asked', recommend: 'Send', idem: `bad:${text}`,
        actions: [{ type: a!.type, params: { ...a!.params, text: 'The slides, edited.' } }] });
    };
    await say(text);
    await drain();
    const before = await sendOutcomes(deps);
    await runOutbox(db.sql, gate);
    expect(before + await sendOutcomes(deps)).toBe(1);
    expect(await sendOutcomes(deps)).toBe(0);
    const [n] = await db.sql<{ body: { what: string; why: string; text: string } }[]>`
      SELECT body FROM notifications WHERE kind = 'system' AND dedup_key LIKE 'send-outcome:%'`;
    expect(n?.body.what).toBe('A message to sim:general was not sent');
    expect(n?.body.why).toBe('The send failed (not_sent).');
    expect(n?.body.text).toMatch(/^Draft [0-9a-f-]{36}, action [0-9a-f-]{36}\.$/);
  });
});
