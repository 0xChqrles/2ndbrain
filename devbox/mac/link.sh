#!/bin/zsh
# Gives the dev machine this Mac's clipboard and its Desktop, Downloads and temporary files (read only), at the same
# paths, so a pasted screenshot or a dragged file works in a remote session. Started by the first session and kept
# alive while one is open. It runs from the terminal, not from launchd: macOS lets the terminal read those folders.
source ${DEVBOX_DIR:-$HOME/.config/devbox}/config
run=$HOME/.cache/devbox; mkdir -p $run
zmodload zsh/system
: >>$run/link.lock; zsystem flock -t 0 $run/link.lock 2>/dev/null || exit 0   # one link per Mac
s=(ssh -i $DEVBOX_KEY -o IdentitiesOnly=yes -o ServerAliveInterval=5 -o ServerAliveCountMax=3 -o ConnectTimeout=8 -o LogLevel=ERROR)
share() { # a folder of the Mac, mounted at the same path over there, for as long as the connection holds
  local pipe=$run/pipe.$2; rm -f $pipe; mkfifo $pipe
  /usr/libexec/sftp-server -R <$pipe | $s $DEVBOX_HOST "devbox-mount ${(q)1}" >$pipe
}
idle=0
while (( idle < 3 )); do
  $s -N -o ExitOnForwardFailure=yes -R /run/devbox/clip.sock:$run/clip.sock $DEVBOX_HOST & c=$!
  share $HOME/Desktop 1 & a=$!; share $HOME/Downloads 2 & b=$!; share /var/folders 3 & d=$!
  while kill -0 $c 2>/dev/null && kill -0 $a 2>/dev/null; do
    sleep 20
    if pgrep -qf "$DEVBOX_HOST devbox-session"; then idle=0; else (( ++idle >= 3 )) && break; fi
  done
  kill $c $a $b $d 2>/dev/null; pkill -f "$DEVBOX_HOST devbox-mount"; wait
  pgrep -qf "$DEVBOX_HOST devbox-session" || (( idle++ )); sleep 2
done
