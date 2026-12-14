// D-398. The CLI can return valid JSON after silently dropping the tail of a long
// input. Partition the wire representation, keep all parts and verify each ending.
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { StepEngine } from '../runner/engine.js';
import type { StepAuth } from './ports.js';
import { renderPrompt } from '../runner/engine.js';

export const endInstruction = ' Copy the final input field endMarker exactly into the answer field endMarker. If absent, return MISSING.';
export function endMarker() { return randomBytes(6).toString('hex'); }

// A transport batch size, not a limit on the amount of history processed.
export function archiveParts<T>(rows: T[], render: (part: T[]) => unknown, split?: (row: T) => [T, T] | null): T[][] {
  const size = wireSize(render(rows));
  if (size <= 160_000) return [rows];
  // If shared context alone is oversized, subdividing the history cannot fix it.
  if (!rows.length || wireSize(render([])) >= 160_000) throw new Error('oversized shared archive context');
  const mid = Math.floor(rows.length / 2);
  if (!mid) {
    const halves = split?.(rows[0]!);
    if (!halves || halves.some((r) => wireSize(render([r])) >= size)) throw new Error('indivisible archive entry');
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

export function wireSize(input: unknown) {
  return Buffer.byteLength(renderPrompt({ ...(input as object), endMarker: '000000000000' }, null));
}

export interface ArchivePage<S extends z.ZodRawShape> {
  phase: string;
  route: 'absorb' | 'initial_review';
  system: string;
  /** D-404. Read-only compatibility with verified observations from before French synthesis. */
  legacyExtractionSystem?: string;
  input: object;
  schema: z.ZodObject<S>;
  check?: (result: z.infer<z.ZodObject<S>>) => void;
}

export type ArchiveCall = <S extends z.ZodRawShape>(page: ArchivePage<S>) => Promise<z.infer<z.ZodObject<S>>>;

export function verifiedCall(engine: StepEngine, auth: StepAuth): ArchiveCall {
  return async (page) => {
    if (auth.lane !== 'gemini-plan' || auth.target?.provider !== 'google') throw new Error('missing Google plan pick');
    if (wireSize(page.input) > 160_000) throw new Error('oversized archive input');
    const marker = endMarker();
    // Use the step engine's normal validation retry. Never include the expected
    // marker in the schema or the correction sent with that retry.
    const output = page.schema.extend({ endMarker: z.string() }).superRefine((value, ctx) => {
      if ((value as { endMarker: string }).endMarker !== marker) {
        ctx.addIssue({ code: 'custom', message: 'incomplete ' + page.phase + ' input' });
        return;
      }
      try {
        page.check?.(page.schema.parse(value));
      } catch (e) {
        ctx.addIssue({ code: 'custom', message: e instanceof Error ? e.message : 'invalid references' });
      }
    });
    const result = await engine.run({ agent: 'curator', route: page.route, system: page.system + endInstruction,
      input: { ...page.input, endMarker: marker }, output }, auth);
    if (result.usage) auth.onUsage?.(result.usage);
    return page.schema.parse(output.parse(result.output));
  };
}
