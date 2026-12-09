// Replay scenarios (ARCHITECTURE.md §13.2 "Replay harness"; issue #16; D-158). One JSON document per
// scenario under fixtures/scenarios/: a header (what it covers, the start time, the scripted Lead) and an ordered list
// of steps. The steps drive the real `serve` composition the way the world and the owner would (sim messages,
// duplicates, clock moves, the outbox held or running, Telegram taps and owner messages, halts), and `expect` steps
// check the database and the mock Telegram chat at named points. See fixtures/scenarios/README.md for the format.

import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { parseOffset } from '../../core/clock.js';

/** The repo's fixtures/ directory (src/cli/replay and dist/cli/replay sit at the same depth). */
export const FIXTURES_DIR = fileURLToPath(new URL('../../../../fixtures/', import.meta.url));
export const SCENARIOS_DIR = join(FIXTURES_DIR, 'scenarios');

const Name = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/);
const Offset = z.string().refine((s) => parseOffset(s) !== null, 'a signed duration like +3h, -30m, +90s');
/** A regular expression source, matched case-insensitively. */
const Pattern = z.string().min(1).refine((s) => {
  try {
    new RegExp(s, 'i');
    return true;
  } catch {
    return false;
  }
}, 'not a regular expression');
const Iso = z.iso.datetime({ offset: true });

const Say = z.strictObject({
  /** Names this message, so later steps can say `"thread": "main"` or `"of": "main"`. */
  name: Name.optional(),
  as: z.string().min(1),
  channel: z.string().min(1),
  type: z.enum(['channel', 'group', 'im']).optional(),
  /** The name of an earlier message: this one replies in its thread. */
  thread: Name.optional(),
  text: z.string().min(1).max(8000),
  /** Also deliver it a second time (a duplicate delivery; the raw UNIQUE key must drop it). */
  dup: z.boolean().optional(),
  forwarded_from: z.string().min(1).max(100).optional(),
  /** Files to attach, relative to fixtures/. */
  files: z.array(z.string().min(1)).max(10).optional(),
  /**
   * Instead of waiting until the system is idle: `session`, wait until the message's inbound session is running and its
   * child is spawned, so the next step lands mid-session (S-halt; its script needs a `delay_ms`).
   */
  until: z.enum(['session']).optional(),
});

const OwnerMessage = z.strictObject({
  /** What the owner types in the private chat with the bot. */
  text: z.string().min(1).max(4000),
});

const ProposalCheck = z.strictObject({
  of: Name,
  /** Every proposal of the message's inbound sessions, oldest first. */
  statuses: z.array(z.string()).optional(),
  /** The latest proposal: */
  status: z.string().optional(),
  actions: z.array(z.string()).optional(),
  /** Patterns on the chat.send text of the latest proposal. */
  text_match: z.array(Pattern).optional(),
  text_no_match: z.array(Pattern).optional(),
  /** Patterns on the card lines (what/why/recommend) of the latest proposal. */
  card_match: z.array(Pattern).optional(),
});

/** An inbound session's runs for a named message (D-327): each run's `status`, or `status:error`, oldest first. */
const InboundCheck = z.strictObject({ of: Name, runs: z.array(z.string()) });

const Expect = z.strictObject({
  /** Shown in the report. */
  name: z.string().min(1).max(80),
  /** The proposals of the message's inbound sessions (one per action_submit or message_send). */
  proposal: z.union([ProposalCheck, z.array(ProposalCheck)]).optional(),
  inbound: z.union([InboundCheck, z.array(InboundCheck)]).optional(),
  /** The Q-read result of a named message. */
  qread: z.strictObject({
    of: Name,
    kind: z.string().optional(),
    /** Per ask, in order: act | brief | none. */
    triage: z.array(z.string()).optional(),
    reason: z.array(z.string()).optional(),
    claimed_urgency: z.string().optional(),
  }).optional(),
  /** The normalized event of a named message. */
  event: z.strictObject({ of: Name, badges: z.array(z.string()).optional(), attachments: z.number().int().optional() }).optional(),
  /** Tiers of every notification, oldest first. */
  tiers: z.array(z.enum(['interrupt', 'decide', 'brief', 'silent'])).optional(),
  /** sim_outbox: what the sim chat.send executor sent. */
  outbox: z.strictObject({ count: z.number().int().nonnegative(), match: z.array(Pattern).optional(),
    no_match: z.array(Pattern).optional() }).optional(),
  /** commitments rows: their count, and each due_at (ISO or null), oldest first. */
  commitments: z.strictObject({ count: z.number().int().nonnegative(), due: z.array(Iso.nullable()).optional(),
    side: z.enum(['me', 'them']).optional(),
    /** Each row's follow-up time (ISO or null), oldest first: an undated owner commitment is followed up (S-own). */
    followup: z.array(Iso.nullable()).optional(),
    /** Each row's linked claim as `<status>/<origin>` (or null), oldest first (D-58, S-own). */
    claim: z.array(z.string().max(40).nullable()).optional() }).optional(),
  /** Current claims (MEMORY.md §8.4): how many, and how many per `<kind>/<status>/<origin>/<clean|unclean>` (listed keys only). */
  claims: z.strictObject({ count: z.number().int().nonnegative().optional(),
    by: z.record(z.string(), z.number().int().nonnegative()).optional() }).optional(),
  /** Directives in standing context (L0): confirmed, owner-origin, clean only. */
  l0: z.number().int().nonnegative().optional(),
  /** Rows in the ledger. Checked in cassette mode only: 0 there means no model was called live. */
  ledger_rows: z.number().int().nonnegative().optional(),
  /** Sessions still open (closed_at null). */
  open_sessions: z.number().int().nonnegative().optional(),
  /** Cards delivered to Telegram (sendMessage calls that carry buttons). */
  cards: z.number().int().nonnegative().optional(),
  /** Patterns the bot's plain replies to the owner (no buttons) must contain, in any of them. */
  bot_replies_match: z.array(Pattern).optional(),
  /** Patterns over every message the bot sent (cards, briefs and plain lines alike), in any of them. */
  messages_match: z.array(Pattern).optional(),
  /** Patterns the cards' edited texts (the outcome a decision leaves on the card) must contain, in any of them. */
  card_edits_match: z.array(Pattern).optional(),
  /** An owner setting's value. */
  owner_setting: z.record(z.string(), z.unknown()).optional(),
  halted: z.boolean().optional(),
  /**
   * The notifier (M3): undelivered rows `held` (a focus, a conversation, quiet hours) and `waiting` (for a window), and
   * the kinds of the rows delivered so far, in delivery order (`system`, `agent`, `stack`, `brief`, …).
   */
  notified: z.strictObject({ held: z.number().int().nonnegative().optional(), waiting: z.number().int().nonnegative().optional(),
    delivered: z.array(z.string()).optional() }).optional(),
  /** Route-stage outcomes over all events, by `next` (`qread`, `muted`, …): listed keys only. */
  routes: z.record(z.string(), z.number().int().nonnegative()).optional(),
  /**
   * The daily brief as the owner last saw it (its latest send or edit in the chat): patterns on its text, and its
   * buttons in order (M3, issue #28).
   */
  brief: z.strictObject({ match: z.array(Pattern).optional(), no_match: z.array(Pattern).optional(),
    buttons: z.array(z.string().min(1)).optional() }).optional(),
  /** Files of knowledge/ at HEAD (D-351): each must exist (or not, `exists: false`) and match the patterns. */
  knowledge: z.array(z.strictObject({ path: z.string().min(1), exists: z.boolean().optional(), match: z.array(Pattern).optional(),
    no_match: z.array(Pattern).optional() })).optional(),
  /** Agent runs by trigger (`inbound`, `message`, `curator`, `absorb`): each run's status, oldest first. */
  agent_runs: z.record(z.string(), z.array(z.string())).optional(),
  /**
   * The file edits of the `curator` or `absorb` runs, from their manifests (D-346 C4): a run that changed files did it
   * with file tools (not the shell), all among `tools`; with `new_under`, a file that was not there at the run's base
   * lies under one of these prefixes (`[]`: every changed file existed).
   */
  edits: z.strictObject({ of: z.enum(['curator', 'absorb']), tools: z.array(z.string()), new_under: z.array(z.string()).optional() }).optional(),
  /** The frozen pack of the main agent's latest thread (D-338): patterns on its text. */
  pack: z.strictObject({ match: z.array(Pattern).optional(), no_match: z.array(Pattern).optional() }).optional(),
  /** The main agent's threads: how many, and how many closed. */
  threads: z.strictObject({ count: z.number().int().nonnegative().optional(), closed: z.number().int().nonnegative().optional() }).optional(),
  /** Handoff rows (D-340): how many, and patterns on their notes. */
  handoffs: z.strictObject({ count: z.number().int().nonnegative(), match: z.array(Pattern).optional() }).optional(),
});

export const Step = z.union([
  z.strictObject({ say: Say }),
  /** Move the system clock (and the scenario's message time), then run one expiry sweep. */
  z.strictObject({ clock: Offset }),
  /** `pause` holds the outbox (approved actions don't execute); `resume` lets it run again. */
  z.strictObject({ outbox: z.enum(['pause', 'resume']) }),
  z.strictObject({ owner: OwnerMessage }),
  /** `/halt` from the owner's Telegram chat (sentinel, flag, revoked approvals). */
  z.strictObject({ halt: z.strictObject({ reason: z.string().max(200).optional() }) }),
  /** `sbrain resume --confirm` (CLI). */
  z.strictObject({ resume: z.strictObject({}) }),
  /** Build today's daily brief at the scenario clock and deliver it now (as `sbrain brief --send` with serve up). */
  z.strictObject({ brief: z.strictObject({}) }),
  /** The owner taps a button of the latest brief, by its text (`✓ 1`, `✗ 2`, `Je m'en occupe 3`, `Tout confirmer (2)`). */
  z.strictObject({ brief_tap: z.strictObject({ button: z.string().min(1).max(20), answer: Pattern.optional() }) }),
  /** A system alert written by code, through the notifier (S-focus): not system-critical unless `critical`. */
  z.strictObject({ alert: z.strictObject({ what: z.string().min(1).max(90), why: z.string().max(90).optional(),
    critical: z.boolean().optional() }) }),
  /** `/pause` and `/unpause` from the owner's Telegram chat (the soft pause, D-196). */
  z.strictObject({ pause: z.strictObject({ reason: z.string().max(200).optional() }) }),
  z.strictObject({ unpause: z.strictObject({}) }),
  /** A note file written into knowledge/ and committed, as the note job would (S-curator, D-351). */
  z.strictObject({ note: z.strictObject({ path: z.string().regex(/^[A-Za-z0-9._/-]+\.md$/), text: z.string().min(1) }) }),
  /** Tonight's knowledge curator, now: `curator_time` set to the scenario's time, then the tick (D-346). */
  z.strictObject({ curator: z.strictObject({}) }),
  /** `sbrain settings set <key> <value>` (e.g. `mode`). */
  z.strictObject({ setting: z.strictObject({ key: z.string().min(1).max(40), value: z.unknown() }) }),
  z.strictObject({ expect: Expect }),
]);
export type Step = z.infer<typeof Step>;
export type Expectation = z.infer<typeof Expect>;

export const Scenario = z.strictObject({
  v: z.literal(1),
  about: z.string().min(1),
  /** Spec references (ROADMAP §15.1 rows, decisions). */
  refs: z.array(z.string()).default([]),
  /** The scenario's clock at boot: the first message's time. */
  start: Iso,
  /**
   * The sim source's activation (D-348): a message said before it is history, absorbed and never triaged. Absent: the
   * sim source has no history, every message is triaged.
   */
  activated_at: Iso.optional(),
  /**
   * The scripted inbound sessions (fixture engine, D-327), by the name of the message they answer: the MCP tool calls
   * each makes, in order (`{{channel}}`, `{{thread_key}}` and `{{event}}` in a string stand for the message's; `{{draft_id}}`
   * for the draft the last message_draft returned, D-334), then its last message.
   * A message the Q-reader marks for action without a script here gets a session that does nothing.
   */
  sessions: z.record(Name, z.strictObject({
    delay_ms: z.number().int().min(0).max(120_000).optional(),
    calls: z.array(z.strictObject({ tool: z.string().min(1), args: z.record(z.string(), z.unknown()) })).default([]),
    text: z.string().default('Done (fixture).'),
  })).default({}),
  /**
   * The other scripted agent sessions (D-351), by `turn-<n>` (the n-th owner turn: its calls, then its reply),
   * `curator-<n>` or `absorb-<n>` (the n-th session of that kind): calls, whole-file edits (relative to the session's
   * checkout), the last message (an object for a structured answer). A recorded agent cassette of the same key wins.
   */
  runs: z.record(z.string().regex(/^(turn|curator|absorb)-\d+$/), z.strictObject({
    calls: z.array(z.strictObject({ tool: z.string().min(1), args: z.record(z.string(), z.unknown()) })).default([]),
    edits: z.array(z.strictObject({ path: z.string().min(1), text: z.string() })).default([]),
    text: z.union([z.string(), z.record(z.string(), z.unknown())]).default('Done (fixture).'),
  })).default({}),
  /** Where the step cassettes live, relative to fixtures/. Default `scenarios/cassettes/<name>`. */
  cassettes: z.string().min(1).optional(),
  steps: z.array(Step).min(1),
  /** What the scenario will check once the feature lands (shown as todo, never run). */
  pending: z.array(z.string().min(1)).default([]),
});
export type Scenario = z.infer<typeof Scenario> & { name: string; path: string };

/** A scenario file by name (`main-flow`) or path. Throws with the zod issues on a bad file. */
export function loadScenario(nameOrPath: string, dir: string = SCENARIOS_DIR): Scenario {
  const path = nameOrPath.endsWith('.json') ? nameOrPath : join(dir, `${nameOrPath}.json`);
  const parsed = Scenario.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`${basename(path)}: not a valid scenario (${issues})`);
  }
  const s = { ...parsed.data, name: basename(path, '.json'), path };
  checkNames(s);
  return s;
}

/** Every scenario file in the directory, by name. */
export function listScenarios(dir: string = SCENARIOS_DIR): string[] {
  return readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => basename(f, '.json')).sort();
}

/** Names must be defined (by a `say`) before a step refers to them, and only once. */
function checkNames(s: Scenario): void {
  const known = new Set<string>();
  const need = (n: string | undefined, i: number): void => {
    if (n !== undefined && !known.has(n)) throw new Error(`${s.name}: step ${i + 1} refers to "${n}" before a say names it`);
  };
  const said = new Set(s.steps.flatMap((step) => ('say' in step && step.say.name !== undefined ? [step.say.name] : [])));
  for (const n of Object.keys(s.sessions)) if (!said.has(n)) throw new Error(`${s.name}: sessions scripts "${n}", which no say names`);
  s.steps.forEach((step, i) => {
    if ('say' in step) {
      need(step.say.thread, i);
      if (step.say.name !== undefined) {
        if (known.has(step.say.name)) throw new Error(`${s.name}: the name "${step.say.name}" is used twice`);
        known.add(step.say.name);
      }
    } else if ('expect' in step) {
      const e = step.expect;
      for (const c of [e.proposal ?? [], e.inbound ?? []].flat()) need(c.of, i);
      need(e.qread?.of, i);
      need(e.event?.of, i);
    }
  });
}
