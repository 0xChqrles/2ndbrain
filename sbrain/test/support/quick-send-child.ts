// One Send of a quick answer in its own process, for test/quick.send.test.ts's crash points: crash points arm from
// SBRAIN_CRASH_AT as in any sbrain process (src/core/crash.ts), so an armed point SIGKILLs this child where `kill -9`
// would. Prints the result as JSON when it lives.
//
//   QUICK_CHILD_DB_URL   the test's fresh database
//   QUICK_CHILD_ANSWER   the answer (run) id to send

import { createPool } from '../../src/core/db.js';
import { gateRegistry } from '../../src/gate/actions.js';
import { quickSend } from '../../src/orch/quick.js';

const url = process.env['QUICK_CHILD_DB_URL'];
const answerId = process.env['QUICK_CHILD_ANSWER'];
if (!url || !answerId) throw new Error('QUICK_CHILD_DB_URL and QUICK_CHILD_ANSWER are required');
const sql = createPool({ url, role: 'sbrain_gate', max: 2 });
const r = await quickSend({ sql, gate: { registry: gateRegistry(), timeZone: 'UTC' }, now: () => new Date() }, { answerId });
process.stdout.write(`${JSON.stringify(r)}\n`);
await sql.end({ timeout: 5 });
