// Reading a large JSON array one element at a time (D-362): a ChatGPT or Claude `conversations.json` can be hundreds of
// megabytes, more than a JavaScript string holds. The top-level array is split on the byte stream (a UTF-8
// continuation byte is never one of `"`, `\`, `[`, `]`, `{`, `}`, `,`), and each element is parsed alone, so one
// malformed conversation is counted and skipped, never the whole file. A top-level object (a file that wraps the array)
// is read whole and its first array value is used.

import type { Readable } from 'node:stream';

export type JsonItem = { ok: true; value: unknown } | { ok: false; error: string };

const QUOTE = 0x22, BACKSLASH = 0x5c, LBRACKET = 0x5b, RBRACKET = 0x5d, LBRACE = 0x7b, RBRACE = 0x7d, COMMA = 0x2c;
const isSpace = (b: number): boolean => b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09;

function parseItem(parts: Buffer[]): JsonItem {
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(parts).toString('utf8')) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message.slice(0, 200) : 'unparsable' };
  }
}

/** The first array in a parsed top-level value: itself, or one of its properties (depth one). */
function arrayIn(v: unknown): unknown[] | null {
  if (Array.isArray(v)) return v;
  if (v !== null && typeof v === 'object') {
    for (const x of Object.values(v)) if (Array.isArray(x)) return x;
  }
  return null;
}

/**
 * Calls `onItem` for every element of the top-level JSON array the stream holds, in order (awaited, so the consumer
 * applies back-pressure). Returns whether the stream was a readable array at all (`not_array` otherwise: a top-level
 * scalar, an object without an array, or bytes that are not JSON).
 */
export async function forEachJsonItem(stream: Readable, onItem: (item: JsonItem) => Promise<void> | void)
  : Promise<'ok' | 'not_array' | 'truncated'> {
  let depth = 0; // 0: before the top-level '[', 1: inside it, more: inside an element
  let inString = false, escape = false, collecting = false, done = false, objectMode = false, started = false;
  let parts: Buffer[] = [];
  const whole: Buffer[] = [];
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    if (done) continue;
    if (objectMode) { whole.push(chunk); continue; }
    let start = collecting ? 0 : -1;
    const items: Buffer[][] = [];
    for (let i = 0; i < chunk.length; i++) {
      const b = chunk[i] as number;
      if (inString) {
        if (escape) escape = false;
        else if (b === BACKSLASH) escape = true;
        else if (b === QUOTE) inString = false;
        continue;
      }
      if (depth === 0) {
        if (!started) {
          if (isSpace(b) || b === 0xef || b === 0xbb || b === 0xbf) continue; // whitespace, a UTF-8 BOM
          started = true;
          if (b === LBRACKET) { depth = 1; continue; }
          if (b === LBRACE) { objectMode = true; whole.push(chunk.subarray(i)); break; }
          return 'not_array';
        }
        continue; // after the closing ']'
      }
      if (!collecting) {
        if (isSpace(b) || b === COMMA) continue;
        if (b === RBRACKET) { depth = 0; done = true; break; }
        collecting = true;
        start = i;
        if (b === LBRACE || b === LBRACKET) depth++;
        else if (b === QUOTE) inString = true;
        continue;
      }
      // Collecting an element.
      if (b === QUOTE) { inString = true; continue; }
      if (b === LBRACE || b === LBRACKET) { depth++; continue; }
      if ((b === RBRACE || b === RBRACKET) && depth > 1) {
        depth--;
        if (depth === 1) { // a container element closed
          parts.push(chunk.subarray(start, i + 1));
          items.push(parts);
          parts = [];
          collecting = false;
        }
        continue;
      }
      if (depth === 1 && (b === COMMA || b === RBRACKET)) { // a scalar element ends
        parts.push(chunk.subarray(start, i));
        items.push(parts);
        parts = [];
        collecting = false;
        if (b === RBRACKET) { depth = 0; done = true; break; }
      }
    }
    if (collecting && start >= 0) parts.push(chunk.subarray(start));
    for (const p of items) await onItem(parseItem(p));
  }
  if (objectMode) {
    const parsed = parseItem(whole);
    if (!parsed.ok) return 'not_array';
    const arr = arrayIn(parsed.value);
    if (arr === null) return 'not_array';
    for (const v of arr) await onItem({ ok: true, value: v });
    return 'ok';
  }
  if (!started) return 'not_array';
  if (!done) {
    if (collecting) await onItem({ ok: false, error: 'truncated' });
    return 'truncated';
  }
  return 'ok';
}

/** A whole (small) JSON file: parsed, or null when it is not JSON. */
export async function readJson(stream: Readable): Promise<unknown> {
  const parts: Buffer[] = [];
  for await (const chunk of stream as AsyncIterable<Buffer>) parts.push(chunk);
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8').replace(/^﻿/, ''));
  } catch {
    return null;
  }
}
