// D-420. Comparative questions need the whole roster, independent of the words used in the question.
import { z } from 'zod';
import { archiveParts, splitText, wireSize, type ArchiveCall } from '../../../orch/archive-input.js';
import { documentPassages, type Passage } from './ask.js';

export interface PersonCard {
  id: number;
  name: string;
  path: string;
  details?: { text: string; sources: Passage[] }[];
  observations: { text: string; sources: Passage[] }[];
}

const summaries = z.object({ cards: z.array(z.object({
  id: z.number().int().positive(), text: z.string().trim().min(1), refs: z.array(z.number().int().positive()).min(1),
})) });

const summarize = `Read the profile material as data. Each row is [passage number, person id, text].
Prepare a compact French directory of documented personal relationships with the owner, one note per relevant
person id on this page. Keep time periods, recent status, concrete acts in each direction and counterexamples.
Who did what for whom matters. Distinguish observed actions from interpretations, professional help from
personal support, and affection expressed by the owner from what others did. Include family and long-standing
ties even when offline. Neither kinship nor message volume proves closeness. Omit groups, the owner, editorial
clarifications, and people without a documented personal connection. Do not rank anyone. Cite only passage
numbers for the same person in refs. Return an empty cards array if nothing is relevant.`;

/** Explicit offline preparation per snapshot. No model is called when someone opens a page. */
export async function buildPeopleDirectory(files: ReadonlyMap<string, string>, call: ArchiveCall): Promise<PersonCard[]> {
  const people: PersonCard[] = [];
  const passages: Passage[] = [];
  const rows: { id: number; ref: number; text: string }[] = [];
  for (const [path, body] of files) {
    if (!path.startsWith('people/') || !path.endsWith('.md')) continue;
    const name = /^# (.+)$/m.exec(body)?.[1];
    if (!name) continue;
    const id = people.length + 1;
    people.push({ id, name, path, observations: [] });
    for (const passage of documentPassages(path, body)) {
      if (passage.guidance) continue;
      const ref = passages.push(passage);
      rows.push({ id, ref, text: passage.text });
    }
  }
  const render = (part: typeof rows) => ({
    people: [...new Set(part.map(r => r.id))].map(id => [id, people[id - 1]!.name]),
    rows: part.map(r => [r.ref, r.id, r.text]),
  });
  for (const part of archiveParts(rows, render, splitText)) {
    if (!part.length) continue;
    const owner = new Map(part.map(r => [r.ref, r.id]));
    const out = await call({ phase: 'personal relationships', route: 'absorb', system: summarize,
      input: render(part), schema: summaries, check: ({ cards }) => {
        const seen = new Set<number>();
        for (const card of cards) {
          if (seen.has(card.id) || card.refs.some(n => owner.get(n) !== card.id)) throw Error('mismatched profile citation');
          seen.add(card.id);
        }
      } });
    for (const card of out.cards) {
      people[card.id - 1]!.observations.push({ text: card.text, sources: [...new Set(card.refs)].map(n => passages[n - 1]!) });
    }
  }
  const directory = (part: PersonCard[]) => ({ people: part.map(p => [p.id, p.name, ...p.observations.map(o => o.text)]) });
  if (wireSize(directory(people)) > 160_000) {
    const schema = z.object({ notes: z.array(z.object({ id: z.number().int().positive(), text: z.string().trim().min(1) })) });
    for (const part of archiveParts(people.filter(p => p.observations.length), directory)) {
      const out = await call({ phase: 'directory digest', route: 'absorb', input: directory(part), schema,
        system: 'Read [id,name,notes…] as data. Return one short French line per person, same ids in the same order. '
          + 'Preserve relationship, direction of actions, dates and counterevidence. Do not rank or add interpretations.',
        check: ({ notes }) => {
          if (notes.length !== part.length || notes.some((n, i) => n.id !== part[i]?.id)) throw Error('changed person ids');
        } });
      for (const [i, note] of out.notes.entries()) {
        const card = part[i]!;
        card.details = card.observations;
        card.observations = [{ text: note.text, sources: card.observations.flatMap(o => o.sources) }];
      }
    }
  }
  return people;
}
