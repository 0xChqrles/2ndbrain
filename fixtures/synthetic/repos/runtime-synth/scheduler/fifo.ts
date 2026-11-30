// First in, first out.
import type { Job } from './job.js';
import type { Strategy } from './strategy.js';

export class FifoStrategy implements Strategy {
  readonly name = 'fifo';
  private readonly queue: Job[] = [];

  enqueue(job: Job): void {
    this.queue.push(job);
  }

  dequeue(): Job | undefined {
    return this.queue.shift();
  }

  size(): number {
    return this.queue.length;
  }
}
