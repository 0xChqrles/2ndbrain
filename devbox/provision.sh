#!/usr/bin/env bash
# The owner's dev machine on the VPS (issue #114, step 1). Run as root on the host; safe to run again.
#
#   devbox/provision.sh <user> <home>
#
# <home> is the same path as on the owner's Mac (e.g. /Users/me), so that a project, its sessions, its memory and a
# file dragged into the terminal have one path on both machines.
#
# The homes live on their own volume, whose space is reserved up front: whatever sbrain downloads, the owner's
# sessions keep their disk (on 2026-12-19 sbrain's downloads filled the only one).
set -euo pipefail
USER_NAME=${1:?user}; USER_HOME=${2:?home}
VOLUME=${DEVBOX_VOLUME:-/var/lib/devbox/homes.img}; SIZE=${DEVBOX_SIZE:-120G}
ROOT=$(dirname "$USER_HOME")
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
case "$ROOT" in /|/home|/root) echo "refusing to mount a volume on $ROOT" >&2; exit 1;; esac

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq zsh tmux git curl rsync jq ripgrep fd-find unzip build-essential python3 python3-venv \
  sshfs fuse3 xclip xvfb ffmpeg >/dev/null

if ! mountpoint -q "$ROOT"; then
  if [ -e "$ROOT" ] && [ -n "$(ls -A "$ROOT")" ]; then echo "$ROOT exists and is not empty" >&2; exit 1; fi
  mkdir -p "$(dirname "$VOLUME")" "$ROOT"
  if [ ! -e "$VOLUME" ]; then
    fallocate -l "$SIZE" "$VOLUME.new"
    mkfs.ext4 -q -m 0 -E nodiscard "$VOLUME.new"
    mv "$VOLUME.new" "$VOLUME"
  fi
  # nodiscard: a trim would punch holes in the file and give the reserved space back to the root disk.
  grep -qF "$VOLUME " /etc/fstab || echo "$VOLUME $ROOT ext4 loop,nodiscard,nofail 0 2" >> /etc/fstab
  systemctl daemon-reload
  mount "$ROOT"
fi

id "$USER_NAME" >/dev/null 2>&1 || useradd --create-home --home-dir "$USER_HOME" --shell /usr/bin/zsh "$USER_NAME"
echo "$USER_NAME ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/devbox-"$USER_NAME"
chmod 0440 /etc/sudoers.d/devbox-"$USER_NAME"
loginctl enable-linger "$USER_NAME"
install -d -m 0700 -o "$USER_NAME" -g "$USER_NAME" "$USER_HOME/.ssh"
install -m 0600 -o "$USER_NAME" -g "$USER_NAME" /root/.ssh/authorized_keys "$USER_HOME/.ssh/authorized_keys"

cat > "$USER_HOME/.zshenv" <<'Z'
# Written by devbox/provision.sh. Read by every zsh, the non-interactive ones an ssh command starts included.
export PATH="$HOME/.local/bin:$HOME/.opencode/bin:$HOME/.local/share/mise/shims:$PATH"
export LANG=C.UTF-8
[ -f "$HOME/.zshenv.local" ] && . "$HOME/.zshenv.local"
Z
chown "$USER_NAME:$USER_NAME" "$USER_HOME/.zshenv"
df -h "$ROOT" | tail -1
echo "ok: $USER_NAME in $USER_HOME"
