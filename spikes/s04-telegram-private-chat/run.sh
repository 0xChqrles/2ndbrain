#!/bin/sh
# Spike S04 (#52): live Telegram private-chat checks. Reads TELEGRAM_BOT_TOKEN, TELEGRAM_OWNER_ID and
# TELEGRAM_OWNER_CHAT_ID from ~/.config/2ndbrain/dev.env (mounted read-only; nothing is printed or stored).
#   ./run.sh probe              no tap needed: sends 2 test messages, deletes them, prints facts (docs/spikes/S04-*.md)
#   ./run.sh tap-check [min]    sends 1 test card and reports what the owner's taps look like (default 5 min)
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
what=${1:-probe}
case "$what" in probe|tap-check) ;; *) echo "usage: $0 probe|tap-check [minutes]" >&2; exit 64 ;; esac
docker run --rm -e COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
  -v "$root":/w -v "$HOME/.config/2ndbrain/dev.env":/secrets/dev.env:ro -w /w \
  node:24-bookworm sh -c "corepack enable >/dev/null && pnpm install --ignore-scripts --frozen-lockfile >/dev/null \
    && cd sbrain && node_modules/.bin/tsx ../spikes/s04-telegram-private-chat/$what.mts ${2:-}"
