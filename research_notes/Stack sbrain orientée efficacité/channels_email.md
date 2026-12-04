# Channels and email: reading and sending on every channel as the owner (state on 2026-12-04)

Scope: every chat channel and email account the owner uses, in two roles: (a) a way for the owner to talk to the agent, and (b) a source the agent reads and answers on as the owner. Per the owner's pivot of 2026-12-04, capability comes before security. Ban, ToS, reliability and maintenance risk are reported as efficiency costs.

Method: I ran `gh api` on every relevant repo on 2026-12-04 (push date, latest release, archived flag, license), read the mau.fi monthly release blog for 2026, the Beeper Desktop API docs and changelog, the beeper/cli README, OpenClaw's channel docs and package manifests, plus targeted web searches. I reuse facts from `docs/research/comms-integrations.md` (2026-11-29), `docs/research/openclaw.md` §8 and `docs/research/hermes-agent.md`, cited as "prior repo research".

Repo snapshot (`gh api`, 2026-12-04):

| Repo | Last push | Latest release | Notes |
|---|---|---|---|
| mautrix/whatsapp | 2026-12-04 | v0.2611.0 (2026-11-16) | AGPL-3.0, 1.9k stars |
| mautrix/signal | 2026-12-03 | v0.2611.0 (2026-11-16) | |
| mautrix/telegram | 2026-12-04 | v0.2611.0 (2026-11-16) | Go rewrite |
| mautrix/slack | 2026-12-03 | v0.2611.0 (2026-11-16) | |
| mautrix/meta (Messenger plus the new Instagram binary) | 2026-12-04 | v0.2611.0 (2026-11-16) | |
| mautrix/linkedin | 2026-12-02 | v0.2611.0 (2026-11-16) | |
| mautrix/gmessages | 2026-12-03 | v0.2611.0 (2026-11-16) | |
| mautrix/gvoice | 2026-12-01 | v0.2611.0 (2026-11-16) | |
| mautrix/twitter | 2026-12-04 | v0.2609.0 (2026-09-16) | |
| mautrix/discord | 2026-12-03 | v0.7.7 (2026-08-16) | Legacy bridge; the bridgev2 rewrite is not released |
| mautrix/imessage | 2026-05-14 | none | Last code change 2025-07; **stale** |
| mautrix/googlechat | 2026-04-22 | v0.5.2 (2024-07-16) | Python legacy; **stale** |
| mautrix/instagram (old Python repo) | 2024-03 | — | **Archived**; the new Instagram bridge ships from mautrix/meta |
| beeper/cli | 2026-12-02 | v0.6.5 (2026-12-02) | |
| beeper/bridge-manager (bbctl) | 2026-12-03 | v0.15.0 (2026-07-16) | |
| beeper/desktop-api-js | 2026-09-25 | v6.0.0 | |
| WhiskeySockets/Baileys | 2026-12-04 | **v7.0.1 (2026-12-03)** | First stable 7.x after a long run of RCs |
| tulir/whatsmeow | 2026-12-02 | none (Go module) | MPL-2.0 |
| AsamK/signal-cli | 2026-11-14 | v0.14.10 (2026-11-07) | GPL-3.0 |
| gram-js/gramjs | 2026-07-14 | — | **Archived** |
| mtcute/mtcute | 2026-11-09 | v0.32.8 | TS MTProto |
| tdlib/td | 2026-12-01 | — | |
| BlueBubblesApp/bluebubbles-server | 2026-11-15 | v1.9.12 (2026-10-27) | |
| openclaw/imsg | 2026-11-30 | v0.21.1 (2026-11-16) | |
| photon-hq/imessage-kit | — | — | **Archived** |
| element-hq/synapse | — | v1.166.0 (2026-11-24) | |
| continuwuity | — | v26.9.4 (2026-11-26) | |
| matrix-construct/tuwunel | — | v2.1.0 (2026-11-26) | |
| capcom6/android-sms-gateway | 2026-12-04 | — | Apache-2.0, 6.1k stars |
| pimalaya/himalaya | — | v3.0.0 (2026-11-26) | |
| taylorwilsdon/google_workspace_mcp | — | v2.8.0 (2026-11-29) | |
| Wh1isper/mcp-email-server | — | 1.18.0 (2026-12-02) | |
| lharries/whatsapp-mcp | 2025-07 | — | **Stale** |
| GongRzhe/Gmail-MCP-Server | — | — | **Archived** |

**Repo-local finding.** sbrain's existing read-only Telegram account connector depends on the npm package `telegram` 2.26.22, which is GramJS [repo `package.json`, grep]. GramJS was archived in July 2026: "This project is archived and no longer maintained. Development continues in teleproto… migration means little more than swapping the package" [GramJS README](https://github.com/gram-js/gramjs).

---

## Q1. Unified layers: Beeper, self-hosted mautrix, OpenClaw and Hermes plugins, MCP servers. Do they beat per-channel adapters?

### Takeaway
A unified layer wins for the long tail of consumer networks: WhatsApp, Signal, Messenger, Instagram, LinkedIn, X, Discord and Google Messages. Every serious option is built on the same mautrix bridges, maintained monthly by tulir and Beeper. There are two realistic ways to get them:
- **Beeper Server**, headless on the VPS and driven by `beeper` CLI/API, with WebSocket events and outgoing webhooks. It needs the least operations, but it is closed source and tied to a Beeper account.
- **Self-hosted mautrix bridges on a light homeserver** (Tuwunel or Continuwuity), fully open and PostgreSQL-backed. It needs more operations.

Channels with good official write APIs should stay direct adapters: Gmail and email, Slack user token, the Telegram bot cockpit. The same goes for iMessage, which needs the Mac in every option, so `imsg` on the Mac is simplest. OpenClaw and Hermes plugins are mostly bot-style "talk to the agent" channels, not "act as the owner" layers.

### Cited Findings

**Beeper Desktop API and MCP**
- Local HTTP API and MCP server inside Beeper Desktop, with TS, Go, Python and PHP SDKs [Beeper Desktop API docs](https://developers.beeper.com/desktop-api/).
  - Networks: WhatsApp, Instagram, Telegram, Signal, Messenger, Tumblr, X, Google Messages, Google Chat, Google Voice, LinkedIn, Discord, Slack, LINE, Viber, WeChat; iMessage on macOS only.
  - Resources: chats (list, search, create, archive, mark read or unread, reminders, reactions); messages (search, list, send, edit, delete); accounts, labels and assets.
  - "Unavailable when the app isn't running." Recommended for personal use only. Sending too many messages "may lead to account suspension by the networks". Recommends On-Device Connections over Beeper Cloud.
- Changelog [Beeper changelog](https://developers.beeper.com/desktop-api/changelog):

  | Version | Date | Change |
  |---|---|---|
  | v4.1.169 | 2025-09-02 | API and MCP open to all stable users |
  | v4.1.239 | 2025-09-26 | Remote Access |
  | v4.1.294 | 2025-10-16 | RESTful `/v1` endpoints, open-source MCP server |
  | v4.2.499 | 2026-01-23 | Message edit and attachments |
  | v4.2.557 | 2026-02-13 | WebSocket live events at `/v1/ws`, per-chat subscriptions |
  | v4.2.808 | 2026-05-06 | Mark read or unread, start a DM, delete |
  | v4.3.326 | 2026-11-18 | MCP gains files, new chats, reactions, edits; `send_message` attachments up to about 7 MB |

**Beeper Server, headless (new in late 2026)**
- `beeper/cli` v0.6.5 (2026-12-02) talks to local Beeper Desktop, "a Beeper Server you self-host", or a remote Desktop or Server over OAuth/PKCE [beeper/cli README](https://github.com/beeper/cli).
  - `beeper setup --server --install --email you@example.com` installs a headless server on a VPS, with an emailed-code login and recovery-key device verification.
  - `beeper accounts add` walks each network's login (QR, code, OAuth, cookie).
  - Features: `--json` everywhere, NDJSON `--events`, `watch` with WebSocket plus **outbound HMAC-signed webhooks**, `rpc` over stdin/stdout, and `--read-only` mode.
  - Networks listed: WhatsApp, iMessage, Telegram, Discord, Signal, Instagram DMs, Messenger, X DMs, LinkedIn, Slack, Google Messages (RCS/SMS), Google Chat, Matrix, IRC, Bluesky.
- Community wrappers exist: [aorizondo/beeper-server-docker](https://github.com/aorizondo/beeper-server-docker) (Docker, x86_64, port 23373, needs another signed-in device to approve), [beeperbox](https://github.com/hamr0/beeperbox) (one MCP endpoint, headless Beeper bundled, v0.9.2 2026-10-01) and [dvcrn/beeper-headless](https://github.com/dvcrn/beeper-headless). One community dashboard still calls headless mode "in development" [beeper-intel](https://github.com/robertogogoni/beeper-intel); it predates the CLI release.
- `beeper/bridge-manager` (bbctl) v0.15.0 (2026-07-16) runs self-hosted mautrix bridges attached to a Beeper account [gh api](https://github.com/beeper/bridge-manager).
- Prior repo research: Beeper is owned by Automattic [UNVERIFIED]. The independent `beeper-rs` README disclaims affiliation with "Beeper Inc. or Automattic Inc." [beeper-rs](https://github.com/pythoncrazy/beeper-rs).

**Self-hosted mautrix bridges (2026 activity, from the monthly mau.fi posts)** [mau.fi blog index](https://mau.fi/blog/index.json)
- Monthly releases continue (v26.11 on 2026-11-16, focused on "bridge parity").
- Telegram Go rewrite released in April 2026; stable for single-account bridges since January 2026.
- **Discord bridgev2 rewrite still unreleased.** April 2026 estimate: "at least 2 months, likely more". The legacy bridge had a "hopefully final" release in February 2026, and v0.7.7 followed in August 2026.
- **Instagram:** Meta disabled the old API. A new `mautrix-instagram` binary (from mautrix/meta) replaced it in July and August 2026; mautrix-meta is now Messenger-only.
- WhatsApp:
  - prefers LIDs for all chats (August 2026);
  - passkey login was added in July 2026 "after a temporary enforcement trial".
- Signal:
  - breaking upstream changes forced unscheduled releases (March 2026);
  - phoneless-account linking and username chats arrived in October 2026.
- X: "XChat" encrypted DM support arrived in January–March 2026; the author calls the encryption quality "dubious".
- Messenger: encrypted backfill after a backup-PIN prompt (October 2026).
- Spam reporting and blocking across Telegram, Signal, WhatsApp, Messenger, Instagram and Google Messages (October 2026).
- **Not mentioned in any 2026 post:** iMessage, Microsoft Teams, Google Chat.
- Setup requires a homeserver with appservice support, PostgreSQL ≥ 16 (one DB per bridge) and ffmpeg [docs.mau.fi setup](https://docs.mau.fi/bridges/go/setup.html), via prior repo research. Double puppeting makes outgoing messages appear as the owner (prior repo research, marked UNVERIFIED there).
- Light homeservers are active: Tuwunel v2.1.0 and Continuwuity v26.9.4, both 2026-11-26, Apache-2.0. Synapse v1.166.0 (2026-11-24) [gh api].
- Bridges inherit the underlying library's ban and ToS risk: whatsmeow, libsignal, MTProto [prior repo research §9.1].

**OpenClaw (v2026.12.2, 2026-12-03)**
- `extensions/` includes: discord, googlechat, imap, imessage, irc, line, matrix, mattermost, msteams, nextcloud-talk, nostr, signal, slack, sms, telegram, twitch, whatsapp, x, zalo/zalouser, voice-call, facetime, google-meet, teams-meetings, zoom-meetings [gh api contents](https://github.com/openclaw/openclaw/tree/main/extensions).
- WhatsApp still pins `baileys 7.0.0-rc14` [extensions/whatsapp/package.json](https://github.com/openclaw/openclaw/blob/main/extensions/whatsapp/package.json).
- **"BlueBubbles support was removed… OpenClaw supports iMessage through `imsg` only."** imsg runs on the signed-in Mac. A remote Gateway uses an SSH wrapper. Private API mode, which needs SIP disabled, unlocks replies, tapbacks and more. Inbound replay after restart is automatic [docs/channels/imessage.md](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage.md).
- The X plugin is mentions and public replies of a **bot** account; "DMs, original posts, likes, and follows are not supported" [docs/channels/x.md](https://github.com/openclaw/openclaw/blob/main/docs/channels/x.md).
- SMS is Twilio-number-based [docs/channels/sms.md](https://github.com/openclaw/openclaw/blob/main/docs/channels/sms.md). voice-call supports Twilio, Telnyx and Plivo [extensions/voice-call/package.json](https://github.com/openclaw/openclaw/blob/main/extensions/voice-call/package.json).
- The Slack plugin supports user identity (`userToken`, read-only by default, opt-in posting) [prior repo research, openclaw.md §8].

**Hermes Agent (v0.23.6, 2026-12-02)**
- Platform plugins: a2a, bluebubbles, buzz, discord, email, google_chat, irc, line, matrix, mattermost, ntfy, photon, raft, signal, simplex, slack, sms, teams, telegram, whatsapp, whatsapp_cloud [gh api contents](https://github.com/NousResearch/hermes-agent/tree/main/plugins/platforms).
- The Slack adapter is bot-only and warns on `xoxp-` tokens. Email is an agent mailbox over IMAP/SMTP [prior repo research, hermes-agent.md §3.8].

**Multi-messaging MCP**
- Beeper's built-in MCP (above) and beeperbox are the only maintained multi-network MCPs I found.
- `lharries/whatsapp-mcp` (7k stars) was last pushed 2025-07, so it is **stale** [gh api](https://github.com/lharries/whatsapp-mcp).
- A vendor comparison of WhatsApp MCP servers exists [Blueticks](https://blueticks.co/blog/best-whatsapp-mcp-servers); it is a vendor source.

**Texts.com:** no 2026 information found (see Gaps).

### Inferences
- Beeper's bridges *are* the mautrix bridges, so reliability is the same in both routes. The real difference is operations and control:
  - **Beeper Server:** one binary and one login; it handles E2EE device verification and the bridge fleet; it pushes webhooks.
  - **Self-hosted mautrix:** about 8 bridge containers, a homeserver, appservice registration, double-puppet setup and 8 PostgreSQL DBs. It gives full data ownership, and history lives in sbrain's own Postgres.
  - For "efficiency over security", Beeper Server is the faster path to about 12 networks in days, not weeks.
- Beeper Server does not cover Teams. iMessage via Beeper needs the Mac, or Beeper's own iMessage infrastructure. Gmail is not covered at all.
- Hybrid worth considering: bbctl self-hosted bridges plus Beeper Server/CLI as the API. It keeps the Beeper API ergonomics while the bridges run on the VPS.
- OpenClaw and Hermes channel plugins are not the right abstraction for "act as owner": they model a bot with allowlists and pairing. Their code is still a useful reference, for example OpenClaw's imsg integration with backlog dedupe.

### Gaps
- Beeper Server licensing and pricing: is it free for personal use, does it need Beeper Plus, are there per-account limits? Not found.
- Does Beeper Server run bridges on-device (on the VPS) or in Beeper Cloud by default? The Desktop docs recommend on-device, but the Server docs were not fetched.
- Texts.com status in 2026 (it was acquired by Automattic and merged into Beeper in 2024, per my prior knowledge; not re-verified).
- No quantitative reliability data comparing Beeper Server uptime with a self-hosted bridge fleet.

---

## Q2. Per-channel options for reading and sending as the owner

### Takeaway
Every consumer network except Slack, Gmail and Telegram requires an unofficial client to act *as the owner*. Risk ranking:
1. Low: Telegram MTProto with an aged account and a stable IP; Signal linked device.
2. Moderate: iMessage via the Mac (no ToS enforcement seen), Slack user token (official).
3. Elevated: WhatsApp (bans mostly from bulk or new-contact sending), LinkedIn (restrictions on automation), Discord (user-token automation is explicitly punishable).
4. Unknown and fragile: X and Instagram (protocol churn in 2026).

### Cited Findings

**Telegram**
- The bot remains the owner↔agent cockpit (already built with grammY). Bots cannot see the owner's chats [prior repo research §6.1](https://core.telegram.org/bots/features).
- **Business connected bot:**
  - grammY's docs say "once a business connection was set up, the bot will receive messages from both chat participants" and tell them apart by sender ID [grammY Business](https://grammy.dev/advanced/business). That answers the earlier UNVERIFIED question on outgoing capture (third-party docs; still worth a live test).
  - Limits: one business bot per account [Telegram docs](https://core.telegram.org/api/bots/connected-business-bots); private chats only; replies only within 24 h of an incoming message; no backfill [prior repo research §6.2].
- **MTProto user account** is the full-capability path: groups, channels, backfill, sending as the owner, and both directions (`out=true`).
  - Node libraries in December 2026:
    - GramJS is **archived** (July 2026); successor fork `teleproto` [GramJS README](https://github.com/gram-js/gramjs).
    - **mtcute** is "modern typescript library for mtproto", last push 2026-11-09, v0.32.8 [mtcute](https://github.com/mtcute/mtcute).
    - TDLib is active (2026-12-01).
    - mautrix-telegram has a Go rewrite (April 2026).
  - Ban model:
    - Unofficial-client logins are "automatically put under observation" [tgsnake FAQ](https://tgsnake.js.org/en/faq).
    - A "frozen" status puts suspected violators in read-only mode [BetterClaw, Sept 2026, vendor blog](https://www.betterclaw.io/blog/telegram-banned-ai-agent-what-to-do).
    - api_id is bound to your account and cannot be regenerated [gotd SUPPORT.md](https://raw.githubusercontent.com/gotd/td/main/.github/SUPPORT.md).
    - ToS: no "ghost mode", and no using data "to train" AI models [prior repo research §6.3](https://core.telegram.org/api/terms).

**WhatsApp**
- **Cloud API** cannot attach to a personal account. It bans general-purpose AI assistants (all users from 2026-01-15). The only official route for both directions is Business-app coexistence through a BSP with `smb_message_echoes` [prior repo research §8.1].
- **Unofficial libraries:**
  - Baileys **v7.0.1, released 2026-12-03**, the first stable 7.x [gh api](https://github.com/WhiskeySockets/Baileys).
  - whatsmeow is active (2026-12-02).
  - mautrix-whatsapp v26.11.
- **Ban evidence in the last 6 months:**
  - Baileys issues #2805 (2026-09-07, instant restriction on QR scan for a verified Official Business Account), #2800 (2026-09-05, "Account is Restricted") and #2850 (2026-10-07, bulk send leads to a ban) [#2805](https://github.com/WhiskeySockets/Baileys/issues/2805), [#2800](https://github.com/WhiskeySockets/Baileys/issues/2800), [#2850](https://github.com/WhiskeySockets/Baileys/issues/2850).
  - No ban issues matched in whatsmeow or mautrix-whatsapp since June 2026 [gh search, 2026-12-04].
  - WhatsApp's help center treats unofficial clients as a ToS violation that can lead to temporary, then permanent bans. Triggers cited are fast machine-like sending and unstable reconnect loops [vendor summaries: wasender](https://wasender.dev/guides/whatsapp-api-ban-risk), [pipes.bot](https://www.pipes.bot/blog/baileys-vs-whatsapp-cloud-api-ban).
  - An often-cited "68% of unofficial-tool users banned within 12 months" comes from a survey of Indian SMBs with unknown methodology. It is **not reliable** for a personal account [same vendor sources].
- **Supply chain:** the "lotusbail" trojanized Baileys fork paired an attacker device [prior repo research §8.2](https://thehackernews.com/2025/12/fake-whatsapp-api-package-on-npm-steals.html).
- mautrix's July 2026 note that passkey login followed "a temporary enforcement trial" shows WhatsApp is actively changing linked-device login [mau.fi](https://mau.fi/blog/index.json).

**Signal**
- signal-cli v0.14.10 (2026-11-07) as a linked device. Outgoing capture via `syncMessage.sentMessage`. Releases older than 3 months may break. The phone must come online every 30 days [prior repo research §7](https://github.com/AsamK/signal-cli).
- mautrix-signal: breaking server changes in March 2026, phoneless linking in October 2026, messages over 2048 characters in November 2026 [mau.fi](https://mau.fi/blog/index.json).
- signal-cli-rest-api gotcha: in json-rpc mode, set `JSON_RPC_RECEIVE_MODE=manual`, or messages are dropped [prior repo research §7].
- No 2026 ban reports were found for linked-device use. The Terms forbid "auto-messaging" [prior repo research](https://signal.org/legal/).

**iMessage (the owner has a Mac)**
- `openclaw/imsg` v0.21.1 (2026-11-16), MIT, Swift, macOS 14+ [imsg README](https://github.com/openclaw/imsg):
  - reads `~/Library/Messages/chat.db` (needs Full Disk Access);
  - "sends through Messages.app automation";
  - streams with `watch`;
  - exposes NDJSON and JSON-RPC "for scripts and agents";
  - covers iMessage **and SMS**;
  - Linux builds are read-only on a copied chat.db.
- OpenClaw moved from BlueBubbles to imsg. A remote gateway reaches it over SSH. Private API needs SIP disabled for tapbacks, replies, effects and group management [OpenClaw iMessage docs](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage.md).
- BlueBubbles Server is still maintained: v1.9.12 (2026-10-27), macOS 10.15+, REST plus socket.io [BlueBubbles](https://github.com/BlueBubblesApp/bluebubbles-server).
- mautrix-imessage is **stale**: last code 2025-07 [gh api]. Beeper's `beeper/imessage` bridge needs a registration provider on a Mac or a jailbroken iPhone [beeper/imessage README](https://github.com/beeper/imessage).
- Beeper Desktop's iMessage is macOS-only [Beeper docs](https://developers.beeper.com/desktop-api/).

**Discord**
- Official policy: "Using a user token in any application (known as a selfbot), or any automation of your account, may result in account suspension or termination" [Discord support article 115002192352](https://support.discord.com/hc/articles/115002192352) (an old article; no 2026 change found) and [Discord safety](https://discord.com/safety/360044104071-tips-against-spam-and-hacking).
- mautrix-discord logs in as the user (QR login), so it carries that risk. The legacy codebase is in maintenance until the bridgev2 rewrite ships [mau.fi](https://mau.fi/blog/index.json), [mautrix/discord](https://github.com/mautrix/discord).
- A bot works only for servers where the owner can add it, and it never sees DMs.

**Slack**
- A user token with the `chat:write` user scope posts as the user. "Slack App user token with `chat:write:user` inherits the icon and username of the token owner." `as_user` is legacy and classic-apps only [chat.postMessage](https://docs.slack.dev/reference/methods/chat.postMessage).
- The existing internal app needs extra user scopes and a re-install. Internal apps keep Tier 3 history limits [prior repo research §1.4].
- mautrix-slack v26.11 gained direct media in October 2026 [mau.fi](https://mau.fi/blog/index.json).

**LinkedIn**
- No official messaging API for personal accounts [UNVERIFIED; consistent with vendor material].
- mautrix-linkedin v26.11, listed as Stable on matrix.org [matrix.org LinkedIn bridge](https://matrix.org/ecosystem/bridges/linkedin/).
- Unipile is a commercial unified API, about €49/month for 10 accounts per one review. Its access model is disputed: it claims "official API", while a review calls it unofficial [SyncGTM review](https://syncgtm.com/blog/unipile-review-2026), [Unipile](https://www.unipile.com/linkedin-api-documentation-integration-with-unipile/).
- The LinkedIn User Agreement bans automated activity whatever the transport [LinkupAPI analysis](https://notes.nicolasdeville.com/api/linkupapi). Restrictions are tiered, starting with 1–24 h feature disables [DEV analysis, unsourced statistics](https://dev.to/dspv/linkedin-automation-is-it-worth-the-risk-2026-analysis-3l7g).

**X DMs**
- mautrix-twitter (v0.2609.0) supports encrypted XChat after `relogin` with a PIN [mau.fi March 2026](https://mau.fi/blog/index.json).
- OpenClaw's X plugin does not do DMs [OpenClaw x docs](https://github.com/openclaw/openclaw/blob/main/docs/channels/x.md).

**Instagram and Messenger**
- New `mautrix-instagram` binary since July and August 2026 [mau.fi](https://mau.fi/blog/index.json).
- Meta ended Instagram E2EE DMs on 2026-05-08 [Bitdefender](https://www.bitdefender.com/en-au/blog/hotforsecurity/meta-halt-instagram-end-to-end-encryption-dms).
- mautrix-meta covers Messenger, with encrypted backfill (October 2026) and polls (November 2026).

**Google Chat**
- mautrix-googlechat: Python, last release 2024-07, **stale** [gh api](https://github.com/mautrix/googlechat).
- Beeper lists Google Chat [Beeper docs](https://developers.beeper.com/desktop-api/). The Hermes and OpenClaw plugins are bot-based.

**Microsoft Teams**
- No mautrix bridge, and not in Beeper's network list [Beeper docs](https://developers.beeper.com/desktop-api/), [mau.fi](https://mau.fi/blog/index.json).
- OpenClaw `msteams` and the Hermes `teams` plugin are bot channels [gh api contents].

**Matrix:** native; any Matrix client SDK.

**SMS**
- iPhone: imsg covers SMS through the Mac [imsg](https://github.com/openclaw/imsg).
- Android:
  - mautrix-gmessages (Google Messages RCS/SMS) v26.11; it changed its login identifier in October 2026 [mau.fi](https://mau.fi/blog/index.json);
  - capcom6/android-sms-gateway, active 2026-12-04, Apache-2.0 [gh api](https://github.com/capcom6/android-sms-gateway).
- Agent-owned number: Twilio SMS (OpenClaw `sms`). French mobile numbers on Twilio are P2P-only [Twilio FR regulatory](https://www.twilio.com/fr/blog/regulatory-bundle-twilio-france).
- Google Voice: mautrix-gvoice (US-centric; Google Voice is not available for French consumers [UNVERIFIED]).

### Inferences
- The owner should use WhatsApp, Discord and LinkedIn sending sparingly and in a human-like way: replies in existing threads, no cold outreach, a stable VPS IP, one persistent session. With these, the documented ban triggers (bulk, new contacts, reconnect loops) are largely avoided. The residual risk is non-zero and unquantified.
- For WhatsApp in TypeScript, Baileys 7.0.1 is now stable. mautrix-whatsapp (whatsmeow) has the stronger maintenance pedigree and no recent ban issues in its tracker. Prefer the bridge, through Beeper or self-hosted.
- sbrain's Telegram connector should migrate from GramJS to mtcute (native TS, active) or teleproto (drop-in). That is needed regardless of the unified layer.
- iMessage: run imsg on the owner's Mac and call it over SSH from the VPS, or run a small sbrain relay on the Mac. If the Mac sleeps or goes offline, iMessage stops. That availability cost is inherent to every option.

### Gaps
- Quantified 2026 ban rates for any network on personal, low-volume use: none reliable found.
- Teams personal accounts: is there any API to read or send as the user? Not researched in depth. Graph `Chat.ReadWrite` delegated works for work and school tenants [UNVERIFIED this pass].
- Whether mautrix-gmessages needs the phone online continuously: the docs page fetched did not say.
- The current state of the Telegram Business bot reply window (24 h) and group coverage: not re-verified.

---

## Q3. Email: Gmail API vs IMAP/SMTP vs JMAP, multiple accounts, sending as the owner, OAuth verification, Microsoft 365

### Takeaway
Use the **Gmail API** for Google accounts. It gives send, reply-in-thread, archive (remove `INBOX`), labels, `history.list` sync and Pub/Sub pull push. Create the OAuth client in **Personal mode**, or as an In-production unverified External app, never in Testing, which kills refresh tokens every 7 days.

Use **JMAP** for Fastmail and **IMAP+SMTP** (imapflow and nodemailer) for everything else, including Outlook.com via OAuth2. For Microsoft 365 work mail, use Graph delegated `Mail.ReadWrite`/`Mail.Send`.

One provider-agnostic "mail account" adapter per protocol covers multiple accounts.

### Cited Findings
- **Google Personal mode.** "If you are the only user of your app, you can create your project and OAuth client in Personal mode… restricted exclusively to the creator's Google Account, do not require verification." Testing mode is also not subject to verification, but has a 100-user cap [Google Cloud help](https://support.google.com/cloud/answer/13464323). That page says nothing about refresh-token lifetime.
- **Testing-mode trap.** External apps in Testing get refresh tokens that expire after 7 days [Google OAuth docs via prior repo research](https://developers.google.com/identity/protocols/oauth2); widely reported [n8n](https://community.n8n.io/t/google-credentials-expire-every-week-in-self-hosted-n8n/41177), [Make](https://community.make.com/t/connection-expires-every-7-days-invalid-refresh-token-please-reauthorize-the-connection/55119).
  - Reports conflict on whether an *unverified* production app avoids it. One user says yes; another saw a 7-day failure after switching to production [Make thread](https://community.make.com/t/connections-requiring-frequent-reauthorization/45661).
  - An unanswered October 2026 Google forum thread asks exactly this for `gmail.readonly` personal use [discuss.google.dev](https://discuss.google.dev/t/can-a-personal-use-gmail-api-app-be-moved-to-production-without-public-website-urls/406686).
  - Tokens unused for 6 months are revoked [WP Mail SMTP](https://wpmailsmtp.com/docs/error-invalid_grant-token-expired-or-revoked.md).
- **Scopes and quota.** `gmail.modify` and full mail are restricted scopes; `gmail.send` is sensitive. Quota is 6,000 units per minute per user; `messages.send` costs 100. `users.watch` must be renewed at least every 7 days, and pull subscriptions avoid a public endpoint. Sent mail appears with the `SENT` label [prior repo research §3](https://developers.google.com/workspace/gmail/api/guides/push).
- **IMAP/JMAP.** IMAP IDLE with CONDSTORE/QRESYNC, `(UIDVALIDITY, UID)` cursors, the Sent folder for outgoing mail. JMAP has `Email/changes` and push over EventSource or WebSocket [prior repo research §5].
- **Microsoft personal (Outlook.com).**
  - For Home accounts, sending is only via `/me/sendMail` with delegated `Mail.Send` and an interactive auth-code flow (no app-only) [Microsoft Q&A](https://learn.microsoft.com/en-sg/answers/questions/2125483/send-email-via-microsoft-graph-with-personal-accou).
  - For personal Outlook.com, SMTP needs OAuth2 with the `SMTP.Send` scope. That answer is AI-generated, so treat it with caution [Microsoft Q&A](https://learn.microsoft.com/en-us/answers/questions/5768992/smtp-auth-email-sending).
  - Do not mix Outlook-resource and Graph scopes in one token request [PHPMailer wiki](https://www.github.com/PHPMailer/PHPMailer/wiki/Microsoft-OAuth2-SMTP-issues).
  - Basic-auth retirement dates for personal accounts conflict across sources [Mailbird](https://www.getmailbird.com/microsoft-modern-authentication-enforcement-email-guide/) vs [Thunderbird KB](https://support.mozilla.org/en-US/kb/microsoft-oauth-authentication-and-thunderbird-202/revision/256630).
- **Microsoft 365 work.** Graph subscriptions last ≤ 10,080 min and pair with delta queries [prior repo research §4](https://learn.microsoft.com/en-us/graph/change-notifications-overview). A tenant app registration or admin consent is likely needed [UNVERIFIED for the owner's tenant].
- **Google Workspace** requires OAuth for IMAP since 2025 [prior repo research §3.1](https://support.google.com/a/answer/6260879).
- **Reusable email tools (December 2026):**
  - `taylorwilsdon/google_workspace_mcp` v2.8.0 (2026-11-29, MIT, 3.6k stars) [gh](https://github.com/taylorwilsdon/google_workspace_mcp);
  - `Wh1isper/mcp-email-server` 1.18.0 (2026-12-02, BSD-3, IMAP/SMTP) [gh](https://github.com/Wh1isper/mcp-email-server);
  - `pimalaya/himalaya` CLI v3.0.0 (2026-11-26, Apache-2.0) [gh](https://github.com/pimalaya/himalaya);
  - `GongRzhe/Gmail-MCP-Server` is **archived** [gh](https://github.com/GongRzhe/Gmail-MCP-Server).
  - OpenClaw ships an `imap` plugin (imapflow, mailauth, mailparser) and Gmail Pub/Sub hooks [prior repo research, openclaw.md §8].

### Inferences
- Build email in-house in TypeScript; it is deterministic. Use `googleapis` for Gmail (history sync, send with `threadId` plus `In-Reply-To`/`References`, `messages.modify` for archive and labels) and imapflow, nodemailer and a JMAP client for the others.
- Expose the result to agents through sbrain's own gate tools rather than adopting an MCP server. The MCPs above are fine for quick prototyping from Claude Code.
- Sending "as the owner" is native in every route: the mail goes out from the owner's mailbox and lands in Sent. For Gmail send-as aliases, the API sends from verified aliases [UNVERIFIED this pass].
- Test Personal mode first. If it is unavailable in the Console UI, use an In-production unverified External app and click through the warning once. Watch for `invalid_grant` at day 7.

### Gaps
- Personal mode's actual refresh-token lifetime is not documented.
- Whether Personal mode is visible in the Cloud Console for consumer @gmail.com accounts in December 2026 is unconfirmed (prior research flagged the same).
- The owner's actual email providers (Gmail? Workspace? M365 at work?) are unknown, and they drive the build order.

---

## Q4. Voice: can the agent place and receive phone calls for the owner? EU availability

### Takeaway
Technically yes, and available from the EU:
- Vapi has a dedicated EU region.
- ElevenLabs Agents integrates natively with Twilio numbers.
- OpenClaw already ships a Twilio, Telnyx or Plivo voice-call plugin.

A French number on Twilio needs a regulatory bundle (ID plus a French address), and French mobile numbers are P2P-only. Legal friction is real but small for personal use:
- France's consent law (from 2026-08-11) targets telemarketing, not personal calls;
- EU AI Act Article 50 transparency (from 2026-08-02, per vendors) means the agent should say it is an AI.

Caller-ID-as-owner is possible on outbound via Twilio Verified Caller ID.

### Cited Findings
- **ElevenLabs Agents** fully supports purchased Twilio numbers for inbound and outbound; Verified Caller IDs work outbound only [ElevenLabs native Twilio integration](https://elevenlabs.io/docs/eleven-agents/phone-numbers/twilio-integration/native-integration). There is a regional-routing doc [ElevenLabs regional routing](https://elevenlabs.io/docs/fr/eleven-agents/phone-numbers/twilio-integration/regional-routing.md). No EU data-residency statement was found.
- **Twilio France** [Twilio FR regulatory bundle](https://www.twilio.com/fr/blog/regulatory-bundle-twilio-france), [Twilio FR guidelines](https://www.twilio.com/en-us/guidelines/fr/regulatory):
  - the bundle requires proof of identity and of a French address, Individual or Business;
  - French mobile numbers are P2P only;
  - Twilio notes the new telemarketing law from 2026-08-11.
- **Vapi EU region.** Each org is bound to one region: `dashboard.eu.vapi.ai`, `api.eu.vapi.ai`, `sip.eu.vapi.ai` [Vapi EU region docs](https://docs.vapi.ai/security-and-privacy/eu-region).
  - Support says Vapi cannot guarantee all processing stays in the EU, and default providers may route to the US; bring your own keys to fix it [Vapi support](https://support.vapi.ai/t/33109014/eu-vs-us-data-storage-processing).
- **France telemarketing consent:** from 2026-08-11, telemarketing calls to consumers require prior explicit consent [PBS/AP](https://www.pbs.org/newshour/world/france-is-banning-unsolicited-telemarketing-calls-starting-next-week).
- **EU AI Act Art. 50:** outbound AI callers must disclose they are AI, from 2026-08-02 [vendor: Famulor](https://www.famulor.io/fr/blog/eu-ai-act-august-2026-voice-ai-compliance-checklist). Vendor-sourced; I did not verify the primary text, nor whether the EU "digital omnibus" shifted dates.
- **OpenClaw:** `@openclaw/voice-call` (Twilio, Telnyx, Plivo) and an experimental FaceTime realtime voice carrier [OpenClaw extensions](https://github.com/openclaw/openclaw/tree/main/extensions).
- **Retell AI:** no EU-specific information was retrieved (see Gaps).

### Inferences
- The cheapest capable path: a Twilio FR geographic (01–05/09) or mobile number with the bundle, plus ElevenLabs Agents or Vapi EU with BYOK models.
  - Inbound: forward the owner's mobile to that number on no-answer, which makes the agent the voicemail and screener.
  - Outbound: Verified Caller ID shows the owner's number.
- Making calls *as the owner* in the sense of a voice clone is technically possible with ElevenLabs voice cloning. It must still disclose AI under Art. 50 if that applies.
- Build voice last: high per-minute cost, low frequency for an engineer's workflow.

### Gaps
- Retell's EU region and numbers.
- ElevenLabs Agents EU data residency.
- Per-minute prices in EUR for 2026.
- Whether Art. 50 applies to a personal (non-commercial) deployer.
- Twilio Verified Caller ID behaviour on French carriers.

---

## Q5. Recommended architecture and build order

### Takeaway
Use a **hybrid**: direct adapters where official write APIs are strong (Gmail/IMAP/JMAP, Slack user token, Telegram bot cockpit and MTProto account) and on the Mac (iMessage via imsg). Add **one unified bridge layer** for the consumer long tail: Beeper Server headless on the VPS for speed, or self-hosted mautrix plus Tuwunel for full ownership. The layer normalizes into sbrain's existing `raw_inbound` → `InboundEvent` pipeline, and every send goes through one typed `message.send{channel, account, chat, reply_to, body}` action.

### Cited Findings
- sbrain already has a deterministic ingestion design: per-source connector → append-only `raw_inbound` → normalized `InboundEvent`, with cursors and dedup keys per source [prior repo research §0.5, §12].
- Beeper CLI/Server offers WebSocket plus HMAC-signed outbound webhooks and JSON-RPC, a ready-made event feed for one connector [beeper/cli](https://github.com/beeper/cli).
- mautrix bridges need PostgreSQL ≥ 16 (sbrain already runs PostgreSQL 18) and a homeserver; Tuwunel and Continuwuity are active, lightweight Rust homeservers [gh api; docs.mau.fi via prior repo research].
- OpenClaw's imsg path shows the pattern for a VPS gateway driving iMessage on a Mac over SSH, with replay and dedupe [OpenClaw iMessage docs](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage.md).
- The Telegram connector's library (GramJS) is archived [GramJS README](https://github.com/gram-js/gramjs).

### Inferences: suggested build order (value per effort)
1. **Email write** (Gmail API plus IMAP/SMTP/JMAP adapter): send, reply-in-thread, archive, label. Highest daily value; official, zero ban risk. Fix the OAuth mode first (Personal mode or production).
2. **Slack write:** add `chat:write`, `reactions:write`, `im:write` and similar user scopes to the existing internal app; send as the owner. Trivial.
3. **Telegram account write:** migrate the connector from GramJS to mtcute (or teleproto) and enable sending. Keep the grammY bot as the cockpit.
4. **Unified layer spike, about 1 day:** install Beeper Server headless on the VPS (`beeper setup --server --install --email`), add WhatsApp and Signal, consume `watch` webhooks into `raw_inbound`, send via the API.
   - If it is stable for a week, adopt it for WhatsApp, Signal, Messenger, Instagram, LinkedIn, X, Discord and Google Messages.
   - Otherwise fall back to self-hosted mautrix plus Tuwunel with double puppeting (same bridges, more operations).
5. **iMessage and iPhone SMS:** imsg on the Mac, driven over SSH or Tailscale from the VPS (or a tiny relay). Accept Mac-awake dependency.
6. **Long tail via the same layer:** LinkedIn, X, Discord. Use conservative send rate limits in the gate (deterministic per-network caps) to stay under ban triggers. That is an efficiency safeguard, not a security one.
7. **Voice:** a Twilio FR number plus ElevenLabs or Vapi EU; screening inbound first, outbound later.
8. **Teams / Google Chat:** only if the owner actually uses them. Graph API for a work Teams tenant; Google Chat via Beeper. No good self-hosted option.

Other inferences:
- **Owner-to-agent role:** keep the Telegram bot as the primary cockpit; it is official and already built. With a unified layer, the owner can also DM a "Note to self" or a dedicated contact on any network and have the agent pick it up, so no extra bot per network is needed. WhatsApp/Signal bots on separate numbers add ban surface for little gain.

### Gaps
- Beeper Server cost, licensing and bridge locality (VPS vs Beeper Cloud) decide step 4 and must be checked before committing.
- No head-to-head operational data (RAM, restarts per month) for Beeper Server vs a mautrix fleet on a single VPS.
- The owner's actual channel usage mix (which networks matter daily) is not known. It should reorder steps 4–8.
