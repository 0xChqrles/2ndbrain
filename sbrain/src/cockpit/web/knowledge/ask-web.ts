// D-418. A preview owns one of these per snapshot. No question is sent by a GET.
// D-424. An answer says how it is known, and its reading can be opened: sources, state, calls, and one expected record.
import { randomUUID } from 'node:crypto';
import type { Db } from '../../../core/db.js';
import type { ArchiveCall } from '../../../orch/archive-input.js';
import { localDate } from '../../../orch/day.js';
import { esc } from '../html.js';
import type { Answer, Basis, Exchange, Passage } from './ask.js';
import { snapshotEvidence, type EvidenceOptions } from './evidence.js';
import { memoryReader } from './memory-reader.js';
import type { PersonCard } from './people-directory.js';
import { explainRecord, readerTrace, type ReaderTrace } from './trace.js';

// A redirect to a fragment can turn Chromium's pending refresh into same-document navigation.
export const ASK_LOCATION = '/knowledge/ask';
export const ASK_JS = `
;(() => {
  const turn = document.querySelector('.ask #latest');
  if (!turn) return;
  if (location.hash === '#latest') history.replaceState(null, '', location.pathname + location.search);
  turn.scrollIntoView({block:'start'});
})();
`;

export interface Question { question: string; keywords: string; claudeOnly: boolean; knowledgeOnly: boolean }
export interface Progress { turn: number; documents: number; excerpts: number; lookups: number; trace?: ReaderTrace }
interface Turn extends Question { started: number; progress?: Progress; answer?: Answer[]; failed?: boolean; refused?: string }
interface Chat { nonce: string; turns: Turn[] }
type Respond = (q: Question, history: Exchange[], update: (progress: Progress) => void) => Promise<Answer[]>;

/** A reading that was not done, and why, in words chosen by code (the cockpit's live conversation: halted, no lane). */
export class AskRefused extends Error {}

// In English, as the rest of the Knowledge section (the answers themselves are in the question's language).
const BASIS: Readonly<Record<Basis, string>> = { fact: '', inference: 'Inference', assumption: 'Assumption', projection: 'Scenario', unknown: 'Not established' };
const STATUS = { open: 'open', closed: 'closed', recorded: 'recorded' } as const;
const WITHHELD = { 'after the date or snapshot': 'after the date or the snapshot', 'outside the sources': 'outside the chosen sources', erased: 'erased' } as const;

/** What one reading could see, call by call. Everything here was recorded while it ran. */
export function traceView(trace: ReaderTrace): string {
  const link = (p: Passage) => `<a href="${esc(p.href)}">${esc(p.label)}</a>`;
  const when = (d: Date | null) => d ? d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'never';
  const views = trace.views.map(({ about, at, situation: v }) => `<h4>${esc(about)} · ${esc(at ?? when(v.at))}</h4>
    <ul>${v.coverage.map(c => `<li>${esc(c.source)}: last message ${esc(when(c.last))}${c.gap ? ' · <strong>stops before the date asked about</strong>' : ''}</li>`).join('')}
    ${v.entries.map(e => `<li>${STATUS[e.status]}${e.closedBy ? ` on ${esc(e.closedBy.day)}` : ''} · ${esc(e.text)}${e.mark?.waits ? ` · waits for: ${esc(e.mark.waits)}` : ''}</li>`).join('')}
    ${v.withheld.map(w => `<li>left out (${WITHHELD[w.reason]}) · ${esc(w.id)}</li>`).join('')}</ul>`).join('');
  const calls = trace.calls.map((c, i) => {
    const cited = new Set(c.answer?.flatMap(x => x.sources.map(p => p.href)));
    return `<details><summary>Call ${i + 1}${c.answer ? ' (the answer)' : ''} · ${c.sent.length} excerpts, ${c.held} of them kept · ${c.left.length} with no room</summary>
      ${c.lookups.length ? `<p>Lookups asked for: ${c.lookups.map(esc).join('; ')}</p>` : ''}
      <ol>${c.sent.map((p, n) => `<li>${link(p)}${n < c.held ? ' · kept' : ''}${cited.has(p.href) ? ' · <strong>cited</strong>' : ''}</li>`).join('')}</ol>
      ${c.left.length ? `<p>Found, with no room in this call:</p><ul>${c.left.map(p => `<li>${link(p)}</li>`).join('')}</ul>` : ''}</details>`;
  }).join('');
  return `<details class="reading"><summary>What this reading could see</summary>${views}${calls}</details>`;
}

function showTurn(turn: Turn, last: boolean) {
  const elapsed = Math.floor((Date.now() - turn.started) / 1000);
  const status = turn.progress;
  const trace = status ? `<small class="meta">A directory of ${status.documents} documents · ${status.excerpts} excerpts in context · ${status.lookups} more lookups</small>` : '';
  const waiting = `<p role="status">Neon is reading your sources… ${elapsed} s</p>
    <p>The answer shows here by itself. <a href="${ASK_LOCATION}">Check now</a></p>`;
  const evidence = (sources: Passage[]) => sources.map(s =>
    `<p><a href="${esc(s.href)}">${esc(s.label)}</a></p><blockquote>${esc(s.text)}</blockquote>`).join('');
  const sources = turn.answer?.map(({ text, detail, sources, list, basis, asOf }) => {
    const known = [basis ? BASIS[basis] : '', asOf ? `as of ${asOf}` : ''].filter(Boolean).join(' ');
    const title = (known ? `<small class="basis">${esc(known)}</small> ` : '') + esc(text);
    if (!detail && !sources.length) return `<p>${title}</p>`;
    const body = (detail ? `<p>${esc(detail)}</p>` : '') + evidence(sources);
    if (list) return `<details class="result-line"><summary>${title}</summary>${body}</details>`;
    const label = [detail ? 'Details' : '', sources.length ? sources.length + (sources.length === 1 ? ' source' : ' sources') : '']
      .filter(Boolean).join(' · ');
    return `<p>${title}</p><details><summary>${label}</summary>${body}</details>`;
  }).join('');
  return `<section${last ? ' id="latest"' : ''}><h2>${esc(turn.question)}</h2>
    ${turn.keywords ? `<small>${turn.claudeOnly ? 'Your messages to Claude' : 'Original messages'} · ${esc(turn.keywords)}</small>` : ''}
    ${turn.failed ? `<p role="alert">${turn.refused ? esc(turn.refused) : 'The answer failed. Rephrase it or ask again.'}</p>` : sources ?? waiting}${trace}${
    status?.trace && (turn.answer || turn.failed) ? traceView(status.trace) : ''}</section>`;
}

/** The latest question when its reading failed: back in the field, so asking it again needs no retyping (D-444). */
function retry(chat: Chat): string | null {
  const turn = chat.turns.at(-1);
  return turn?.failed ? turn.question : null;
}

/** Whether the latest reading can be checked against one expected record (its trace is there). */
function checkable(turn: Turn | undefined): boolean {
  return !!turn?.progress?.trace && !!(turn.answer || turn.failed);
}

/** `explain`: says how far a record got in a reading (trace.ts). Without it the form to ask is not shown. */
export function previewChat(respond: Respond, explain?: (trace: ReaderTrace, id: string) => Promise<string>) {
  const chats = new Map<string, Chat>();
  function current(device: string) {
    let chat = chats.get(device);
    if (!chat) {
      chat = { nonce: randomUUID(), turns: [] };
      chats.set(device, chat);
    }
    return chat;
  }
  function pending(chat: Chat) {
    const turn = chat.turns.at(-1);
    return !!turn && !turn.failed && !turn.answer;
  }
  return {
    submit(device: string, form: URLSearchParams) {
      const chat = current(device);
      if (form.get('nonce') !== chat.nonce || pending(chat)) return false;
      if (form.get('reset')) return chats.delete(device);
      const question = form.get('question')?.trim();
      if (!question) return false;
      chat.nonce = randomUUID();
      const history = chat.turns.flatMap(t => t.answer ?
        [{ question: t.question, answer: t.answer.map(a => [a.text, a.detail].filter(Boolean).join(' ')).join('\n') }] : []);
      const turn: Turn = { started: Date.now(), question, keywords: form.has('knowledgeOnly') ? '' : form.get('keywords')?.trim() ?? '', claudeOnly: form.has('claude'), knowledgeOnly: form.has('knowledgeOnly') };
      chat.turns.push(turn);
      void respond(turn, history, progress => { turn.progress = progress; }).then(answer => { turn.answer = answer; }, (e: unknown) => {
        turn.failed = true;
        if (e instanceof AskRefused) turn.refused = e.message;
      });
      return true;
    },
    /** One expected record against the latest reading: null when there is none to check. It reads, it asks no model. */
    async expected(device: string, id: string): Promise<string | null> {
      const trace = current(device).turns.at(-1)?.progress?.trace;
      return trace && explain && UUID.test(id.trim()) ? explain(trace, id.trim().toLowerCase()) : null;
    },
    /** Drops every device's conversation (a forget: an answer may quote what was forgotten). */
    clear() { chats.clear(); },
    /** `draft`: a question that was not taken, shown back in the field so nothing typed is lost, even while busy. */
    render(device: string, csrf: string, note: string | null = null, draft: string | null = null) {
      const chat = current(device);
      const busy = pending(chat);
      const start = `<form method="post" action="${ASK_LOCATION}"><input type="hidden" name="_csrf" value="${esc(csrf)}"><input type="hidden" name="nonce" value="${chat.nonce}">`;
      // The next question straight under the latest answer; the check of a missing message after it, said in words.
      const check = explain && checkable(chat.turns.at(-1)) ? `<form method="get" action="${ASK_LOCATION}" class="ask-check">
      <label for="expect">A message you expected in this answer? Paste its id to see where this reading lost it.</label>
      <input type="search" id="expect" name="expect" placeholder="Message id"><button type="submit">Where was it lost?</button></form>` : '';
      const body = `<div class="ask"><h1>Ask my memory</h1>
        <p class="meta">Gemini 4 Neon · Read only · A temporary conversation on this device</p>
        ${chat.turns.map((t, i) => showTurn(t, i === chat.turns.length - 1)).join('')}
        ${note ? `<p role="status">${esc(note)}</p>` : ''}
        ${busy && draft === null ? '' : start + `<label for="question">Your question</label>
        <textarea required id="question" name="question" rows="3" placeholder="What changed since last year?">${esc(draft ?? retry(chat) ?? '')}</textarea>
        <details><summary>Search options</summary>
          <label for="keywords">Words to look for in the messages (optional)</label>
          <input type="search" name="keywords" id="keywords" placeholder="A first name, a place…">
          <label><input type="checkbox" name="claude" value="1"> Only my questions to Claude among the messages</label>
        <label><input type="checkbox" name="knowledgeOnly" value="1"> Only the files and the summaries</label>
        </details><p>Neon reads the directory and can look up original messages. Gemini gets the question, the conversation so far and the useful excerpts.</p>
        <button type="submit">Ask</button></form>`}
        ${busy ? '' : check}
        ${chat.turns.length && !busy ? start + '<button name="reset" value="1">New conversation</button></form>' : ''}
        </div>`;
      return { busy, body };
    },
  };
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * The conversation over one snapshot, with its evidence and its trace: what a preview mounts. `files` are pinned and
 * the database is only read, so a question or a scenario leaves nothing behind in memory. `at` may be a clock: a preview
 * stays up for days, and each question is asked on its own day.
 */
export function snapshotChat(sql: Db, call: ArchiveCall, given: Omit<EvidenceOptions, 'at'> & { at: Date | (() => Date); profiles?: PersonCard[] }) {
  const read = memoryReader(given.files, given.profiles ?? []);
  const now = (): EvidenceOptions => ({ ...given, at: typeof given.at === 'function' ? given.at() : given.at });
  return previewChat((q, history, update) => readWith(sql, call, read, now(), q, history, update),
    async (trace, id) => (await explainRecord(sql, trace, id, { known: given.known ?? null, sources: given.sources ?? null, scope: given.scope ?? null, at: now().at })).text);
}

/** One reading of `q` by `read` (memoryReader over `o.files`), with the evidence of `o` unless only the files are asked. */
export async function readWith(sql: Db, call: ArchiveCall, read: ReturnType<typeof memoryReader>, o: EvidenceOptions, q: Question,
  history: Exchange[], update: (progress: Progress) => void): Promise<Answer[]> {
  // "My questions to Claude": the owner's own messages in the Claude exports.
  const evidence = async (claudeOnly: boolean) => !claudeOnly ? snapshotEvidence(sql, o) : snapshotEvidence(sql, { ...o, ownerOnly: true,
    sources: (await sql<{ id: string }[]>`SELECT id FROM sources WHERE connector = 'claude_export'`).map((x) => x.id).filter((id) => !o.sources || o.sources.includes(id)) });
  const trace = readerTrace(q.question);
  return read(call, { question: q.question, keywords: q.keywords, history, date: localDate(o.at, o.zone), trace,
    onRead: (stats) => update({ ...stats, trace }), ...(q.knowledgeOnly ? {} : { evidence: await evidence(q.claudeOnly) }) });
}

export const ASK_CSS = `
.ask{max-width:45rem;margin:auto;overflow-wrap:anywhere}
.ask section,.ask form{margin:1.4rem 0;padding-top:1rem;border-top:1px solid var(--line)}
.ask section p,.ask blockquote{white-space:pre-wrap;line-height:1.65}
.ask blockquote{font-family:var(--serif);border-left:2px solid var(--accent);padding-left:1rem;margin:1rem 0}
.ask summary{cursor:pointer;color:var(--accent)}
.ask label,.ask details{display:block;margin:.75rem 0}
.ask textarea,.ask input[type=search]{box-sizing:border-box;width:100%;font:inherit;padding:.75rem}
.ask details.result-line{margin:0;padding:.6rem 0;border-bottom:1px solid var(--line)}
.ask .result-line summary{line-height:1.45;color:inherit}
.ask .result-line summary::marker{color:var(--accent)}
.ask form p,.ask small{font-size:.875rem}
.ask .basis{color:var(--accent);margin-right:.35rem}
.ask .reading{font-size:.875rem}
.ask .reading li{margin:.3rem 0}
.ask #latest{scroll-margin-top:5rem}
`;
