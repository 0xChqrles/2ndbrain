#!/bin/sh
# deploy/deploy.sh: deploy the checked-out code on an sbrain host (ARCHITECTURE.md §13.4 "Deploy"; as built: D-234).
# Run as root:
#
#   sudo sh /srv/sbrain/app/deploy/deploy.sh [--no-pull] [--no-restart] [--ref <branch>]
#
# In order: git pull --ff-only (unless --no-pull); pnpm install --frozen-lockfile --ignore-scripts and build; the
# pinned Claude Code CLI for the step runner and the agent image (rebuilt only when their pins change); sbrain migrate
# (forward-only); restart sbrain and wait until it holds its lock; sbrain selftest. Every step stops the deploy on
# failure. Pending approvals survive a deploy (policy_rev is not in the action hash, D-80); stages are idempotent from
# domain state (D-72), so a restart mid-flow is safe (the crash suite proves it).
# Rolling back code: git -C /srv/sbrain/app checkout <previous sha> && sh deploy.sh --no-pull. Migrations are
# forward-only (expand/contract), so the previous code runs on the newer schema.
set -eu

APP=/srv/sbrain/app
PULL=1
RESTART=1
REF=
while [ $# -gt 0 ]; do
  case "$1" in
    --no-pull) PULL=0; shift ;;
    --no-restart) RESTART=0; shift ;;
    --ref) REF=$2; shift 2 ;;
    *) echo "unknown option $1" >&2; exit 64 ;;
  esac
done
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
say() { printf '\n== %s\n' "$*"; }
export PATH="/opt/sbrain/node/bin:$PATH" COREPACK_HOME=/opt/sbrain/corepack COREPACK_ENABLE_DOWNLOAD_PROMPT=0
cd "$APP"

if [ "$PULL" = 1 ]; then
  say "git pull"
  [ -z "$REF" ] || git checkout -q "$REF"
  git pull -q --ff-only
fi
REV=$(git rev-parse --short HEAD 2>/dev/null || echo local)

say "install and build ($REV)"
corepack pnpm install --frozen-lockfile --ignore-scripts --reporter=silent
corepack pnpm -r run build >/dev/null

say "Claude Code CLI for the step runner (pinned by agent-image/claude)"
PIN=$(sha256sum agent-image/claude/package-lock.json | cut -d' ' -f1)
if [ "$(cat /opt/sbrain/claude/.pin 2>/dev/null || true)" != "$PIN" ]; then
  rm -rf /opt/sbrain/claude.new
  install -d /opt/sbrain/claude.new
  cp agent-image/claude/package.json agent-image/claude/package-lock.json agent-image/claude/.npmrc /opt/sbrain/claude.new/
  (cd /opt/sbrain/claude.new && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --silent)
  arch=$(uname -m | sed 's/x86_64/x64/; s/aarch64/arm64/')
  install -d /opt/sbrain/claude.new/bin
  ln -sfn "/opt/sbrain/claude/node_modules/@anthropic-ai/claude-agent-sdk-linux-$arch/claude" /opt/sbrain/claude.new/bin/claude
  echo "$PIN" > /opt/sbrain/claude.new/.pin
  rm -rf /opt/sbrain/claude
  mv /opt/sbrain/claude.new /opt/sbrain/claude
fi
/opt/sbrain/claude/bin/claude --version

say "agent image"
IMG_PIN=$(cat agent-image/Dockerfile agent-image/claude/package-lock.json | sha256sum | cut -c1-12)
if ! docker image inspect "sbrain-agent:$IMG_PIN" >/dev/null 2>&1; then
  docker build -q -t "sbrain-agent:$IMG_PIN" agent-image
fi
docker tag "sbrain-agent:$IMG_PIN" sbrain-agent:current

say "migrate"
/usr/local/bin/sbrain migrate

if [ "$RESTART" = 1 ]; then
  say "restart"
  systemctl restart sbrain
  i=0
  until /usr/local/bin/sbrain status 2>/dev/null | grep -q '^serve      running'; do
    i=$((i + 1))
    if [ "$i" -ge 60 ]; then
      echo "sbrain did not come up; journalctl -u sbrain -n 50" >&2
      exit 1
    fi
    sleep 1
  done
fi

say "selftest"
/usr/local/bin/sbrain selftest
echo "deployed $REV"
