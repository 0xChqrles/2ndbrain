// D-398. The CLI can return valid JSON after silently dropping the tail of a long
// input. Partition the wire representation, keep all parts and verify each ending.
import { randomBytes } from 'node:crypto';
import { renderPrompt } from '../runner/engine.js';

export const endInstruction = ' Copy the final input field endMarker exactly into the answer field endMarker. If absent, return MISSING.';
export function endMarker() { return randomBytes(6).toString('hex'); }

// A transport batch size, not a limit on the amount of history processed.
export function archiveParts<T>(rows: T[], render: (part: T[]) => unknown, split?: (row: T) => [T, T] | null): T[][] {
  const size = Buffer.byteLength(renderPrompt(render(rows), null));
  if (size <= 160_000 || !rows.length) return [rows];
  // If shared context alone is oversized, subdividing the history cannot fix it.
  // Never multiply calls in that case. The marker must still pass.
  if (Buffer.byteLength(renderPrompt(render([]), null)) >= 160_000) return [rows];
  const mid = Math.floor(rows.length / 2);
  if (!mid) {
    const halves = split?.(rows[0]!);
    if (!halves) return [rows]; // indivisible metadata still requires a verified ending
    if (halves.some((r) => Buffer.byteLength(renderPrompt(render([r]), null)) >= size)) return [rows];
    return halves.flatMap((r) => archiveParts([r], render, split));
  }
  return [...archiveParts(rows.slice(0, mid), render, split), ...archiveParts(rows.slice(mid), render, split)];
}

export function splitText<T extends { text: string }>(row: T): [T, T] | null {
  const chars = Array.from(row.text);
  if (chars.length < 2) return null;
  const mid = Math.floor(chars.length / 2);
  return [{ ...row, text: chars.slice(0, mid).join('') }, { ...row, text: chars.slice(mid).join('') }];
}
