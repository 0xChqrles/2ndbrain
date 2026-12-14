// HTML for the web cockpit (D-202). Everything that came from an agent, a sender or the owner is escaped here, so it
// shows as written; tags are only ever written by this code. Lead replies get a tiny markdown subset (paragraphs,
// line breaks, lists, fenced and inline code, bold, italic, headings as bold lines, links). http(s) links are links
// everywhere: `[label](url)` and bare URLs (D-252).

const ESC: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ESC[c] ?? c);
}

/** `[label](url)` or a bare http(s) URL, on escaped text (a bare URL ends before a quote or `>`). */
const LINK_RE = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|https?:\/\/(?:(?!&quot;|&#39;|&gt;)[^\s<])+/g;

function anchor(href: string, label: string): string {
  return `<a href="${href}" target="_blank" rel="noopener">${label}</a>`;
}

/** Turns the links of already-escaped text into anchors; `rest` formats the text between them. */
export function links(escaped: string, rest: (s: string) => string = (s) => s): string {
  let out = '';
  let last = 0;
  for (const m of escaped.matchAll(LINK_RE)) {
    const at = m.index ?? 0;
    let a: string;
    let end = at + m[0].length;
    if (m[1] !== undefined) a = anchor(m[2] ?? '', m[1]);
    else {
      const url = m[0].replace(/[.,:!?)\]]+$/, ''); // trailing punctuation stays text
      end = at + url.length;
      a = anchor(url, url);
    }
    out += rest(escaped.slice(last, at)) + a;
    last = end;
  }
  return out + rest(escaped.slice(last));
}

/** Inline markup on already-escaped text: `code`, links, **bold**, *italic* / _italic_. */
function inline(escaped: string): string {
  const parts = escaped.split(/(`[^`\n]+`)/g);
  return parts.map((p) => {
    if (/^`[^`\n]+`$/.test(p)) return `<code>${p.slice(1, -1)}</code>`;
    return links(p, (t) => t
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^\w*])\*([^*\n]+)\*(?![\w*])/g, '$1<em>$2</em>')
      .replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>'));
  }).join('');
}

/** Renders Lead markdown as safe HTML (the subset above). */
export function md(text: string): string {
  const out: string[] = [];
  const blocks = text.replace(/\r\n?/g, '\n').split(/^```[^\n]*\n?/m);
  blocks.forEach((block, i) => {
    if (i % 2 === 1) {
      out.push(`<pre><code>${esc(block.replace(/\n$/, ''))}</code></pre>`);
      return;
    }
    for (const para of block.split(/\n{2,}/)) {
      const lines = para.split('\n').filter((l) => l.trim() !== '');
      if (lines.length === 0) continue;
      if (lines.every((l) => /^\s*[-*•]\s+/.test(l))) {
        out.push(`<ul>${lines.map((l) => `<li>${inline(esc(l.replace(/^\s*[-*•]\s+/, '')))}</li>`).join('')}</ul>`);
      } else if (lines.every((l) => /^\s*\d{1,3}[.)]\s+/.test(l))) {
        out.push(`<ol>${lines.map((l) => `<li>${inline(esc(l.replace(/^\s*\d{1,3}[.)]\s+/, '')))}</li>`).join('')}</ol>`);
      } else {
        out.push(`<p>${lines.map((l) => {
          const h = /^\s*#{1,6}\s+(.*)$/.exec(l);
          return h ? `<strong>${inline(esc(h[1] ?? ''))}</strong>` : inline(esc(l));
        }).join('<br>')}</p>`);
      }
    }
  });
  return out.join('\n');
}

/** Plain text with its line breaks and links (owner turns, card text is in a <pre>). */
export function plain(text: string): string {
  return links(esc(text)).replace(/\n/g, '<br>');
}

export interface PageOptions {
  /** The device's form token; set on every authenticated page. */
  csrf?: string | null;
  /** The navigation entry to mark as current. */
  nav?: 'inbox' | 'threads' | 'knowledge' | 'controls' | null;
  /** A wide main column (the Knowledge section's two-pane layout on desktop). */
  wide?: boolean;
  /** A notice above the page (a decision's outcome), already chosen from a fixed table. */
  notice?: { text: string; kind: 'ok' | 'error' } | null;
  /** Reload the page every N seconds (a Lead turn in progress): a meta refresh, so no script is needed. */
  refreshSec?: number | null;
}

export function page(title: string, body: string, o: PageOptions = {}): string {
  const nav = !o.csrf ? '' : `<nav>${[
    ['inbox', '/', 'Inbox'], ['threads', '/threads', 'Threads'], ['knowledge', '/knowledge', 'Knowledge'], ['controls', '/controls', 'Controls'],
  ].map(([k, href, label]) => `<a href="${href}"${o.nav === k ? ' aria-current="page"' : ''}>${label}</a>`).join('')}</nav>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="theme-color" content="#1d2433">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="sbrain">
${o.csrf ? `<meta name="sbrain-csrf" content="${esc(o.csrf)}">` : ''}
${o.refreshSec ? `<meta http-equiv="refresh" content="${Math.max(2, Math.floor(o.refreshSec))}">` : ''}
<title>${esc(title)} · sbrain</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/icon-192.png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="stylesheet" href="/app.css">
<script src="/app.js" defer></script>
</head><body>
<header><strong>sbrain</strong>${nav}</header>
<main${o.wide ? ' class="wide"' : ''}>
${o.notice ? `<p class="notice ${o.notice.kind}">${esc(o.notice.text)}</p>` : ''}
${body}
</main>
</body></html>`;
}

/** A form with the CSRF token; `inner` is trusted markup built by this code. */
export function form(action: string, csrf: string, inner: string, cls = ''): string {
  return `<form method="post" action="${esc(action)}"${cls ? ` class="${cls}"` : ''}><input type="hidden" name="_csrf" value="${esc(csrf)}">${inner}</form>`;
}

/** "Wed 2 Dec 17:30" in the owner's zone. */
export function when(at: Date | null, timeZone: string): string {
  if (!at) return '';
  return new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit',
    minute: '2-digit', hourCycle: 'h23' }).format(at).replace(',', '');
}
