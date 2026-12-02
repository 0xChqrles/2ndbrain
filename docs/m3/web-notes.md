# M3 · the web cockpit (issue #44): notes for the merge

Built on branch `m3-web` from the notifier foundation (3956b12). This file holds what the fork was asked not to edit
directly: the decision rows, the spec amendments, the owner's how-to, and what was left out.

## Decision rows (append to DECISIONS.md §18.2)

| D-200 | **The web cockpit, as built (M3, issue #44; amends §11.1, D-28's "web cockpit in P3", D-113's "PWA cockpit from M3").** A module of `sbrain serve` (`src/cockpit/web/`), server-rendered with `node:http`: no framework, no dependency, no client-side rendering, no build step. Pages: **Inbox** (every pending card with its full gate text and Approve / Reject / Not needed; held and window-waiting notifications with their time; recent decisions), **card**, **Threads** (every owner conversation: chat, attach, Remote Control, the cockpit's own), **thread** (readable Lead replies, reply box, end), **Controls** (status, focus, halt, push on this device, paired devices). Listens on **127.0.0.1:8792 by default** (`SBRAIN_WEB_HOST`/`SBRAIN_WEB_PORT`; `SBRAIN_WEB=off` turns it off) and is exposed with `tailscale serve`. On by default because loopback-only plus pairing means nothing is reachable until the owner both publishes it on the tailnet and pairs a device. `SBRAIN_COCKPIT_URL` is its public https origin | Off unless configured; a separate process; a JS framework | One process (D-113); loopback plus pairing is the safe default; server rendering keeps all escaping in one place | E | decided |
| D-201 | **Cockpit auth and CSRF (M3).** `sbrain cockpit pair` prints a one-time link `/pair?code=<32 random bytes>` valid 10 min; only the code's SHA-256 is stored (`web_pairing_codes`). A **GET never redeems** (link previews and prefetchers fetch links); the page posts a confirm form. Redeeming makes a `web_devices` row and a session cookie (32 random bytes, only its SHA-256 stored) that is `HttpOnly; SameSite=Strict; Path=/`, and `Secure` unless the request's Host is localhost (laptop development; behind `tailscale serve` the Host is the tailnet name). Every page but `/pair` and the static assets needs a live device. **Every POST** needs a same-origin `Origin` header (its host equals `Host`) and the device's form token (`_csrf` field, or `X-CSRF` for the push JSON), compared in constant time. `sbrain cockpit devices` lists devices; `sbrain cockpit revoke <id>` kills the cookie and the device's push subscriptions at once. **`needs_step_up` is CLI-only, now enforced by the gate for every non-CLI channel** (`approve()` and the execution re-check refuse `web` as they refused `telegram`), until the app has owner re-auth (a passkey, P3): the web shows no Approve button on such a card. This amends D-119's "approvable only from the CLI or the app" | Tailscale identity headers as auth; passwords; allowing step-up on the web | Pairing works without trusting proxy headers; the cookie is a bearer credential, so step-up actions keep the stronger channel | E | decided |
| D-202 | **Rendering in the cockpit (amends D-55 for the web surface).** All agent, sender and owner text is HTML-escaped by `src/cockpit/web/html.ts`; tags are only written by code. Card text is shown verbatim in a `<pre>`. Lead replies get a tiny markdown subset (paragraphs, line breaks, lists, fenced and inline code, bold, italic, headings as bold lines); **links stay text** (no anchor is built from content). CSP `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`; no inline script or style (one `/app.js`, one `/app.css`); `nosniff`, `no-referrer`, `X-Frame-Options: DENY`. A Lead turn in progress reloads the page with a meta refresh, not a script | A markdown library; clickable links | Zero dependencies and nothing for injected text to execute or load; D-113 makes confidentiality moot but not action safety | E | decided |
| D-203 | **Cockpit conversations run in serve (`lead.turn`).** Starting a conversation (`/threads`, pick `pl:<project>` and a mode) makes a thread (surface `app`, new) and a **presence session** (origin `web`, priority `owner`, budget 0, 8 h), stored as `threads.session_id`: while it is open the notifier's implicit `deep` (§11.3) holds everything else. Each owner message is a `messages` row plus a `lead.turn {thread_id, message_id}` job (2 attempts) that runs one turn as `sbrain chat` does: its own session (origin `web`, priority `owner`, 3M weighted tokens, 30 min), mirror fetch, read-only checkout under `<data dir>/checkouts` (removed after the turn and at boot), Claude Code with the owner tool set, the mode card validated and redone once, the L0 directives, the last 20 turns. The turn runner is a port (`OwnerTurnPort`), so tests use a fake; the live one needs the `claude-cli` Lead engine. Idempotent: a stored reply, or a newer owner message, ends a re-run. A failed turn shows "Ask again". Ending (or a presence session that ran out) closes the session and enqueues `thread.close` → the recap card | A long-lived Lead process per thread; keeping the session token to reuse it | Same path as `sbrain chat`; a token is never stored in plain text; per-turn sessions survive restarts | E | decided |
| D-204 | **Web push (RFC 8030/8291/8292) with `node:crypto` only.** A VAPID P-256 key pair made once at `<data dir>/web/vapid.json` (0600); ES256 JWT (`aud` = the push service's origin, 12 h, `sub` = `SBRAIN_WEB_PUSH_SUBJECT`, else `SBRAIN_COCKPIT_URL`, else `mailto:owner@sbrain.invalid`); `aes128gcm` payloads, checked byte for byte against RFC 8291 Appendix A. Subscriptions (`web_push_subscriptions`) are accepted only for known push services (FCM, Mozilla, Apple, Windows; https, default port), so a device can't make the server POST elsewhere. **Fan-out:** serve's notifier is Telegram first, then a push to every live device (best effort, never failing the delivery); with no bot configured the push is the delivery and records `delivered_at`; a skipped or already-delivered row pushes nothing. 404/410 delete the subscription. A push says "Decision" / "Needs you now" (interrupt, `Urgency: high`) plus the card's first line and links `/card/<id>`. A Lead's reply in a cockpit conversation is pushed directly ("pl:x replied"): it answers the owner's own message (§11.2's exemption), so it is not a notifier item | A push library (`web-push`); push as a notifier tier of its own | No dependency in a process that holds the gate; the notifier stays the only judge of what reaches the owner and when | E | decided |
| D-205 | **The Telegram "Open" button (amends D-55/§11.2 item 2, "callback buttons only").** When `SBRAIN_COCKPIT_URL` is set, an action card gets a third row with one URL button, `Open` → `<SBRAIN_COCKPIT_URL>/card/<proposal id>`, built by code from config and the card's uuid (never from content). The URL is our own tailnet origin; nothing else ever becomes a URL button. The replay harness sets no URL, so its card invariant (decision row + feedback row) is unchanged | No link; a link in the text | One tap from the phone notification to the readable card | E | decided |
| D-206 | **Not in M3's web cockpit.** Memory cards (recap Confirm all/Discard, own-tap claims) are still decided in Telegram (`decideRecap`/`decideClaim` take `telegram`/`cli`; the web channel's L0 timing needs its own rule); deciding on the web leaves the Telegram copy of the card with its buttons (a later tap there answers "Already decided"); no offline shell; no Remote Control session listing; owner sessions (`web`) are not closed by boot recovery, so a turn that died mid-run keeps the implicit `deep` until its 30-minute TTL | — | Scope: the issue's four items first | E | decided |

## Spec text to amend

- **INTERFACE.md §11.1**, the "Web cockpit" row: MVP ✔ from M3 (D-200): "Web cockpit (PWA) from M3: Inbox, card,
  Threads with reply, Controls; paired devices (D-201); web push (D-204). Tailscale Serve, server-rendered, no
  framework, CSP `default-src 'self'`. Passkey step-up, diff review, Memory review, Spend and Audit panes stay P3."
  Also the paragraph under the table: "The web cockpit's first slice arrives in M3 (D-113, D-200): reading long Lead
  replies and approving from the phone without Telegram. Step-up stays CLI-only until the passkey (P3)."
- **INTERFACE.md §11.2** item 2: append "Exception (D-205): the cockpit's own `Open` URL button, built by code from
  `SBRAIN_COCKPIT_URL` and the card id."
- **SECURITY.md §9.3** (channels table): add a row "Web cockpit | paired device cookie + per-device form token +
  same-origin Origin (D-201) | R1/R2 like Telegram; `needs_step_up` refused (gate-enforced for every non-CLI channel);
  `/halt`; focus (tightening)".
- **ARCHITECTURE.md §13.2** / docs/m0-runtime.md module table: "Cockpit (`src/cockpit/`, `src/cockpit/web/`): writes
  the delivery fields of `notifications`, and the `web_*` tables". Task list: `lead.turn {thread_id, message_id}`.
- **ROADMAP.md §15.6 M3** row: "PWA cockpit ✔ (#44)".

## Owner how-to

1. **Run it.** `sbrain serve` (or `scripts/dev up`) starts the cockpit on `127.0.0.1:8792`. On the laptop, open
   `http://localhost:8792` after pairing (step 3).
2. **Put it on the tailnet.** On the server: `tailscale serve --bg 8792` (HTTPS at `https://<host>.<tailnet>.ts.net`).
   Set `SBRAIN_COCKPIT_URL=https://<host>.<tailnet>.ts.net` for serve, so pairing links, Telegram "Open" buttons and
   push use it. [UNVERIFIED: the exact `tailscale serve` flags of the installed version; `tailscale serve --help`.]
3. **Pair the phone.** On the server: `sbrain cockpit pair`. Open the printed link on the phone (within 10 minutes)
   and tap **Pair**. `sbrain cockpit devices` lists devices; `sbrain cockpit revoke <id>` logs one out at once.
4. **Add to the home screen.** iPhone: Safari → Share → *Add to Home Screen*. Open it from the icon (standalone).
5. **Turn on notifications.** In the home-screen app: Controls → *Notify this device* → allow. On iPhone, web push only
   works from the home-screen app (iOS 16.4+). Apple may reject a VAPID subject on a `.invalid` domain
   [UNVERIFIED]; if pushes never arrive, set `SBRAIN_WEB_PUSH_SUBJECT=mailto:<an address you own>`.

## Merge notes

- Migration **0010_web.sql**; 0008 and 0009 are the other forks'. The branch has no 0008/0009 files (they were
  local placeholders while testing), so it only migrates once merged with them. `threads_surface_check` is replaced
  to add `app`.
- Shared files touched (additive): `src/orch/jobs.ts` (task `lead.turn`), `src/orch/start.ts` (its handler),
  `src/orch/support.ts` (`steps.ownerTurn?`), `src/orch/ports.ts` (`OwnerTurnPort`), `src/orch/threads.ts` (`Surface`
  adds `app`), `src/serve.ts` (`web`, `systemDir` options; the notifier is wrapped; `ownerTurn` port), `src/cockpit/
  cockpit.ts` (`cockpitUrl`), `src/cockpit/render.ts` (`openUrl`), `src/cockpit/telegram.ts` (`TgButton` gains an
  optional `url`), `src/cockpit/main.ts` (`sbrain cockpit pair|devices|revoke`), `src/cli/main.ts` (usage), and
  **`src/gate/gateway.ts`**: `needs_step_up` is refused for every channel but `cli`, at approve and at execution.
- The notifier port is wrapped in serve (`web.wrap(telegramNotifier)`). If another fork changes how serve builds the
  notifier, keep the wrapping last.
