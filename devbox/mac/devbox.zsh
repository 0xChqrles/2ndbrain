# The Mac side of the dev machine (issue #114, step 1). Sourced from ~/.zshrc; installed by devbox/mac/install.sh.
#
# In a project listed in ~/.config/devbox/projects, claude, codex, agy and opencode open on the dev machine, in the
# same folder. Anywhere else they run here, as before. `here claude` runs one on the Mac whatever the folder is.
#   vps          the sessions that are running, to pick one up again
#   vps <name>   pick that one up
#   vps sh       a shell on the dev machine, in this folder
DEVBOX_DIR=${DEVBOX_DIR:-$HOME/.config/devbox}
source $DEVBOX_DIR/config   # DEVBOX_HOST=user@address  DEVBOX_KEY=path of the SSH key

typeset -ga _devbox_ssh
_devbox_ssh=(ssh -i $DEVBOX_KEY -o IdentitiesOnly=yes -o ServerAliveInterval=5 -o ServerAliveCountMax=3
  -o ConnectTimeout=8 -o LogLevel=ERROR)

_devbox_project() {
  local p; [[ -r $DEVBOX_DIR/projects ]] || return 1
  while IFS= read -r p; do [[ -n $p && ( $PWD == $p || $PWD == $p/* ) ]] && return 0; done < $DEVBOX_DIR/projects
  return 1
}

# Attach, and attach again by itself after a lost connection (a closed laptop, another network). ssh answers 255 for
# its own failures and the command's code otherwise: a session that ended normally is never reopened.
_devbox_attach() {
  local rc lost=0
  ( $DEVBOX_DIR/link.sh >/dev/null 2>&1 &! )
  while true; do
    $_devbox_ssh -t $DEVBOX_HOST "devbox-session ${(j: :)${(@q)@}}"; rc=$?
    (( rc == 255 )) || break
    # The terminal is still in the lost program's mode: leave its screen, mouse and keyboard modes.
    printf '\e[?1049l\e[?1000l\e[?1002l\e[?1003l\e[?1006l\e[?2004l\e[?1004l\e[>4m\e[<u\e[?25h'; stty sane
    (( lost++ )) || print -P "%F{yellow}Connection lost. Your session is still running; reconnecting (Ctrl-C to stop)…%f"
    sleep 1 || return 130
  done
  return $rc
}

_devbox_cli() {
  local cli=$1; shift
  # A pipe or a script (`claude -p … | jq`) gets a plain run without a session around it.
  if ! _devbox_project; then command $cli "$@"
  elif [[ -t 0 && -t 1 ]]; then _devbox_attach open $(uuidgen) $PWD $cli "$@"
  else $_devbox_ssh $DEVBOX_HOST "devbox-session plain ${(q)PWD} $cli ${(j: :)${(@q)@}}"
  fi
}

# `function name`, not `name()`: the owner's aliases of the same names would be expanded in the second form. The
# aliases still apply when typed, and their flags arrive here as arguments.
function claude { _devbox_cli claude "$@" }
function codex { _devbox_cli codex "$@" }
function agy { _devbox_cli agy "$@" }
function opencode { _devbox_cli opencode "$@" }
function here { command "$@" }
function vps {
  case ${1:-} in
    '') local list pick; list=("${(@f)$($_devbox_ssh $DEVBOX_HOST devbox-session list)}")
        [[ -n $list[1] ]] || { print 'No session is running.'; return }
        local i; for i in {1..$#list}; do print "$i) ${list[$i]//$'\t'/  }"; done
        read "pick?Number (Enter to leave): "; [[ $pick == <1-> && -n $list[$pick] ]] && _devbox_attach attach ${list[$pick]%%$'\t'*} ;;
    sh) _devbox_attach open $(uuidgen) $PWD zsh ;;
    *) _devbox_attach attach $1 ;;
  esac
}
