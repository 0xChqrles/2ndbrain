#!/bin/zsh
# Install or update the Mac side, copied out of the repository so that no branch or worktree can break it.
#   devbox/mac/install.sh <user@address> <ssh key> [project folder…]
set -e
[[ -n $1 && -r $2 ]] || { print "usage: install.sh <user@address> <ssh key> [project folder…]" >&2; exit 1 }
here=${0:A:h}; dir=$HOME/.config/devbox; run=$HOME/.cache/devbox; agent=$HOME/Library/LaunchAgents/devbox.clip.plist
mkdir -p $dir $run $HOME/Library/LaunchAgents
print -r -- "DEVBOX_HOST=${(q)1}
DEVBOX_KEY=${(q)2}" > $dir/config
shift 2; touch $dir/projects
for p in "$@"; do grep -qxF -- ${p:A} $dir/projects || print -r -- ${p:A} >> $dir/projects; done
install -m 0644 $here/devbox.zsh $dir/; install -m 0755 $here/link.sh $here/clip.sh $dir/
cat > $agent <<P
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>devbox.clip</string>
<key>ProgramArguments</key><array><string>$dir/clip.sh</string></array>
<key>inetdCompatibility</key><dict><key>Wait</key><false/></dict>
<key>Sockets</key><dict><key>Listener</key><dict><key>SockPathName</key><string>$run/clip.sock</string><key>SockPathMode</key><integer>384</integer></dict></dict>
</dict></plist>
P
launchctl bootout gui/$UID/devbox.clip 2>/dev/null || true
rm -f $run/clip.sock; launchctl bootstrap gui/$UID $agent
line='source ~/.config/devbox/devbox.zsh'
grep -qxF "$line" ~/.zshrc || { cp ~/.zshrc $dir/zshrc.before; printf '\n# claude, codex, agy and opencode open on the dev machine (2ndbrain, devbox/)\n%s\n' "$line" >> ~/.zshrc; }
print "ok. Projects on the dev machine:"; cat $dir/projects
