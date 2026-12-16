// D-418. A preview owns one of these per snapshot. No question is sent by a GET.
import { randomUUID } from 'node:crypto';
import { esc } from '../html.js';
import type { Answer, Exchange, Passage } from './ask.js';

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

interface Question { question: string; keywords: string; claudeOnly: boolean; knowledgeOnly: boolean }
interface Progress { turn: number; documents: number; excerpts: number; lookups: number }
interface Turn extends Question { started: number; progress?: Progress; answer?: Answer[]; failed?: boolean }
interface Chat { nonce: string; turns: Turn[] }
type Respond = (q: Question, history: Exchange[], update: (progress: Progress) => void) => Promise<Answer[]>;

function showTurn(turn: Turn, last: boolean) {
  const elapsed = Math.floor((Date.now() - turn.started) / 1000);
  const status = turn.progress;
  const trace = status ? `<small class="meta">Répertoire de ${status.documents} documents · ${status.excerpts} extraits en contexte · ${status.lookups} recherches complémentaires</small>` : '';
  const waiting = `<p role="status">Neon consulte tes sources… ${elapsed} s</p>
    <p>La réponse s’affichera ici automatiquement. <a href="${ASK_LOCATION}">Vérifier maintenant</a></p>`;
  const evidence = (sources: Passage[]) => sources.map(s =>
    `<p><a href="${esc(s.href)}">${esc(s.label)}</a></p><blockquote>${esc(s.text)}</blockquote>`).join('');
  const sources = turn.answer?.map(({ text, detail, sources, list }) => {
    const title = esc(text);
    if (!detail && !sources.length) return `<p>${title}</p>`;
    const body = (detail ? `<p>${esc(detail)}</p>` : '') + evidence(sources);
    if (list) return `<details class="result-line"><summary>${title}</summary>${body}</details>`;
    const label = [detail ? 'Détails' : '', sources.length ? sources.length + (sources.length === 1 ? ' source' : ' sources') : '']
      .filter(Boolean).join(' · ');
    return `<p>${title}</p><details><summary>${label}</summary>${body}</details>`;
  }).join('');
  return `<section${last ? ' id="latest"' : ''}><h2>${esc(turn.question)}</h2>
    ${turn.keywords ? `<small>${turn.claudeOnly ? 'Tes messages à Claude' : 'Messages d’origine'} · ${esc(turn.keywords)}</small>` : ''}
    ${turn.failed ? '<p role="alert">La réponse a échoué. Tu peux reformuler ou réessayer.</p>' : sources ?? waiting}${trace}</section>`;
}

export function previewChat(respond: Respond) {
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
      void respond(turn, history, progress => { turn.progress = progress; }).then(answer => { turn.answer = answer; }, () => { turn.failed = true; });
      return true;
    },
    render(device: string, csrf: string) {
      const chat = current(device);
      const busy = pending(chat);
      const start = `<form method="post" action="${ASK_LOCATION}"><input type="hidden" name="_csrf" value="${esc(csrf)}"><input type="hidden" name="nonce" value="${chat.nonce}">`;
      const body = `<div class="ask"><h1>Interroger ma mémoire</h1>
        <p class="meta">Gemini 4 Neon · Lecture seule · Discussion temporaire sur cet appareil</p>
        ${chat.turns.map((t, i) => showTurn(t, i === chat.turns.length - 1)).join('')}
        ${busy ? '' : start + `<label for="question">Ta question</label>
        <textarea required id="question" name="question" rows="3" placeholder="Qu’est-ce qui a changé depuis l’année dernière ?"></textarea>
        <details><summary>Options de recherche</summary>
          <label for="keywords">Mots à rechercher dans les messages (facultatif)</label>
          <input type="search" name="keywords" id="keywords" placeholder="Un prénom, un lieu…">
          <label><input type="checkbox" name="claude" value="1"> Limiter les messages à mes questions à Claude</label>
        <label><input type="checkbox" name="knowledgeOnly" value="1"> Utiliser seulement les fiches et les synthèses</label>
        </details><p>Neon consulte le répertoire et peut rechercher des messages d’origine. Gemini reçoit la question, le contexte de la discussion et les extraits utiles.</p>
        <button type="submit">Poser ma question</button></form>` +
        (chat.turns.length ? start + '<button name="reset" value="1">Nouvelle discussion</button></form>' : '')}
        </div>`;
      return { busy, body };
    },
  };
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
.ask #latest{scroll-margin-top:5rem}
`;
