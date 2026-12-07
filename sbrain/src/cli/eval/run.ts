// Runs eval items through the real pipeline (ARCHITECTURE.md §13.3; D-222). On a scratch database seeded with the
// synthetic world, each item is said into the sim source at its own time and taken through orch's own stages:
// normalize → route → qread (the Q-reader step with the production charter, route and schema, through whatever step
// engine is given: cassettes in CI) → resolve and triage. For every ask triage sends to a case, the card's tier is
// computed the way notifyStage does (`proposalTier`) and decided by the notifier policy (`decide`) against the owner
// state read from the database, so a false P0 is measured on the code path that would deliver it, not on the model's
// `claimed_urgency` alone. Nothing past the triage runs: no case job is drained, no CoS, Lead or Writer is called.

import { simSay } from '../../conn/sim.js';
import type { Sql } from '../../core/db.js';
import type { Logger } from '../../core/log.js';
import { QReadOutput } from '../../core/protocol.js';
import { gateRegistry } from '../../gate/actions.js';
import type { GateDeps } from '../../gate/gateway.js';
import { setOwnerSetting } from '../../gate/settings.js';
import { proposalTier } from '../../orch/cases.js';
import { respondBy } from '../../orch/deadline.js';
import { decide, loadAttention, loadOwnerState } from '../../orch/notifier.js';
import { normalizeStage, qreadStage, routeStage, type NormalizeStage, type RouteStage } from '../../orch/stages.js';
import { getStage, type OrchDeps } from '../../orch/support.js';
import { loadWorld, seedWorld } from '../../orch/world.js';
import { createStepPorts } from '../../runner/ports.js';
import { isStop, StepError, type StepEngine } from '../../runner/engine.js';
import { DEFAULT_WORLD_DIR } from '../sim.js';
import type { EvalItem } from './dataset.js';
import type { ItemOutcome } from './score.js';

/**
 * The eval's interrupt senders (D-222): the synthetic world has none, which would make an interrupt impossible and
 * false-P0 = 0 hold by construction. With Alex in the list the interrupt rule (sender ∈ interrupt_senders and a
 * resolved deadline under 4 h) is live, so the metric can fail, and items expecting a rule-made interrupt can pass.
 */
export const EVAL_INTERRUPT_SENDERS = ['alex'] as const;

/** A card reaches the notifier this long after the message (the consult and CoS steps in between) [ASSUMPTION]. */
export const NOTIFY_DELAY_MS = 5 * 60_000;

export interface EvalRunOptions {
  items: readonly EvalItem[];
  /** A migrated, empty scratch database (the world is seeded here). */
  sql: Sql;
  engine: StepEngine;
  /** The charters' directory (production: the deploy-owned system dir); default the repo's `system/`. */
  systemDir?: string;
  worldDir?: string;
  log?: Logger;
  progress?: (line: string) => void;
  /** The eval's clock, set to each message's time; shared with the metering proxy so step sessions are live. */
  clock?: { now: Date };
}

export async function runItems(o: EvalRunOptions): Promise<Map<string, ItemOutcome>> {
  const { sql } = o;
  await seedWorld(sql, await loadWorld(o.worldDir ?? DEFAULT_WORLD_DIR));
  const set = await setOwnerSetting(sql, { key: 'interrupt_senders', value: [...EVAL_INTERRUPT_SENDERS], actor: 'eval',
    channel: 'cli' });
  if (!set.ok) throw new Error(`eval: cannot set interrupt_senders (${set.reason})`);

  const clock = o.clock ?? { now: new Date(0) };
  const gate: GateDeps = { registry: gateRegistry(), timeZone: 'Europe/Paris', now: () => clock.now };
  const ports = createStepPorts(o.engine, o.systemDir ? { systemDir: o.systemDir } : {});
  const unused = (what: string) => async (): Promise<never> => { throw new Error(`eval: ${what} is not part of the triage path`); };
  const deps: OrchDeps = {
    sql, gate, now: () => clock.now,
    steps: { qreader: ports.qreader, consulter: { consult: unused('consult') }, cos: { caseStep: unused('cos') },
      writer: { draft: unused('writer') }, notifier: { deliver: unused('notifier') } },
    ...(o.log ? { log: o.log } : {}),
  };

  const outcomes = new Map<string, ItemOutcome>();
  for (const [i, item] of o.items.entries()) {
    let stop = false;
    const out = await runItem(deps, item, (t) => { clock.now = t; }).catch((e: unknown): ItemOutcome => {
      // A cassette miss is a stop (D-74): the run fails closed instead of scoring the rest against a gap. So are a halt
      // and the metering proxy's own refusals (unknown session, halted, plan ceiling, D-207): every later
      // item would be refused the same way. A lane that refused (`shed`: the plan or spend ceiling, a usage limit,
      // D-293) is one too: the eval has no picker, so nothing falls over to another lane.
      stop = e instanceof StepError && (isStop(e) || e.code === 'shed' || (e.code === 'upstream' && [401, 403].includes(e.status ?? 0)));
      return { id: item.id, route: 'error', raw: null, asks: [], unquoted: { asks: 0, commitments: 0 }, cards: [],
        error: e instanceof StepError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e) };
    });
    outcomes.set(item.id, out);
    o.progress?.(`${i + 1}/${o.items.length} ${item.id}${out.error ? ` error: ${out.error}` : ''}`);
    if (stop) break;
  }
  return outcomes;
}

async function runItem(deps: OrchDeps, item: EvalItem, setNow: (t: Date) => void): Promise<ItemOutcome> {
  const { sql } = deps;
  const at = new Date(item.at);
  const type = item.channel_type;
  // The thread's earlier messages: stored and routed like any message (thread continuity, context for the
  // Q-reader), never Q-read themselves.
  let root: string | null = null;
  for (const m of item.thread) {
    setNow(new Date(m.at));
    const said = await simSay(sql, { as: m.as, channel: item.channel, channelType: type, thread: root, text: m.text, at: new Date(m.at) });
    root ??= said.id;
    const ev = await normalizeStage(deps, said.deliveries[0] ?? '');
    if (ev !== null) await routeStage(deps, ev);
  }
  setNow(at);
  const said = await simSay(sql, { as: item.as, channel: item.channel, channelType: type, thread: root, text: item.text, at,
    forwardedFrom: item.forwarded_from === null ? null : { name: item.forwarded_from, date: new Date(at.getTime() - 3_600_000) } });
  const eventId = await normalizeStage(deps, said.deliveries[0] ?? '');
  if (eventId === null) throw new Error('normalize stored nothing');
  const route: RouteStage = await routeStage(deps, eventId);
  const norm = await getStage<NormalizeStage>(sql, eventId, 'normalize');
  const base: ItemOutcome = { id: item.id, route: route.next, raw: null, asks: [], unquoted: { asks: 0, commitments: 0 }, cards: [], error: null };
  if (route.next !== 'qread') return base;

  const stage = await qreadStage(deps, eventId);
  const [run] = await sql<{ output: unknown }[]>`
    SELECT output FROM runs WHERE agent_id = 'qreader' AND trigger_kind = 'event' AND trigger_ref = ${eventId} AND status = 'ok'`;
  const raw = run ? QReadOutput.parse(run.output) : null;
  const kept = stage.output === null ? null : QReadOutput.parse(stage.output);

  // The cards: one per ask triage sent to a case, notified NOTIFY_DELAY_MS after the message (notifyStage's mapping
  // and the notifier policy, against the owner state in the database).
  const cards: ItemOutcome['cards'] = [];
  const caseAsks = stage.asks.filter((a) => a.triage === 'case');
  if (caseAsks.length > 0) {
    const notifyAt = new Date(at.getTime() + NOTIFY_DELAY_MS);
    const attention = await loadAttention(sql, deps.gate.timeZone);
    const state = await loadOwnerState(sql, attention, notifyAt);
    for (const a of caseAsks) {
      const deadline = a.deadline === null ? null : new Date(a.deadline);
      const tier = proposalTier(deadline, kept?.claimed_urgency === 'urgent', notifyAt, norm?.badges.includes('forwarded') === true);
      const d = decide({ tier, byAgent: false, systemCritical: false, ownerInitiated: false, senderId: route.author_id, deadline,
        respondBy: deadline === null ? null : respondBy(deadline, at, attention.windows, attention.timeZone), due: false }, state, notifyAt);
      cards.push({ tier: d.tier, reason: d.reason });
    }
  }
  return { ...base, raw, unquoted: stage.unquoted,
    asks: stage.asks.map((a) => ({ triage: a.triage, reason: a.reason, deadline: a.deadline })), cards };
}
