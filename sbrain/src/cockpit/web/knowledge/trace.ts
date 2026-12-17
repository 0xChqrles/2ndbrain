// D-424. Where an answer came from: what each source reached, what state was read, what every independent call could
// see and what was cited. Kept in process with the conversation, filled by memory-reader.ts and only ever read.
import { recordStates, type MemoryRecordState, type Situation, type StateQuery } from '../../../gate/state.js';
import type { Db } from '../../../core/db.js';
import type { Answer, Passage } from './ask.js';

export interface CallTrace {
  finalOnly: boolean;
  /** Evidence held from earlier calls or from the first view: the first `held` excerpts. */
  held: number;
  sent: ({ id: number } & Passage)[];
  /** Retrieved, but it did not fit this call. */
  left: Passage[];
  keep: number[];
  lookups: string[];
  answer: Answer[] | null;
}

export interface ReaderTrace {
  question: string;
  views: { about: string; at: string | null; situation: Situation }[];
  calls: CallTrace[];
}

export function readerTrace(question: string): ReaderTrace { return { question, views: [], calls: [] }; }

/** The furthest a record got, in the order of the path. Everything before `cited` is a place where it was lost. */
export type Reach = 'not stored' | 'erased' | 'later' | 'outside' | 'not retrieved' | 'left out' | 'dropped' | 'summary only'
  | 'partial' | 'not cited' | 'cited';

export const REACH_TEXT: Readonly<Record<Reach, string>> = {
  'not stored': 'no record with this id is stored in this instance: no source brought it in',
  erased: 'the record was erased',
  later: 'the record happened after the date asked about, or was received after the snapshot',
  outside: 'the record belongs to a source this reading was told to leave out',
  'not retrieved': 'the record was available, but no lookup of this reading returned it',
  'left out': 'a lookup returned the record, but it fitted in no call',
  dropped: 'an earlier call could see the record, the final one could not',
  'summary only': 'the final call saw a file that rests on the record, never its own words',
  partial: 'the final call saw a part of the record, not all of it',
  'not cited': 'the final call saw the whole record and the answer does not cite it',
  cited: 'the answer cites the record',
};

const rests = (p: Passage, id: string): boolean => p.records?.includes(id) === true || p.href.endsWith('/record?id=' + id);
const own = (p: Passage, id: string): boolean => p.href.endsWith('/record?id=' + id);
/** Distinct pieces of the record's own text among some passages. */
const pieces = (passages: readonly Passage[], id: string): Set<string> => new Set(passages.filter((p) => own(p, id)).map((p) => p.text));

/** What became of one record in a reading. `state`: its row (recordStates), absent when nothing is stored. */
export function reachOf(trace: ReaderTrace, id: string, state: MemoryRecordState | undefined): Reach {
  if (!state) return 'not stored';
  if (state.state === 'erased' || state.state === 'later' || state.state === 'outside') return state.state;
  const last = trace.calls.at(-1);
  const everSent = trace.calls.flatMap((c) => c.sent);
  const whole = pieces([...everSent, ...trace.calls.flatMap((c) => c.left)], id);
  if (!last) return 'not retrieved';
  if (last.answer?.some((a) => a.sources.some((p) => own(p, id)))) return 'cited';
  const seen = pieces(last.sent, id);
  if (seen.size) return seen.size < whole.size ? 'partial' : 'not cited';
  if (pieces(everSent, id).size) return 'dropped';
  if (last.sent.some((p) => rests(p, id))) return 'summary only';
  return whole.size || trace.calls.some((c) => c.left.some((p) => rests(p, id))) ? 'left out' : 'not retrieved';
}

export async function explainRecord(sql: Db, trace: ReaderTrace, id: string, q: Omit<StateQuery, 'about'>): Promise<{ reach: Reach; text: string }> {
  const reach = reachOf(trace, id, (await recordStates(sql, { ...q, about: '' }, [id])).get(id.toLowerCase()));
  return { reach, text: REACH_TEXT[reach] };
}
