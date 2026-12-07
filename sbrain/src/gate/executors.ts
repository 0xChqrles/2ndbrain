// The executors' clients, read from the instance's credentials (D-267, D-271). Only the processes that run the outbox
// and its reconciliation need them (`sbrain serve` and `sbrain orch`); every other process builds `gateRegistry()`
// without them, which registers the same types and evaluates them the same way, and never executes.

import { readCredential, type InstanceConfig } from '../core/config.js';
import { fetchSlackWebApi } from '../conn/slack/web.js';
import { fetchGitHubClient } from './github.js';
import type { TelegramSendApi } from '../conn/telegram/api.js';
import type { GateExecutors } from './actions.js';
import type { TelegramExecutorConfig } from './telegram.js';

export interface LoadExecutorsOptions {
  /**
   * The owner's Telegram account (D-271): serve only, where the connector leases the same mtcute client, so the
   * process holds one connection set on the owner's auth key. `sbrain orch` leaves it out: a second process on the
   * key risks AUTH_KEY_DUPLICATED (D-269), so a Telegram send there fails cleanly (`telegram_not_configured`).
   */
  telegram?: boolean;
}

/**
 * `slack-user-token` (the owner's xoxp- token, with `chat:write`, `reactions:write` and `reactions:read`; one per
 * instance, plan H2): when absent, Slack sends fail cleanly (`slack_not_configured`) and their reconcile stays unknown.
 * The Telegram session file (`sbrain telegram login`): read on the first send; when absent or refused, that send fails
 * cleanly (`telegram_session_unavailable`). `github-token` (D-318): `github.issue.create` in every real domain, on any
 * repo the token reaches; when absent, it fails cleanly (`github_not_configured`).
 */
export async function loadGateExecutors(cfg: InstanceConfig, env: NodeJS.ProcessEnv = process.env,
  opts: LoadExecutorsOptions = {}): Promise<GateExecutors> {
  const userToken = await readCredential('slack-user-token', cfg, env).catch(() => null);
  const githubToken = await readCredential('github-token', cfg, env).catch(() => null);
  // No 429 retries (maxRetries 0): an execute's auth.test and post are each one bounded attempt, so an execution is
  // never still in flight when the 5-minute stuck sweep reconciles it, nor waiting out a backoff across a halt (D-268).
  // A rate-limited reconcile read is `unknown`, looked up again on the next sweep.
  return {
    github: githubToken ? { client: fetchGitHubClient({ token: githubToken }) } : null,
    slack: userToken ? { client: fetchSlackWebApi({ userToken, maxRetries: 0, timeoutMs: 10_000 }) } : null,
    telegram: opts.telegram === true ? telegramAccount(cfg.telegramSessionFile) : null,
  };
}

/**
 * The shared client, leased on the first send or reconcile and held until `close` (mtcute is loaded only then). A
 * failed lease is tried again on the next call.
 */
export function telegramAccount(sessionFile: string): TelegramExecutorConfig {
  let held: Promise<{ send: TelegramSendApi; release: () => Promise<void> }> | null = null;
  return {
    account: async () => {
      held ??= (async () => {
        const { leaseTelegramAccount } = await import('../conn/telegram/account.js');
        const { mtcuteTelegramSend } = await import('../conn/telegram/mtproto.js');
        const lease = await leaseTelegramAccount(sessionFile);
        return { send: mtcuteTelegramSend(lease.client), release: lease.release };
      })();
      const h = held;
      h.catch(() => {
        if (held === h) held = null;
      });
      return (await h).send;
    },
    close: async () => {
      const h = held;
      held = null;
      const got = await h?.catch(() => null);
      await got?.release();
    },
  };
}
