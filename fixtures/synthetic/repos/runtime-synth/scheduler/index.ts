// The Scheduler facade: submit jobs, take the next one. The order is the strategy's (strategy.ts).
import type { Job } from './job.js';
import { createStrategy, type Strategy, type StrategyName } from './strategy.js';

export class Scheduler {
  private readonly strategy: Strategy;

  constructor(strategy: StrategyName = 'fifo') {
    this.strategy = createStrategy(strategy);
  }

  submit(job: Job): void {
    this.strategy.enqueue(job);
  }

  next(): Job | undefined {
    return this.strategy.dequeue();
  }

  pending(): number {
    return this.strategy.size();
  }
}

export type { Job } from './job.js';
export { registerStrategy, strategyNames, type Strategy } from './strategy.js';
