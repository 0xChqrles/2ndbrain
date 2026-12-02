// The owner's control commands (M3, issue #31; SECURITY.md §9.5 "Revocation", §9.8; D-71; as built: D-195 to D-198).
// Each one goes through a gate or orch function that audits it.
//
//   revoke approval <id>          nothing it authorized and not yet started executes
//   revoke session <id>           the session and its consult callees: tokens refused at once, its proposals never execute
//   revoke tree <id>              every session of a case tree
//   revoke source <id>            ingestion stops; the stored credential the CLI knows is deleted (provider side: manual)
//   agent pause|resume <id>       a DB override: no session opens for it, its jobs wait, the consult rule skips it
//   pause [reason] | unpause      the soft pause: no new activation starts; pending cards can still be decided
//   case list | restart <id> | close <id>   the cases a halt left paused
//   telegram lock [reason] | unlock         approve-nothing, pointer-only Telegram; unlock is here only

import { existsSync, rmSync } from 'node:fs';
import type { Sql } from '../core/db.js';
import { clearTelegramLock, revokeSession, revokeSource, setTelegramLock } from '../gate/control.js';
import { revokeApproval, revokeTree, type GateDeps } from '../gate/gateway.js';
import { clearPause, setPause } from '../gate/halt.js';
import { closeCase, pausedCases, restartCase, setAgentStatus } from '../orch/control.js';

export const CONTROL_USAGE = `usage:
  sbrain revoke approval|session|tree|source <id>
  sbrain agent pause|resume <agent id>
  sbrain pause [reason] | sbrain unpause
  sbrain case list | restart <case id> | close <case id>
  sbrain telegram lock [reason] | sbrain telegram unlock`;

export interface ControlIo {
  out(line: string): void;
  err(line: string): void;
}

export interface ControlOptions {
  gate: GateDeps;
  /** The telegram_user session file (`sbrain telegram login` writes it), deleted when that source is revoked. */
  telegramSessionFile?: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTOR = 'owner:cli';

/** Runs one control command (`argv` starts at the command word: revoke, agent, pause, unpause, case, telegram). */
export async function runControl(argv: readonly string[], sql: Sql, io: ControlIo, o: ControlOptions): Promise<number> {
  const [cmd, sub, id, ...rest] = argv;
  const usage = (): number => { io.err(CONTROL_USAGE); return 64; };
  const needId = (re: RegExp = UUID): string | null => (id !== undefined && re.test(id) ? id : null);
  switch (cmd) {
    case 'revoke': {
      if (sub === 'source') {
        const sid = needId(/^[a-z][a-z0-9-]{0,63}$/);
        if (!sid) return usage();
        const r = await revokeSource(sql, sid, ACTOR);
        if (!r.ok) { io.err(`source ${sid}: ${r.reason.replace('_', ' ')}`); return 1; }
        io.out(`source ${sid} revoked (was ${r.wasStatus}): its connector stops within 15 s and nothing it stores is ingested`);
        if (r.connector === 'telegram_user' && o.telegramSessionFile) {
          if (existsSync(o.telegramSessionFile)) {
            rmSync(o.telegramSessionFile, { force: true });
            io.out(`deleted the Telegram session file ${o.telegramSessionFile}`);
          }
          io.out('also end the session at the provider: Telegram > Settings > Devices > terminate "sbrain"');
        } else if (r.connector === 'slack') {
          io.out('also revoke the tokens at the provider (api.slack.com/apps > the app > OAuth: revoke) and remove the '
            + 'slack-user-token and slack-app-token credentials');
        } else if (r.connector !== 'sim') {
          io.out('also revoke its credential at the provider and remove it from the credential store');
        }
        return 0;
      }
      const uid = needId();
      if (!uid || (sub !== 'approval' && sub !== 'session' && sub !== 'tree')) return usage();
      if (sub === 'approval') {
        const ok = await revokeApproval(sql, uid, ACTOR);
        io.out(ok ? `approval ${uid} revoked: nothing it authorized and not yet started will execute` : `approval ${uid}: not found or already revoked`);
        return ok ? 0 : 1;
      }
      const n = sub === 'session' ? await revokeSession(sql, uid, ACTOR) : await revokeTree(sql, uid, ACTOR);
      io.out(`${n} session(s) revoked: their tokens are refused at the metering proxy and the gate, and nothing they `
        + 'proposed executes');
      return n > 0 ? 0 : 1;
    }
    case 'agent': {
      const aid = needId(/^[a-z][a-z0-9:_-]{0,63}$/);
      if (!aid || (sub !== 'pause' && sub !== 'resume')) return usage();
      const ok = await setAgentStatus(sql, aid, sub === 'pause' ? 'paused' : 'active', ACTOR);
      if (!ok) { io.err(`no agent ${aid}`); return 1; }
      io.out(sub === 'pause' ? `${aid} paused: no session opens for it and its jobs wait until sbrain agent resume ${aid}`
        : `${aid} resumed`);
      return 0;
    }
    case 'pause': {
      const r = await setPause(sql, { actor: ACTOR, reason: [sub, id, ...rest].filter(Boolean).join(' ') || null });
      if (!r.ok) { io.err(r.reason === 'halted' ? 'sbrain is halted, which is stronger than a pause' : 'already paused'); return 1; }
      io.out('paused: no new activation starts; pending cards can still be decided (sbrain unpause ends it)');
      return 0;
    }
    case 'unpause': {
      const r = await clearPause(sql, { actor: ACTOR });
      if (!r.ok) { io.err(r.reason === 'not_paused' ? 'not paused' : 'sbrain is halted: sbrain resume --confirm'); return 1; }
      io.out('unpaused');
      return 0;
    }
    case 'case': {
      if (sub === 'list') {
        const cs = await pausedCases(sql);
        if (cs.length === 0) io.out('no paused case');
        for (const c of cs) io.out(`${c.id}  ${c.line}`);
        return 0;
      }
      const cid = needId();
      if (!cid || (sub !== 'restart' && sub !== 'close')) return usage();
      const deps = { sql, gate: o.gate };
      const r = sub === 'restart' ? await restartCase(deps, cid, ACTOR) : await closeCase(deps, cid, ACTOR);
      if (!r.ok) { io.err(`case ${cid}: ${r.reason}`); return 1; }
      io.out(`case ${cid}: ${r.state} (revision ${r.revision})`);
      return 0;
    }
    case 'telegram': {
      if (sub === 'lock') {
        const r = await setTelegramLock(sql, { actor: ACTOR, reason: [id, ...rest].filter(Boolean).join(' ') || null });
        io.out(`Telegram locked: nothing is decided there and cards carry no content; approvals revoked: ${r.revoked.length}. `
          + 'Unlock: sbrain telegram unlock');
        return 0;
      }
      if (sub === 'unlock' && id === undefined) {
        await clearTelegramLock(sql, { actor: ACTOR });
        io.out('Telegram unlocked');
        return 0;
      }
      return usage();
    }
    default:
      return usage();
  }
}
