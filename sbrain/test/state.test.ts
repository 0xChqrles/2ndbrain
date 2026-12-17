// Dated state, end to end (issue #105; D-422 to D-425), on the synthetic worlds the live comparison uses
// (evals/state.json): the same question before and after a short reply, with the reply missing, with an older message
// imported late, under another snapshot, after a refusal, with namesakes, aliases and volume; then the reading: what
// stays in front of the last call when documents are larger than one frame, which record every citation opens, what is
// refused, and where a record was lost. Scripted answers: no model. Runs only with SBRAIN_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadStateEval, readCase, runStateCase, scoreCase, seedStateCase, stateReport, type SeededCase, type StateCase } from '../src/cli/eval/state.js';
import { snapshotChat } from '../src/cockpit/web/knowledge/ask-web.js';
import { snapshotEvidence } from '../src/cockpit/web/knowledge/evidence.js';
import { reachOf } from '../src/cockpit/web/knowledge/trace.js';
import type { Sql } from '../src/core/db.js';
import { gateRegistry } from '../src/gate/actions.js';
import { forget } from '../src/gate/forget.js';
import { exportMemory, importMemory } from '../src/gate/portability.js';
import { coverage, cueTerms, journalEntries, moment, recordStates, situationAt, type Situation } from '../src/gate/state.js';
import { wireSize, type ArchiveCall } from '../src/orch/archive-input.js';
import { splitSections } from '../src/orch/knowledge.js';
import { situationBlock, turnRecall } from '../src/orch/recall.js';
import { freshDb, TEST_DB_URL } from './support/db.js';

const { worlds, cases } = loadStateEval();
const find = (id: string): StateCase => cases.find((c) => c.id === id)!;
type Seen = [number, string, string, number[]][];
const none = { read: [], messages: [], search: [], moments: [], keep: [], list: false, paragraphs: [] };
const script = (...steps: ((excerpts: Seen, input: Record<string, unknown>) => object)[]): ArchiveCall => {
  let n = 0;
  return async (page) => {
    expect(wireSize(page.input)).toBeLessThanOrEqual(160_000);
    const input = page.input as { excerpts: Seen } & Record<string, unknown>;
    const value = page.schema.parse({ ...none, ...steps[Math.min(n++, steps.length - 1)]!(input.excerpts, input) });
    page.check?.(value);
    return value;
  };
};
const at = (excerpts: Seen, text: string): number => {
  const row = excerpts.find((e) => e[2].includes(text));
  if (!row) throw new Error(`not in this call: ${text}`);
  return row[0];
};

async function withCase(id: string | StateCase, fn: (sql: Sql, s: SeededCase, c: StateCase) => Promise<void>): Promise<void> {
  const c = typeof id === 'string' ? find(id) : id;
  const db = await freshDb();
  try { await fn(db.sql, await seedStateCase(db.sql, worlds[c.world]!, c), c); } finally { await db.drop(); }
}
const sections = (s: SeededCase) => [...s.files].flatMap(([path, body]) => splitSections(body).map((x) => ({ path, ...x })));
const look = async (sql: Sql, s: SeededCase, about: string, when?: string): Promise<{ view: Situation; keys: string[] }> => {
  const moment_ = when ? await moment(sql, when, 'Europe/Paris') : s.at;
  const view = await situationAt(sql, { about, at: moment_!, known: s.known, scope: null, files: sections(s) });
  const name = new Map([...s.ids].map(([k, v]) => [v, k]));
  return { view, keys: view.exchanges.flatMap((x) => x.records.map((r) => name.get(r.id) ?? r.id)) };
};

it('reads search stems, typed journal lines, and refuses a nature it does not know', () => {
  expect(cueTerms('Est-ce que je vais aux visites de la salle ?')).toEqual(['vais', 'visit', 'sall']);
  const id = randomUUID();
  const page = (state: string) => splitSections(`# 2026-06-01\n## situation through open\n- On hold · evidence ${id} · state ${state}`)
    .map((x) => ({ path: 'journal/2026/2026-06-01.md', ...x }));
  expect(journalEntries(page('{"nature":"condition","waits":"approval"}'))[0]).toMatchObject({ day: '2026-06-01', through: 'open',
    mark: { nature: 'condition', waits: 'approval' }, evidence: [id] });
  for (const bad of ['{"nature":"rumour"}', '{broken']) expect(journalEntries(page(bad))[0]).toMatchObject({ text: 'On hold', mark: null });
});

// A fresh database per test: under a second alone, past the 5 s default under the full suite's load.
describe.skipIf(!TEST_DB_URL)('dated state', { timeout: 60_000 }, () => {
  it('reads the reply with its question, and the same subject earlier without either', async () => {
    await withCase('visit-after-reply', async (sql, s, c) => {
      const now = await look(sql, s, c.question);
      const talk = now.view.exchanges.find((x) => x.records.some((r) => r.id === s.ids.get('reply')))!;
      expect(talk.records.map((r) => [r.text, r.why])).toEqual([['Can you join the visit on Friday?', 'match'], ['Yes, I’ll be there.', 'around']]);
      expect(now.view.entries[0]).toMatchObject({ status: 'open', mark: { nature: 'preference' } });
      const monday = await look(sql, s, c.question, '2026-06-01');
      expect(monday.keys).toEqual(['kickoff', 'skip']);
      expect(await moment(sql, 'lundi', 'Europe/Paris')).toBeNull();
    });
  });

  it('says where a snapshot stops, and withholds the entries that rest on what came later', async () => {
    await withCase('visit-tuesday-snapshot', async (sql, s, c) => {
      s.files.set('journal/2026/2026-06-03.md', `# 2026-06-03\n## observation through open\n- Visite de la salle acceptée. · evidence ${s.ids.get('reply')} · closes ${s.ids.get('skip')}`);
      const { view, keys } = await look(sql, s, c.question);
      expect(keys).not.toContain('reply');
      expect(view.entries.find((e) => e.mark?.nature === 'preference')?.status).toBe('open');
      expect(view.withheld).toEqual([{ id: 'journal/2026/2026-06-03.md#1', day: '2026-06-03', reason: 'after the date or snapshot' }]);
      expect(view.coverage.map((x) => [x.source, x.gap])).toEqual([['chat', true], ['mail', true]]);
      expect((await coverage(sql, { at: s.at, known: null, sources: ['chat'], ownerOnly: false, scope: null })).map((x) => [x.source, x.gap])).toEqual([['chat', false]]);
    });
  });

  it('closes an entry only on a later entry that answers it, and keeps the earlier state for earlier dates', async () => {
    await withCase('visit-after-reply', async (sql, s, c) => {
      s.files.set('journal/2026/2026-06-03.md', `# 2026-06-03\n## observation through archive\n- Visite de la salle acceptée pour vendredi. · evidence ${s.ids.get('reply')} ${s.ids.get('invite')} · closes ${s.ids.get('skip')} · state {"nature":"decision"}`);
      const state = async (when?: string) => (await look(sql, s, c.question, when)).view.entries.map((e) => [e.mark?.nature, e.status]);
      expect(await state()).toEqual(expect.arrayContaining([['preference', 'closed'], ['decision', 'recorded'], [undefined, 'recorded']]));
      expect(await state('2026-06-02')).toEqual([['preference', 'open']]);
    });
  });

  it('takes in an older message received late, without rebuilding anything', async () => {
    await withCase('visit-late-import', async (sql, s, c) => {
      expect((await look(sql, s, c.question)).keys).toContain('moved');
      // As of Tuesday it had happened, but nothing held it yet.
      const id = s.ids.get('moved')!;
      const before = { about: '', at: s.at, known: new Date('2026-06-03T10:00:00Z'), scope: null };
      expect((await recordStates(sql, before, [id])).get(id)?.state).toBe('later');
      expect((await recordStates(sql, { ...before, known: null }, [id])).get(id)?.state).toBe('ok');
    });
  });

  it('follows the words of a condition to the answer it waited for', async () => {
    await withCase('print-declined', async (sql, s, c) => {
      const { view } = await look(sql, s, c.question);
      const found = view.exchanges.flatMap((x) => x.records).find((r) => r.id === s.ids.get('declined'));
      expect(found?.why).toBe('later');
      expect(view.entries.find((e) => e.mark?.waits)).toMatchObject({ status: 'open' });
      expect((await look(sql, s, c.question, '2026-06-03')).keys).not.toContain('declined');
    });
  });

  it('reaches a person by an alias through any volume, and keeps two people of one name apart', async () => {
    for (const about of ['Le groupe que dirige Kami, il chante en ce moment ?', 'カミーユ?']) {
      await withCase({ ...find('choir-repaired'), question: about }, async (sql, s, c) => {
        expect((await look(sql, s, c.question)).keys).toEqual(['pause', 'tenors', 'chauffage']);
      });
    }
    await withCase('namesakes', async (sql, s, c) => {
      const { view } = await look(sql, s, c.question);
      expect(view.subjects.map((x) => [x.path, x.ambiguous])).toEqual([['people/camille-roux.md', true], ['people/camille-roux-2.md', true]]);
      const who = new Map(view.exchanges.flatMap((x) => x.records.map((r) => [r.id, r.profile])));
      expect(who.get(s.ids.get('pause')!)).toBe('people/camille-roux.md');
      expect(who.get(s.ids.get('carte')!)).toBe('people/camille-roux-2.md');
    });
  });

  it('keeps the reply and its question to the last call behind documents larger than a frame, and cites the right records', async () => {
    await withCase('visit-after-reply-big', async (sql, s, c) => {
      const calls: number[] = [];
      const call = script(
        (_, input) => ({ read: [{ file: (input['directory'] as [number, string, string][]).find((d) => d[2].includes('dossier technique'))![0], terms: 'visite' }] }),
        (_, input) => ({ read: [{ file: (input['directory'] as [number, string, string][]).find((d) => d[2].includes('fournisseur'))![0], terms: 'commande' }] }),
        (x, input) => {
          calls.push(input['leftOut'] as number);
          return { paragraphs: [{ text: 'Oui, tu iras vendredi.', detail: '', basis: 'fact', asOf: '', sources: [at(x, 'Can you join'), at(x, 'Yes, I')] }] };
        });
      const r = await readCase(sql, 'candidate', worlds[c.world]!, c, s, call);
      expect(r.trace.calls).toHaveLength(3);
      expect(calls[0]).toBeGreaterThan(0);
      expect(r.answer[0]?.sources.map((p) => [p.href, p.text])).toEqual([['/knowledge/record?id=' + s.ids.get('invite'), 'Can you join the visit on Friday?'],
        ['/knowledge/record?id=' + s.ids.get('reply'), 'Yes, I’ll be there.']]);
      expect(await scoreCase(sql, c, s, r)).toEqual({ missed: [], conditions: [], unsupported: [], citations: [], branches: [] });
    });
  });

  it('refuses a fact without a source, a citation later than its date, and a number it never showed', async () => {
    await withCase('visit-after-reply', async (sql, s, c) => {
      const answer = (p: object) => readCase(sql, 'candidate', worlds[c.world]!, c, s, script((x) => ({ paragraphs: [{ text: 'Oui', detail: '', basis: 'fact', asOf: '',
        sources: [at(x, 'Yes, I')], ...p }] })));
      await expect(answer({ sources: [] })).rejects.toThrow('a fact needs its source');
      await expect(answer({ asOf: '2026-06-01' })).rejects.toThrow('later than its asOf');
      await expect(answer({ asOf: 'lundi' })).rejects.toThrow('YYYY-MM-DD');
      await expect(answer({ sources: [9999] })).rejects.toThrow('cite numbered evidence');
      expect((await answer({ basis: 'unknown', sources: [] })).answer[0]).toMatchObject({ basis: 'unknown', sources: [] });
    });
  });

  it('opens an earlier moment on request, and scores each kind of failure apart', async () => {
    await withCase('monday-plan', async (sql, s, c) => {
      const r = await readCase(sql, 'candidate', worlds[c.world]!, c, s, script(
        () => ({ moments: [{ about: 'visite de la salle', at: '2026-06-01' }] }),
        (x) => ({ paragraphs: [{ text: 'Tu préférais ne pas faire la visite.', detail: '', basis: 'fact', asOf: '2026-06-01', sources: [at(x, 'rather skip')] }] })));
      expect(r.trace.views.map((v) => v.at)).toEqual([null, '2026-06-01']);
      expect(r.trace.views[1]!.situation.exchanges.flatMap((x) => x.records.map((y) => y.id))).not.toContain(s.ids.get('reply'));
      expect(await scoreCase(sql, c, s, r)).toEqual({ missed: [], conditions: [], unsupported: [], citations: [], branches: [] });
    });
    await withCase('print-hold', async (sql, s, c) => {
      const wrong = await runStateCase(sql, 'candidate', worlds[c.world]!, c, s, script((x) => ({ paragraphs: [{ text: 'Oui, le sponsor a approuvé.', detail: '', basis: 'fact', asOf: '', sources: [at(x, 'Posters are ready')] }] })));
      expect(wrong.score).toMatchObject({ missed: [], conditions: ['l’appel à l’imprimeur ensuite'], citations: ['hold not cited'] });
      expect(wrong.score.unsupported).toEqual(['absent: la commande est bloquée', 'accord du sponsor inventé']);
      const down = await runStateCase(sql, 'current', worlds[c.world]!, c, s, async () => { throw new Error('engine down'); });
      expect(down.error).toBe('engine down');
      expect(stateReport([wrong, down], true).join('\n')).toContain('FAILED engine down');
    });
  });

  it('says where a record was lost, and shows the reading on the page', async () => {
    await withCase({ ...find('visit-after-reply-big'), with: ['declined'], now: '2026-06-04T12:00:00+02:00' }, async (sql, s, c) => {
      const call = script((x) => ({ paragraphs: [{ text: 'Oui', detail: '', basis: 'inference', asOf: '', sources: [at(x, 'Yes, I')] }] }));
      const r = await readCase(sql, 'candidate', worlds[c.world]!, c, s, call);
      const st = await recordStates(sql, { about: '', at: s.at, known: new Date('2026-06-03T22:00:00Z'), scope: null }, s.ids.values());
      const reach = (key: string) => reachOf(r.trace, s.ids.get(key)!, st.get(s.ids.get(key)!));
      expect([reach('reply'), reach('invite'), reach('declined'), reachOf(r.trace, randomUUID(), undefined)]).toEqual(['cited', 'not cited', 'later', 'not stored']);
      r.trace.calls.push({ ...r.trace.calls[0]!, sent: r.trace.calls[0]!.sent.filter((p) => !p.href.endsWith(s.ids.get('invite')!)), answer: null });
      expect(reach('invite')).not.toBe('not cited');

      const chat = snapshotChat(sql, call, { at: s.at, zone: 'Europe/Paris', files: s.files });
      const nonce = /name="nonce" value="([^"]+)"/.exec(chat.render('a', 'x').body)![1]!;
      expect(chat.submit('a', new URLSearchParams({ question: c.question, nonce }))).toBe(true);
      while (chat.render('a', 'x').busy) await new Promise((done) => setTimeout(done, 20));
      const { body } = chat.render('a', 'x', await chat.expected('a', s.ids.get('invite')!));
      for (const part of ['Déduction', 'Ce que cette lecture a pu voir', 'Yes, I’ll be there.', 'the final call saw the whole record']) expect(body).toContain(part);
      expect(await chat.expected('a', 'not an id')).toBeNull();
    });
  });

  it('gives the main agent the exchange once, with what is open', async () => {
    await withCase('print-hold', async (sql, s, c) => {
      const { view } = await look(sql, s, c.question);
      const first = situationBlock(view, 'Europe/Paris', new Set());
      expect(first.block).toContain('waits for: approbation du visuel par le sponsor');
      expect(first.block.indexOf('Shall I place the print order?')).toBeLessThan(first.block.indexOf('Hold the print order'));
      expect(situationBlock(view, 'Europe/Paris', new Set(first.ids))).toEqual({ block: '', ids: [] });
      const turn = await turnRecall(sql, { agentId: 'main', domain: 'personal', threadId: randomUUID(), messageId: randomUUID(), text: 'Can we send the print order?',
        pack: [], clock: { now: s.at, zone: 'Europe/Paris' } });
      expect(turn.block).toContain('Hold the print order until the sponsor approves the artwork.');
    });
  });

  it('follows a correction and an erasure, survives export and import, and leaves the store as it was', async () => {
    await withCase('visit-after-reply', async (sql, s, c) => {
      const rows = async () => JSON.stringify(await sql`SELECT table_name AS t,
        (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I', table_name), false, true, '')))[1]::text AS n
        FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`)
        + JSON.stringify(await sql`SELECT id, md5(e::text) AS h FROM events e ORDER BY id`);
      const before = await rows();
      const ask = script((x) => ({ paragraphs: [{ text: 'En supposant que oui, tu y serais.', detail: '', basis: 'projection', asOf: '', sources: [at(x, 'Yes, I')] }] }));
      await readCase(sql, 'candidate', worlds[c.world]!, { question: 'Et si le sponsor acceptait la visite ?' }, s, ask);
      await turnRecall(sql, { agentId: 'main', domain: 'personal', threadId: randomUUID(), messageId: randomUUID(), text: c.question, pack: [], clock: { now: s.at, zone: 'Europe/Paris' } });
      expect(await rows()).toBe(before);

      const copy = await freshDb();
      try {
        const cited = [...s.files.values()].flatMap((f) => f.match(/[0-9a-f]{8}-[0-9a-f-]{27}/g) ?? []);
        const file = await exportMemory(sql, { cited: [...cited, s.ids.get('invite')!, s.ids.get('reply')!] });
        await importMemory(copy.sql, file.lines.join('\n') + '\n');
        const moved = await look(copy.sql, s, c.question);
        expect(moved.keys).toEqual(['invite', 'reply', 'skip']);
        expect(moved.view.entries.map((e) => [e.status, e.missing])).toEqual(expect.arrayContaining([['open', []]]));
        expect((await look(copy.sql, s, c.question, '2026-06-01')).keys).toEqual(['skip']);
      } finally { await copy.drop(); }

      // The reply is edited: the same record, a new version.
      const reply = s.ids.get('reply')!;
      const [v2] = await sql<{ id: string }[]>`INSERT INTO events (id, source_id, domain, direction, object_key, object_version, occurred_at, thread_key, text, content_hash, origin)
        SELECT uuidv7('2026-06-03T09:00Z'::timestamptz - clock_timestamp()), source_id, domain, direction, object_key, 2, '2026-06-03T08:04Z', thread_key, 'Sorry, I can’t make it.', '\\x02', origin FROM events WHERE id = ${reply} RETURNING id::text`;
      const edited = (await look(sql, s, c.question)).view.exchanges.flatMap((x) => x.records.map((r) => r.text));
      expect(edited).toContain('Sorry, I can’t make it.');
      expect(edited).not.toContain('Yes, I’ll be there.');

      // Forgetting one version forgets the message.
      expect(await forget(sql, { registry: gateRegistry(), timeZone: 'Europe/Paris' }, { kind: 'event', target: reply, channel: 'cli' })).toMatchObject({ ok: true });
      const gone = await recordStates(sql, { about: '', at: s.at, scope: null }, [reply, v2!.id]);
      expect([...gone.values()].map((x) => x.state)).toEqual(['erased', 'erased']);
      const after = await look(sql, s, c.question);
      expect(after.keys).toContain('invite');
      expect(JSON.stringify(after.view)).not.toMatch(/I’ll be there|can’t make it/);
      const evidence = snapshotEvidence(sql, { at: s.at, zone: 'Europe/Paris', files: s.files });
      expect(await evidence.screen([{ label: 'x', href: 'x', text: 'x', records: [reply] }])).toEqual([]);
    });
  });
});
