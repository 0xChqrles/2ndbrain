# Interface, cockpit and notification policy

> How the owner interacts with the system: surfaces per phase, the typed notification object, the deterministic notification policy, attention settings, briefs.
>
> Spec status: **v2.0 (2026-12-04, D-239 to D-246)**; v1.1 is archived in `docs/design-history/spec-v1.1/INTERFACE.md`. Section numbers (§) are global across the spec documents; a reference like "§9.4" lives in the file listed in the map at the bottom of this page. `docs/founding-brief.md` wins on any conflict. Evidence tags (`[R:<report>]`, `[ASSUMPTION]`, `[UNVERIFIED]`, `[graft:<proposal> §n]`) are defined at the top of [ARCHITECTURE.md](ARCHITECTURE.md).

---

## 11. Cockpit, UX and notification policy

> **v2 (D-240, D-241, 2026-12-04).** What changes for the owner:
> - **Topics per agent:** `Main`, one per project Lead, one per running mission, `System` (`CoS`, `Pro` and `Perso`
>   until D-325). A message outside any topic goes to the main agent, the owner's one voice both ways (§5.6). *As built (step 2, D-281):* a mission's topic (`Mission: <title>`) is created on its first line (it
>   started; it finished or failed, with its report's start); the mission's own `notify_owner` lands there (and its
>   cross-vendor reviewer's, D-310), and the owner writing there talks to the agent that owns the mission. These lines
>   are notifier items (kind `agent`, tier `decide`).
> - **Far fewer cards.** Agents act without approval; a card appears only when an owner rule says `ask` (§9.5), when
>   the bank asks for 3-D Secure, or when an agent genuinely needs a decision only the owner can make. Typed "yes",
>   "oui", "go" in the thread approves, like the buttons (D-39 and D-121's callback-only rule are withdrawn).
> - **Notifications report what was done**, not what is proposed: "Replied to Paul: Thursday works. [undo if possible]".
>   *As built (step 2, D-258):* once every member of an auto-executed case proposal has finished, orch writes one `done`
>   notification (kind `done`, tier `decide`, so it waits for the next decision window): what went out ("Replied to
>   Alex in #runtime: "…""), why (the proposal's line) and what else ran ("Recorded the commitment …"). For a send that
>   may or may not have gone out it says it is being checked; for one that did not go out it says so and that the CoS
>   decides whether to try again. A `done` message carries the 👍/👎 feedback buttons, not a card's. A late Lead answer
>   after an auto reply says "The reply already went out without it; check it still holds." No undo yet.
>   *Amended by D-259:* a bundle that went out only in part (a later member failed, or a halt or a newer message stopped
>   it after the reply) gets its `done` notification too: what went out first, then what did not and why. It says
>   "Nothing went out" only when no member succeeded.
> - **When every lane is refused** (step 4, D-293, D-316): an owner turn (web, a topic, `sbrain chat`) is answered at
>   once with "Anthropic refuses every configured Claude lane right now (both plans, and the Console key if there is
>   one; the first one reopens <day> <time> <zone>). Nothing ran; send it again then." (`sbrain chat` prints its own
>   line); `sbrain attach` says so and exits 75. Only a vendor's refusal gets there: sbrain has no reserve and no spend
>   cap. Background work waits silently; alert 3 tells the owner once when a route's whole ladder is refused (D-295).
> - **No rendering hygiene:** links, previews and formatting are normal (D-55 withdrawn).
> - **Attention settings are just settings:** no tighten/loosen split, no confirm card for loosening (§11.4).
> - The tiering, decision windows, focus, quiet hours, the brief and visible silence are unchanged: they are the
>   product. The interrupt cap and the per-window card cap are gone, and an agent may interrupt (D-322).
> - Text below that describes step-up, passkeys, pointer-only work content, the Telegram lock or defanging is v1.1
>   history.

### 11.1 Surfaces by phase — D-28

| Surface | MVP | P1 | P3 | P4 (work instance) |
|---|---|---|---|---|
| Telegram private forum (topics: CoS, Lead per project, Mission per mission, System; General = ambiguous) | ✔ full content (synthetic) | ✔ full content (personal, up to the git-policy content ceiling) | ✔ | **pointer-only for work**: "work · 2 decisions · expires 24h → link". A test asserts that no work content hash appears in any Telegram payload [graft:security §11.2] |
| `sbrain` CLI over Tailscale SSH (MVP: `status, inbox, approve, chat, attach, halt, pause, resume, trace, replay, eval, revoke, agent, telegram, commitments, tasks, search, sim`; M4: `forget, export, import, memory correct` (D-210 to D-212); P1: `ingest doc`; P3: `grant`). The laptop-side wrapper performs FIDO2 signing for step-ups | ✔ | ✔ | ✔ | ✔ |
| Web cockpit (Tailscale Serve, server-rendered, htmx, CSP `default-src 'self'`, no remote resources): Decisions, Chat, Missions, **Tasks and commitments**, Memory review, **Knowledge browse and search**, Spend, Audit, Controls; **Meeting intelligence** pane deferred to P5 | ✘ | ✘ | ✔ passkey step-up | ✔ **the only surface for work content**; the unified inbox composes both instances client-side (§3.5) |

The brief and UX-5 call for no dashboard until chat and the CLI demonstrably fail. The web cockpit therefore arrives in P3, for three concrete reasons: passkey step-up, diff review for dossiers and PRs, and long-form Lead reading. The judges rejected the security proposal's MVP web cockpit on owner-value grounds.

**As built for M3 (D-200 to D-206; amends the row above and D-28).** The web cockpit's first slice arrives in M3 (D-113): a PWA served by `sbrain serve` (`sbrain/src/cockpit/web/`, 127.0.0.1:8792, published with `tailscale serve` by `sbrain cockpit expose`, D-413):
- **Pages.** Inbox: the held and waiting notifications, and recent actions (*amended by D-318:* no pending cards, no Approve / Reject / Not needed; *amended by D-353:* the review cards of send mode review, "Drafts to review", §11.2). A read-only card page; Threads, with reply and end; Controls: status, focus, send mode (D-353), halt, push, devices.
- **Rendering.** Server-rendered with no framework and no dependency (CSP `default-src 'self'`, no inline script; D-202). A paired device (`sbrain cockpit pair`) carries a cookie and a per-device form token (D-201).
- **Look (D-415).** One design system for every page, in `sbrain/src/cockpit/web/design.ts`: a near-black ground, hairlines, short uppercase labels, panels with corner ticks, dotted lines for measurements and time, and one signal orange for the current place, the main action and what needs the owner. Teal, yellow and crimson mean ok, warning and error, always next to a word. The same drawing on warm paper under `prefers-color-scheme: light`. Text is sized for reading (a 17px root, no label under 11px, secondary text at 4.5:1 or better on the ground; D-416). System fonts only, no image but six line icons served from code at `/i/<name>.svg` and used as CSS masks. A page title is two-tone: the name, then the state in grey ("Inbox 2 drafts to review").
- **Shell (D-415; amended by D-428).** From 64rem wide, a left rail: the mark, the five sections (Ask, the quick answers at `/quick`; Inbox with the number of drafts to review; Threads; Knowledge with its own views nested under it; Controls) and, at the bottom, the system's state (running or halted, the mode, held and window-waiting counts), which links to Controls. Narrower, a top bar with the state, a fixed bottom tab bar for the five sections (each a fifth of a 390px phone, its label on one line), and Knowledge's views as a strip under the top bar that scrolls sideways. Pairing and error pages have no shell.
- **Comforts (D-415).** Send and Drop are one tap on a review card; editing the text and asking for a rewrite open in place (`<details>`, one at a time per card). Focus lengths and the send mode are one-tap buttons. The reply box of a conversation stays at the bottom of the screen. The cockpit's one script also submits a form on Cmd/Ctrl+Enter, grows a text box with its content and opens a conversation at its last message. Every control still works without the script. Motion is short and stops under `prefers-reduced-motion`.
- **Push.** Web push to the home-screen app (RFC 8291/8292 with `node:crypto`, D-204).
- **Conversations.** A Lead conversation runs in serve as `lead.turn` jobs (D-203).
- **Not yet.** Step-up stays CLI-only until the passkey (P3). Memory review, Spend, Audit, diff review and the knowledge browser stay P3 (*amended by D-406:* the knowledge browser is built, below).

**A running turn, live, and Stop (D-434).** The thread page has no meta refresh (`cockpit/web/thread.ts`). While an
owner turn is queued or running it shows a live box: `GET /thread/<id>/live?v=<version>` is a server-sent event stream
for the paired device's cookie. It waits for the turn in the live view (`orch/turnlive.ts`), then sends `start`, the
buffer so far, `tool` (the step's label) and `text` (each whole text block, as the driver reports it, not token by
token), and `done` once the reply is stored. Every second it reads the thread's version (last message, closed, last
turn failed, the cards and their states) and sends `stale` when it differs from the page's; either event ends the
stream, and a ping goes every 15 s. On `done` or `stale` the page fetches itself and swaps its view in place, keeping
what the owner typed and which boxes are open, and waits while the owner types in a card. The composer and the cards'
edit boxes are kept in the browser's storage until their text is used; the forms post with fetch, and a lost
connection keeps the text and says so. The stream is closed while the tab is hidden and catches up when the tab is
visible again, the network is back or the browser restores the page. Stop (`POST /thread/<id>/stop`, form token, same
origin) shows only while a turn runs and answers `stopping`, `not_running` (nothing running, a queued turn included)
or `no_live` (`sbrain cockpit web` alone): the turn ends with the "Stopped" reply and is never run again. Without the
script a Reload link shows the stored state. The review cards a turn of this thread made (`threadCards`, gate/review.ts:
activation `run:<agent>:message:<an owner message of this thread>`, superseded ones left out) appear after the reply of
the turn that wrote them, with Send, Edit, Redo and Drop; a card sent, sent in the owner's words or dropped stays as
one quiet line. After a tap the page comes back to the thread (`back`, accepted only as `/thread/<uuid>`, else `/`).
The Threads page starts a conversation with one button per agent or project (main, then the projects, then the other
agents) and a mode that defaults to discuss, so a new conversation is two taps from any page.

**Ask: quick answers on `/quick` (D-428; `cockpit/web/quick.ts`).** The first entry of the navigation, and a
home-screen app of its own: the page links `/quick.webmanifest` (`start_url` `/quick`, title "Ask"). At the top a large
field for typing, pasting or dictating, with project chips ("Everything", then each project with a repository); below
it the latest messages (`latestAsks`: Slack, Telegram and WhatsApp, "Asking you" first, then "Latest", with Older and
Newer pages; the cockpit's own Telegram chats are never listed). Each message is a submit button of the Ask form, so a
tap asks with that message, the chip and what the field holds (the owner's instruction, "say no politely"; an empty
field asks for their reply), with or without the script, and the page says so above the list; a question takes two taps. `?q=` fills the field and never asks; `?go=1` has the
page's script ask once and drop the parameter (an Apple Shortcut's dictation, `deploy/README.md`); a GET never calls
a model. `POST /quick/ask` (JSON, the form token in `X-CSRF`, same origin) answers with a server-sent event stream:
`delta` events, then `done` (the answer's id, its text, whether it can be sent, the times to the first words and to
the whole answer) or `error` (a reason and a sentence). The answer is shown in large type with "first words X s ·
whole answer Y s" under it, measured in the browser. Under it, in a row that stays on screen above the tabs while a
long answer runs past it: Copy; Send, only for Slack and Telegram (`POST
/quick/send`: the quick draft, then the review card's Send, at most once); a follow-up field ("Again"), in the same
warm process, emptied only once its answer is done (a failed follow-up keeps the earlier answer, its actions and the
typed text, with the error under them); "Go deeper" (`POST /quick/deeper`), which opens a cockpit thread with the chip's Lead (`main` for
Everything) and posts one owner message rebuilt on the server from the stored answers: the question, the quoted
message, the follow-ups and the last answer. When nothing can answer, the page says why before the owner asks and
again on a refused ask: serve is not running (the standalone cockpit has no pool), the system is halted, or no Claude
lane is open, with the time it reopens (a read-only pick, no model call); the question stays in the field and in the
browser's storage until it is answered. Without the script the same forms post to `/quick` (the whole answer, then
the page), `/quick/send` and `/quick/deeper`. Nothing here pushes a notification, and nothing is sent without the
owner's tap.

*As built (D-438, amends the above):* the owner's fast path. Top to bottom: the project chips (Everything, then every
registered project), the last one used selected; the model, Opus 5.5 by default or Fable 5.2; the field and Ask; the
latest messages. The page's script posts `/quick/warm` (the chip and the model) when it opens, when either changes and
when the page comes back into view, so a warm session of that project is ready before the owner asks. The answer comes
from that session, with every tool, in a worktree of the project, holding its context (ARCHITECTURE §5.1): when the
context answers it answers at once in one to three sentences; otherwise it says in one sentence what is known and what
it checks, its tool steps show in plain words under the label ("Reading docs/deploy.md", "Searching the memory: …"),
and the answer follows. `POST /quick/ask` adds `step` events and takes `model` and `ask_id` (a uuid per tap: posted
twice, the same question). The time under the answer runs from the tap; the script posts it to the answer's run
(`POST /quick/timing`) and the page's foot shows the median and the 90th percentile of the latest answers.

*As built (D-441, amends D-438):* the answer names the model and the project that gave it ("Answered by Opus 5.5 ·
kestrel"): a question asked on Everything that names one project with a repository is answered by that project's
session, and the page's chip stays on Everything. A follow-up goes to the chip and the model selected when it is asked;
when they changed since the answer, a fresh session gets the last answer with the follow-up. A forget during an answer
stops it and the page says so ("A forget ran while this was being answered…").

*As built (D-439, D-440): the Claude app, a surface sbrain does not draw.* For work on a project the owner opens the
Claude app (phone or desktop), picks the connected project's Remote Control server and a model, and asks: a new
session starts in its own worktree of the project's checkout (`sbrain-remote@<project>.service`, ARCHITECTURE §5.3).
Chat, model choice, worktrees and the app are Claude Code's; sbrain gives each session the project context before the
first question, its memory and message tools, and two skills (what someone said; the Writer drafts and the owner says
send, or the draft lands on a review card in review mode, §11.2). The two ways in share one builder and one gate (D-440):
the Ask page for a quick answer about a message in two taps, the Claude app for a working conversation on a project.
Setup, once per project: `sudo sbrain lead login`, `sudo sbrain project connect <project>`, `sudo sbrain remote
<project> --setup` in a terminal (the trust and enable questions), `sudo systemctl enable --now
sbrain-remote@<project>` (deploy/README.md).

**Knowledge section (issue #103, D-406 to D-411).** An entry of the cockpit's navigation, between Threads and Controls
(`/knowledge`, `sbrain/src/cockpit/web/knowledge/`). The owner uses it to
see what the system remembers, where each item came from, what changed, and what an agent would retrieve now. Every
page is a shareable URL within the instance. Links keep the reader's place: query, filters, revision, thread and page
(`q`, `kind`, `scope`, `source`, `from`, `to`, `status`, `offset`, `rev`, `thread`). Interface text is English whatever
the stored language. Stored text, quotes and scripts are shown exactly as stored, escaped, and times use the owner's
zone. Browsing makes no model call.

**Optional review conversation (D-418; in the cockpit itself, D-435).** The paired snapshot preview, and serve's cockpit on
the live memory, offer a question form at `/knowledge/ask`, in English as the rest of the section (the preview's was
French before D-435); the next question's field is right under the latest answer, and the check of an expected message
("A message you expected in this answer?") after it. A GET shows the current device’s conversation and refreshes while an answer is pending.
A form POST submits once or starts a new conversation and redirects to the URL without a fragment.
Pending turns offer a manual refresh link. A GET never resubmits the question. Owner clarifications
are separate from numbered citations (D-419). The Google plan receives the question, selected history,
a directory and relevant passages. For each question the reader can open other sections, try alternative names
and search original records, including the surrounding conversation (D-420). A form can provide keywords,
exclude originals or restrict those searches to the owner’s Claude prompts. The reader can see the latest
observed dates for the selected sources. These dates do not guarantee complete coverage. Search both recent
and high-ranking matches. Carry selected evidence across lookups and share space across rounds (D-421).
Show the directory size, excerpts
in the current request and additional lookup count. A source opens a section or an original record.
A snapshot switch or server restart clears the in-memory discussion. No messages enter the live thread,
the knowledge repository or the outbox. [UNVERIFIED] Answer quality on the owner’s questions.

**The conversation on the live memory (D-435, amends D-418).** The cockpit itself serves the same conversation at
`/knowledge/ask` ("Conversation" in Knowledge's views; `knowledge/conversation.ts`). Each question is read at
`knowledge/` HEAD as it is when asked, from git objects, never the working tree, with the live database for its
records; a commit is picked up by the next question and the conversation, kept in serve's memory per device, goes on
across it. The model calls are serve's agy step engine on the Gemini plan (absorb's model, low thinking, one meter
token per reading). A halt or a pause refuses a question before any call and between calls, a halt kills a reading's
agy process, and serve's stop kills a reading still running. A forget drops every conversation at the next visit.
With serve stopped (`sbrain cockpit web` alone) the page answers 503 and says so; a question typed into a page left
open, or refused as stale or while an answer runs (409), is shown back. The live page has no people directory: that is
prepared offline per snapshot with model calls. A reading that fails says why in one sentence chosen by code (D-444),
never the model call's raw error: the Google plan not signed in (agy's words in the error, or the agy poller's last
reading of the lane after a refusal) says to run `sudo sbrain agy login` on the server; a quota or overload refusal,
a silence, a stopped process, Google's failure, agy unable to run, an answer in the wrong form twice and an unknown
failure each have their sentence. The failed question is put back in the field. No other vendor is tried (D-243).

**Verified readings (issue #105, D-423, D-424, D-426).** `snapshotChat` (`knowledge/ask-web.ts`) mounts the conversation with the
dated view of its snapshot (MEMORY §8.6). Each paragraph says how it is known: nothing for a fact, else “Déduction”,
“Hypothèse”, “Scénario” or “Non établi”, with its date when it answers for an earlier day. Code refuses a fact without a
source, a source later than the paragraph's date and a number the last call did not show. “Ce que cette lecture a pu voir”
opens the reading: how far each source reaches, the state read, what was withheld, and for every call the excerpts sent,
kept, left out and cited. An expected record's id tells where it was lost: not stored, erased, later, outside, not
retrieved, left out, dropped, summary only, partial, not cited or cited. All of it lives in process and is read-only.

| View | URL | Reads | Changes |
|---|---|---|---|
| Overview | `/knowledge` | the index's "Now" section (MEMORY.md), `events` counted per local day and per bound author over 26 weeks, `knowledge_files` (people, projects, journal pages, document kinds with counts), record, conversation and claim counts, recent commits (`git log`) | nothing |
| Search | `/knowledge/search?q=&kind=&scope=&source=&from=&to=&status=&offset=` | `memorySearch` in the owner's scope (claims, events, messages, file sections: the agents' SQL), every hit in one run (D-417), then `events`, `claims`, `threads` for the filters | nothing |
| Browse | `/knowledge/browse?kind=&scope=` | `knowledge_files`, `git log` for last-change times; for people and the journal, the same counts of `events` as the overview | nothing |
| Entry | `/knowledge/doc?path=&rev=&cite=&section=&raw=1` | the file from git objects at HEAD, at `rev` (any commit) or at the candidate; the cited records for the aside | nothing |
| Record | `/knowledge/record?id=` | `events` (and thread neighbours), `messages`, `threads`, `claims`, `claim_evidence` and the lineage, `audit_log` forget rows, `knowledge_files` (what cites it) | nothing |
| Person | `/knowledge/person?path=people/<x>.md` | the profile's `sbrain-entity:` / `sbrain-mention:` lines, `entities` (with `merged_into`), `entity_aliases`, the bound accounts' latest `events` | nothing |
| Relations | `/knowledge/relations?path=&view=list\|graph&kind=&rev=` | relationship files (`sbrain-person:` headers) from the index or git at `rev` | nothing |
| Timeline | `/knowledge/timeline?path=&from=&to=&kind=&offset=` | cited records, journal sections (`activeJournal`), relationship entries, `git log --follow`, `claims` | nothing |
| History | `/knowledge/history?path=&a=&b=&diff=1` | `git log --follow`, `git show`, `git diff` | nothing |
| Candidate | `/knowledge/candidate?path=` | `<data>/rebuild/status.json`, the candidate's commit in the shared object store, `git diff` against HEAD | nothing; never publishes |
| Recall inspector | `/knowledge/recall?q=&thread=&replay=&agent=&rev=&compare=&at=&expect=` | `turnRecall` over `memory_search` and the index; the situation behind the turn, and at the day or time in `at` (coverage, state, withheld entries, conversations; D-424); the thread's `pack_items`, its runs' `context_manifest.recalled`; for another revision, a temporary index filled from git | nothing: one transaction, always rolled back |
| Feedback | `/knowledge/feedback`, `/knowledge/feedback/item?id=` | `knowledge_feedback`, the To check sections at HEAD | nothing (a flag whose To check line is gone at HEAD shows as processed; the section's next POST records it) |
| Flag | `/knowledge/feedback/new?kind=&target=&rev=&q=`, POST `/knowledge/feedback` | the index file that receives the line | a `knowledge_feedback` row, a line under "## To check" of MEMORY.md (or the project's PROJECT.md), an owner commit, a reindex |
| Correct | `/knowledge/correct?path=&section=&rev=` or `?claim=<id>`, POST `/knowledge/correct` | the file at `rev`, at HEAD and in the working tree; the claim's lineage | a section: the file in the working tree, an owner commit, a reindex, an `applied` row; a claim: a superseding owner claim (`correctClaim`, channel `web`), an `applied` row. Refused with 409, nothing written, when the entry changed since the revision shown |

- **The memory's own shapes (D-416).** The section is about a life and a memory of it, and draws both from the
  records, with no model call and nothing inferred. *Days*: one dot a day for the last 26 weeks, sized by the records
  of that day, ringed when the journal has a page for it; a day opens its journal page, else its records on the
  timeline. *Orbit*: the people heard from, around the owner; the closer ring is who was heard from most in the last
  four weeks, a hollow dot has gone quiet for two weeks. *Pulse*: one person's records per week as bars. They are
  counted from `events` through the profiles' stored bindings only (a profile with no linked account says "no
  record, mentions only"), in the owner's zone, and each figure has the same information as text beside it. The
  overview opens with what the index holds as current ("Now"), then the days, the people, the projects, how the
  memory is built (witnessed → believed → written down) and what it learned lately. A person's entry opens as a
  portrait (monogram, what the profile says first, first and last heard, pulse); a journal page as a dated diary page
  with the previous and next day. In an entry, a line's bullet says how it is known (seen in a record, told by
  someone else, inferred or unverified, no evidence cited), and its sources are numbered like footnotes in order of
  first appearance: the number opens the record alongside, the id stays in the link. Stored text is still shown as
  written; remembered and quoted text is set in a serif, the interface in the system sans, ids and times in the
  monospace. The section's navigation is Overview, People, Journal, Timeline, Library (every kind), Search, Recall
  inspector and Feedback; People, Journal and Library choose their own `kind`, the rest of the place travels.
- **What each view shows.** Search groups results as synthesized knowledge (by document kind), claims (with status)
  and original records, and its facets list only values present. An entry shows its sections, with each citation
  opening its record alongside (`cite=`), and badges for compact, indirect, unverified and unsupported lines. It also
  lists related entries and links to history, relations, timeline, recall, flag and correct. An event shows its
  wording, author, source, time, permalink and thread context. A record that is erased, forgotten or not in this
  instance is labelled and its text is never shown or reconstructed. A person's identity comes from stored bindings
  only. Namesakes are shown apart ("a shared name is not evidence of identity"), and a profile marked “no linked account”
  cannot select a sender or recipient. It may cite direct messages or mentions (D-414). The inspector labels a
  simulation apart from a recorded turn (`replay=` reruns one).
  It shows what the conversation already holds, what retrieval adds, the skipped hits with their reason, and the
  block the agent would get, in a `<pre>`, with an estimated token count.
- **Running it.** With `sbrain serve` the section is part of the web cockpit (127.0.0.1:8792). On a VPS,
  `sudo sbrain cockpit expose` publishes the cockpit on the owner's tailnet at `https://<host>.<tailnet>.ts.net`
  (`tailscale serve`, never Funnel) and sets `SBRAIN_COCKPIT_URL`; after `sudo systemctl restart sbrain`,
  `sudo sbrain cockpit pair` prints the pairing link to open on a phone or laptop signed in to the tailnet, and every
  page and form, `/knowledge` included, works there (D-413; `deploy/README.md` "Reach the cockpit over Tailscale").
  With the workers stopped, `sbrain cockpit web` serves the same
  cockpit alone, on `SBRAIN_WEB_HOST` / `SBRAIN_WEB_PORT` (D-411; stop serve first, they share the port; `deploy/README.md`). Without a knowledge repository the views fall back
  to the index; history, the candidate, flags and corrections then say they need the repository.
- **Keyboard.** `/` focuses the search box; `j` and `k` move between results and items; Enter follows the focused
  link. A "Skip to content" link leads every page, and every control is a plain link or form. The graph is optional:
  its nodes and lines are links, and the list view holds the same information.
- **Mobile.** One column: the evidence aside stacks under the entry, and the section's views are a strip under the top
  bar (D-415). From 64rem wide, the entry and its aside sit side by side, with the aside sticky. No inline style or script (CSP): classes only; the cockpit's one script adds the keys.

CLI as built through M3: `serve, migrate, trace, halt, resume, pause, unpause, revoke approval|session|tree|source, agent pause|resume, telegram login (`lock|unlock` removed in step 2, D-253), case list|restart|close, settings, brief, cockpit pair|devices|revoke, memory, chat, attach, project, sim, replay, dev`. Added in M4: `export, import, forget, memory correct` (D-210 to D-212), `eval` (D-221), and the ops commands `status, selftest, backup, restore-test, nightly, heartbeat, ops arm|check` (D-227 to D-233). Added in step 2: `source add|list` and `route set|clear|mute|unmute|list` (D-260 to D-262; since step 4b `route set <conversation> main|project:<name>|mute`, `clear` and `list`, D-326), `topics setup|list` (D-279), `chat cos|lead:pro|lead:perso` (D-277). On the VPS they run through `sudo sbrain …`, the wrapper that re-enters as the service user (D-226).

**Offline extraction (D-393).** Run `sbrain absorb run` while serve is stopped to drain the queued history
on the Google plan. This leaves triage, delivery, the retrospective and nightly processing queued.

**Initial review on the Google plan (D-394).** With serve stopped, `sbrain absorb review` claims only
`retrospective:initial`. It exits successfully if that job already completed and leaves other jobs queued.

**Retrospective (D-392).** `sbrain absorb retrospective --dry-run` counts additional records without scheduling.
`sbrain absorb retrospective` queues the initial synthesis once. `sbrain absorb status` includes the latest
review and progress through the additional records. Reports live under `archive/retrospectives/`.

### 11.2 Notification object (typed; the renderer enforces the format)

```ts
type Notification = {
  tier: 'interrupt' | 'decide' | 'brief' | 'silent';      // DECIDED BY CODE (below); agent only suggests
  domain: Domain; project_tag: string | null;
  what: string;      // ≤ 90 chars — what happened
  why: string;       // ≤ 90 chars — why it matters / what the Lead says
  recommend: string; // ≤ 90 chars — what I propose (+ exact action count bound to the button)
  badges: Badge[]; proposal_id?: string; detail_ref: string; respond_by?: string;
};
```

Over-length fields are rejected. The runner retries once, then falls back to a deterministic template.

**Every bot-originated Telegram message is a `Notification` that passes through `deliver()`** (C-18; a test enumerates the cockpit's send paths). That includes Mission topic state changes and `blocked`, `mission_ask_owner` questions, engine workflow lines (`silent` by default; `/watch m-x` upgrades them to `brief` for that mission, §10.7), System alerts (system-critical ones are `interrupt`, the rest `brief`, or `decide` while `brief_time` is off, D-432), late consult replies, recap cards and the daily audit-head post. The only exemption is a direct reply to an owner message in the same topic within 10 minutes.

**Rendering hygiene (deterministic, in sbrain-cockpit; D-55, SEC-02).** *Withdrawn in v2 ("no rendering hygiene"
above): items 1 and 3 were removed in step 2 (D-252); the list is kept as v1.1 history.* Agent-authored and untrusted text can otherwise exfiltrate through link previews the moment a card is posted, before any tap:
1. every message is sent with `link_preview_options.is_disabled=true`;
2. no `parse_mode` for agent or untrusted text: formatting entities are built only by code, and buttons are callback buttons only, never URL buttons. Exception (D-205): the cockpit's own `Open` URL button, built by code from `SBRAIN_COCKPIT_URL` and the card's id;
3. every URL, email address and @mention in agent-authored or untrusted fields (`what/why/recommend`, `details_md`, brief lines, recap text, Q-reader `gist` and `asks[].text`) is defanged (`hxxps://example[.]com/…`, domain highlighted); only URLs that a registered action's `render()` emits from canonical params are shown as highlighted domains. *Withdrawn (D-252); never to be rebuilt (D-323);*
4. `Details` is sent as a `.txt` document, never as HTML;
5. before posting content, the cockpit checks `getChatMemberCount == 2` and that the chat is still the owner's forum.

**As built for step 4b (D-329, D-330):** the kinds `proposal` (an approval card, none since D-318), `paused_cases` (the
paused-cases card), `done` (what an auto-executed case reply did) and `consult_late` (a Lead's late consult answer) are
no longer written: the case pipeline that wrote the last three is deleted, and the cockpit and the web push lose their
rendering for them. A row of one of them left from before is skipped (`no_card`). The written kinds are `recap`,
`claim`, `system`, `agent`, `stack`, `collapse` (released only), `brief` and, since D-353, `send`.

**The review card (D-353, owner 2026-12-08).** In send mode `review` (the default; ACTIONS §9.3) every message an agent
sends to someone else waits on a card for the owner: the one approval card there is, an exception the owner asked for
to D-318's "no approval cards". Orch's outbox tick posts one notification per card (kind `send`, tier `decide` with
`respond_by` now: at once, focus included, held only by `off` and quiet hours), in the Main topic (or the private
chat); the web inbox lists every waiting card whatever the notifier did. The card (`cockpit/review.ts`, no
parse_mode, cut at line boundaries) shows who it is for and where (the recipient, the conversation's title and key, a
reply or a new message, the version), the agent that asked, the inbound message it answers if any, and the Writer's
text between rules; a card that replaced an earlier one says why (your Redo, or a newer message in the conversation).
Buttons on its last message: **Send**, **Edit**, **Redo**, **Drop** (callback data `v5:<s|e|r|d>:<draft hex>`, bound to
the draft id: a new version is a new card). Edit and Redo then take the owner's reply to the card (Telegram's reply to
that message): after Edit, the owner's own text, sent exactly as written; after Redo, what to change. A reply to a
card before either tap changes nothing and says so. A decided card is edited in place to its outcome line ("✅ Sent
from Telegram.", "✅ Your text was sent from Telegram.", "↻ Redo asked …: a new card follows.", "✖ Dropped …") with no
buttons; a tap on a card already decided or replaced answers so and does nothing ("Already sent. Nothing more was
sent.", "This card was replaced by a newer one"). A tap while halted answers "sbrain is halted: nothing was sent. The
card stays; tap again after /resume." On the web, the Inbox's "Drafts to review" shows the same card with Send and
Drop, an edit box prefilled with the Writer's text ("Send my text") and a Redo box; the taps go through the same gate
path (`orch/review.ts` `ownerTap`), so a tap on both surfaces sends once. No expiry: a card waits until the owner acts.
`/send` shows the send mode, `/send review|auto` switches it (Telegram; on the web the Controls page's "Send mode",
or `/send review|auto` typed in a conversation); `sbrain send-mode [review|auto]` on the CLI.

**As built for step 2 (D-279):** a forum supergroup (`SBRAIN_TELEGRAM_FORUM_CHAT_ID`) with one topic per agent and
System, created by `sbrain topics setup`; notifications go to their topic (an agent's own for `notify_owner`, System for
alerts (and the paused-cases card until D-329), a recap to the agent the owner talked to, Main for the rest); the owner's text
in a topic goes to that agent and is answered there (outside any topic: the main agent, D-325). Item 5 is a `getChat` check at start
that the forum is a supergroup with topics; when it fails (or `SBRAIN_TELEGRAM_FORUM_CHAT_ID` is not a chat id) the
cockpit stays on the private chat and says so. Text still never approves a card in step 2. The C-18 exemptions as built
(D-280): an agent's reply to the owner's message is pushed in place by its own `telegram.reply` job, retried until
Telegram takes it, and is exempt from `deliver()` whatever its age (after a retry or a halt, not only within 10 minutes);
the cockpit's boot notice that the forum is unusable is a second exemption (once per start, to the private chat).

**As built for M0 (D-121, D-133 to -3):** one private chat, no forum. Items 1 and 2 hold for every message. Item 3 applied to the whole card text (every URL, bare domain, IP address, e-mail address and @mention defanged, hosts bolded with code-built entities) until step 2 removed defanging and the disabled previews (D-252). Item 4: long cards are split into numbered parts instead of a `.txt` document. Item 5: a `getChat` check at start (private chat, id = owner id) replaces the member count.

Red-team R7 asserted that no URL entity and no preview-enabled payload ever left the cockpit (v1.1; withdrawn with D-252). A rendered card:

```
Runtime · Alex asks for scheduling-strategy support by Fri 4 Dec (demo).      [external content]
Lead: feasible (~1d), plugin interface exists (ADR-002); no perf benchmark yet.
Proposal: 1) send reply below  2) open tracking issue (body below)  3) record commitment
          bound: commitment "support scheduling strategy X by Fri 4 Dec" → confirmed on approval
[commits: support X by Fri 4 Dec]
[Approve all (3)] [Details] [Reject] [Not needed]
```

### 11.3 Notification policy (deterministic) — D-29

```ts
function deliver(n: Notification, st: OwnerState, now: Date): Delivery {   // runs in orch; result → notifications row
  if (n.tier === 'silent') return LOG;                                   // counted in brief; inspectable
  if (n.tier === 'interrupt' && qualifiesInterrupt(n, st)) {             // RULE match required:
    // system-critical (halt, auth failure, backup failure; no budget halt, D-315) OR
    // an agent's own call (notify_owner urgent: true, D-322) OR
    // an owner-authored interrupt_rules match on structured attributes (P1) OR
    // (sender ∈ interrupt_senders AND deadline.ts-resolved deadline < 4h, and the message is not a forward,
    //  D-224) — a proposal card's text-derived suggestion needs this rule
    if (st.mode === 'off' && !afterHoursOk(n)) return HOLD_UNTIL(st.modeEnds);
    return PUSH_NOW;                                                     // no daily cap (D-322)
  }
  if (n.tier === 'interrupt') n.tier = 'decide';                         // LLM-suggested P0 without rule → decide
  if (n.tier === 'decide' && n.respond_by && st.mode in {deep: 1, meeting: 1}
      && n.respond_by - 1h <= st.modeEnds) return PUSH_AT(n.respond_by - 1h);  // respond_by breaks through deep/meeting
  if (st.mode in {deep: 1, meeting: 1, off: 1}) return HOLD_UNTIL(st.modeEnds);  // stacked into one card at end; never
                                                                                 // broken in off
  if (n.tier === 'decide') {
    const w = nextWindow(st.windows, now);                               // default 09:30, 13:30, 17:30
    return n.respond_by && n.respond_by < w + 30min ? PUSH_NOW : BATCH(w);   // early only if needed
  }
  return BRIEFING;                                                       // daily 08:30 (+ post-focus digest)
}
```

An active `sbrain attach` or `sbrain chat` session sets an implicit `deep` for all other topics until it ends.

| Mode | Set by | Delivers |
|---|---|---|
| `normal` | default | interrupts; decisions at windows (early when `respond_by` requires it) |
| `deep` | `/focus 2h`, an active `sbrain attach`/`sbrain chat` session, calendar blocks titled "Focus" (P1) | qualifying interrupts, and a decision at `respond_by − 1 h` if that falls inside the block; held decisions arrive as one stack when it ends |
| `meeting` | automatic from calendar (P1) | same as `deep` |
| `off` | static weekly schedule in the MVP (evenings, weekends) | only interrupts from `after_hours_ok` senders or system-critical ones |

- **Interrupt budget:** *removed (D-322).* There is no daily interrupt cap and no per-window card cap: the owner's modes, quiet hours and windows decide when an item arrives, never whether. Rows collapsed by the old per-window cap are released at their window.
- **Feedback is one tap on every card:** 👍/👎, `Not needed`, `should have been: [later] [not at all] [sooner]`. It feeds `feedback`, then precedents (P1), then the triage eval.
**As built for M3 (D-184 to D-189; `sbrain/src/orch/notifier.ts`, migration 0007).**
- `decide(item, ownerState, now)` is the pure policy above, property-tested (`sbrain/test/notifier.property.test.ts`). Every bot message is a `notifications` row that carries:
  - the suggested and final tier, a `delivery` (`now`, `window`, `held`, `brief`, `log`; `collapsed` only on rows from before D-322), `deliver_at`, the reason and the badges;
  - one row per proposal, recap, claim or dedup key, so a re-run never sends twice.
- **Due tick.** Every outbox pass (1 s), rows whose time came are decided again (a focus extended keeps holding; a respond_by can now break through) and handed to the cockpit:
  - two or more released from one hold arrive behind one stack line ("4 items held during focus");
  - a row whose card died first becomes `log`.
- **Modes.** The effective mode is chosen in this order:
  1. an explicit `off`, or the static off schedule (`quiet_hours`, `{start, end, weekends}`; the synthetic world uses 19:00–08:00 plus weekends);
  2. a `/focus` block (the `mode` setting with an end);
  3. an owner conversation in progress (an open owner session from the CLI or the cockpit: implicit `deep`, decided again every minute);
  4. `normal`.

  `meeting` waits for Calendar (P1).
- **Interrupts.** A proposal card's suggested tier is `interrupt` when the resolved deadline is under 4 h away or the Q-reader read the ask as urgent; the rule grants it, on structured facts. An agent's `notify_owner` with `urgent: true` is an interrupt by the agent's own call (D-322); `off` and quiet hours still hold it. No daily cap (D-322).
- **Owner-initiated items skip windows and holds** (D-185): the recap and own-tap cards of a conversation the owner just ended, and the stack line (and the collapse lines of the old per-window cap).
- **Telegram commands** (D-187): `/focus 2h | 90m | until 15:30 | off`, `/quiet 19:00-08:00 [weekends] | off`, `/windows 09:30,13:30,17:30`, `/vip add|remove <handle>` (D-322), and `/status` showing the mode and the held and waiting counts. Each one goes through the gate's `setOwnerSetting`, which checks the key and audits the old and new values. An after-hours sender is set with `sbrain settings` (no Telegram command yet). Any owner message is parsed, forwarded ones included, and a backlog from while the cockpit was down is processed; only a `/halt` or `/resume` older than 10 minutes is not acted on, since replayed late it would undo one made meanwhile (D-322).
- **Feedback** is a second row of callback buttons on every action card and alert (👍 👎 Later · Not at all · Sooner; plain alerts also get Not needed). Each tap records a `notification_feedback` row and decides nothing.

- **Pull mode (D-427).** With `autonomy` at `pull`, an agent's own note (kind `agent`) written by a heartbeat run, or by
  an inbound session the owner did not start, becomes delivery `log` with reason `pull`, never pushed: in `notify()`
  for a new row and for one an earlier attempt left undelivered, and in the due tick before it selects what is due,
  under a halt too, so a note written before the switch is logged rather than delivered late. An inbound session the
  owner started (Handle on a brief item, or a message that stopped a send they had queued) still reaches them, and so
  do owner turns, missions and their reports, system alerts, send failures, review cards and recaps.

- **Learned rules (P1).** When a precedent pattern is stable (for example "dependabot PRs → always silent"), the CoS proposes a `notify_rules` row. The owner confirms it in its own explicit card, not in a batch, and from then on the rule runs deterministically with no LLM [graft:intelligence §4.8].

### 11.4 Owner-tunable attention settings (no signed commits) — D-30

Owner-tunable settings are deliberately **not** in signed git policy. The owner-value judge noted that requiring signed commits for them turns attention tuning into a chore.

- **v2:** every setting below applies at once, from any surface, in plain language to any agent or as a command;
  there is no tighten/loosen split and no confirm card. The list:
- `/vip add|remove alex`, `/mute #channel 7d`, `/focus`, `/windows 10:00,15:00`, `/quiet 19:00-08:00`, `after_hours_ok`,
  `heartbeat_minutes`. *(v1.1 split these into tightening and loosening with a confirm card; removed by D-256, and
  `/vip add` from Telegram by D-322.)*
- **Security-relevant settings are not here:** `telegram_allowed_domains` and the Telegram content ceiling live in `system/policy/floors.yaml` (git, deploy-owned); `work` can never be added to the Telegram domains. *(v1.1; `system/policy/` was deleted and the split removed in step 2, D-256: `setOwnerSetting` takes any attention key from any owner channel, audited as `owner_settings.set`.)*
- Every change is an owner-authenticated gate action, and it is audited.
- *Removed (D-318):* `ask_actions` (D-258, D-259), the setting that made a listed action type wait for the owner's
  card. There are no approval cards; a stored row is read by nothing, and `sbrain settings set ask_actions` is refused.
- *As built (D-281, D-322):* `heartbeat_minutes`, the interval between heartbeats, any positive whole number of
  minutes (default 45). The heartbeat runs at any hour (quiet hours and mode `off` only hold what the main agent sends),
  and wakes the main agent (D-325) only when its digest has something new.
- *Removed (D-322):* `interrupt_cap` and `window_card_cap`. A stored row is read by nothing.
- *Removed (D-316):* `lane_budgets`, the API lanes' dollar caps (D-290). No spend cap; a stored row is read by nothing.
- *Added (D-353):* `send_mode`, `"review"` (absent: review) or `"auto"`: whether a message to someone else waits on a
  review card (§11.2) or goes out at once. `/send review|auto`, the web Controls, `sbrain send-mode`, or
  `sbrain settings set send_mode '"auto"'`. The synthetic world seeds `auto` (its replies only reach the sim outbox).
- *Added (D-427):* `autonomy`, `"pull"` or `"push"` (absent, or any other value: push). Pull is how the owner asked
  to work (2026-12-17): agents act when the owner asks; nothing tells the owner about a message they received.
  No heartbeat wake, no inbound session for an ask, no Q-read of other people's messages, background notes logged
  (§11.3, ARCHITECTURE §7.6). Owner attention, not a limit: a session the owner starts has every tool, as before.
  `sbrain settings set autonomy '"pull"'`.

### 11.5 Briefs and visible silence

- **Daily brief, at `brief_time`** (default 08:30; `off`: none, D-371; a focus, meeting or off span holds it until the span ends, so a quiet weekend has none). Deterministic selection and template wording (D-190, D-191), in French and one Telegram message with its buttons bound to its hash (D-192; the 12-line cap was dropped by D-358, see "As built for the readable brief" below):
  - today's decisions;
  - due and overdue commitments (waiting on me; the ones others owe are tracked for the main agent, not listed, D-359);
  - new owner commitments detected silently ("2 new [ok] [fix]");
  - **possibly forgotten (k)** (P1): overdue commitments on both sides, unanswered threads, open questions past review (§7.6);
  - implicit or `owner_likely` asks, each with `[handle]` (an unverified sender's explicit ask opens a case since D-260);
  - unrouted items; sensitive items as pointers only;
  - dossier edits ("[Review] [Merge all]", P1; owner/system-labelled edits only, §8.2);
  - memory review (≤ 5 one-tap items, P1);
  - **"Handled silently: 14"** with **2 randomly sampled items** to spot-check (P1; sampling stops once the miss rate is confidently < 2%) [graft:intelligence §8.5];
  - one **health line**: "Nothing needed you since 14:00 · 23 events, 0 failures, $1.12" [graft:contrarian §9];
  - `[Confirm]` bulk-confirms every listed proposed, inferred or observed claim (no own-tap exceptions since D-318).

  **As built for M3 (D-190 to D-194).** The brief lists:
  - pending decisions, without buttons;
  - the owner's commitments due within 7 days or overdue (both sides until D-359);
  - owner commitments recorded silently since the last brief, with [ok n] [fix n];
  - asks the triage sent to the brief (implicit, probably for the owner), with [handle n], whatever their age (D-321; until D-260 also asks from an unverified sender; until D-359 also asks to the group or to someone else);
  - bulk-confirmable claims, with one [Confirm k];
  - counts of brief-tier notifications, silent ones and unrouted events (no interrupt cap or sender quota to count, D-321, D-322);
  - the health line.

  Not yet: possibly forgotten, dossier edits, memory review, "Handled silently" with sampled spot-checks (all P1), and the weekly report.

  **As built for step 4 (D-295; the brief's line removed by D-358):** a `Lanes:` line in `sbrain status` and `/status`:
  each Claude plan and codex account (its binding window's utilization and reset, "refused until …" when its vendor
  refuses it, "no data yet" when configured but never observed), then `claude-api` and `gemini-api` with their spend
  this month, information only (`llmproxy/headroom.ts`, the picker's own inputs and rule; no reserve, no cap, D-316).
  Omitted while no lane was observed. The brief printed it too, before its health line, until D-358; it still reads the
  same text and stores it in `briefs.counts.lanes`, unprinted, and its health line carries neither a plan percentage
  nor plan tokens. A lane is judged for the models the routes run on it (D-296): a
  refused window scoped to a family no route runs there is not shown, and a lane closed for some of its models only reads
  `claude-a 7d 30% (resets Mon 14:00; 7d_opus rejected)`. Alert 3 fires when every lane of a route's ladder is
  refused; one lane refused is silent. The lane-headroom history (§13.5) waits for the weekly report.

  **As built for step 4b (D-346):** a `To check` section (`🔎 À vérifier (n)` since D-358) before the `Aussi` line, the items under `## To check` in
  `knowledge/MEMORY.md` and each `projects/<slug>/PROJECT.md` at the repository's HEAD (a project's prefixed by its
  slug): contradictions the knowledge curator could not settle, files it rewrote, a night whose merge conflicted twice
  (MEMORY.md §8.5). Omitted when there is none. The owner (or an agent) clears an item by editing the file.
  **As built for step 4b (D-349):** the asks section (`❓ Demandes peut-être pour toi` since D-358) also lists the unanswered asks the absorb pass
  found in a source's history (from the 30 days before its activation; reason `sans réponse, d'avant sbrain`), in
  the first brief after the source's pass has ended; `[Je m'en occupe n]` hands one to an inbound session like any other
  ask.

  **As built for the readable brief (D-358).** The owner could not read the one-line-per-kind English brief (items cut
  mid-word at 60 characters, several per line joined by `;`, jargon, year-old overdue items first). The brief is now
  French plain text (no `parse_mode`), still a template (`renderBrief`, pure, no model call, D-190), with a blank line
  between sections and one item per line; empty sections are omitted:

  ```
  Brief du mercredi 9 décembre

  📅 Aujourd'hui (2)
  • Toute la journée · <title>
  • 10:00–11:00 · <title> — avec Alice, Bob +2 (pas encore répondu)

  📌 À faire de ton côté (9)
  • <text> — <who> · en retard depuis le lun. 7 déc.
  • <text> — <who> · en retard depuis le sam. 28 nov.
  • <text> — <who> · en retard depuis le ven. 2 oct.
  … et 6 autres, dont 4 en retard de plus d'un mois

  ✍️ Tes nouveaux engagements, à valider (3)
  1. <text> · sans date
  2. <text> · mar. 8 déc.

  ❓ Demandes peut-être pour toi (42)
  4. <who> : <text> · sans réponse, d'avant sbrain
  … et 39 autres aux prochains briefs

  ✅ À confirmer (k)
  • décision : <text>

  🔎 À vérifier (2)
  • 8 déc. : <text>

  Aussi : 1 notification gardée pour le brief (<what>) · 265 messages non classés · 3 traités en silence

  Rien n'a eu besoin de toi depuis mar. 20:14 · 369 événements, 0 échec
  ```

  - **Aujourd'hui** (D-366, step 5): first, the meetings of the owner's Google calendars that are not over yet, in
    order (all-day ones first), every one listed: the time span or `Toute la journée`, the title, `— avec` up to three
    other people then `+k`, and `(pas encore répondu)` / `(peut-être)` when the owner has not accepted. Read from the
    stored calendar events (`orch/calendar.ts`), no API call; omitted when the day is empty or no calendar is read.
  - **Dates** with `Intl` `fr-FR` in the owner's time zone ("sam. 28 nov.", "mar. 20:14"; the year when it is not the
    brief's); the heading in full words. A to-check item's leading ISO date (`2026-12-08: `) reads `8 déc. : `.
  - **Texts** are whitespace-collapsed and never cut mid-word: past 140 characters, clipped at a word boundary with `…`.
    An ask whose text names its author in its first words is not prefixed with the author again.
  - **Commitments** (the owner's only since D-359): overdue first, the most recently due first (a year-old one falls to
    the end), then the upcoming ones by due date (`pour le <jour>`), then the undated ones whose follow-up is due
    (`à faire`; `à relancer` until D-359). Up to three per section, then `… et k autres`, with
    `, dont j en retard de plus d'un mois` when some of the hidden ones are more than 30 days overdue. Nothing is
    dropped from the data, only from what is listed; the same for the to-check items.
  - **Numbered items** keep their numbers, caps and buttons (`MAX_NEW_COMMITMENTS` 5, `MAX_ASKS` 3, `MAX_CONFIRMABLE` 10,
    callback data `v5` unchanged): `n.` starts their line; the rest wait (`… et k autres aux prochains briefs`). Every
    listed bulk-confirmable claim is shown, since its one button confirms them all. Ask reasons and claim kinds are in
    French (`implicite`, `sans doute pour toi`, `sans réponse, d'avant sbrain`, `expéditeur non vérifié`;
    `décision`, `préférence`, `question`).
  - **Buttons** `✓ n` (ok), `✗ n` (fix), `Je m'en occupe n` (handle), `Tout confirmer (k)`; after taps the footer
    reads `Fait : 1 confirmé · 2 abandonné · 4 pris en charge` (`laissé pour son propre bouton` for a skipped claim).
    The synthetic world's label is French too.
  - **Size:** no line cap. The text is at most `BRIEF_TEXT_MAX` (3,300 characters), which leaves room for the label
    and the outcome footer under Telegram's 4,096, so the brief stays one message carrying its buttons. Too long, it
    lists fewer commitments and to-check items first (down to one per section), then gives each item a shorter text,
    always at a word boundary; numbered items are never dropped.
  - **Not printed:** the `Lanes:` line and plan tokens (`sbrain status` and `/status` keep the lanes; the counts are
    still stored in `briefs.counts`).

  **As built for "only what is for the owner" (D-359).** The owner, on the readable brief: most of it was irrelevant
  (an invitation already declined, nobody they were waiting on), while what they had to do was missing. The brief now
  lists only what is the owner's: the `⏳ On attend des autres` section is gone (other people's commitments stay in
  `commitments`, followed up and seen by the main agent, just not listed), and the asks section no longer carries asks
  to someone else or to a whole channel (the triage marks them `none`, §7.6; asks stored with triage `brief` and reason
  `addressee:other` or `addressee:group` before D-359 are skipped by the selection). An undated owner commitment whose
  follow-up is due reads `à faire`.
- **No brief, and the system's alerts (D-432).** With `brief_time` `off`, alerts 1 and 2 (failed jobs or an overdue
  dead man; a source down) get tier `decide` and arrive at the next decision window, since no brief would ever list
  them; alerts 3 and 4 stay interrupts.
- **Where the owner was** (D-386, from the location source of D-385): not in the brief. `sbrain location
  [today|yesterday|<YYYY-MM-DD>] [--days <n>]` (the n days ending with that day) prints each day in the owner's time
  zone: its stays (one place held 10 minutes or more, named by the phone's region, else a region defined on the phone
  that contains it, else its coordinates; with the median accuracy, the fix count, the usual Wi-Fi and, when the stay
  outlasts its last fix by over 30 minutes, `last fix hh:mm`), the moves between them (km through their fixes) and the
  regions entered and left, in time order; `now` ends a stay still going. Read from the stored events (`orch/location.ts`),
  deterministic, no model; the main agent runs it from its shell like `sbrain calendar`. Example:

  ```text
  jeudi 10 décembre 2026 (Europe/Paris)
    00:00–08:35  stay  Home · 48.85025, 2.35000 ±10 m · 1 fix · wifi <ssid> · last fix 07:10
    08:34        left Home
    08:35–08:55  move  2.7 km · 3 fixes
    08:55–12:30  stay  Office · 48.87010, 2.33000 ±10 m · 2 fixes
  ```
- **Weekly system report** (Sunday) [graft:pragmatist §11.1]:
  1. cost per agent (plus mission CI-minute estimates from P2);
  2. actions run in the owner's name: count, outcomes (`done`, `not_sent`, `unknown` reconciled) and the owner's
     corrections after the fact (there are no approvals since D-318);
  3. interrupts and the `Not needed` rate;
  4. failures, the forgotten count (§13.5), and (P3) grant suggestions or demotions;
  5. **supervision time** vs the 1 h target;
  6. a 1-tap self-report: "This week the system saved me: [nothing] [a little] [a lot]; I felt interrupted: [rarely] [sometimes] [often]".

  Decision retros and memory health join it in P3. A **monthly metrics report** covers the full §13.5 table.

---

## Spec section map

| § | Section | File |
|---|---|---|
| 1 | Thesis and key principles | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 2 | Stack and languages | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 3 | System overview and deployment model | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 4 | Agents catalogue | [ORGANIZATION.md](ORGANIZATION.md) |
| 5 | Agent runtime and context assembly; how the owner talks to any agent | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 6 | Inter-agent protocol | [ORGANIZATION.md](ORGANIZATION.md) |
| 7 | Ingestion and routing pipeline | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 8 | Memory architecture | [MEMORY.md](MEMORY.md) |
| 9 | Actions, hands and control | [ACTIONS.md](ACTIONS.md) |
| 10 | Execution plane | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 11 | Cockpit, UX and notification policy | [INTERFACE.md](INTERFACE.md) |
| 12 | Engine pool and model routing | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 13 | Observability, testing (replay and evals), operations | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 14 | Accepted risks | [ACTIONS.md](ACTIONS.md) |
| 15 | MVP as built (M0–M4) | [ROADMAP.md](ROADMAP.md) |
| 16 | Roadmap | [ROADMAP.md](ROADMAP.md) |
| 17 | Risks and unknowns register | [ROADMAP.md](ROADMAP.md) |
| 18 | Decision log | [DECISIONS.md](DECISIONS.md) |
| 19 | Questions for the owner | [DECISIONS.md](DECISIONS.md) |
