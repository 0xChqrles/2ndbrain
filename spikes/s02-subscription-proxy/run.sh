#!/bin/sh
# S02: Claude Code on the subscription token, through a recording proxy (issue #1).
# Needs CLAUDE_CODE_OAUTH_TOKEN (claude setup-token) in ~/.config/2ndbrain/dev.env. Costs a few Haiku calls.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
set -a; . "$HOME/.config/2ndbrain/dev.env"; set +a
rm -rf "$HERE/out"; mkdir -p "$HERE/out"
node "$HERE/proxy.mjs" 2>"$HERE/out/proxy.stderr" &
PROXY=$!
trap 'kill $PROXY 2>/dev/null' EXIT
sleep 1
WORK=$(mktemp -d)
cd "$WORK"

run() { # $1 = label, rest = env assignments; prompt is fixed and tiny
  label=$1; shift
  echo "{\"kind\":\"phase\",\"label\":\"$label\"}" >> "$HERE/out/requests.jsonl"
  env -u ANTHROPIC_API_KEY "$@" HTTPS_PROXY=http://127.0.0.1:8791 HTTP_PROXY=http://127.0.0.1:8791 NO_PROXY=127.0.0.1,localhost \
    claude -p "Reply with the single word: ok" --model haiku --output-format json --setting-sources "" \
      --strict-mcp-config --max-turns 1 > "$HERE/out/$label.json" 2>"$HERE/out/$label.stderr" || true
  python3 -c "import json;d=json.load(open('$HERE/out/$label.json'));print('$label:', d.get('result'), '| error:', d.get('is_error'), '| usage:', d.get('usage',{}).get('output_tokens'))" 2>/dev/null || echo "$label: no json"
}

# A: defaults (shows every direct call the CLI makes in OAuth mode)
run A ANTHROPIC_BASE_URL=http://127.0.0.1:8790
# B: production env (non-essential traffic off) + session header
run B ANTHROPIC_BASE_URL=http://127.0.0.1:8790 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_TELEMETRY=1 \
  DISABLE_ERROR_REPORTING=1 ANTHROPIC_CUSTOM_HEADERS="x-sbrain-session: s02testsession"
# C: session id as a base-URL path prefix instead of a header
run C ANTHROPIC_BASE_URL=http://127.0.0.1:8790/s/s02pathsession CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
  DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1
rm -rf "$WORK"
