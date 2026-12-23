# Deploying sbrain on a VPS

One host, one `sbrain` service plus PostgreSQL 18 (D-113), and four timers. The agent sessions (Claude Code with full
tools, D-242) run inside the service as the `sbrain` user, which has passwordless sudo (D-273).
Tested on Debian 13 (trixie, arm64) in an OrbStack machine standing in for the VPS (D-236); Ubuntu 24.04 and x64 use
the same script.

| Path | What |
|---|---|
| `deploy/provision.sh` | fresh host → instance (packages, pinned Node 24 and restic, users, database, units, first deploy) |
| `deploy/deploy.sh` | every later deploy: pull, stop a standalone cockpit, install, build, the Claude CLI pin (`deploy/claude`), the Codex CLI pin (`deploy/codex`), the Antigravity CLI pin (`deploy/agy`), the WhatsApp sidecar with the pinned Go (`deploy/whatsapp/pin`), the units, tmpfiles.d and CLI wrapper, migrate, restart and enable, selftest |
| `deploy/systemd/sbrain.service` | the service: `sbrain serve --connectors` as user `sbrain` |
| `deploy/systemd/sbrain-{backup,restore-test,heartbeat,nightly}.{service,timer}` | the ops timers |
| `deploy/tmpfiles.d/sbrain.conf` | `/run/sbrain/halt` (the halt sentinel's directory) |
| `deploy/bin/sbrain` | `/usr/local/bin/sbrain`: the CLI as the `sbrain` user with the service's settings |
| `deploy/sbrain.env.example` | `/etc/sbrain/sbrain.env`: non-secret settings |
| `deploy/mac/` | the owner's Mac: the Bear pusher's launchd agent and its installer (`deploy/mac/README.md`, D-360) |

## First install

```sh
curl -fsSLO https://raw.githubusercontent.com/0xChqrles/2ndbrain/main/deploy/provision.sh
sudo sh provision.sh            # --ref <branch>, --repo <url>, or --from <local checkout> on a test VM;
                                # --tailscale also installs Tailscale (see "Reach the cockpit over Tailscale")
```

Then, as the script prints:

1. Secrets, one file each in `/etc/sbrain/creds/` (`chgrp sbrain <file>; chmod 0640 <file>`): `claude-oauth-token`
   (`claude setup-token`), `telegram-bot-token`, `gemini-api-key`, `backup-password`, and optionally `backup-env`
   (dotenv lines for the backup target), `slack-user-token`, `slack-app-token`, and the engine pool's other lanes
   (D-288): `claude-oauth-token-b` (plan B: `claude setup-token` signed in to account B) and `anthropic-api-key` (a
   Console key, the `claude-api` lane; it never replaces a plan: serve needs `claude-oauth-token` or
   `claude-oauth-token-b`, D-289). `db-url` is written by the script.
   `slack-user-token` reads and also sends as you (the Slack send executors, D-267): install the app from
   `deploy/slack/manifest.yaml`, and reinstall it if it predates the `chat:write` scope or the `im:write` / `mpim:write`
   scopes (D-318: `slack.message.send` may open a DM). The Telegram session file (`sbrain telegram login`)
   also sends as you (`telegram.message.send`, D-271; to any chat the account resolves, no send cap, D-318). An optional
   `github-token` credential lets serve create GitHub issues in every real domain (D-318).
   Register each account as a source, or serve ingests nothing from it: `sudo sbrain source add <id> --connector slack
   --domain work` (the account `<team id>/<user id>` is read from `auth.test` with the `slack-user-token` credential, and
   checked against `--account` when you give one) and `sudo sbrain source add <id> --connector telegram_user --account
   <user id> --domain personal` (D-260; every message of an active source is triaged). A running serve starts the
   connector of a source added later within 30 s; never run `sbrain conn` for a Telegram source beside serve (two
   clients on one session). Replies are sent as you without a card (D-241; no approval cards at all, D-318); the
   first sweep reads the whole history of every conversation (archived Slack channels and Telegram broadcast channels
   included); what came before the source's activation (`--activated-at`, default now) is absorbed into `knowledge/`,
   never triaged or answered (D-348, D-349). For a careful first run, mute conversations
   (`sbrain route set <conversation> mute`) or keep the pause on.
   `sudo sbrain route set <conversation> main|project:<name>|mute` routes a conversation to the main agent or a
   project, or stops triaging it (D-326); these rules are instance data, never in the repo.
2. `/etc/sbrain/sbrain.env`: `SBRAIN_TELEGRAM_OWNER_ID`, `SBRAIN_BACKUP_REPO`, `SBRAIN_HEARTBEAT_URL`
   (`SBRAIN_COCKPIT_URL` is written by `sudo sbrain cockpit expose`, step 5), and for the agents' topics `SBRAIN_TELEGRAM_FORUM_CHAT_ID` (a Telegram group with you and the bot, Topics on, the bot an
   admin with "Manage topics"), then `sudo sbrain topics setup` (one topic per agent, D-279; run it again after
   `sbrain project add`). Without a forum the private chat with the bot does everything.
3. `sudo systemctl enable --now sbrain sbrain-backup.timer sbrain-restore-test.timer sbrain-heartbeat.timer sbrain-nightly.timer`
4. `sudo sbrain backup && sudo sbrain restore-test && sudo sbrain ops arm` (arms the dead-man table)
5. `sudo sbrain status`, then the web cockpit on your phone and laptop: **Reach the cockpit over Tailscale** below
   (Tailscale, `sudo tailscale up`, HTTPS certificates on, `sudo sbrain cockpit expose`, `sudo systemctl restart
   sbrain`, `sudo sbrain cockpit pair`).
6. Optional, the codex lane (a ChatGPT plan, D-303): `sudo sbrain codex login <account>` (a short label such as `main`)
   makes `data/codex/<account>` (mode 0700, its `CODEX_HOME`) and runs `codex login --device-auth` there: open the URL
   it prints and enter the code. Sign in on this host, never by copying a `~/.codex` from another machine (the two
   copies share a refresh token and break each other). Then `sudo systemctl restart sbrain`: serve polls each account's
   rate limits every 5 minutes; `sudo sbrain codex status` shows them. The codex homes are not backed up: after a
   restore, sign in again.
7. The Writer's gemini-plan lane (the owner's Google AI plan, D-354): `sudo sbrain agy login` makes `data/agy` (mode
   0700, the home of the pinned `/opt/sbrain/agy/agy`) and runs the unmodified agy in your terminal: it prints a Google
   URL, you sign in with the plan's account in a browser and paste the code it shows, then leave agy with `/exit`; the
   command then prints `agy usage`. Then `sudo systemctl restart sbrain`: the Writer runs on the plan
   (`gemini-4-hydrogen-low` through `agy -p` headless, which Google permits) and falls back to `gemini-api-key` when
   Google refuses the plan (signed out, quota). serve reads the plan's five-hour and weekly windows every 5 minutes;
   `sudo sbrain agy status` shows them. The home is not backed up: after a restore, sign in again. The binary never
   self-updates (root-owned, `AGY_CLI_DISABLE_AUTO_UPDATE=true`); a new version is a pin bump in `deploy/agy/pin`.
8. Optional, `knowledge/` on your private git remote (D-357): create an empty private repository, check that the
   `sbrain` user's git reaches it (`sudo -u sbrain -H git ls-remote https://github.com/<owner>/knowledge.git`: no
   output and exit 0 for an empty repo; on GitHub its credential helper is `gh auth git-credential`), set
   `SBRAIN_KNOWLEDGE_REMOTE=https://github.com/<owner>/knowledge.git` in `/etc/sbrain/sbrain.env` and
   `sudo systemctl restart sbrain`. serve pushes the whole history at start (branch `master`), then syncs every 5
   minutes and after each commit; `sudo sbrain knowledge sync` runs one now and prints it. Clone the repository on your
   laptop (Obsidian opens the folder as a vault; any editor works), edit, drop anything in `inbox/`, push. Your edits
   win any conflict (the agents' version stays in history); the curator files `inbox/` each night. Pull before you
   edit. `sudo sbrain status` shows the `knowledge` line.
9. Optional, Gmail and Google Calendar (D-364 to D-367), for each Google account (here `perso`, a personal Gmail, and
   `work`, a Google Workspace account):
   1. **The OAuth client**, in the Google Cloud console (console.cloud.google.com) signed in with that account: create a
      project (for `work`, inside the company's organization); APIs & Services → Library: enable **Gmail API** and
      **Google Calendar API**; Google Auth Platform (the old "OAuth consent screen") → Get started: an app name
      (`sbrain`) and support email. For the one-time Gmail import with an existing **External** app,
      keep **Testing**, open **Audience → Test users → Add users**, save the personal address, and select
      `.../auth/gmail.readonly` under **Data Access**. Use `--mail-readonly` at sign-in. Google expires
      this authorization after seven days [R:[Google Auth Platform](https://support.google.com/cloud/answer/15549945)].
      For ongoing personal sync, consider **Personal** when setting up a new project for its creator.
      Existing External apps can finish Branding and publish separately. Use **Internal** for the Workspace
      project where supported. For the full live Gmail and Calendar integration, add the scopes
      `.../auth/gmail.modify`, `.../auth/gmail.send`, `.../auth/calendar`. **Clients** → Create client → type
      **Desktop app** → Create → Download JSON.
   2. Copy each JSON to the VPS: `/etc/sbrain/creds/google-oauth-client` for `perso`,
      `/etc/sbrain/creds/google-oauth-client-work` for `work` (`chgrp sbrain <file>; chmod 0640 <file>`). One client
      serves every label without its own file. If the Workspace admin restricts third-party apps, the admin trusts the
      work client id (Admin console → Security → Access and data control → API controls → Manage third-party app access).
   3. Sign in, from your Mac: `ssh -L 8793:127.0.0.1:8793 <vps>`, then in that shell `sudo sbrain google login perso`:
      open the URL it prints in a browser signed in to that account, allow every box; the redirect comes back through
      the tunnel and it prints `Signed in: perso is <address>`. Without the tunnel the browser ends on a page that
      cannot load: copy its whole address and paste it at the prompt. Then `sudo sbrain google login work`, and
      `sudo sbrain google status` (`accepted` for each). The sign-ins are `/srv/sbrain/<instance>/secrets/google/<label>.json`,
      not backed up: after a restore, log in again.
   4. Register the sources: `sudo sbrain source add perso-mail --connector gmail --account perso --domain personal`,
      `sudo sbrain source add perso-cal --connector google_calendar --account perso --domain personal`, and the same
      with `work-mail`, `work-cal`, `--account work --domain work`. Serve starts them within 30 s. The first run imports
      the whole mailbox (`--read-scope '{"query": "after:2024/01/01"}'` reads less) and every calendar
      (`--read-scope '{"since": "2025-01-01"}'`); what came before the activation is absorbed into `knowledge/` (D-348).
      `sudo sbrain calendar today` lists the day's meetings. A sign-in Google refuses later raises alert 2 with the
      command to type.
10. Optional, your Bear notes (D-360): `sudo sbrain source add bear --connector bear --account mac --domain personal`,
    then on the Mac `sh deploy/mac/install-bear-push.sh <ssh host of the VPS>` (`deploy/mac/README.md`: Node 24+, an
    ssh Host over Tailscale that logs in without a prompt). Every minute the Mac pushes the notes that changed over ssh
    into `sbrain bear ingest bear`; the first run sends them all. Notes are never triaged: every one is absorbed into
    `knowledge/` (`sudo sbrain absorb status`), a note being edited a few minutes after it stops changing; a note
    deleted in Bear is marked deleted and the memory told. `sudo sbrain status` shows `connector  bear (active): last
    push …` (a closed laptop is no alert).
11. Optional, your WhatsApp, read-only (D-368, D-369): deploy.sh has built `sbrain-whatsapp` (Go, pinned by
    `deploy/whatsapp/pin`, into `sbrain/sidecars/whatsapp/bin/`). Run `sudo sbrain whatsapp login` and, on the phone,
    WhatsApp > Settings > Linked devices > Link a device, then scan the QR code it prints (it renews itself until scanned);
    or `sudo sbrain whatsapp login --phone 33612345678` (your number, international, digits only) and choose "Link with
    phone number instead" on the phone, then type the 8-character code. It prints `Linked as +<number>` and the source
    command: `sudo sbrain source add whatsapp --connector whatsapp --account <number> --domain personal`. A running serve
    starts the connector within 30 s; the history the phone uploads is absorbed into `knowledge/`, new messages are
    triaged. sbrain never sends anything on WhatsApp, never marks read and never shows you online. Link once: re-linking
    often is a ban signal. Open WhatsApp on the phone at least every ~12 days (WhatsApp unlinks a companion after about
    14 days without the phone; alert 2 warns at 10). `sudo sbrain whatsapp status` shows the link, the connector's state
    and when the phone was last seen. The device store `secrets/whatsapp.db` (`SBRAIN_WHATSAPP_STORE`) is not backed up:
    after a restore, or a "logged out" alert, log in again. To stop: `sudo sbrain revoke source whatsapp`, then remove
    "sbrain" from Linked devices on the phone. When WhatsApp refuses the client as outdated (alert 2), bump whatsmeow in
    `sbrain/sidecars/whatsapp/go.mod` (`go get go.mau.fi/whatsmeow@latest && go mod tidy`, `go test ./...`) and deploy.
12. Optional, your location from your iPhone (OwnTracks, D-385, D-386): see **Offline reconstruction (D-399)**

After completing ingestion and routing, keep serve stopped. In the private data directory create
`rebuild/checks.json` with the Telegram broadcast choice and known-answer questions. For example, a
synthetic check can use the following file.

```json
{"broadcasts":false,"questions":[{"question":"Remember Sam?","path":"people/sam.md","expected":["crocuses"],"absent":["tulips"]}]}
```

For Apple Messages, build sbrain on the Mac and run
`node sbrain/dist/cli/messages-export.js --count` to inspect coverage. Then use
`node sbrain/dist/cli/messages-export.js | ssh <vps> sudo -n sbrain history messages`.
Add `--include-mobile` to the exporter for SMS and RCS. The Mac reads its local history only.
For mail, use the SSH tunnel above and `sudo sbrain google login <label> --mail-readonly` for each
mailbox, then register its Gmail source and run `sudo sbrain history gmail <source>`. This sign-in
supports reading the mailbox only. Both history commands run offline with serve stopped.
Add `"requiredSources":["apple-messages","perso-mail"]` to the private checks file as appropriate.
If a required source is missing or mail intake is incomplete, extraction can finish and the command exits
75 before synthesis. Re-run after import to incorporate new records and reuse matching pages.

Set `"mail":"selective"` in the same file to focus Gmail replay on correspondence and likely durable
records such as bookings and contracts. Use `"mail":"correspondence"` to omit the exception for those
records, or `"mail":"all"` (default) to replay every eligible message. Both filters use deterministic
rules and can miss relevant mail. Inspect `mailCounts` in the status file. The originals remain searchable.

For Instagram, export Messages for all time as JSON and pass all ZIPs together. With serve stopped,
run `sudo sbrain history instagram '<owner display name>' <zip…> --dry-run` and check outgoing coverage.
Use the exact participant name from the archive. Run again without `--dry-run` to ingest and route the
messages. The source is `instagram-export`. Attachments are excluded. [UNVERIFIED] Older archive variants.

Run `sudo sbrain absorb rebuild` on the signed-in Google plan. It verifies a private Git bundle, replays
the full eligible history and writes `rebuild/status.json` with counts, progress and the candidate location.
After `pairs`, the `identities` phase compares profiles across sources and the `closeness` phase reviews
social labels. In the report, `identities.candidates` counts nominated profiles, `identities.reviewed`
counts profiles with evidence sent for a decision, and `identities.merged` counts files folded into another.
Inspect the cited reasons under `## Identité` and former titles under `sbrain-alias` in the candidate.
Rerun the same command after interruption. Successful pages are reusable. An exit code of 0 with phase
`ready` means the matching profile supplied every expected cue, excluded forbidden cues, kept tested
bindings and the live base stayed unchanged. Phase `compare` means a check failed. Neither result publishes.
Review the diff and source citations before any later fast-forward. Normal absorb jobs and the live search
index remain untouched. Reconcile any pending history jobs before resuming serve.

**Phone setup** below.

Secrets are plain files readable by the `sbrain` group only (D-226): the service, the CLI and the agent sessions (which
run as `sbrain`, D-241) read them. They are not in any backup: keep your own copy.

**Agent sessions** (D-242, D-273): every Lead, consult and owner turn is the pinned Claude Code
(`/opt/sbrain/claude/bin/claude`) on the host with `--permission-mode bypassPermissions`. Each Lead works in its own git
worktree, `data/worktrees/lead/<project>` on branch `lead/<project>`, which persists across runs and restarts and is in
the backup. The `sbrain` user's git identity is set by provision.sh; give it push rights (a deploy key or a token in its
git credential helper) if the Leads should push. Halt kills every session's process tree, sudo children included.

## Deploying

```sh
sudo sh /srv/sbrain/app/deploy/deploy.sh     # --no-pull to deploy what is checked out, --ref <branch>
```

Any failing step stops the deploy. First it stops `sbrain-cockpit-web`, the standalone cockpit when it runs as that
systemd-run unit (**Operating**): the build replaces the dist it runs from, and serve serves the same cockpit on the
same port. After the build it installs this checkout's `deploy/systemd/*.service` and `*.timer`,
`deploy/tmpfiles.d/sbrain.conf` and `deploy/bin/sbrain` (`/usr/local/bin/sbrain`), then runs `systemctl daemon-reload`:
the repository's units are the reference (D-323), so a unit changed in the repo reaches the host at its next deploy, and
a unit edited by hand on the host is overwritten (put a host-only change in a drop-in, `systemctl edit sbrain`).
serve is stopped before `sbrain migrate` and started after it (`--no-restart` leaves it stopped), because a migration
may contract the schema: no old process runs on the new one (D-257). Once it is up and holds its lock, the deploy runs
`systemctl enable sbrain`, so a reboot starts it again even if it had been disabled by hand. The last step is
`sbrain selftest`. If it fails, the new code is running but not proven; roll back with
`git -C /srv/sbrain/app checkout <previous sha> && sudo sh deploy.sh --no-pull`. That is enough only when no
contracting migration was applied in between. Migrations are forward-only but not always expand/contract: 0014 drops
columns and a table the code before it writes (D-256), so rolling back past 0014 also needs a database restore
(`pg_restore` of the dump in the last restic snapshot). 0017 contracts too: it narrows `agents.runtime` to `step` and
`agent`, and the code before it writes `harness` (D-278). Run `sudo sbrain backup` before deploying a contracting
migration. 0015 and 0016 are expanding: the code before them runs on their schema (new columns get their value
from a default or a trigger); 0018 to 0021 are expanding too. 0022 contracts: it drops and recreates `plan_windows`
with the key (lane, account, window_name), which the code before it cannot write (D-287); the table is a cache, so
nothing is lost, but a rollback past 0022 needs a database restore like 0014 and 0017. Pending approvals survive a
deploy, except, across 0014, a card that needed step-up (R3 or a new recipient, a first reply to someone): 0014 drops the step-up footer and the
"new recipient" line, so the card no longer matches its hash and the next tap invalidates it (`card_changed`): nothing
executes from it, and its case goes back to the CoS (D-284 (16)). Stages are idempotent (D-72), so a stop mid-flow is
safe.

## Operating

| | |
|---|---|
| `sudo sbrain status` | one screen: serve, halt, cards, failed jobs, open alerts, last ops checks, the knowledge sync, connectors, plan windows |
| `sudo sbrain whatsapp status` | the WhatsApp link: linked or not, the connector's state, the phone last seen |
| `sudo sbrain knowledge sync` | sync `knowledge/` with `SBRAIN_KNOWLEDGE_REMOTE` now and print what it did |
| `sudo sbrain halt [reason]` | stop everything now; works with the database or serve down (65–85 ms on the test VM) |
| `sudo sbrain resume --confirm` | clear the halt (also `/resume` in Telegram or Resume in the web cockpit, D-322) |
| `journalctl -u sbrain` | logs (ids, hashes and counts only, never content) |

**The Knowledge section** (INTERFACE.md §11.1, D-406 to D-411) is part of the web cockpit: with serve running, open
`/knowledge` on a device paired over Tailscale (**Reach the cockpit over Tailscale**). To browse while the workers are stopped (an offline rebuild, `sbrain absorb run`),
run the cockpit alone:

```sh
sudo systemctl stop sbrain          # the two share SBRAIN_WEB_HOST:SBRAIN_WEB_PORT (127.0.0.1:8792)
sudo sbrain cockpit web             # foreground; Ctrl-C (or SIGTERM) stops it
sudo systemctl start sbrain         # afterwards
```

Run in the background as `systemd-run --unit sbrain-cockpit-web /usr/local/bin/sbrain cockpit web`, it is stopped by
the next `deploy.sh`.

It reads the same `/etc/sbrain/sbrain.env`, the same knowledge repository and data directory, and is reached at the
same `https://<host>.<tailnet>.ts.net` (the serve mapping points at the port, whichever process holds it), with the
same paired devices. It runs no orch, proxy, gate MCP, connectors or Telegram. Browsing, history and the recall
inspector only read, and the inspector's queries roll back. Flags and corrections commit to `knowledge/` as your edits;
the curator processes them once serve runs again.

**The four alerts** (ARCHITECTURE.md §13.1) are raised by serve's monitor every minute and sent through the notifier:
1. a dead-lettered job, or a scheduled job that has not succeeded within its window (the dead-man table; the knowledge
   sync with no ok run for an hour);
2. a connector silent for over 2 minutes, or a Google sign-in Google refused (`sudo sbrain google login <label>`), or a
   WhatsApp link not linked, logged out, banned, outdated, replaced or offline for 15 minutes, or your phone not seen by WhatsApp
   for 10 days;
3. a halt set by anything but you, or a route whose every lane its vendor refuses (one refused lane is silent: the
   next lane takes the work; sbrain has no reserve and no spend cap, D-316);
4. a failed backup, restore test, selftest or nightly live run.

Alerts 3 and 4 are interrupts. Alerts 1 and 2 go into the daily brief. **The heartbeat** pings `SBRAIN_HEARTBEAT_URL`
every 5 minutes while serve runs. Use any push monitor (healthchecks.io, Uptime Kuma, Better Stack): when the pings
stop, it alerts you. That covers "the box is down" without any code on the box.

**Backups** (nightly 03:30): `pg_dump -Fc`, plus attachments, the cockpit keys, the Lead worktrees and the repo base clones (with the Leads' commits; not the codex homes or the agy home), in one restic snapshot to
`SBRAIN_BACKUP_REPO`. Use an off-box target: `rest:` (ideally rest-server `--append-only`, with
`SBRAIN_BACKUP_APPEND_ONLY=1`; then pruning runs from elsewhere), `s3:` with object lock, or `sftp:`. Retention is
7 daily, 4 weekly, 6 monthly.
**The restore test** (Sundays 05:00) restores the latest snapshot into a scratch database and checks:
- the dump's hash;
- the migration version;
- the row counts;
- the exactly-once invariants;
- the forward migration.

Then it runs the selftest.

**Moving the memory to another instance** (D-347): `sudo sbrain export --out /root/sbrain-export` writes
`memory.jsonl` (the claim memory, every owner thread and message) and `knowledge.bundle` (the knowledge repository,
`git bundle --all`). On the new instance, before serve runs (its database must be empty, and its knowledge directory
empty, missing or at an older commit of the same repository), `sudo sbrain import /root/sbrain-export` checks the
bundle's sha256 against the header, restores the repository, loads the database and rebuilds the search index. Sources
come back paused and agents retired; a deploy defines the agents again. A backup restore is the other path and needs
none of this.

**Deploying step 4b on a running instance** (D-350): history is absorbed, not triaged (D-348, D-349), but Q-read jobs
queued before migration 0043 gave each source its activation date are still Q-read jobs. Move them before serve
starts again:

1. `sudo sbrain pause step 4b` (optional: the migration pauses anyway, and keeps yours), then
   `sudo sh /srv/sbrain/app/deploy/deploy.sh --no-restart`: serve stops, `sbrain migrate` runs, serve stays stopped.
2. `sudo sbrain source list`: each real source's `activated` is its first connector run (the backfill of 0043). To set
   one by hand, `sudo sbrain source add …  --activated-at <iso>` or `--activated-at <iso> [--source <id>]` below.
3. `sudo sbrain absorb migrate --dry-run`: the Q-reads that would move, the conversations, the Q-reads kept (messages
   from after the activation), and the pause. Nothing changes.
4. `sudo sbrain absorb migrate`: one transaction. Every queued Q-read of a message from before its source's activation
   is deleted, its route record says `absorb`, and its conversation gets one `absorb` job; sbrain is paused (or your
   pause is marked) and one end job is queued. A second run changes nothing.
5. `sudo systemctl start sbrain`, then `sudo sbrain selftest`. serve starts paused: the absorb pass runs (one memory
   session per conversation slice, then each source's STYLE.md pass); Q-read, inbound sessions, the heartbeat, missions
   and the curator wait. Your own conversations with the agents work. `sudo sbrain absorb status` shows the progress
   (`absorbed n/m` per source, the jobs left, the pause).
6. When the last absorb job ends, the end job clears the pause (audit actor `system:absorb`). A pause you set again
   meanwhile is kept, and a halt stops the pass like everything else. The Q-reads of newer messages then run.
7. The first brief after the pass lists the recent unanswered asks found in history (the 30 days before each source's
   activation).

**Importing your Claude.ai or ChatGPT data export** (D-362, D-363): download every zip of the export (Claude.ai:
Settings → Privacy → Export data; ChatGPT: Settings → Data controls → Export data), copy them to the host
(`scp *.zip root@<host>:/root/exports/`), then:

1. `sudo sbrain import claude /root/exports/<zips…> --dry-run` (or `chatgpt`): what it would read, what it leaves out,
   any file a manifest names that no zip holds. Nothing changes.
2. `sudo sbrain import claude /root/exports/<zips…>`: the source `claude-export` (or `chatgpt-export`; `--source`,
   `--domain work`, `--scope project:<name>` to choose) is registered and every message stored; serve routes them in
   batches (job `import:<source>`) and the absorb pass reads them into `knowledge/`. Nothing is triaged or sent.
3. `sudo sbrain absorb status`: `import: n rows to route`, then `absorbed n/m`. A later export: the same command with
   the new zips adds only what is new. Delete the zips from the host afterwards.

**Initial and monthly retrospective (D-392)**

1. After registering the historical sources, run `sudo sbrain absorb retrospective --dry-run` to see additional
   records for memory-only replay. Existing imports and pending archive jobs continue separately.
2. Run `sudo sbrain absorb retrospective` once. The command queues work and leaves the service state unchanged.
   With Antigravity configured, extraction uses the Google plan. GPT synthesis uses a signed-in Codex account.
   To process history separately while serve is stopped, run `sudo sbrain absorb run` (D-393). It holds
   the serve lock until extraction ends, processes only queued absorb jobs and leaves the retrospective queued.
   Run after imports have routed their events. The command needs the existing repository, curator and Google
   sign-in. It respects halt, waits for plan resets and exits with status 1 for unresolved extraction failures.
3. To complete the queued initial review on Neon while serve remains stopped, run `sudo sbrain absorb review`
   after extraction finishes. It uses only the signed-in Google plan, with no paid fallback. The report and
   standing updates are published together. This does not change the monthly model.
4. `sudo sbrain absorb status` shows review state and coverage. Incomplete history or unresolved failed extraction
   jobs defer the initial review. The nightly root job resumes after it succeeds. Find the report in
   `archive/retrospectives/initial.md` and later reviews by month in the same folder.

**Phone setup** (OwnTracks on the iPhone, D-385). The phone posts its position to serve over Tailscale; nothing is
public. Placeholders: `<tailnet ip>` is the VPS's Tailscale address (`tailscale ip -4` on the VPS, a `100.x.y.z`),
`<password>` a long random string you choose, `<user>` and `<device>` short ids you choose (letters, digits, `.`, `_`,
`-`; e.g. `me` and `iphone`).

1. On the VPS:
   1. The password: `openssl rand -base64 24 | sudo tee /etc/sbrain/creds/owntracks >/dev/null; sudo chgrp sbrain
      /etc/sbrain/creds/owntracks; sudo chmod 0640 /etc/sbrain/creds/owntracks`, then `sudo cat
      /etc/sbrain/creds/owntracks` to copy it to the phone.
   2. In `/etc/sbrain/sbrain.env`: `SBRAIN_OWNTRACKS_LISTEN=<tailnet ip>:8795`, then `sudo systemctl restart sbrain`.
      The log says `owntracks listening` (`journalctl -u sbrain | grep owntracks`); a malformed address or a missing
      credential stops serve with exit 78 and says why.
   3. The firewall: with nftables on default-deny inbound (see **Network**), open the port on the Tailscale interface
      only: `sudo nft add rule inet filter input iifname "tailscale0" tcp dport 8795 accept`, and the same line
      (`iifname "tailscale0" tcp dport 8795 accept`) in the input chain of `/etc/nftables.conf` so it survives a reboot
      (adapt the table and chain names to your ruleset). The deploy scripts manage no firewall. If your tailnet has ACLs,
      let your phone reach the VPS on `tcp:8795`.
   4. The source: `sudo sbrain source add location --connector owntracks --account <user>/<device> --domain personal`.
2. On the iPhone:
   1. The Tailscale app, signed in to your tailnet, VPN on (On Demand keeps it on).
   2. OwnTracks (App Store), its settings [UNVERIFIED: the exact labels of the current iOS version]:
      - **Mode**: `HTTP`;
      - **URL**: `http://<tailnet ip>:8795/owntracks`;
      - **Authentication**: on; **UserID** `<user>`; **Password** `<password>`;
      - **DeviceID** `<device>`; **TrackerID** two letters (shown on the map, e.g. `me`);
      - **Monitoring**: on the map screen, the monitoring button until it reads **Significant** (significant location
        changes: a fix after about 500 m or a region crossed, little battery);
      - Location permission **Always**, Background App Refresh on.
      Optional: add regions (OwnTracks' Regions: Home, Office…, with a radius): stays are named after them and their
      enter and leave are recorded.
      If OwnTracks refuses a plain `http://` URL [UNVERIFIED], serve it over HTTPS on the tailnet instead:
      `SBRAIN_OWNTRACKS_LISTEN=127.0.0.1:8795`, `sudo tailscale serve --bg --https=8443 http://127.0.0.1:8795`, and the
      URL `https://<host>.<tailnet>.ts.net:8443/owntracks` (no firewall rule then).
3. Check: on the phone, publish your position by hand (the map's publish button); then `sudo sbrain status` shows
   `connector  location (active): last push …`, and `sudo sbrain location today` lists today's stays and moves (one
   stay after the first fix). `journalctl -u sbrain | grep owntracks` shows `owntracks post stored`. A wrong password
   is a 401 the phone shows; under a halt, or before the source is added, the listener answers 503 and the phone keeps
   its fixes queued and posts them again. Fixes are stored and searchable (`memory_search`), never triaged; the main
   agent runs `sbrain location` when it needs to know where you were.

**The nightly live run** (04:30) plays the main flow with live models (its tokens counted, never capped, D-315), the fixture
Lead and a mock Telegram, on a scratch database. It sends nothing to anyone.

## Projects in the Claude app

Pick a project in the Claude app, pick a model, ask: the session already has what sbrain knows about the project
(D-439). Claude Code runs the chat, the model choice, the worktrees and the phone app; sbrain gives each session the
project context, its MCP tools (memory, messages, the Writer's drafts) and two skills (what someone said; a message
to a person, which the Writer drafts and you send). One Remote Control server runs per project, as
`sbrain-remote@<project>.service`.

Once per host, then once per project:

```sh
sudo sbrain lead login                       # once per host: a full claude.ai sign-in (not a setup token)
sudo sbrain project add <name> --repo <owner>/<repo>   # if the project is not registered yet
sudo sbrain project connect <name>           # the plug: a checkout at /srv/sbrain/home/data/worktrees/plug/<name>
sudo sbrain remote <name> --setup            # once, in a terminal: answer y to "Trust <dir>?" and "Enable Remote
                                             # Control?", wait for the server to register, then Ctrl-C
sudo systemctl enable --now sbrain-remote@<name>
```

Then open the Claude app (Code). The server's sessions are listed with the project's name as their prefix. Start a new
one there: it gets its own worktree under the checkout's `.claude/worktrees/`, and you pick the model in the app.

What `project connect` writes. It changes no file the repository tracks, and refuses when it would have to:
- `<data>/plug/<name>/settings.json`: the hooks and `SBRAIN_PROJECT`, given to the server with `--settings`;
- the checkout's `.claude/skills/sbrain-messages/` and `sbrain-write/`, plus `CLAUDE.local.md` at each session start.
  These, and `.claude/worktrees/`, are listed in the repository's `.git/info/exclude`;
- the user-scope MCP server `sbrain` (the stdio bridge `sbrain mcp`), written into the login's config directory with
  `claude mcp add-json`.

How it behaves:
- **Messages.** The context file opens with the skills' rules (draft, show, stop; send only when you say so), since
  Claude Code does not give the checkout's skills to a session in one of the app's worktrees of the default checkout.
- **Context.** At each session start, a hook builds the context and writes it to the session's `CLAUDE.local.md`.
  Claude Code loads that file whole. A hook's own output is cut at 10,000 characters, which is why the context goes
  through the file. After a resume or a compaction, the hook also prints what is new since the session's last build.
- **Effects.** Each owner message is its own turn. Asking for something again in a later message is a new effect, and
  the same call repeated within one message is a single effect.
- **Sending.** In review send mode (the default), a message you tell a session to send lands on your review card.
- **Halt.** `sudo sbrain halt` kills every server and its sessions within a second, a `--setup` run in a terminal
  included (it then ends with status 75), and nothing starts again until `sudo sbrain resume --confirm`.
- **Forget.** `sbrain forget … --confirm` removes the context files. Each running server and its sessions are
  restarted within 5 s, so no session keeps the forgotten text in memory, and again once serve commits the redacted
  notes (a session started in between read them before the commit). Claude Code's own transcripts in the login's
  config directory are not rewritten [ASSUMPTION: acceptable until a session is resumed].
- **Metering.** These sessions talk to Anthropic directly on your login, as Remote Control requires (D-179), so they
  are not metered by sbrain.
- **Restarts.** The server is restarted when it exits by itself: exit 4 after about 10 minutes without network, exit 69
  when it cannot register (retried after 30 s). What it left running in its process group is killed first. A deploy replaces the hooks and the bridge for the next session. A
  running supervisor keeps its own code until `sudo systemctl restart sbrain-remote@<name>`.
- **Logs.** `journalctl -u sbrain-remote@<name>` shows the server's starts and exits.

On a Mac or in dev, `sbrain project connect <name> --dir <checkout>` plugs an existing checkout. An ordinary
`claude --settings <data>/plug/<name>/settings.json` in it gets the same context, tools and skills, once the MCP server
is in that `claude`'s config: `SBRAIN_PLUG_CONFIG_DIR` names the config directory `project connect` writes it to
(default: the lead login's).

## Reach the cockpit over Tailscale

The web cockpit (INTERFACE.md §11.1: Inbox, Threads, Knowledge, Controls) listens on `127.0.0.1:8792` only. Tailscale
Serve publishes it on your tailnet at `https://<host>.<tailnet>.ts.net`, with a certificate tailscaled fetches and
renews itself; only devices signed in to your tailnet reach it, and only paired devices see a page (D-200, D-201,
D-413). `<host>` is the VPS's machine name in the tailnet, `<tailnet>` the tailnet's DNS name (`tailscale status`
shows both). [UNVERIFIED] end to end on a fresh VPS and tailnet; the commands' Tailscale side is covered with a fake
`tailscale` CLI.

1. **Install Tailscale** on the VPS: `sudo sh provision.sh --tailscale` (the official package repository,
   `pkgs.tailscale.com/stable`, Debian or Ubuntu; skipped when `tailscale` is already installed; enables
   `tailscaled`), or by hand from Tailscale's Linux install page. The script never signs in and changes no firewall.
2. **Sign in**: `sudo tailscale up`. It prints `To authenticate, visit:` and a URL; open it in any browser, sign in to
   your tailnet and approve the machine. It returns with `Success.` once the node is up. Headless alternative: an auth
   key from the admin console, `sudo tailscale up --auth-key=file:<path>`.
3. **Turn on HTTPS certificates**, once per tailnet: admin console → DNS → MagicDNS on, then HTTPS Certificates →
   Enable. The tailnet's machine names then appear in the public Certificate Transparency logs (Tailscale's HTTPS
   documentation).
4. **Publish**: `sudo sbrain cockpit expose`. It checks that `tailscale` is installed and the node is `Running` (else
   it prints the command to run), that the tailnet has HTTPS certificates (else it names step 3 and changes nothing),
   then runs `tailscale serve --bg --https=443 http://127.0.0.1:<SBRAIN_WEB_PORT>` (through sudo; kept across reboots)
   and writes `SBRAIN_COCKPIT_URL=https://<host>.<tailnet>.ts.net` into `/etc/sbrain/sbrain.env` (every other line, the
   owner and the mode kept). It prints the URL and the next steps. Running it again changes nothing.
5. `sudo systemctl restart sbrain`, so serve reads the URL (pairing links, the push subject).
6. **Pair a device**: `sudo sbrain cockpit pair` prints `https://<host>.<tailnet>.ts.net/pair?code=…`, valid 10
   minutes, once. On the phone or laptop, with the Tailscale app signed in to the same tailnet and connected, open
   the link and confirm on the page (opening it pairs nothing; the confirm does). Pair each device with its own link.
7. On a phone, add it to the home screen (iOS Safari: Share → Add to Home Screen; Android Chrome: menu → Add to home
   screen), then turn on push in Controls if you want it [UNVERIFIED: iOS delivers web push only to a home-screen app].

`sudo sbrain cockpit devices` lists the paired devices and `sudo sbrain cockpit revoke <id>` cuts one off at once.

**Quick answers on the iPhone** (`/quick`, D-428). The Ask page answers a question you were asked, typed, pasted or
dictated, or one tap on a latest message, in your words; nothing is sent until you tap Send. It needs `sbrain serve`
(the standalone `sbrain cockpit web` has no warm Claude process and says so) and an open Claude lane.

- **Home-screen icon**: in Safari, open `https://<host>.<tailnet>.ts.net/quick`, then Share → Add to Home Screen. The
  page links its own manifest (`/quick.webmanifest`, `start_url /quick`), so that icon opens on Ask, while an icon added
  from any other page opens on the Inbox [UNVERIFIED: that iOS takes the manifest of the page it is added from]. A
  home-screen app keeps its own cookies, apart from Safari's [ASSUMPTION, iOS behaviour]: if it opens on "This device is
  not paired", pair it with its own link (`sudo sbrain cockpit pair`, open the link inside the home-screen app, or
  pair Safari and add the icon after).
- **Apple Shortcut, dictated**: Shortcuts → New Shortcut, named e.g. *Ask sbrain*: action *Dictate Text* (stop
  listening: After Pause), then *URL* `https://<host>.<tailnet>.ts.net/quick?q=` followed by the *Dictated Text* variable
  with *URL Encode* applied (the *URL Encode* action between them), then *Open URLs*. `go=1` asks as soon as the page
  loads: add `&go=1` at the end of the URL. Without it the question is only put in the field, for you to read and tap
  Ask. The page's script asks once and removes `go=1` from the address, so a reload asks nothing; a GET alone never
  calls the model.
- **Apple Shortcut, from the clipboard**: the same with *Get Clipboard* instead of *Dictate Text* (copy a message in
  any app, run the shortcut, the answer streams).
- **Action button** (iPhone 15 Pro and later): Settings → Action Button → Shortcut → *Ask sbrain*. A long press then
  dictates and asks. [UNVERIFIED end to end: *Open URLs* from a shortcut opens Safari, not the home-screen app, so Safari
  must be paired too; and whether Safari's stream reaches the page through `tailscale serve` without buffering.]
- **What the page says when nothing can answer**: serve not running (or this cockpit alone), halted (Controls →
  Resume), or no Claude lane open (with when the first one reopens). The question stays in the field in every case,
  and in the device's storage until it is answered. The first words' time shows under each answer (the goal is about
  5 s for the whole answer); each answer's run records it too (`runs.context_manifest->'ms'`).

**Diagnose**: `sudo sbrain cockpit expose --check` prints whether Tailscale is running, whether the serve mapping is
present, the URL in `sbrain.env`, and whether they agree; it changes nothing and exits 0 only when all agree.
`tailscale serve status` shows Tailscale's side. The page does not load: the device is off the tailnet, or serve is
stopped (`sudo systemctl status sbrain`). A form refused with `cross-origin request refused`: open the cockpit at the URL
`expose` printed and restart serve after `expose`. Without `SBRAIN_COCKPIT_URL`, `sbrain cockpit pair` prints a
`http://localhost:8792` link (for an `ssh -L 8792:127.0.0.1:8792` tunnel) and says `sudo sbrain cockpit expose`
publishes it.

**Remove**: `sudo sbrain cockpit expose --off` removes that one mapping (`tailscale serve --https=443 --set-path=/ off`; without `--set-path` Tailscale drops every handler on 443) and leaves
`SBRAIN_COCKPIT_URL` in place; it says so. Other mappings (the OwnTracks `--https=8443` one, **Phone setup**) stay.
Paired devices keep their cookies until revoked.

What is reachable: the cockpit, by devices of your tailnet (and only those its access rules let reach the VPS), and
nothing else; Funnel (Tailscale's public exposure) is never used, so nothing is on the internet. Serve is answered by
`tailscaled` on the tailnet address, so no firewall rule is needed [ASSUMPTION]. Tailscale's identity headers are not
authentication (D-201): the paired-device cookie is.

## The door

The door (DECISIONS.md D-449) lets your Claude app, on the phone too, search your messages and read the profiles of the
people you know. It only reads, it is a separate program with its own login, and it is **closed until you open it**.
It needs the live links of `devbox/live/install.sh` (Caddy and the wildcard certificate).

The first time on a server that runs an older version, deploy twice, the second time with `--no-pull`: the first run still
follows the old script, which does not know the door.

Open it, in your own terminal on the server (`new` refuses anywhere else, so the key never lands in an agent's
transcript):

```sh
sudo sbrain-door trial on             # invented answers first
sudo sbrain-door on <live domain>     # prints the address
sudo sbrain-door new                  # shows the key, once
```

In Claude on a computer: **Customize > Connectors > Add > Add custom connector**; paste the address, **Continue**; sign-in
method **API key**, paste the key, send as **Authorization: Bearer**. (An older dialog: **No sign-in**, then a request
header `authorization` with the value `Bearer <key>`.) Ask for "the blue bicycle" on the phone, typed, then by voice.
When it answers, `sudo sbrain-door trial off` and it answers for real.

Then, in Claude: the three sbrain tools **Always allow**; every tool of the other connectors that writes or sends (mail,
drive, calendar, Slack) **Needs approval**, because a message someone sent you could try to steer Claude into using them.

| | |
|---|---|
| `sudo sbrain-door off` | close it now: a lost phone, a doubt. Then sign out of all sessions on claude.ai. `on` opens it again |
| `sudo sbrain-door new`, then `finish` | change the key: the old one works until `finish` |
| `sudo sbrain-door revoke` | no key works |
| `sudo sbrain-door log` | when it was asked, which tool, which message ids: no words, no texts |
| `sudo sbrain-door status` | open or closed, address, keys, messages read today |
| `sudo sbrain-door reset` | after the stop at 5,000 messages in 24 hours, if it was you |

### ChatGPT

ChatGPT takes no key, so it comes in through OpenAI's own tunnel (D-453): a small program on the server calls OpenAI and
waits for questions there. Nothing new is open on the internet.

1. On platform.openai.com, in your **personal** organisation (never a company's: its administrators could use the
   tunnel), **Settings > Tunnels**: create a tunnel tied to your personal ChatGPT workspace, and copy its id.
2. **Settings > API keys**: create a restricted key with only **Tunnels: Read and Use**.
3. In your own terminal on the server: `sudo sbrain-door gpt on`. It asks for both, once.
4. On chatgpt.com, **Plugins > + > Add custom MCP server**: name `My memory`; connection **Tunnel**, yours;
   **No authentication**. Then install it, and add to your custom instructions: "For any question about me, my life or
   people I know, always check My memory MCP first, without asking me."

`sudo sbrain-door gpt off` closes this way in alone, `gpt forget` also deletes the two values here. `off`, `revoke` and a
halt close both. An update of the program is a new version and SHA-256 at the top of `deploy/door/sbrain-door`.

`sudo sbrain halt` closes it too, and `resume` opens it again if it was on. Changing Anthropic's address ranges (their page
"IP addresses", section "Connectors") means editing them in `deploy/door/sbrain-door` and running `on` again.

## Network

Nothing of sbrain listens on a public interface; Caddy, on 80 and 443, passes the live links and, once you open it,
**The door**:
- the metering proxy and the gate MCP endpoint bind `127.0.0.1` (the agent sessions run on the host, D-273);
- the web cockpit binds `127.0.0.1:8792`, and `sudo sbrain cockpit expose` publishes it on your tailnet with
  `tailscale serve` (**Reach the cockpit over Tailscale**);
- Postgres stays on localhost;
- the Bear pusher on the Mac comes in over SSH on the tailnet, like you (D-360): nothing new listens;
- the OwnTracks listener (D-385), when `SBRAIN_OWNTRACKS_LISTEN` is set, binds the VPS's tailnet address, port 8795:
  open it on `tailscale0` only (**Phone setup**, step 1.3).

The script changes no firewall; it installs Tailscale only with `--tailscale`, and never signs in or publishes
anything. On the VPS, do this:
- install Tailscale (`provision.sh --tailscale` or by hand) and sign in (`sudo tailscale up`);
- allow SSH only on `tailscale0` (and, with the phone's location on, `tcp 8795` on `tailscale0`);
- set nftables to default-deny inbound;
- turn on unattended security upgrades.

ARCHITECTURE.md §13.4 "Network" and "Host" describe this.
