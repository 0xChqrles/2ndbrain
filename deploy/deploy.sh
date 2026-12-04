#!/bin/sh
# deploy/deploy.sh: deploy the checked-out code on an sbrain host (ARCHITECTURE.md §13.4 "Deploy"; as built: D-234).
# Run as root:
#
#   sudo sh /srv/sbrain/app/deploy/deploy.sh [--no-pull] [--no-restart] [--ref <branch>]
#
# In order: git pull --ff-only (unless --no-pull); pnpm install --frozen-lockfile --ignore-scripts and build; the
# pinned Claude Code CLI for the step runner and the agent image (rebuilt only when their pins change); stop sbrain;
# sbrain migrate (forward-only); start sbrain and wait until it holds its lock (unless --no-restart, which leaves it
# stopped); sbrain selftest. Every step stops the deploy on failure. serve is stopped before migrating because a
# migration may contract the schema (0014 drops columns the previous code writes, D-256, D-257): no old process may
# run on the new schema. Pending approvals survive a deploy (the action hash names no policy state, D-80); stages are
# idempotent from domain state (D-72), so a stop mid-flow is safe (the crash suite proves it).
# Rolling back code: git -C /srv/sbrain/app checkout <previous sha> && sh deploy.sh --no-pull, valid only when no
# contracting migration was applied in between. Migrations are forward-only and not always expand/contract: code from
# before 0014 can't run on the 0014 schema, so a rollback across a contracting migration needs a DB restore (pg_restore
# of the dump in the last restic snapshot; run `sbrain backup` before deploying one) as well as the code checkout.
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

say "stop sbrain, migrate"
# A contracting migration must not run under the old serve (D-257); stopping an inactive unit is a no-op.
systemctl stop sbrain
/usr/local/bin/sbrain migrate

if [ "$RESTART" = 1 ]; then
  say "start"
  systemctl start sbrain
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
