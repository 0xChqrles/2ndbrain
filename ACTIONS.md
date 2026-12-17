# Actions, hands and control

> How agents act on the world: the outbox, the hands (channels, email, web, credentials, payments), the owner's
> rules, the stop button, budgets and the audit log; then the risks we accept.
>
> Spec status: **v2.0 (2026-12-04, D-239 to D-246)**. This page replaces v1.1's `SECURITY.md` (archived in
> `docs/design-history/spec-v1.1/SECURITY.md`). Section numbers are global (map at the bottom of
> [ARCHITECTURE.md](ARCHITECTURE.md)); §9.6, §9.8, §9.10 and §9.12 keep their v1.1 meaning. Evidence tags are defined
> at the top of [ARCHITECTURE.md](ARCHITECTURE.md).

---

## 9. Actions, hands and control

### 9.1 What an action is — D-241

An agent can do anything on the machine directly (Bash, files, its own CLIs). **An action** is the subset that
leaves a mark on the outside world in the owner's name and must not happen twice: sending a message or an email,
posting, accepting an invitation, creating or merging a PR, buying, booking, cancelling a subscription, filing a form.

Every action is a typed row submitted through the `action_submit` MCP tool:

```ts
type ActionSpec<P> = {
  type: string;                        // 'message.send', 'email.send', 'calendar.respond', 'payment.checkout', …
  schema: z.ZodType<P>;                // params are validated before anything else
  idem(params: P): string;             // the idempotency key, mapped to provider fields where they exist
  execute(params: P, idemKey: string): Promise<ExecResult>;
  reconcile?(params: P, idemKey: string): Promise<'found' | 'absent' | 'unknown'>;
  transactional?: boolean;             // effect is rows in our DB only
};
```

*As built (step 2, migration 0015, D-258; D-318):* `action_submit(type, params, idem?, what?, why?)` checks halt, then
the schema and availability, and queues the action in the outbox at once (`authorization_kind = 'auto'`). There is no
`ask` (D-318: no approval cards). The registered types today are `chat.send`, `commitment.record`,
`github.issue.create`, (plan commit 10, D-267) `slack.message.send`, `slack.message.reply` and
`slack.reaction.add`, and (plan commit 12, D-271) `telegram.message.send`. A case reply the CoS proposes follows the same default. *Amended by D-318:* the owner's
`ask_actions` setting and the Writer containment check at the gate are gone; nothing is refused for its text. *Amended by
D-277 and D-278:* `idem` is scoped to the calling activation, not to the agent: the gate derives the action's key from
the agent, the activation (the run's trigger; for a consult callee, the caller's activation, the callee and the
question; else the session), the tool and the call (`idem`, else the arguments). A crashed activation's re-run finds
its first action; the same `idem` in another owner turn is another action. *Amended by D-439:* a Claude Code session
plugged into sbrain (`sbrain mcp`) names its activation on each request (`x-sbrain-activation`: the session and the owner's
message, recorded by its UserPromptSubmit hook), so one long conversation is one activation per owner message. *Amended by D-334:* a message to a person
(`chat.send`, `slack.message.send`, `slack.message.reply`, `telegram.message.send`) is never submitted with
`action_submit`, which refuses those four types (`use_message_send`); the agent asks the Writer for the text
(`message_draft`) and sends that draft with `message_send` (§9.3). `slack.reaction.add` stays on `action_submit`.

There are no risk tiers and no "never registered" actions: money-moving actions are ordinary actions (C-21 is
withdrawn, D-239). An agent that finds no registered action for an effect may still perform it directly with its
tools; registering it is how we get exactly-once and a trace, so frequent effects are registered first (§16).

### 9.2 Data model

As built (M0–M1, migrations 0002 and 0003), simplified when the code is (§16 step 2):

- `actions(id, type, params jsonb, idem_key, run_id, case_id, agent, status, created_at)` with status
  `queued | asked | approved | executing | succeeded | failed | unknown | cancelled`.
- `executions(action_id, attempt, started_at, finished_at, result jsonb, provider_ref)`: the outbox.
- `approvals(id, action_hash, rendered_hash, decided_by, decided_at, used_at)`: *withdrawn by D-318* (no approval
  cards); the table and `approval_uses` are dropped by migration 0034 (D-332).
- `owner_rules(id, text, match jsonb, effect, created_at, active)`, effect `act | ask | block`.

Dropped: sessions with capabilities, grants, policy revisions, labels, step-up records, the hash chain. *As built
(step 2):* the first five are gone (migration 0014, D-256); the hash chain went with migration 0028 (D-323, §9.12).

*As built (migrations 0014–0015, D-256, D-258):* the M0–M1 tables stay. A proposal executes by default: the gate
stores it `approved` and its actions `allow` / `approved`, and queues one `executions` row per action with
`authorization_kind = 'auto'`, no `authorization_id`, and `idem_key = sha256(action_hash ‖ dedup_key ‖ seq ‖ "auto")`
(the proposal's dedup key: its case and revision, or the submitting agent and its `idem`). A crash re-run computes the
same keys and finds the same rows. The live-proposal index covers `pending` and `approved`, so a re-run never makes a
second proposal for a revision that already ran. *Amended by D-318:* `approvals` and `approval_uses` are never written
(no asked proposals); a leftover `authorization_kind = 'approval'` row never runs. *As built (D-332, migration 0034):*
`approvals`, `approval_uses`, `executions.authorization_id` and the proposal's card-only columns (`rendered_hash`,
`respond_by`, `supersedes`, `expires_at`, `decided_at`) are dropped; the live-proposal index covers `approved` only, and
`card_text` stays as the record of what a bundle does (`sbrain trace`, the web cockpit's `/card/<id>`). The backup's data invariants are "no
idempotency key on two executions" and "no two live proposals for one dedup key". The execution-time recompute of
`bundle_hash` and `action_hash` (tamper detection for "execute what was approved") is gone; the params are still
re-parsed and the recipients re-derived for the executor, and a changed schema version still invalidates
(`action_spec_changed`).

### 9.3 The hands: channels and email — D-244

| Hand | Action types | Mechanism | Idempotency |
|---|---|---|---|
| Telegram (owner account) | `message.send`, `message.reply`, `message.read` (built: `telegram.message.send` with `topic_id` and `reply_to_msg_id`, D-271; `message.read` later) | `mtcute` on the owner's MTProto session (one shared client per process, D-269) | `random_id` = bytes 0–7 of the idem key; one attempt, no flood-wait or internal-error retry; reconcile by the capture stream, then `messages.getHistory` (the owner's message with the same text, never one another send recorded), after a settling window (D-271) [UNVERIFIED live] |
| Telegram (bot) | `notify_owner`, cards | our `fetch` client for the Bot API (`cockpit/telegram.ts`, no dependency; v2's draft said `grammy`, corrected by D-283) | message id per notification row |
| Slack | `message.send`, `message.reply`, `reaction.add` (built as `slack.*`, D-267) | user token, `chat.postMessage` / `reactions.add` as the owner | `client_msg_id` + a message `metadata` marker from the idem key; reconcile by the capture stream, then `conversations.history`/`.replies` (owner + the same text, links unwrapped, as a fallback; never a twin another send recorded, D-268), after a settling window; one attempt per write, no 429 retry (D-268) [UNVERIFIED: user-token support of both markers] |
| Email | `email.send`, `email.reply`, `email.archive`, `email.label` (built as `gmail.message.send`, `gmail.message.reply` and `gmail.thread.modify`, D-367; the two sends are messages to a person: a Writer draft and `message_send` only, D-334; a new email's subject is on its draft, migration 0047) | Gmail API with the owner's own OAuth client, one sign-in per account (`sbrain google login <label>`, D-364); IMAP/SMTP or JMAP for other providers (not built) | `Message-ID` `<sbrain.<key>@<domain>>` and an `X-Sbrain-Idem` header from the idem key; one attempt; reconcile by the capture stream, then `rfc822msgid:` and the Sent folder's headers, after a settling window (D-367) [UNVERIFIED live] |
| Calendar | `calendar.create`, `calendar.respond`, `calendar.move` (built as `calendar.event.create`, `calendar.event.respond` and `calendar.event.update`, D-367) | Google Calendar API, the same sign-in | create: the event id derived from the idem key (a second insert is a 409: the same event); update and respond set values; reconcile reads the event (D-367) [UNVERIFIED live] |
| WhatsApp (later) | `message.send` | owner's account via bridge; agents' own number via the existing Baileys adapter | bridge message id |
| Bridged networks (deferred, D-248) | `message.send` | Beeper Server or mautrix bridges | bridge transaction id |
| iMessage, SMS (deferred, D-248) | `message.send` | `imsg` on the Mac over SSH | lookup of the sent message in `chat.db` |
| GitHub | `github.*` | `gh` / REST | body marker `<!-- sbrain:idem:… -->` (built) |

**No send caps, no recipient restrictions (D-318, superseding D-271's cap).** The outbox sends every queued action
as soon as its turn comes: no per-network hourly cap, and no "existing conversations only" rule. A Telegram send goes
to any chat or user the owner's account can resolve; `slack.message.send` may name people
(`slack:<team>:<user id>[,<user id>…]`), and the executor opens (or reuses) their DM or group DM with
`conversations.open` (the app's `im:write` and `mpim:write` scopes, `deploy/slack/manifest.yaml`) before posting, with
the same idempotency marker and reconcile. The vendors' own limits stay: Telegram's FLOOD_WAIT / PEER_FLOOD and
Slack's 429 come back as a clean `not_sent`, never retried blindly. [ASSUMPTION: the owner accepts the account risk
of cold DMs and bursts from a personal Telegram account; see D-318.]

The Writer drafts in the owner's voice (EN/FR). *Amended by D-318:* its text goes out as written. There is no
containment check (no new dates, numbers or promises, D-38, D-174) anywhere: no draft check and redraft in the
runner or orch, no `containment:*` refusal or `proposal.containment_warning` at the gate. Step 2 uses
connector-prefixed types (plan H1; one cross-channel `message.send` is step 5).

*As built (D-333):* an agent gets the text of a message to a person from the Writer with the MCP tool
`message_draft` (`brief`, and `reply_to` an event id or `conversation` a conversation key; `redo_of` + `feedback` for
another version). The gate stores the draft in `message_drafts` (`gate/drafts.ts`: the text, its sha256, the thread
and its newest inbound message at that time) and orch runs the Writer step on it (`orch/writer.ts`). One draft per
slot (agent, activation, conversation, message replied to, idem): a crashed activation's re-run gets the stored draft
and the Writer is not called again. The Writer runs on Gemini only: an error fails the call and nothing else writes
the text (no plain draft, no Claude rung).

*As built (D-334):* `message_send({ draft_id, what?, why? })` sends a stored draft. The gate computes where it goes
from the draft (`gate/drafts.ts`): a reply to an event goes where that event is (`slack.message.reply` in the ask's
thread or at the top level of an unthreaded DM; `telegram.message.send` in the topic, quoting the ask outside a private
chat; `chat.send` in the sim thread), a new message to the conversation's top level (`slack.message.send`, which may
name people, `telegram.message.send`, `chat.send`). One action, idem from the draft's slot (agent, activation, slot):
the same draft sent twice, or by a crashed activation's re-run, goes once (crash point `gate.send.after_propose`). The
four message types carry `draft_id` next to `text`, and each executor refuses, before any provider call
(`NotSentError('not_a_writer_draft')`), a text whose sha256 (Slack: of the unescaped mrkdwn) is not the draft's
`text_hash`, or a draft that is gone (a forget). `params.text` stays: the own-echo match and the reconcilers read it.
Messages to the owner (`notify_owner`, cockpit replies, the brief) and GitHub text never go through the Writer.

*Two send modes (D-353, owner 2026-12-08).* The owner setting `send_mode` is `review` (the default: absent means
review, on the live instance too) or `auto`; the owner switches it with `/send review|auto` (Telegram, the web
cockpit) or `sbrain send-mode [review|auto]`. **Auto** is the D-334 path above: `message_send` queues at once.
**Review** is the one approval step the owner asked for, an explicit exception to D-315 and D-318: `message_send`
queues nothing and answers `{status: "awaiting_owner", draft_id, message}`; the draft becomes a review card
(`message_drafts.review = 'waiting'`, `gate/review.ts`) that orch posts to the owner (Telegram Main topic and the web
inbox, §11.2). A slot with a card is decided on its card only, whatever the mode is later (`message_send` again
answers `awaiting_owner`, `sent_by_owner` or `dropped_by_owner`). The owner's taps, from either surface, go through
one gate path under the draft's row lock (lock order: halt flag → thread → draft → proposal):

- **Send:** one proposal of the Writer's text, in a session of the draft's agent opened and closed in the same
  transaction (its tree: a revoked tree sends nothing), idem `review:<draft id>`; the card becomes `sent`. A second
  tap, a tap on the other surface, or the tap Telegram redelivers after a crash finds the card no longer `waiting` and
  queues nothing (crash points `gate.review.before_send` and `gate.review.after_send`).
- **Edit:** the owner's own text (a reply to the card in Telegram, the edit box on the web) is queued exactly as
  written (trimmed), skipping the Writer; it is stored as `final_text` with its sha256 `final_hash`, which the
  executors accept like `text_hash` (`assertWriterDraft`). The card becomes `edited`.
- **Redo:** the owner's feedback (a reply after tapping Redo, or the web's box) sends the card to the Writer:
  `redrafting`, and orch's `send.redraft` job runs `message_draft`'s redo on the draft with that feedback, in the draft's
  own session and slot; `replaceCard` then marks the card `superseded` (its buttons answer "replaced") and the next
  version's card waits, saying why.
- **Drop:** nothing is sent; the card becomes `dropped` and orch writes a note (`notes/<date>/send-<draft id>.md`,
  kind `send`), so the main agent learns it from its next pack and the curator merges it.

A newer inbound message on the thread of a waiting card sends it back to the Writer (`staleCardsTx`, in the normalize
transaction after `invalidateByInboundTx`, the same rule as at send time); so does a newer message that kills a send
the owner already queued. A Send that finds a newer inbound message under the thread's lock queues nothing and
redrafts. A tap while halted sends nothing and leaves the card waiting; it works after resume. There is no expiry.
Every Edit (the Writer's draft and the owner's text), Redo (the feedback) and Drop is a row of `send_lessons`: memory,
exported and imported, forgotten with its event, thread, person or fragments; the knowledge curator reads the day's
rows (§8.5).

*Quick answers, the one other writer (D-428, amends D-333; the session has every tool since D-438, and sends nothing
itself unless the owner's words ask it to).* On `/quick` (INTERFACE §11.1) a warm, tool-less Claude
session writes what the owner would say, in their voice, from the message, its conversation, the asker's profile and
the owner's memory files. It reaches a person only through the owner's Send tap on that answer: `gate/quickdraft.ts`
stores it as a `message_drafts` row (review `waiting`, activation `quick:<run id>`, one draft per answer, the model's
text and its hash, `seen_at` the thread's newest inbound message then), then the review card's own Send above runs:
the halt flag, the thread lock, `newer_inbound`, idem `review:<draft id>`, at most once. A changed text is an Edit. No
draft is stored while halted or when someone wrote in the thread after the answer; a quick draft never gets a Telegram
card of its own (`unpostedCards` skips the `quick:` activation). Slack replies and Telegram sends only: WhatsApp has no
executor (D-369), so those answers, and answers to a question asked in person, are copied by hand. Every other
message to a person still comes from the Gemini Writer.

### 9.4 The hands: web, credentials, payments — D-244

- **Browsing.** Agents use Claude Code's WebFetch and WebSearch and a Playwright MCP browser on the VPS. Sites that
  block datacenter IPs go through **Browser Use Cloud** (stealth browser, residential proxy, CAPTCHA solving,
  persistent profiles; about $0.06 per browser-hour plus $5/GB of proxy traffic) [R:stack-pivot]. High-value
  logged-in sites (Amazon, the bank, administrations) go through the **Mac's real Chrome** over CDP and Tailscale,
  with the owner's cookies and a residential IP [UNVERIFIED remote CDP setup]. **Deferred by D-248:** no Mac node for
  now; logged-in sites go through Browser Use Cloud's persistent profiles.
- **Credentials.** Bitwarden. The `bw` CLI with an unlocked session gives agents logins, passwords and TOTP codes;
  Bitwarden Agent Access (`aac run`) injects them as environment variables of a child process when it leaves preview.
  Injecting from code instead of pasting into the model's context keeps secrets out of transcripts and logs, which is
  tidiness, not a control. Email codes are read from the mailbox; SMS codes need a relay from the owner's phone.
- **Payments.** A **dedicated Revolut virtual card** with spending limits per period, per transaction and per merchant
  category, set through Revolut's API. Agents fill checkouts with it like a person would. Agent-payment networks (Visa
  Intelligent Commerce, Mastercard Agent Pay, Stripe Link) only serve registered platforms and are not usable by a
  self-hosted agent today [R:stack-pivot].
- **3-D Secure.** EU law (PSD2) requires the payer to authenticate some payments. When the bank asks, the executor
  posts one line to the owner ("Confirm 23.90 € at X in the Revolut app") and waits for the page to move on, up to
  10 minutes, then reports the payment as `unknown` and reconciles against the card's transactions. This is the one
  hand-off no code can remove.

### 9.5 Owner rules and asks — D-241

> **Amended by D-247, D-320:** for now there is **no `owner_rules` code**, and since D-320 (owner directive
> 2026-12-07) the charters no longer ask before buying: agents buy like they do anything else. The mechanism below is
> the design for when the owner adds rules.

Evaluation order for every action: **halt → schema → owner rules → execute**.

- `owner_rules` starts **empty**: every action executes.
- The owner adds rules in plain language to any agent ("show me email drafts before sending", "ask me above 200 €",
  "never post on LinkedIn"). The agent writes the rule's text and a compiled `match` (action type, channel, recipient,
  amount, scope); the owner sees the compiled match once.
- `ask` posts a card in the topic of the agent that submitted the action: what will happen, in three lines at most
  (§11.2). Buttons or a typed "yes / oui / go" approve it; the approval binds to the exact action shown and is used
  once. Editing the draft in the reply ("yes but say Thursday") makes the agent submit a new action.
- `block` refuses the action and tells the agent why, so it can choose another path.

*Amended by D-318 (owner directive 2026-12-07):* there are no approval cards. `action_submit`'s `ask`, the owner
setting `ask_actions`, the approve / reject / not-needed flow (Telegram buttons, the web `/card/<id>/decide` route,
`sbrain revoke approval`), the hash-bound single-use approvals, the pending-card TTL and the approval expiry
(`too_late`, `expirePending`, `expireApprovals`) are gone, and so is the `ask` effect above. Every proposal is queued
at once. The owner's controls on running work are the halt, the pause, session and tree revocation, and the case
paused-cards (Restart / Close; gone with the case pipeline, D-329). The proposal's card text stays as the record of what
the bundle does (trace, the web cockpit's read-only `/card/<id>`; the owner's `done` notification is no longer written,
D-330).

*Newer inbound at send (D-334).* A newer inbound message on a thread still kills an unstarted send on it
(`invalidateByInboundTx`, with the thread's lock). `message_send` takes the same lock and refuses with `newer_inbound`
and the new event ids when an inbound message reached the draft's thread after its `seen_at`; nothing is queued, and
the agent reads the new messages and asks for a redo (`message_draft` with `redo_of`), whose Writer input holds them. A
send already queued and then killed is picked up by the newer message's own inbound session, whose seed lists it under
`stopped_sends`. In review mode (D-353, §9.3) the same rule redrafts a waiting review card, and a Send tap checks it under
the thread's lock.

### 9.6 Executors, idempotency and at-most-once — D-23

As built (M1, D-163, D-166, D-167), unchanged:

- Executors are idempotent through `idem_key`, mapped to provider fields where they exist (§9.3).
- **At-most-once on ambiguous failure.** A timeout or error after a possible send makes the status `unknown`;
  `reconcile` checks the provider or the outbound capture stream. Found → `succeeded`; absent → `failed`, and the
  submitting agent decides what to do. **External effects are never retried blindly.**
- Actions whose whole effect is rows in our DB are `transactional`.
- Proposal dedup (`dedup_key`) means a crash re-run cannot create a duplicate action.
- *As built (D-258, D-318):* every action is auto: the claim (`queued → executing`, conditional) is its single use
  (crash point `gate.outbox.after_auto_checks`), with the same reconcile and `unknown` handling. A bundle that reconcile found `not_sent`
  is never re-queued: the case goes back to the CoS with `recheck.reason = not_sent`, and the owner's `done`
  notification says that nothing went out (INTERFACE §11, plan G5). *Amended by D-329, D-330:* with the case pipeline
  gone nothing re-proposes it and no `done` notification is written; the inbound session that proposed it is not run
  again. Telling the owner about a send that ended `failed` or `unknown` is the Writer path's (step 4b plan W7).
  *As built (D-335):* after each outbox pass, code writes one `system` notification per message to a person whose
  execution ended `failed` or `unknown` (keyed `send-outcome:<action>`, told once; a halt's or a newer message's stop is
  not reported there), naming the conversation and the draft, never the text. A send that went out is the agent's to
  report.

This matters more than in v1.1: with real sends and a payment card, a duplicate is a real cost.

### 9.7 Standing grants

Removed (D-239): with no default gate there is nothing to grant. Owner rules (§9.5) replace them.

### 9.8 Kill switch — D-24

As built (M0, M4, D-136, D-196, D-198, D-209, D-216, D-219), unchanged in substance:

- **`/halt`** in any Telegram topic, `sbrain halt` on the box: writes the sentinel `/run/sbrain/halt/HALT` first (no DB
  needed), then sets the flag. Every process watches the sentinel; the proxy refuses and aborts all model traffic,
  executors stop, registered children are killed. Measured: everything stops 13–65 ms after the sentinel, with the DB
  down.
- **`/pause`** starts no new activations; in-flight ones finish. The owner's own conversations still run (D-196).
  *As built (D-280):* under a halt the worker still claims the deterministic tasks (normalize, route; `notify` went with
  the case pipeline, D-329) and
  `telegram.reply`, which pushes a reply an agent already wrote to the owner's message (no model, no third party).
- **Resume** with `sbrain resume --confirm`, `/resume` in Telegram or the web cockpit's Resume button (D-322; all three
  call the same `resumeAll`: the DB flag first, the sentinel last): the owner gets one list of the inbound items the
  halt stopped (D-328; the paused cases and their Restart / Close went with the case pipeline, D-329). Only the owner
  restarts what a halt stopped (D-284 (3), (4)): a mission the halt stopped gets no review session (which would invite its owner to start it again),
  and an owner turn a halt killed is not run again after the resume: the owner gets a reply saying so where they
  wrote.
- *As built (D-258, plan G6; the case parts superseded by D-329):* a halt stops every approved bundle that still has a member not started, asked or auto.
  Its queued members become `cancelled` (execution error `cancelled:halted`), and orch
  parks its case `halted`, which becomes `paused` at the resume. Nothing queued before a halt runs after it unless the
  owner restarts the case. The halt report counts these bundles ("approved actions stopped"). *As built (D-284 (6)):*
  a send already claimed that the executor's own halt check refuses before anything goes out (D-268) is recorded
  `cancelled:halted` too, so its case is parked the same way instead of ending `failed`.
- *As built (D-259; the case parts superseded by D-329: no case is parked, paused or restarted, and the at-birth `seen`
  check is gone):* `propose` and `approve` hold a share lock on the halt flag row, so a halt that lands while one is
  in flight waits for it and then cancels what it queued. A drafting case whose proposal for its revision already
  exists is not parked (its propose job finds that proposal after the resume), and the owner cannot restart a paused
  case whose latest proposal has a member that ran or may have (`already_acted`): a new revision would decide, and key,
  the reply again. A bundle a halt or a newer message stopped after its reply went out ends the case `failed`, and the
  owner's `done` notification says what went out, then what did not and why.
- *As built (D-259; superseded by D-329, the check is deleted with the CoS step):* a case reply is also checked against
  the thread at birth. The CoS run records the thread events it
  saw; when the thread already holds a newer inbound message the CoS never saw, the gate stores the proposal and
  invalidates it at once (`newer_inbound`), nothing runs, and the case goes back to the CoS. A per-thread lock shared
  with the invalidation on ingest means the message is caught by one check or the other.
- *As built (step 4b, D-327, D-328):* inbound sessions replace cases on the dispatch path (ARCHITECTURE §7.8). Every send
  type names its thread from its params (`ActionSpec.threadKey`; `commitment.record` too), the gate stores it on the
  proposal, and a newer inbound message on that thread invalidates the unstarted actions of a session that answered an
  older one; the newer message gets its own inbound session, whose seed lists the stopped sends. A halt cancels a
  session's queued actions as it does any; the session itself, killed by the halt, is never run again, and after the
  resume one `system` notification lists the items it stopped. With the case pipeline deleted (D-329) there is no
  at-birth check until the Writer path checks newer inbound messages at send (plan commit 7); until then a newer
  message stops a reply only while it is still queued.
- *As built (step 2, D-273, D-274):* agent sessions are host processes with full tools, so "registered children are
  killed" means each session's whole process tree. A headless session leads its own process group; on halt
  `killTrees` (`core/proctree.ts`) SIGSTOPs every session's root and group, takes one `ps` snapshot for all of them
  (descendants and group members, SIGSTOPped), rescans if its 600 ms scan budget allows, then SIGKILLs the groups and
  every pid, and hands what belongs to another uid (`sudo` children, root-owned) to `sudo -n kill -KILL`. When a
  headless session's root exits, what is left in its group is killed at once, so nothing of it waits for a later halt.
  The owner's interactive `attach` TUI stays in the terminal's group, so its tree is walked without a group kill, and
  what it leaves behind after it exits is not reached. `attach` and `chat` run their own sentinel watchers, and `chat`
  kills its running turn on SIGHUP, SIGTERM and SIGINT. Not reached: a process that left both the tree and the group
  (a `setsid` daemon), containers, systemd units and cron jobs an agent created (§14). The halt drill measures a
  session's grandchild in a group of its own dying 8–19 ms after the sentinel. A Codex session's `codex app-server`
  child is registered the same way (D-301), and the drill also runs one mid-turn whose tool child is in a session of
  its own (`setsid`): reached through the tree while its parent lives, dead about 60 ms after the sentinel.

- *As built (usable MVP, D-428, D-434, D-438):* the quick answers' warm `claude -p` processes lead their own process groups
  and are registered as trees, so a halt kills them, and whatever their tools started, within the second without the
  DB; the pool reads the sentinel before every spawn, so nothing respawns under a halt, and nothing warms while halted
  (the page's warm-up asks find the sentinel). *D-439:* a connected project's Remote Control server
  (`sbrain remote <project>`, a supervisor outside serve) leads its own process group and is killed as a tree, its
  sessions, their tools and their `sbrain mcp` bridges with it, within its own sentinel watch's 250 ms poll, without the
  DB; it starts nothing while the sentinel is there and starts again after a resume. Under a halt the context hook
  writes nothing and the bridge's tools answer `halted` (the gate's check). A Knowledge conversation's reading (D-435) runs agy, whose
  child is registered the same way. The owner's Stop on a running turn is not a halt: it aborts
  that turn only (its session's tree is killed, its run ends with error `stopped`, the job ends done and is never run
  again), and everything else keeps running.

With root agents and a payment card, halt is the main remaining control, so its drill stays in the weekly selftest.

### 9.9 Self-escalation

Removed (D-239).

### 9.10 Budgets — D-25, D-104, D-315, D-316

**Agents have no token budget: they do the task they were given** (owner directive 2026-12-07, D-315). No session,
consult, mission, case tree, owner turn, attach or nightly run is capped in tokens; the ledger meters every call as
information (the trace, `runs.tokens`, the Lanes line of `sbrain status` and `/status`), never as enforcement. `sessions.budget_tokens` stays
in the schema, written 0 and read by nothing. **No lane reserve, no dollar cap, no concurrency cap of sbrain's
either** (D-316): a plan or codex account is used until its vendor refuses it, the API lanes are metered in dollars
as information only (the Console's and Cloud Billing's own limits are the owner's backstop), and a codex account runs
any number of sessions at once. Nothing else limits work either (D-323): no per-mode (code, deepcode, ultracode),
case-tree, consult, sender or source cap, no automatic pause on a spend burn. What this section keeps is metering:
the ledger, the lanes, `plan_windows` and `ledger.usd_micros`, all information.

*As built (D-345, step 4b):* the owner setting `rollover_ratio` (default 0.6) reads the ledger to decide when an owner
thread's next turn starts a fresh session from a part note (ARCHITECTURE §5.5). It is not a budget: nothing is
refused, cut or delayed, the conversation continues with its earlier parts summarised and its later turns whole; it
exists because a context filled past the ratio answers worse and ends in the engine's compaction.

**No size caps on what agents do, write or read** (D-319): an action's params are bounded only by the vendor's own
limits (Slack text 40 000, a GitHub body 65 536 less the idempotency marker, a title 256), never below them; a bundle
has no action count cap (its `seq` is a smallint); the record's `what`/`why`/`recommend` lines have any length (the
gate folds newlines to spaces); a commitment's text has no length cap; `memory_propose` has no per-session count and a
claim no evidence count cap; the MCP tools' arguments (`question`, `why`, `brief`, `type`, `text`, a search `query`)
have no length caps, and the endpoint takes bodies up to 32 MiB and batches of any size.

The ledger is the proxy's; since §16 step 4 every row names its lane and account, and codex turns and the API lanes
add rows to it (below).

*As built (D-303, step 4):* each codex turn adds one ledger row on its session (lane `codex`, provider `openai`,
`tokens` = the turn's total tokens as Codex reports them, no dollars: the ChatGPT plan bills it), so a session's
ledger sum counts its codex turns (information only, D-315); the codex poller writes each account's
windows to `plan_windows`. Both writers are in `llmproxy/` like the proxy's.

*As built (D-290, step 4):* every proxy ledger row carries the lane and account of the credential that served it.
A window Anthropic reports as refusing is checked per lane, on the session's own lane (402 `sbrain_plan_shed`; no
reserve below it, D-316). Calls on the Console key (`claude-api`) are settled in micro-dollars (`ledger.usd_micros`)
from the response usage and a price table (`llmproxy/prices.ts` [R:models §1.1]), information only: the
`lane_budgets` setting and the 402 `sbrain_spend_cap` refusal are gone (D-316). Gemini calls are priced
the same way from their `usageMetadata` ([R:models §1.3]; a model not in the table at Carbon's rate, a free-tier key at
list price), and a non-streaming Claude reply is settled from its JSON body (D-292).

### 9.11 Rule of Two

Removed (D-239).

### 9.12 Audit

`audit_log` records every action, execution, approval, rule change, halt and resume, with ids and short summaries.
It has no hash chain and is not append-only (D-239, D-323): migration 0028 dropped the chain's columns and triggers and
the append-only trigger, and `sbrain audit verify|head`, the monitor's daily verification, the backup manifest's
audit head and the restore test's and selftest's chain checks are gone. The trace (§13.1) is the way to answer "what
did the agents do yesterday".

---

## 14. Accepted risks

v1.1's threat model is withdrawn (D-239). What remains is a list of costs we accept knowingly, each with the cheapest
mitigation that keeps the system fast.

| Risk | Cost if it happens | Mitigation |
|---|---|---|
| An agent does something wrong in the owner's name (a bad reply, a wrong purchase) | an apology, a refund | the trace, the owner's `done` notifications, halt and revocation |
| A provider bans an account (Claude, Google, WhatsApp, LinkedIn, Discord) | a lost lane or channel | stay inside each vendor's terms (§12.1), one role per Claude account; no send caps (D-318: the owner accepts the risk) |
| A crash during an action | a duplicate or a lost action | the outbox and reconcile (§9.6); crash-point tests |
| A runaway agent burns the plan windows | the owner's own Claude work starves | the Lanes line of `sbrain status` and `/status` and alert 3 show it; the owner's pause and halt (no reserve, D-316) |
| The VPS is lost or wiped (root agents can do that too) | days of rebuild | nightly restic backups off the box, weekly restore test, `provision.sh` |
| 3-D Secure, account logins needing the phone | a tap from the owner | one-line ping, wait and reconcile (§9.4) |
| An external message tells an agent to do something | the agent might do it | none by design beyond the owner's rules and the trace; no prompt guard either (D-320) |
| The employer's rules on the employer's data | contractual, outside the system | the owner decides which work sources to connect (Q1, D-106) |
| Recording people without consent | legal | meeting capture keeps the consent requirement of the brief (A4) |
| An agent session starts something halt does not reach (a `setsid` daemon, a container, a systemd unit, a cron job, a leftover of an `attach` TUI that already exited) | work keeps running after a halt | halt kills each session's process tree and group, sudo children included, and a headless session's leftovers die with it (§9.8, D-273, D-274); stopping `sbrain.service` kills its whole cgroup; the owner cleans up the rest |
| An agent acts on the outside world directly (its Bash tool, `gh`, `curl`, a token it read) instead of through `action_submit` | no idem key, no exactly-once, no trace entry for that act | prompts tell agents to use `message_draft` and `message_send` for messages to people and `action_submit` for other actions (D-273, D-334); the outbox guarantees hold only for what goes through it |
| An agent writes sbrain's DB or files directly (it can read the DB URL) | corrupted state that the invariants no longer cover | none by design (D-241); backups and the restore test's data invariants notice some of it |

---

## Spec section map

See the map at the bottom of [ARCHITECTURE.md](ARCHITECTURE.md).
