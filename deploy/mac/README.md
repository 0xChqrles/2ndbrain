# The Mac side: the Bear pusher

Bear runs on the owner's Mac; the VPS cannot read it. A small pusher on the Mac sends the notes to sbrain (D-360):

| Path | What |
|---|---|
| `sbrain/src/conn/bear/push.ts` | the pusher: node built-ins only, run as is by Node 24 or later (no build, no `pnpm install` on the Mac) |
| `deploy/mac/com.sbrain.bear-push.plist` | the launchd agent, a template: at login and every 60 s |
| `deploy/mac/install-bear-push.sh` | copies the pusher to `~/Library/Application Support/sbrain-bear/bear-push.mts`, writes the agent, loads it |

## How it works

Every minute the pusher asks Bear's own CLI (`bearcli`, inside Bear.app since Bear 2.8) for every note's metadata
(`bearcli list --location all`: live, archived and trashed notes, no text). A note whose modification date, Bear hash,
place, lock, tags, pins, title or attachments changed since the last successful push is read whole (`bearcli show`)
and sent; so is the list of every note id, from which the server learns which notes were deleted for good. The batch
goes over one ssh connection into `sbrain bear ingest <source>` on the VPS. The server stores each note version once
(a resend stores nothing twice) and answers `{"ok":true,…}`; only then does the pusher move its state file forward.
A failed push (no network, VPS down, laptop asleep) changes nothing: the next run sends the same notes again. With
nothing changed it still pushes every 10 minutes, so `sbrain status` shows it alive.

The pusher only reads: it never writes to Bear and never opens Bear's database (bearcli has Bear's own access to its
data, so no Full Disk Access is needed; checked on this Mac from a launchd agent). Locked notes are sent without
their text. Attachments (images, PDFs) are sent once each, with the note that holds them.

The first run (no state file) sends every note, the whole history: a few hundred notes with their attachments take
about a minute of bearcli time and tens of MB. On the VPS every note is then absorbed into
`knowledge/` by the absorb pass (`sudo sbrain absorb status` shows the progress); later edits are absorbed a few
minutes after the note stops changing.

## Install

On the VPS, once:

```sh
sudo sbrain source add bear --connector bear --account mac --domain personal
```

On the Mac, from a checkout of this repository (Node 24 or later: `brew install node`; Bear 2.8 or later):

1. ssh to the VPS without a prompt. In `~/.ssh/config`, a Host for the VPS over Tailscale, e.g.

   ```
   Host sbrain-vps
     HostName <the VPS's Tailscale name or 100.x address>
     User root
     IdentityFile ~/.ssh/<your key for the VPS>
   ```

   then `ssh -o BatchMode=yes sbrain-vps true` must succeed (a key with a passphrase needs it in the macOS keychain:
   `ssh-add --apple-use-keychain <key>` and `UseKeychain yes` in the Host).
2. `sh deploy/mac/install-bear-push.sh sbrain-vps` (a source id other than `bear` is the second argument; logging in
   as a user other than root, the third is `'sudo -n /usr/local/bin/sbrain bear ingest bear'`, with passwordless sudo
   for that user).
3. `tail -f ~/Library/Logs/sbrain-bear-push.log`: the first line reads `pushed: <n> notes, <n> changed, …; server:
   {"ok":true,…}`. On the VPS, `sudo sbrain status` shows `connector  bear (active): last push …`.

To check what would be sent without sending anything:
`node "$HOME/Library/Application Support/sbrain-bear/bear-push.mts" --stdout | wc -l` (one line per changed note plus
two). Run the install again after pulling a newer version. To start over (send everything again), delete
`~/Library/Application Support/sbrain-bear/state.json`: the server stores nothing twice.

Uninstall: `launchctl bootout gui/$(id -u)/com.sbrain.bear-push`, then delete
`~/Library/LaunchAgents/com.sbrain.bear-push.plist` and `~/Library/Application Support/sbrain-bear`. On the VPS,
`sudo sbrain forget source bear` erases what was ingested.
