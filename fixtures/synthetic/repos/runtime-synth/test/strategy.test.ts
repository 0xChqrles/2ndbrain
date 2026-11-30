import { describe, expect, it } from 'vitest';
import { Scheduler, strategyNames } from '../scheduler/index.js';

const job = (id: string, tenant = 't1') => ({ id, tenant, priority: 0, submittedAt: 0 });

describe('strategies', () => {
  it('registers the built-ins', () => {
    expect(strategyNames()).toEqual(['fifo', 'round-robin']);
  });

  it('fifo keeps submission order', () => {
    const s = new Scheduler('fifo');
    ['a', 'b', 'c'].forEach((id) => s.submit(job(id)));
    expect([s.next()?.id, s.next()?.id, s.next()?.id]).toEqual(['a', 'b', 'c']);
  });

  it('round-robin alternates tenants', () => {
    const s = new Scheduler('round-robin');
    s.submit(job('a1', 'a'));
    s.submit(job('a2', 'a'));
    s.submit(job('b1', 'b'));
    expect([s.next()?.id, s.next()?.id, s.next()?.id]).toEqual(['a1', 'b1', 'a2']);
  });
});
