// Round-robin across tenants: each tenant gets one job in turn, FIFO within a tenant.
import type { Job } from './job.js';
import type { Strategy } from './strategy.js';

export class RoundRobinStrategy implements Strategy {
  readonly name = 'round-robin';
  private readonly queues = new Map<string, Job[]>();
  private order: string[] = [];

  enqueue(job: Job): void {
    const q = this.queues.get(job.tenant);
    if (q) q.push(job);
    else {
      this.queues.set(job.tenant, [job]);
      this.order.push(job.tenant);
    }
  }

  dequeue(): Job | undefined {
    const tenant = this.order.shift();
    if (tenant === undefined) return undefined;
    const q = this.queues.get(tenant) ?? [];
    const job = q.shift();
    if (q.length > 0) this.order.push(tenant);
    else this.queues.delete(tenant);
    return job;
  }

  size(): number {
    let n = 0;
    for (const q of this.queues.values()) n += q.length;
    return n;
  }
}
