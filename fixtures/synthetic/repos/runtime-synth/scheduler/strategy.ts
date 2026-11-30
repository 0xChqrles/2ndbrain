// Pluggable scheduling strategies (ADR-002). A strategy owns the order in which queued jobs run; the Scheduler
// (index.ts) only stores jobs and asks the strategy for the next one. Adding a strategy means: implement
// `Strategy`, then `registerStrategy(name, factory)`. Nothing else changes.

import type { Job } from './job.js';
import { FifoStrategy } from './fifo.js';
import { RoundRobinStrategy } from './round-robin.js';

export type StrategyName = string;

/** The contract every strategy implements (ADR-002). */
export interface Strategy {
  /** A short, unique name, e.g. `fifo`. */
  readonly name: StrategyName;
  /** Called when a job is submitted. */
  enqueue(job: Job): void;
  /** The next job to run, removed from the queue; undefined when empty. */
  dequeue(): Job | undefined;
  /** Jobs still queued. */
  size(): number;
}

export type StrategyFactory = () => Strategy;

const registry = new Map<StrategyName, StrategyFactory>();

/** Registers a strategy under its name. Throws on a duplicate, so two strategies never shadow each other. */
export function registerStrategy(name: StrategyName, factory: StrategyFactory): void {
  if (registry.has(name)) throw new Error(`strategy already registered: ${name}`);
  registry.set(name, factory);
}

/** Creates a fresh strategy instance by name. */
export function createStrategy(name: StrategyName): Strategy {
  const factory = registry.get(name);
  if (!factory) throw new Error(`unknown strategy: ${name}`);
  return factory();
}

/** The registered names, sorted. */
export function strategyNames(): StrategyName[] {
  return [...registry.keys()].sort();
}

registerStrategy('fifo', () => new FifoStrategy());
registerStrategy('round-robin', () => new RoundRobinStrategy());
