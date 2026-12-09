#!/bin/sh
# Installs (or updates) the Bear pusher on the owner's Mac (D-360; deploy/mac/README.md). Run from a checkout of this
# repository, as yourself (not root):
#
#   sh deploy/mac/install-bear-push.sh <ssh host> [source] [remote command]
#
# <ssh host>: the VPS as `ssh` knows it (a Host of ~/.ssh/config reaching it over Tailscale, with a key that needs no
# passphrase prompt). [source]: the sbrain source id (default `bear`). [remote command]: what runs on the VPS (default
# `/usr/local/bin/sbrain bear ingest <source>`, for an ssh login as root; as another user, `sudo -n /usr/local/bin/sbrain
# bear ingest <source>` with passwordless sudo).
#
# It copies the pusher to ~/Library/Application Support/sbrain-bear/bear-push.mts, writes the launchd agent
# ~/Library/LaunchAgents/com.sbrain.bear-push.plist and (re)loads it: the first run sends every note. Run it again after
# pulling a new version. Uninstall: launchctl bootout gui/$(id -u)/com.sbrain.bear-push, then delete the plist and the
# directory (the state file in it is what makes later runs send only changes).
set -eu

HOST=${1:-}
SOURCE=${2:-bear}
if [ -z "$HOST" ]; then
  echo "usage: sh deploy/mac/install-bear-push.sh <ssh host> [source] [remote command]" >&2
  exit 64
fi
REMOTE=${3:-/usr/local/bin/sbrain bear ingest $SOURCE}
REPO=$(cd "$(dirname "$0")/../.." && pwd)
BEARCLI=/Applications/Bear.app/Contents/MacOS/bearcli

NODE=$(command -v node || true)
[ -n "$NODE" ] || { echo "node not found: brew install node (24 or later)" >&2; exit 1; }
MAJOR=$("$NODE" -p 'process.versions.node.split(".")[0]')
[ "$MAJOR" -ge 24 ] || { echo "node $MAJOR at $NODE: 24 or later is needed (it runs the TypeScript file as is)" >&2; exit 1; }
[ -x "$BEARCLI" ] || { echo "$BEARCLI not found: Bear 2.8 or later bundles it" >&2; exit 1; }
"$BEARCLI" list --count --format json >/dev/null || { echo "bearcli cannot read your notes (open Bear once?)" >&2; exit 1; }
ssh -o BatchMode=yes -o ConnectTimeout=15 "$HOST" true \
  || { echo "ssh $HOST does not log in without a prompt: fix ~/.ssh/config (Host, User, IdentityFile) first" >&2; exit 1; }

DIR="$HOME/Library/Application Support/sbrain-bear"
LOG="$HOME/Library/Logs/sbrain-bear-push.log"
PLIST="$HOME/Library/LaunchAgents/com.sbrain.bear-push.plist"
mkdir -p "$DIR" "$HOME/Library/Logs" "$HOME/Library/LaunchAgents"
chmod 700 "$DIR"
cp "$REPO/sbrain/src/conn/bear/push.ts" "$DIR/bear-push.mts"

# XML-escape the values (a path or a command may hold & or <), then put them in the template.
esc() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/[|\\&]/\\&/g'; }
sed -e "s|@NODE@|$(esc "$NODE")|" -e "s|@SCRIPT@|$(esc "$DIR/bear-push.mts")|" -e "s|@SSH_HOST@|$(esc "$HOST")|" \
    -e "s|@SOURCE@|$(esc "$SOURCE")|" -e "s|@REMOTE@|$(esc "$REMOTE")|" -e "s|@LOG@|$(esc "$LOG")|" \
    "$REPO/deploy/mac/com.sbrain.bear-push.plist" > "$PLIST"
plutil -lint "$PLIST" >/dev/null

DOMAIN="gui/$(id -u)"
launchctl bootout "$DOMAIN/com.sbrain.bear-push" 2>/dev/null || true
launchctl bootstrap "$DOMAIN" "$PLIST"
echo "installed: $PLIST (every 60 s; the first run sends every note, then only changes)"
echo "log: tail -f \"$LOG\"    state: $DIR/state.json    now: launchctl kickstart -k $DOMAIN/com.sbrain.bear-push"
