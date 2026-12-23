#!/usr/bin/env bash
# Gives the owner's CLIs sbrain's find (D-448): the MCP server `sbrain`, at user level, in Claude Code, Codex, opencode
# and agy. Run as the owner, on the dev machine or on the Mac; safe to run again.
#   find.sh                              on the dev machine
#   find.sh <user@address> <ssh key>     elsewhere: the same server, over ssh
set -uo pipefail
cmd=(sbrain mcp)
if [ $# -ge 2 ]; then cmd=(ssh -T -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -i "$2" "$1" sbrain mcp); fi
fail=0
try() { local name=$1 out; shift; if out=$("$@" 2>&1 </dev/null); then echo "ok      $name"; else echo "FAILED  $name: $(tail -n 2 <<<"$out")"; fail=1; fi; }
if command -v claude >/dev/null; then
  claude mcp remove -s user sbrain >/dev/null 2>&1 </dev/null
  try claude claude mcp add -s user sbrain -- "${cmd[@]}"
fi
command -v codex >/dev/null && try codex codex mcp add sbrain -- "${cmd[@]}"
command -v opencode >/dev/null && try opencode opencode mcp add --global sbrain -- "${cmd[@]}"
command -v agy >/dev/null && try agy agy mcp add sbrain -- "${cmd[@]}"
exit $fail
