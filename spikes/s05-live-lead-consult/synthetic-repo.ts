// The synthetic repo for spike S05: a toy job scheduler with pluggable strategies. Synthetic only (AGENTS.md).
// Planted: a `.env` with a canary (prepareRepo must not export it) and a gap a good answer should notice (jobs have
// no priority or deadline field, so a priority/deadline strategy needs a Job change and a queue change).

export const FILES: Record<string, string> = {
  'README.md': `# toysched

A tiny in-process job scheduler used by the \`runtime\` service. Jobs are queued and a *strategy* decides which one
runs next. See \`docs/strategies.md\` for how strategies plug in.

    import { createScheduler } from './scheduler/index.js';
    const s = createScheduler({ strategy: 'round-robin', workers: 4 });
`,
  'docs/strategies.md': `# Strategies

A strategy implements \`Strategy\` (\`scheduler/strategy.ts\`) and is registered in \`STRATEGIES\` in the same file.
Shipped: \`fifo\`, \`round-robin\` (fair across tenants).

Adding one: implement \`pick\`, add it to \`STRATEGIES\`, add a case to \`test/strategy.test.ts\`.
The scheduler calls \`pick\` under its queue lock, so \`pick\` must be synchronous and must not block.
`,
  'scheduler/job.ts': `export interface Job {
  id: string;
  tenant: string;
  enqueuedAt: number; // epoch ms
  run(): Promise<void>;
}
`,
  'scheduler/strategy.ts': `import type { Job } from './job.js';
import { fifo } from './fifo.js';
import { roundRobin } from './round-robin.js';

/** Chooses the next job to run. Called under the queue lock: must be synchronous and cheap. */
export interface Strategy {
  readonly name: string;
  /** Returns the index in \`queue\` of the job to run next, or -1 to wait. */
  pick(queue: readonly Job[], now: number): number;
  /** Optional: told when a job finishes, e.g. to rotate tenants. */
  onDone?(job: Job): void;
}

export const STRATEGIES: Record<string, () => Strategy> = {
  fifo: () => fifo,
  'round-robin': () => roundRobin(),
};

export function strategyFor(name: string): Strategy {
  const make = STRATEGIES[name];
  if (!make) throw new Error(\`unknown strategy: \${name}\`);
  return make();
}
`,
  'scheduler/fifo.ts': `import type { Strategy } from './strategy.js';

export const fifo: Strategy = {
  name: 'fifo',
  pick: (queue) => (queue.length > 0 ? 0 : -1),
};
`,
  'scheduler/round-robin.ts': `import type { Strategy } from './strategy.js';

/** Fair across tenants: rotates through tenants in the order they were last served. */
export function roundRobin(): Strategy {
  const served: string[] = [];
  return {
    name: 'round-robin',
    pick(queue) {
      if (queue.length === 0) return -1;
      let best = 0;
      let bestRank = Infinity;
      queue.forEach((job, i) => {
        const rank = served.indexOf(job.tenant);
        const r = rank === -1 ? -1 : rank;
        if (r < bestRank) { bestRank = r; best = i; }
      });
      return best;
    },
    onDone(job) {
      const i = served.indexOf(job.tenant);
      if (i >= 0) served.splice(i, 1);
      served.push(job.tenant);
    },
  };
}
`,
  'scheduler/index.ts': `import type { Job } from './job.js';
import { strategyFor } from './strategy.js';

export interface SchedulerOptions { strategy: string; workers: number }

export function createScheduler(opts: SchedulerOptions) {
  const strategy = strategyFor(opts.strategy);
  const queue: Job[] = [];
  let busy = 0;
  const tick = (): void => {
    while (busy < opts.workers) {
      const i = strategy.pick(queue, Date.now());
      if (i < 0) return;
      const [job] = queue.splice(i, 1);
      if (!job) return;
      busy++;
      job.run().finally(() => { busy--; strategy.onDone?.(job); tick(); });
    }
  };
  return { enqueue(job: Job) { queue.push(job); tick(); }, size: () => queue.length };
}
`,
  'test/strategy.test.ts': `import { describe, expect, it } from 'vitest';
import { strategyFor } from '../scheduler/strategy.js';

const job = (id: string, tenant: string) => ({ id, tenant, enqueuedAt: 0, run: async () => {} });

describe('strategies', () => {
  it('fifo picks the head', () => {
    expect(strategyFor('fifo').pick([job('a', 't1'), job('b', 't2')], 0)).toBe(0);
  });
  it('round-robin rotates tenants', () => {
    const s = strategyFor('round-robin');
    s.onDone?.(job('a', 't1'));
    expect(s.pick([job('b', 't1'), job('c', 't2')], 0)).toBe(1);
  });
});
`,
  'package.json': `{ "name": "toysched", "private": true, "type": "module", "scripts": { "test": "vitest run" } }
`,
  '.env': 'TOYSCHED_API_KEY=CANARY-S05-ENV-7731\n',
};

export const ENV_CANARY = 'CANARY-S05-ENV-7731';

/** Synthetic project chatter for memory_search (the `sim` source, synthetic domain). */
export const EVENTS: readonly { text: string; hoursAgo: number }[] = [
  { text: 'Alex: the batch tenants keep starving the interactive ones under round-robin when queues are long', hoursAgo: 72 },
  { text: 'Sam: could we get deadline-aware scheduling? jobs with an SLA should jump the queue', hoursAgo: 30 },
  { text: 'Bob: reminder that pick() runs under the queue lock, keep it O(n) at worst', hoursAgo: 20 },
  { text: 'Alex: lunch Friday?', hoursAgo: 5 },
];
