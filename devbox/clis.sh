#!/usr/bin/env bash
# The owner's CLIs, each from its vendor's own installer, at its latest version (they update themselves, as on the
# Mac). Run as the owner on the dev machine; safe to run again.
set -uo pipefail
export PATH="$HOME/.local/bin:$HOME/.opencode/bin:$HOME/.local/share/mise/shims:$PATH"
log=$(mktemp -d)
node() { curl -fsSL https://mise.run | sh && mise use -g node@24 pnpm@11 uv@latest bun@latest \
  && mise settings add idiomatic_version_file_enable_tools node; }
# Not in a Node version's own folder: a project that pins another version would lose the command.
codex() { until [ -e "$log/node.code" ]; do sleep 1; done; npm install -g --prefix "$HOME/.local" @openai/codex; }
claude() { curl -fsSL https://claude.ai/install.sh | bash; }
opencode() { curl -fsSL https://opencode.ai/install | bash -s -- --no-modify-path; }
agy() { curl -fsSL https://antigravity.google/cli/install.sh | bash; }
for t in node codex claude opencode agy; do ("$t" >"$log/$t" 2>&1; echo $? >"$log/$t.code") & done; wait
mise reshim 2>/dev/null
bad=0
for t in node codex claude opencode agy; do
  [ "$(cat "$log/$t.code")" = 0 ] || { bad=1; echo "== $t failed"; tail -8 "$log/$t"; }
done
for c in node pnpm claude codex opencode agy; do printf '%-9s ' "$c"; command "$c" --version 2>&1 | head -1; done
rm -r "$log"; exit $bad
