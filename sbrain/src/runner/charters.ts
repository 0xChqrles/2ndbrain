// Agent charters as system prompts: the body of system/agents/<id>.md, without the YAML frontmatter and HTML
// comments. The charter text is part of the cassette key, so editing a charter means re-recording its cassettes.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

/** The repo's system/ directory (src/runner and dist/runner sit at the same depth). */
export const DEFAULT_SYSTEM_DIR = fileURLToPath(new URL('../../../system/', import.meta.url));

export function charterText(markdown: string): string {
  const body = markdown.replace(/^---\n[\s\S]*?\n---\n/, '');
  return body.replace(/<!--[\s\S]*?-->/g, '').replace(/\n{3,}/g, '\n\n').trim();
}

export function loadCharter(agent: 'qreader' | 'cos' | 'writer' | 'recap', systemDir: string = DEFAULT_SYSTEM_DIR): string {
  const text = charterText(readFileSync(join(systemDir, 'agents', `${agent}.md`), 'utf8'));
  if (text.length === 0 || /^TODO\b/m.test(text)) throw new Error(`charter ${agent} has no text`);
  return text;
}
