// What the owner is told about actions that ran without them (ROADMAP §16 step 2, plan G4; INTERFACE §11 v2
// "Notifications report what was done"; D-258). Deterministic, no model; every outbox pass.
//
//   done notifications   an auto-executed case proposal (D-241) whose members have all finished or died, and at
//                        least one ran, gets one `done` notification: what went out, then what did not and why
//                        (also when a halt or a newer message stopped the bundle after its reply went out, D-259).
//                        Written once per proposal (the notifications_one_per_proposal index), so a crash or a
//                        re-run never tells the owner twice.
//   caseless asks        a proposal an agent submitted outside a case with `ask: true` (`action_submit`) is a pending
//                        card nobody else would deliver: it goes to the owner through the notifier like a case's card.

import type { JsonObject } from '../core/hash.js';
import { slackUnescape } from '../gate/slack.js';
import { notifierDeps, notify } from './notifier.js';
import type { OrchDeps } from './support.js';

const FIELD = 90;
const clip = (s: string): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > FIELD ? `${t.slice(0, FIELD - 1)}…` : t;
};

interface Member {
  type: string;
  params: JsonObject;
  status: string;
  error: string | null;
}

/** One line per member, as the owner would say it. */
function said(m: Member, to: string | null): string {
  const p = m.params;
  const str = (k: string): string => (typeof p[k] === 'string' ? (p[k] as string) : '');
  if (m.type === 'chat.send') return `Replied${to ? ` to ${to}` : ''} in #${str('channel')}: "${str('text')}"`;
  if (m.type === 'slack.message.reply' || m.type === 'slack.message.send') {
    return `Replied${to ? ` to ${to}` : ''} in Slack${p['thread_ts'] ? ' (in thread)' : ''}: "${slackUnescape(str('text'))}"`;
  }
  if (m.type === 'slack.reaction.add') return `Reacted :${str('emoji')}: in Slack`;
  if (m.type === 'telegram.message.send') {
    return `Replied${to ? ` to ${to}` : ''} in Telegram${p['topic_id'] ? ' (in topic)' : ''}: "${str('text')}"`;
  }
  if (m.type === 'commitment.record') return `Recorded the commitment "${str('text')}"`;
  if (m.type === 'github.issue.create') return `Filed an issue on ${str('repo')}: "${str('title')}"`;
  return `Ran ${m.type}`;
}

/** Why a member did not run, as the owner would say it. */
function whyNot(m: Member): string {
  const e = m.error ?? m.status;
  if (e === 'cancelled:halted') return 'Stopped by the halt';
  if (e.endsWith(':newer_inbound')) return 'Stopped: a newer message came in';
  if (e === 'reconcile:not_sent' || e === 'not_sent') return 'It did not go out';
  return `Reason: ${e}`;
}

/**
 * The plain body of a `done` notification: what went out first, then what did not and why. "Nothing went out" only
 * when no member succeeded: a partial bundle (a later member failed, or a halt or a newer message stopped it after
 * the reply went out) says the reply went out, so the owner never answers by hand a second time (D-259).
 */
export function doneBody(p: { what: string; sender: string | null }, members: readonly Member[])
  : { what: string; why: string; recommend?: string } {
  const lead = members[0];
  if (!lead) return { what: clip(`Done: ${p.what}`), why: clip(p.what) };
  const ok = members.filter((m) => m.status === 'succeeded');
  const unknown = members.find((m) => m.status === 'unknown');
  const notDone = members.filter((m) => m.status !== 'succeeded' && m.status !== 'unknown');
  const bad = notDone.find((m) => m.error !== 'bundle_aborted') ?? notDone[0];
  const wentOut = ok.map((m) => said(m, p.sender)).join('; ');
  if (!unknown && !bad) {
    const rest = ok.slice(1).map((m) => said(m, p.sender));
    return { what: clip(said(lead, p.sender)), why: clip(p.what), ...(rest.length > 0 ? { recommend: clip(rest.join('; ')) } : {}) };
  }
  if (unknown) {
    return { what: clip(`Not sure it went out: ${said(unknown, p.sender)}`),
      why: 'The send failed ambiguously; it is being checked, never re-sent blindly.',
      recommend: ok.length > 0 ? clip(`Check the thread; went out: ${wentOut}`) : 'Check the thread before replying yourself.' };
  }
  const miss = bad ?? lead;
  if (ok.length > 0) {
    // Partly done: what went out leads, then what did not and why. Nothing re-runs on its own.
    return { what: clip(wentOut), why: clip(`Not done: ${notDone.map((m) => said(m, p.sender)).join('; ')}`),
      recommend: clip(`${whyNot(miss)}; the rest will not run on its own.`) };
  }
  const notSent = miss.error === 'reconcile:not_sent';
  const halted = miss.error === 'cancelled:halted';
  return { what: clip(`Not sent: ${said(miss, p.sender)}`), why: clip(halted ? whyNot(miss) : `Reason: ${miss.error ?? miss.status}`),
    recommend: notSent ? 'Nothing went out; the CoS decides whether to try again.'
      : halted ? 'Nothing went out; after the resume, restart or close the paused case.' : 'Nothing went out.' };
}

/** Writes (and, when due, delivers) the owner's notifications for finished auto proposals and caseless asks. */
export async function outcomeTick(deps: OrchDeps, limit = 20): Promise<number> {
  const { sql } = deps;
  const nd = notifierDeps(deps);
  let n = 0;
  const now = deps.now().getTime();
  const since = (days: number): Date => new Date(now - days * 86_400_000);
  const done = await sql<{ id: string; what: string; sender: string | null }[]>`
    SELECT p.id, p.what, s.name AS sender
    FROM proposals p JOIN cases c ON c.id = p.case_id LEFT JOIN entities s ON s.id = c.sender_id
    WHERE p.status IN ('approved', 'invalidated') AND p.created_at > ${since(7)}
      AND EXISTS (SELECT 1 FROM actions a JOIN executions x ON x.action_id = a.id
                  WHERE a.proposal_id = p.id AND x.authorization_kind = 'auto')
      -- an invalidated bundle counts once a member ran (a halt or a newer message stopped the rest, D-259)
      AND EXISTS (SELECT 1 FROM actions a WHERE a.proposal_id = p.id AND a.status IN ('succeeded', 'failed', 'unknown'))
      AND NOT EXISTS (SELECT 1 FROM actions a WHERE a.proposal_id = p.id AND a.status IN ('approved', 'executing'))
      AND NOT EXISTS (SELECT 1 FROM notifications nn WHERE nn.proposal_id = p.id AND nn.kind = 'done')
    ORDER BY p.created_at, p.id LIMIT ${limit}`;
  for (const p of done) {
    const members = await sql<Member[]>`
      SELECT a.type, a.params, a.status, x.error FROM actions a LEFT JOIN executions x ON x.action_id = a.id
      WHERE a.proposal_id = ${p.id} ORDER BY a.seq`;
    const r = await notify(nd, { kind: 'done', tier: 'decide', proposalId: p.id, body: doneBody(p, members) });
    if (r) n++;
  }
  const asks = await sql<{ id: string }[]>`
    SELECT p.id FROM proposals p
    WHERE p.status = 'pending' AND p.case_id IS NULL AND p.created_at > ${since(2)}
      AND NOT EXISTS (SELECT 1 FROM notifications nn WHERE nn.proposal_id = p.id AND nn.kind = 'proposal')
    ORDER BY p.created_at, p.id LIMIT ${limit}`;
  for (const a of asks) {
    const r = await notify(nd, { kind: 'proposal', tier: 'decide', proposalId: a.id });
    if (r) n++;
  }
  return n;
}
