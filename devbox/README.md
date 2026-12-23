# The dev machine

The owner's sessions run on the VPS, and every dev server there gets a link (issue #114, D-446, D-447). It is separate
from sbrain: another user, another volume, its own services. sbrain's halt, deploys and disk use do not touch it.

| Path | Runs on | What it does |
|---|---|---|
| `provision.sh <user> <home>` | VPS, root | the owner's user, on a volume whose space is reserved; `<home>` is the Mac's path |
| `clis.sh` | VPS, the owner | Node, Claude Code, Codex, opencode, agy |
| `host/install.sh <user>` | VPS, root | `devbox-session` (tmux), `devbox-mount`, the clipboard commands |
| `live/dns.yaml` | AWS | `*.<live domain>` and a key that can only renew its certificate |
| `live/install.sh <user> <live domain> <address>` | VPS, root | the links: Caddy for HTTPS, `live.ts` to find servers and route |
| `find.sh [<user@address> <key>]` | VPS and Mac, the owner | sbrain's find in all four CLIs (D-448) |
| `mac/install.sh <user@address> <key> [project…]` | Mac | `claude`, `codex`, `agy`, `opencode` open on the VPS in the listed projects |

`live/install.sh` needs Caddy with the `caddy-dns/route53` plugin at `/usr/local/bin/caddy`, the key in
`/etc/devbox/caddy.env` (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`). It
opens ports 80 and 443 in `/etc/nftables.conf` when that file drops by default; a firewall at the hosting provider, if
there is one, must let them in too. The links are public: whoever has one can open it, without Tailscale.

## Daily use

- `claude` (or `codex`, `agy`, `opencode`) in a listed project: a session on the VPS. It survives a lost connection, a
  closed laptop and a closed tab.
- `vps`: the running sessions, to pick one up. `vps sh`: a shell there. `here claude`: on the Mac after all.
- Paste a screenshot, or drag a file from the Desktop or Downloads: the paths are the same on both sides. Codex does
  not read a pasted image [ASSUMPTION: it reads the X11 clipboard itself]; drag the file instead.
- Start a dev server in a project under `~/dev`: its link is up a second or two later. `live` lists them.

## Find

In any of the four CLIs, in any folder, on the VPS or the Mac: "what did Alice say about the release?". The MCP server
`sbrain` gives three tools that only read: `about_owner` (your life pages: start there), `message_find` (by person,
place, subject or date) and `memory_get` (the thread around a message, or what is known about a person). Calling a CLI's `mcp list` shows whether it is connected.

## Links

A link is public. A project's first server gets `<project>-<suffix>`, the next ones `<project>-<port>-<suffix>`, a
worktree's `<project>-<worktree>-<suffix>`. The agents' own ports never get one (`isAgent` in `live/live.ts`).

## Tests

- `node --test devbox/live/live.test.ts` (Node 24)
- `devbox/mac/session.test.py <project>`: from the Mac, against the real machine
