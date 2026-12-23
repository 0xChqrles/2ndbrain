#!/usr/bin/env bash
# The session, clipboard and mount commands on the dev machine. Run as root; safe to run again.   install.sh <user>
set -euo pipefail
U=${1:?user}; HERE=$(cd "$(dirname "$0")" && pwd); H=$(getent passwd "$U" | cut -d: -f6)
install -d /etc/devbox; install -m 0644 "$HERE/tmux.conf" /etc/devbox/tmux.conf
install -m 0755 "$HERE/devbox-session" "$HERE/devbox-mount" /usr/local/bin/
install -d -o "$U" -g "$U" "$H/.local/bin"
for n in xclip xsel wl-paste wl-copy; do install -m 0755 -o "$U" -g "$U" "$HERE/clip" "$H/.local/bin/$n"; done
echo "d /run/devbox 0700 $U $U -" > /etc/tmpfiles.d/devbox.conf; systemd-tmpfiles --create /etc/tmpfiles.d/devbox.conf
# A lost connection is noticed in 15 s, and the next one may take over the clipboard's socket.
printf 'Match User %s\n\tClientAliveInterval 5\n\tClientAliveCountMax 3\n\tStreamLocalBindUnlink yes\nMatch all\n' "$U" > /etc/ssh/sshd_config.d/90-devbox.conf
sshd -t && systemctl reload ssh
echo ok
