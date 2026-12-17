// A synthetic knowledge/ repository of about 13k tokens for the quick-answer measurement (e2e review). Invented
// owner, company, people and projects; a few facts the questions need, the rest realistic filler of the same kind.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const comp = ['scheduler', 'billing', 'ingest', 'search', 'auth', 'exports', 'webhooks', 'dashboard', 'mobile app', 'audit log'];
const people = ['Alex Synthetic', 'Sam Example', 'Camille Exemple', 'Jordan Placeholder', 'Noor Fictive', 'Lea Demo', 'Tomas Sample'];
const months = ['October', 'November', 'December'];

export function writeSyntheticKnowledge(dir: string, ids: { alex: string; camille: string }): void {
  mkdirSync(join(dir, 'people'), { recursive: true });
  mkdirSync(join(dir, 'projects', 'lighthouse'), { recursive: true });
  mkdirSync(join(dir, 'projects', 'harbor'), { recursive: true });
  writeFileSync(join(dir, 'SOUL.md'), `# Soul

I am Robin's second brain. I keep what Robin knows, decided and promised, and I help Robin answer people the way Robin
would: directly, warmly, without overpromising. When I do not know, I say so and offer to check.
`);
  writeFileSync(join(dir, 'USER.md'), `# Robin Synthetic

## Essentials
- Robin Synthetic, co-founder and CTO of Kestrel Labs (a 14-person B2B software company), based in Lyon, France.
- Works in French with the team and French partners, in English with clients and investors.
- Time zone Europe/Paris. Deep work in the mornings; meetings after 14:00 when possible.
- Runs two projects: Lighthouse (the scheduling product, revenue) and Harbor (the internal data platform).
- Never commits to dates or prices in chat without checking; says "je regarde et je reviens vers toi" / "let me check and get back to you".

## History
${Array.from({ length: 30 }, (_, i) => `- ${months[i % 3]} ${(i % 27) + 1}: met ${people[i % people.length]} about the ${comp[i % comp.length]} (${['kickoff', 'review', 'retro', 'planning'][i % 4]}).`).join('\n')}
`);
  const styleEx = [
    ['Alex Synthetic', 'EN', 'yes, works for me 👍 see you then'],
    ['Alex Synthetic', 'EN', 'shipped this morning, notes coming later today'],
    ['Camille Exemple', 'FR', 'oui carrément, je te dis ça dans l\'aprem'],
    ['Camille Exemple', 'FR', 'pas encore, je regarde et je reviens vers toi'],
    ['Sam Example', 'EN', 'not yet — I\'ll check and get back to you today'],
    ['Jordan Placeholder', 'FR', 'top merci !'],
    ['Noor Fictive', 'EN', 'sounds good, let\'s do Thursday'],
  ];
  writeFileSync(join(dir, 'STYLE.md'), `# Style

## How Robin writes
- Slack and chat: short, one to two sentences, often starts lowercase, no greeting, no sign-off.
- French with the team (tutoiement), English with clients and partners. Matches the language of the message.
- Uses 👍 or 🙏 at most once, never other emoji. No exclamation marks except "top merci !".
- Never "Hi X," in Slack. Email: "Hi Alex," and "Robin" as sign-off.
- When unsure: holds ("let me check and get back to you", "je regarde et je reviens vers toi"), never guesses.

## Examples
${Array.from({ length: 60 }, (_, i) => { const e = styleEx[i % styleEx.length]!; return `- To ${e[0]} (${e[1]}, Slack, ${months[i % 3]} ${(i % 27) + 1}): "${e[2]}" · evidence 01a2${String(i).padStart(4, '0')}-0000-7000-8000-000000000001 01a2${String(i).padStart(4, '0')}-0000-7000-8000-000000000002`; }).join('\n')}
`);
  const filler = Array.from({ length: 110 }, (_, i) => `- ${months[i % 3]} ${(i % 27) + 1}: the ${comp[i % comp.length]} ${['backlog was triaged', 'on-call rotation changed', 'error budget was reviewed', 'vendor contract renewed', 'roadmap item was moved to Q1', 'load test passed at 3k rps'][i % 6]}; owner ${people[(i * 3) % people.length]}.`).join('\n');
  writeFileSync(join(dir, 'MEMORY.md'), `# Memory

## Now
- The Lighthouse demo for Northwind (Alex Synthetic) is on Friday 18 December 2026 at 10:00 Paris time, on video. Robin presents; Sam runs the demo account.
- Kestrel Labs closes for the holidays from 24 December to 2 January.
- The Q1 hiring plan: two backend engineers and one designer; budget approved on 9 December.
- The team offsite is in Annecy, 21 to 23 January 2027.

## Decisions
- Lighthouse pricing (decided 2 December 2026): Pro plan 49 € per seat per month, or 490 € per seat per year; Team plan 29 € per seat per month. No discounts above 20 % without Robin.
- Harbor stays internal in 2027; no external customers.
- Support hours are 9:00 to 18:00 Paris time on weekdays.

## Log
${filler}
`);
  writeFileSync(join(dir, 'projects', 'lighthouse', 'PROJECT.md'), `# Lighthouse

The scheduling product: shared calendars, resource booking and the scheduler engine.

## Now
- The scheduler fix (the retry storm that double-booked rooms) shipped on Tuesday 15 December 2026 in v2.4.1. Release notes are due Friday 18 December.
- The mobile app v1.3 is in review at the stores.
- Northwind (Alex Synthetic) is the biggest pilot: 120 seats, trial ends 31 December.

## Next
${Array.from({ length: 40 }, (_, i) => `- ${comp[i % comp.length]}: ${['add an index on bookings(start_at)', 'move the cron to the job queue', 'split the API gateway', 'write the runbook', 'rotate the webhook secrets', 'remove the v1 endpoints'][i % 6]} (${people[i % people.length]}, ${months[i % 3]}).`).join('\n')}

## Decisions
${Array.from({ length: 30 }, (_, i) => `- ${months[i % 3]} ${(i % 27) + 1}: ${['keep Postgres for the queue', 'no GraphQL', 'feature flags in the DB', 'one release per week', 'SLO 99.9 %', 'EU hosting only'][i % 6]} · evidence 01a3${String(i).padStart(4, '0')}-0000-7000-8000-000000000001`).join('\n')}
`);
  writeFileSync(join(dir, 'projects', 'harbor', 'PROJECT.md'), `# Harbor

The internal data platform: ingestion, the warehouse and the dashboards.

## Now
- The warehouse migration is 70 % done; the billing tables move next week.

## Log
${Array.from({ length: 45 }, (_, i) => `- ${months[i % 3]} ${(i % 27) + 1}: ${comp[i % comp.length]} pipeline ${['backfilled', 'monitored', 'refactored', 'documented', 'load-tested'][i % 5]} by ${people[(i * 5) % people.length]}.`).join('\n')}
`);
  writeFileSync(join(dir, 'people', 'alex-synthetic.md'), `sbrain-entity: ${ids.alex}

# Alex Synthetic

## Essentials
- Head of operations at Northwind, the biggest Lighthouse pilot. English only. Friendly, direct; Robin is informal with Alex on Slack.
- Cares about the scheduler reliability: the double-booking hit Northwind twice in November.

## History
${Array.from({ length: 15 }, (_, i) => `- ${months[i % 3]} ${(i % 27) + 1}: call with Robin about the ${comp[i % comp.length]}.`).join('\n')}
`);
  writeFileSync(join(dir, 'people', 'camille-exemple.md'), `sbrain-entity: ${ids.camille}

# Camille Exemple

## Essentials
- Backend engineer at Kestrel Labs, on Lighthouse. French. Robin says "tu".
`);
  const g = (...a: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...a]);
  g('init', '-q');
  g('add', '-A');
  g('commit', '-q', '-m', 'seed');
}
