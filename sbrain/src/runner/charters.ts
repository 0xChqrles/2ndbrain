// Step charters as system prompts: the body of system/agents/<id>.md, without the YAML frontmatter and HTML comments
// (charterText, core/agents.ts). The charter text is part of the cassette key, so editing a step's charter means
// re-recording its cassettes; its frontmatter and comments are not part of it. Agent sessions' charters: sessionCharter
// (core/agents.ts).

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { charterText } from '../core/agents.js';

/** The repo's system/ directory (src/runner and dist/runner sit at the same depth). */
export const DEFAULT_SYSTEM_DIR = fileURLToPath(new URL('../../../system/', import.meta.url));

export { charterText };

export function loadCharter(agent: 'qreader' | 'cos' | 'writer' | 'recap', systemDir: string = DEFAULT_SYSTEM_DIR): string {
  const text = charterText(readFileSync(join(systemDir, 'agents', `${agent}.md`), 'utf8'));
  if (text.length === 0 || /^TODO\b/m.test(text)) throw new Error(`charter ${agent} has no text`);
  return text;
}
