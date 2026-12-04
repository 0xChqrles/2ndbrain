// The executors' clients, read from the instance's credentials (D-267). Only the processes that run the outbox and
// its reconciliation need them (`sbrain serve` and `sbrain orch`); every other process builds `gateRegistry()` without
// them, which registers the same types and evaluates them the same way, and never executes.

import { readCredential, type InstanceConfig } from '../core/config.js';
import { fetchSlackWebApi } from '../conn/slack/web.js';
import type { GateExecutors } from './actions.js';

/**
 * `slack-user-token` (the owner's xoxp- token, with `chat:write`, `reactions:write` and `reactions:read`; one per
 * instance, plan H2): when absent, Slack sends fail cleanly (`slack_not_configured`) and their reconcile stays unknown.
 */
export async function loadGateExecutors(cfg: InstanceConfig, env: NodeJS.ProcessEnv = process.env): Promise<GateExecutors> {
  const userToken = await readCredential('slack-user-token', cfg, env).catch(() => null);
  return { slack: userToken ? { client: fetchSlackWebApi({ userToken }) } : null };
}
