// /knowledge/ask: the Knowledge conversation (D-418, D-424, D-435) in the cockpit itself, on the live memory. A preview mounts
// the same chat (ask-web.ts previewChat) over one pinned snapshot; here each question is read at knowledge HEAD as it
// is when the question is asked (git objects, never the working tree: a file an agent is half-way through editing never
// enters it), with the live database for its records, so a commit is picked up by the next question and the
// conversation, which lives in serve's memory by device, goes on across it. The model calls are the preview's: serve's
// agy step engine on the Gemini plan (absorb's model, low thinking), metered by the agy poller like every agy call. A
// halt or a pause refuses the question before any call and between calls; the agy engine reads the sentinel itself and
// the halt watcher kills its process. A forget (run in the CLI's process) drops every conversation at the next visit:
// an answer may quote what was forgotten.
//
// A reading that fails says why in one sentence chosen by code (D-444), never the model call's raw error: the Google
// plan not signed in (agy's words in the error, or the agy poller's last reading of the lane) names the fix, `sudo
// sbrain agy login`; the other step errors each have their sentence. The failed question stays in the field. No other
// vendor is tried (D-243: the route's ladder is the Google plan only).
//
// With serve stopped (`sbrain cockpit web` alone) there is no conversation and the page says so; what was typed into
// a page left open is shown back, never lost.

import type { Sql } from '../../../core/db.js';
import { lastForget } from '../../../gate/forget.js';
import { controlLevel } from '../../../gate/halt.js';
import { agySignedOut } from '../../../llmproxy/agy.js';
import type { ArchiveCall } from '../../../orch/archive-input.js';
import { git, gitOrThrow, indexable, readBlobs } from '../../../orch/knowledge.js';
import { agyNotSignedIn } from '../../../runner/agy.js';
import { StepError, type StepErrorCode } from '../../../runner/engine.js';
import { esc } from '../html.js';
import { ASK_CSS, ASK_JS, ASK_LOCATION, AskRefused, previewChat, readWith } from './ask-web.js';
import type { KnowledgeHandler, KnowledgeResponse } from './context.js';
import { knowledgeChrome } from './layout.js';
import { memoryReader } from './memory-reader.js';
import { explainRecord } from './trace.js';

/** What serve gives the cockpit for the conversation. */
export interface KnowledgeAskPort {
  /** One reading's model call (asked once per question, so one meter token per reading): serve's agy step engine on the
   * Gemini plan. Null: that lane is not configured. */
  call(): ArchiveCall | null;
}

export type LiveAsk = ReturnType<typeof liveChat>;

// In English, as the rest of the Knowledge section.
const HALTED = 'sbrain is halted: the question was not asked, or its reading stopped. Resume from Controls, then ask it again.';
const NO_LANE = 'No Gemini lane (the Google plan, agy) is set up on this server: the question was not asked.';
// A reading that failed, said in one sentence chosen by code (D-444): the model call's error is never shown as is.
const NOT_SIGNED_IN = 'The Google plan is not signed in on this server, so Gemini could not read the question: '
  + 'run sudo sbrain agy login on the server, then ask it again.';
const FAILED: Readonly<Partial<Record<StepErrorCode, string>>> = {
  shed: 'The Google plan refused this reading (its quota is used up, or Google is overloaded): ask it again later.',
  exhausted: 'The Google plan has no room for this reading now: ask it again later.',
  timeout: 'Gemini stopped answering and the reading was given up after a long silence: ask it again.',
  killed: 'The reading was stopped before it answered (serve restarted, or the server ran short of memory): ask it again.',
  upstream: 'Google failed to answer this reading: ask it again; if it keeps failing, sudo sbrain agy status says why.',
  engine: 'agy could not run this reading on the server: sudo sbrain agy status says why.',
  invalid_output: 'Gemini answered twice in a form the page cannot read: ask it again, or rephrase it.',
};
const UNKNOWN = 'The reading failed before an answer, for a reason the page does not know (serve\'s log has it): ask it again.';
const NOT_TAKEN = 'This question was not sent: the page had changed, or an answer is on its way. Your text is kept below.';
const NO_CHECK = 'Nothing to check: give a message id, after an answer.';
const TITLE = 'Ask my memory';

const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** knowledge/'s HEAD commit, or null (no repository, no commit yet). */
async function headOf(dir: string | null): Promise<string | null> {
  if (!dir) return null;
  const head = (await git(dir, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']))?.toString('utf8').trim() ?? '';
  return SHA_RE.test(head) ? head : null;
}

export function liveChat(o: { sql: Sql; knowledgeDir: string | null; port: KnowledgeAskPort; haltSentinel?: string; now: () => Date;
  timeZone: string }) {
  const { sql } = o;
  // The files of the last HEAD a question was read at, and their reader: a commit makes the next question read anew.
  let pinned: { head: string | null; files: Map<string, string>; read: ReturnType<typeof memoryReader> } | null = null;
  const atHead = async () => {
    const head = await headOf(o.knowledgeDir);
    if (pinned?.head !== head) {
      const names = head && o.knowledgeDir ? (await gitOrThrow(o.knowledgeDir, ['ls-tree', '-r', '-z', '--name-only', head], 'knowledge files'))
        .toString().split('\0').filter(indexable) : [];
      const files = head && o.knowledgeDir ? await readBlobs(o.knowledgeDir, head, names) : new Map<string, string>();
      // No people directory: it is prepared offline per snapshot with model calls (people-directory.ts), never on a page.
      pinned = { head, files, read: memoryReader(files, []) };
    }
    return pinned;
  };
  // A pause stops new work as a halt does: a question is new work.
  const halted = async (): Promise<boolean> => (await controlLevel(sql, o.haltSentinel)) !== 'none';
  const zone = async (): Promise<string> => {
    const [r] = await sql<{ tz: string | null }[]>`SELECT value #>> '{}' AS tz FROM owner_settings WHERE key = 'time_zone'`;
    return r?.tz ?? o.timeZone;
  };
  let forgets: string | null | undefined;

  const chat = previewChat(async (q, history, update) => {
    const call = o.port.call();
    if (call === null) throw new AskRefused(NO_LANE);
    if (await halted()) throw new AskRefused(HALTED);
    const [snap, tz] = await Promise.all([atHead(), zone()]);
    const guarded: ArchiveCall = async (page) => {
      if (await halted()) throw new AskRefused(HALTED);
      try {
        return await call(page);
      } catch (err) {
        if (await halted()) throw new AskRefused(HALTED); // the halt killed the call
        throw err;
      }
    };
    try {
      return await readWith(sql, guarded, snap.read, { files: snap.files, at: o.now(), zone: tz }, q, history, update);
    } catch (err) {
      if (err instanceof AskRefused) throw err;
      throw new AskRefused(await failedReading(err));
    }
  }, async (trace, id) => (await explainRecord(sql, trace, id, { known: null, sources: null, scope: null, at: o.now() })).text);

  /** Why a reading failed, in words chosen by code: agy's sign-in first (its words, or the poller's last reading). */
  async function failedReading(err: unknown): Promise<string> {
    const refused = err instanceof StepError && (err.code === 'shed' || err.code === 'engine' || err.code === 'upstream');
    if (agyNotSignedIn(err) || (refused && await agySignedOut(sql).catch(() => false))) return NOT_SIGNED_IN;
    return (err instanceof StepError ? FAILED[err.code] : undefined) ?? UNKNOWN;
  }

  return {
    submit: chat.submit,
    render: chat.render,
    expected: chat.expected,
    /** Called before every use: a forget since the last one drops every conversation (their answers may quote it). */
    async sweep(): Promise<void> {
      const seq = await lastForget(sql);
      if (forgets !== undefined && seq !== forgets) chat.clear();
      forgets = seq;
    },
  };
}

/** The page's frame: the section's navigation (no search box: the field is the page) and the main column. */
const framed = (body: string): string => `${knowledgeChrome('ask', {}, false)}<div class="k-layout">
<section id="k-main" class="k-main" tabindex="-1">${body}</section></div>`;

/** Serve is not running: the conversation is not here, and a question typed into a page left open is shown back. */
function stopped(draft: string | null): KnowledgeResponse {
  const kept = draft ? `<label for="question">Your question, not sent</label>
<textarea id="question" name="question" rows="3" readonly>${esc(draft)}</textarea>` : '';
  return { kind: 'page', status: 503, title: TITLE, body: framed(`<div class="ask"><h1>${TITLE}</h1>
<p role="status">The conversation needs <code>sbrain serve</code>, which is stopped. The other Knowledge pages can still be read.
Start serve, then come back here.</p>${kept}</div>`) };
}

export const routes: KnowledgeHandler = async (deps, req) => {
  if (req.path !== ASK_LOCATION) return null;
  const typed = req.method === 'POST' ? req.body?.get('question')?.trim() || null : null;
  const ask = deps.ask ?? null;
  if (ask === null) return stopped(typed);
  await ask.sweep();
  if (req.method === 'POST') {
    if (req.body && ask.submit(req.deviceId, req.body)) return { kind: 'redirect', to: ASK_LOCATION };
    const { body } = ask.render(req.deviceId, req.csrf, NOT_TAKEN, typed ?? '');
    return { kind: 'page', status: 409, title: TITLE, body: framed(body) };
  }
  const expect = req.url.searchParams.get('expect');
  const note = expect === null ? null : await ask.expected(req.deviceId, expect) ?? NO_CHECK;
  const { body, busy } = ask.render(req.deviceId, req.csrf, note);
  return { kind: 'page', title: TITLE, body: framed(body), refreshSec: busy ? 3 : null };
};

export const CSS = ASK_CSS;
export const JS = ASK_JS;
