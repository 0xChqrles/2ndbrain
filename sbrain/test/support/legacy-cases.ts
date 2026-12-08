// The case pipeline's entry, for the tests of code that inbound sessions took off the dispatch path (D-327) and that
// a later commit deletes (plan step 4b commit 4): their `inbound` job opens a case per ask marked for action, as
// qreadStage's `case.open` jobs did. Test-only; deleted with the case pipeline.

import type { Sql } from '../../src/core/db.js';
import { enqueue, type Handlers } from '../../src/orch/jobs.js';
import type { QReadStage } from '../../src/orch/stages.js';
import { getStage } from '../../src/orch/support.js';

export function withCaseOpen(sql: Sql, handlers: Handlers): Handlers {
  return {
    ...handlers,
    inbound: async (j) => {
      const eventId = String(j.payload['event_id']);
      const q = await getStage<QReadStage>(sql, eventId, 'qread');
      for (const a of q?.asks ?? []) {
        if ((a.triage as string) === 'act' || (a.triage as string) === 'case') {
          await enqueue(sql, 'case.open', { event_id: eventId, ask: a.index }, { jobKey: `event:${eventId}:case:${a.index}` });
        }
      }
    },
  };
}
