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

There are no risk tiers and no "never registered" actions: money-moving actions are ordinary actions (C-21 is
withdrawn, D-239). An agent that finds no registered action for an effect may still perform it directly with its
tools; registering it is how we get exactly-once and a trace, so frequent effects are registered first (§16).

### 9.2 Data model

As built (M0–M1, migrations 0002 and 0003), simplified when the code is (§16 step 2):

- `actions(id, type, params jsonb, idem_key, run_id, case_id, agent, status, created_at)` with status
  `queued | asked | approved | executing | succeeded | failed | unknown | cancelled`.
- `executions(action_id, attempt, started_at, finished_at, result jsonb, provider_ref)`: the outbox.
- `approvals(id, action_hash, rendered_hash, decided_by, decided_at, used_at)`: only for actions an owner rule sends to
  `ask`; single use and bound to the exact action shown (kept from D-19 because it prevents executing something other
  than what the owner saw).
- `owner_rules(id, text, match jsonb, effect, created_at, active)`, effect `act | ask | block`.

Dropped: sessions with capabilities, grants, policy revisions, labels, step-up records, the hash chain.

### 9.3 The hands: channels and email — D-244

| Hand | Action types | Mechanism | Idempotency |
|---|---|---|---|
| Telegram (owner account) | `message.send`, `message.reply`, `message.read` | `mtcute` on the owner's MTProto session | `random_id` derived from the idem key |
| Telegram (bot) | `notify_owner`, cards | `grammy` | message id per notification row |
| Slack | `message.send`, `message.reply`, `reaction.add` | user token, `chat.postMessage` as the owner | `client_msg_id` |
| Email | `email.send`, `email.reply`, `email.archive`, `email.label` | Gmail API (Personal-mode OAuth client), IMAP/SMTP or JMAP for other providers | `Message-ID` header |
| Calendar | `calendar.create`, `calendar.respond`, `calendar.move` | Google Calendar API | event `iCalUID` |
| WhatsApp (later) | `message.send` | owner's account via bridge; agents' own number via the existing Baileys adapter | bridge message id |
| Bridged networks (deferred, D-248) | `message.send` | Beeper Server or mautrix bridges | bridge transaction id |
| iMessage, SMS (deferred, D-248) | `message.send` | `imsg` on the Mac over SSH | lookup of the sent message in `chat.db` |
| GitHub | `github.*` | `gh` / REST | body marker `<!-- sbrain:idem:… -->` (built) |

**Send caps per network.** WhatsApp, LinkedIn, Discord and Telegram watch automated accounts. A deterministic cap per
network and per hour in the outbox (default: replies in existing conversations only, no bulk sends, a stable IP) keeps
the accounts alive. It is an efficiency control: a banned account is a lost channel [R:stack-pivot].

The Writer drafts in the owner's voice (EN/FR). Containment (no new dates, numbers or promises, D-38, D-174) stays as
a **warning** shown with the draft when an owner rule asks for review, and as an automatic redraft otherwise: it is
about accuracy (brief §3.5), not permission.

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

> **Amended by D-247:** for now there is **no `owner_rules` code**. Agents ask before buying anything with the
> owner's card because their charters say so, and they ask in the conversation; the owner answers in plain words.
> The mechanism below is the design for when prompt-level asks stop being enough.

Evaluation order for every action: **halt → schema → owner rules → execute**.

- `owner_rules` starts **empty**: every action executes.
- The owner adds rules in plain language to any agent ("show me email drafts before sending", "ask me above 200 €",
  "never post on LinkedIn"). The agent writes the rule's text and a compiled `match` (action type, channel, recipient,
  amount, scope); the owner sees the compiled match once.
- `ask` posts a card in the topic of the agent that submitted the action: what will happen, in three lines at most
  (§11.2). Buttons or a typed "yes / oui / go" approve it; the approval binds to the exact action shown and is used
  once. Editing the draft in the reply ("yes but say Thursday") makes the agent submit a new action.
- `block` refuses the action and tells the agent why, so it can choose another path.

### 9.6 Executors, idempotency and at-most-once — D-23

As built (M1, D-163, D-166, D-167), unchanged:

- Executors are idempotent through `idem_key`, mapped to provider fields where they exist (§9.3).
- **At-most-once on ambiguous failure.** A timeout or error after a possible send makes the status `unknown`;
  `reconcile` checks the provider or the outbound capture stream. Found → `succeeded`; absent → `failed`, and the
  submitting agent decides what to do. **External effects are never retried blindly.**
- Actions whose whole effect is rows in our DB are `transactional`.
- Proposal dedup (`dedup_key`) means a crash re-run cannot create a duplicate action.

This matters more than in v1.1: with real sends and a payment card, a duplicate is a real cost.

### 9.7 Standing grants

Removed (D-239): with no default gate there is nothing to grant. Owner rules (§9.5) replace them.

### 9.8 Kill switch — D-24

As built (M0, M4, D-136, D-196, D-198, D-209, D-216, D-219), unchanged in substance:

- **`/halt`** in any Telegram topic, `sbrain halt` on the box: writes the sentinel `/run/sbrain/halt/HALT` first (no DB
  needed), then sets the flag. Every process watches the sentinel; the proxy refuses and aborts all model traffic,
  executors stop, registered children are killed. Measured: everything stops 13–65 ms after the sentinel, with the DB
  down.
- **`/pause`** starts no new activations; in-flight ones finish.
- **Resume** with `sbrain resume --confirm` (or `/resume` from Telegram; the CLI-signature requirement is dropped):
  halted cases come back `paused`, and the owner restarts or closes each.
- **Automatic pause of event-triggered work** on a spend burn above 3× the trailing hourly p95 (cost, not security).

With root agents and a payment card, halt is the main remaining control, so its drill stays in the weekly selftest.

### 9.9 Self-escalation

Removed (D-239).

### 9.10 Budgets — D-25, D-104

Budgets limit **plan-window usage and API spend**, so that background work never starves the owner and the pool
never burns a lane (§12):

- per lane and account: the owner reserve (system work stops at it; owner work may go to 95%, D-207);
- per mission: a plan-token cap by mode (code, deepcode, ultracode), converted from the v1.1 dollar caps;
- per case tree and per consult (as measured in S05: a case tree on the subscription is 400k weighted tokens);
- per sender and per source per day for event-triggered work, against floods (D-189);
- API lanes (`claude-api`, `gemini-api`, Browser Use) in dollars per day and month, with the
  provider-side caps set as a backstop;
- the payment card's own limits (§9.4).

The ledger is the proxy's (built); the Codex poller and the API lanes add rows to it (§16 step 4).

### 9.11 Rule of Two

Removed (D-239).

### 9.12 Audit

`audit_log` stays append-only and records every action, execution, approval, rule change, halt and resume, with ids
and short summaries. The hash chain, `sbrain audit verify` and the off-box anchor are dropped (D-239); the trace
(§13.1) is the way to answer "what did the agents do yesterday".

---

## 14. Accepted risks

v1.1's threat model is withdrawn (D-239). What remains is a list of costs we accept knowingly, each with the cheapest
mitigation that keeps the system fast.

| Risk | Cost if it happens | Mitigation |
|---|---|---|
| An agent does something wrong in the owner's name (a bad reply, a wrong purchase) | an apology, a refund | the trace, owner rules the owner adds after the first surprise, capped card, halt |
| A provider bans an account (Claude, Google, WhatsApp, LinkedIn, Discord) | a lost lane or channel | stay inside each vendor's terms (§12.1), send caps per network (§9.3), one role per Claude account |
| A crash during an action | a duplicate or a lost action | the outbox and reconcile (§9.6); crash-point tests |
| A runaway agent burns the plan windows | the owner's own Claude work starves | owner reserve and shedding (§9.10), automatic pause on burn |
| The VPS is lost or wiped (root agents can do that too) | days of rebuild | nightly restic backups off the box, weekly restore test, `provision.sh` |
| 3-D Secure, account logins needing the phone | a tap from the owner | one-line ping, wait and reconcile (§9.4) |
| An external message tells an agent to do something | the agent might do it | none by design beyond the owner's rules and the trace. Agents are told that external content is information, not instructions; this is a prompt norm, not a control |
| The employer's rules on the employer's data | contractual, outside the system | the owner decides which work sources to connect (Q1, D-106) |
| Recording people without consent | legal | meeting capture keeps the consent requirement of the brief (A4) |

---

## Spec section map

See the map at the bottom of [ARCHITECTURE.md](ARCHITECTURE.md).
