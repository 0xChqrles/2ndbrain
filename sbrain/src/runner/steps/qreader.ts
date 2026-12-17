// Step `qreader` (ROADMAP.md §15.1 step 3; ARCHITECTURE.md §7.6): classify one inbound item and extract asks and
// commitments with verbatim quotes and deadline text. Tool-less; the model is route `qreader` of system/models.yaml. Input and output are orch's
// (src/orch/ports.ts `QReader`, src/core/protocol.ts `QReadOutput`); orch's resolve step checks the quotes,
// the candidate ids and the deadlines (it keeps every item, quoted or not, D-320).

import { z } from 'zod';
import { QReadOutput } from '../../core/protocol.js';
import type { QReadCandidates, QReadEvent } from '../../orch/ports.js';
import type { StepSpec } from '../engine.js';
import { loadCharter } from '../charters.js';

/**
 * `QReadOutput` with `project` and `people` constrained to the candidate ids, like `qreadSchemaFor` in
 * core/protocol.ts, except that an empty candidate list becomes `null` / an empty array instead of `z.never()`,
 * which has no JSON Schema form a model can satisfy.
 */
export function qreadSchema(c: QReadCandidates): z.ZodType<QReadOutput> {
  const projects = c.projects.map((p) => p.id);
  const people = c.people.map((p) => p.id);
  return QReadOutput.extend({
    project: projects.length > 0 ? z.enum(projects as [string, ...string[]]).nullable() : z.null(),
    people: people.length > 0 ? z.array(z.enum(people as [string, ...string[]])) : z.array(z.string()).max(0),
  }) as unknown as z.ZodType<QReadOutput>;
}

export function qreaderStep(event: QReadEvent, candidates: QReadCandidates, system: string = loadCharter('qreader')): StepSpec<QReadOutput> {
  return { agent: 'qreader', route: 'qreader', system, input: { event, candidates }, output: qreadSchema(candidates) };
}

function withoutThread({ thread: _thread, ...event }: QReadEvent) {
  return event;
}

/** One copy of the preceding context, followed by the new items in conversation order. */
export function burstStep(events: readonly QReadEvent[], candidates: QReadCandidates, system: string) {
  const output = z.object({ readings: z.array(z.object({ eventId: z.string(), reading: qreadSchema(candidates) })) });
  return {
    agent: 'qreader', route: 'qreader',
    system: system + '\n\nFor a burst, apply the above rules to EACH item in events, in order. The shared thread is context only. '
      + 'Use earlier items to interpret later ones. Return one {eventId, reading} per input, copying each eventId exactly. '
      + 'Quote only from that item. Never attribute a later message to an earlier one.',
    input: { candidates, thread: events[0]?.thread ?? [], events: events.map(withoutThread) }, output,
  } as const;
}
