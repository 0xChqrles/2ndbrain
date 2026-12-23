#!/bin/sh
# deploy/deploy.sh: deploy the checked-out code on an sbrain host (ARCHITECTURE.md §13.4 "Deploy"; as built: D-234).
# Run as root:
#
#   sudo sh /srv/sbrain/app/deploy/deploy.sh [--no-pull] [--no-restart] [--ref <branch>]
#
# In order: git pull --ff-only (unless --no-pull); stop a standalone cockpit (`sbrain cockpit web` run as the
# transient unit sbrain-cockpit-web: it runs from the dist the build replaces, and holds the port serve's web cockpit
# binds); pnpm install --frozen-lockfile --ignore-scripts and build; the
# pinned Claude Code CLI for the step runner and the agent sessions, the pinned Codex CLI for the codex lane and the
# pinned Antigravity CLI for the Writer's gemini-plan lane (each reinstalled only when its pin changes); the WhatsApp
# sidecar built with the pinned Go (deploy/whatsapp/pin); the systemd units, tmpfiles.d and the CLI wrapper from this
# checkout, then daemon-reload (the repo's units are the reference, D-323: the host's copies were only ever written by
# provision.sh, so a unit change never reached a running host before); stop sbrain; sbrain migrate (forward-only);
# start sbrain, wait until it holds its lock and enable it, so a reboot brings it back (unless --no-restart, which
# leaves it stopped and its enablement as it was); sbrain selftest. Every step stops the deploy on failure. serve is
# stopped before migrating because a migration may contract the schema (0014 drops columns the previous code writes,
# D-256, D-257; 0017 narrows agents.runtime, D-278): no old process may run on the new schema. Pending approvals survive a deploy (the action hash names no policy state), except, across
# 0014, a card that needed step-up (R3 or a new recipient): its rendered card changes, so the next tap invalidates it
# (card_changed) and nothing executes from it; re-propose those (D-284 (16)). Stages are idempotent from domain state
# (D-72), so a stop mid-flow is safe (the crash suite proves it).
# Rolling back code: git -C /srv/sbrain/app checkout <previous sha> && sh deploy.sh --no-pull, valid only when no
# contracting migration was applied in between. Migrations are forward-only and not always expand/contract: code from
# before 0014 (or 0017, or 0022) can't run on that schema, so a rollback across a contracting migration needs a DB restore (pg_restore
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
  # Fetched first: a branch pushed since the last deploy is unknown here until then.
  [ -z "$REF" ] || { git fetch -q origin; git checkout -q "$REF"; }
  git pull -q --ff-only
fi
REV=$(git rev-parse --short HEAD 2>/dev/null || echo local)

say "stop the standalone cockpit"
# `sudo sbrain cockpit web` under systemd-run (README "Operating"): serve runs the same cockpit on the same port, and
# the build below replaces the dist it runs from. Not there (the usual case): nothing to stop.
systemctl stop sbrain-cockpit-web 2>/dev/null || true

say "install and build ($REV)"
corepack pnpm install --frozen-lockfile --ignore-scripts --reporter=silent
corepack pnpm -r run build >/dev/null

say "Claude Code CLI for the step runner and the agent sessions (pinned by deploy/claude)"
PIN=$(sha256sum deploy/claude/package-lock.json | cut -d' ' -f1)
if [ "$(cat /opt/sbrain/claude/.pin 2>/dev/null || true)" != "$PIN" ]; then
  rm -rf /opt/sbrain/claude.new
  install -d /opt/sbrain/claude.new
  cp deploy/claude/package.json deploy/claude/package-lock.json deploy/claude/.npmrc /opt/sbrain/claude.new/
  (cd /opt/sbrain/claude.new && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --silent)
  arch=$(uname -m | sed 's/x86_64/x64/; s/aarch64/arm64/')
  install -d /opt/sbrain/claude.new/bin
  ln -sfn "/opt/sbrain/claude/node_modules/@anthropic-ai/claude-agent-sdk-linux-$arch/claude" /opt/sbrain/claude.new/bin/claude
  echo "$PIN" > /opt/sbrain/claude.new/.pin
  rm -rf /opt/sbrain/claude
  mv /opt/sbrain/claude.new /opt/sbrain/claude
fi
/opt/sbrain/claude/bin/claude --version

say "Codex CLI for the codex lane's sessions and rate-limit poller (pinned by deploy/codex)"
# One stdio `codex app-server` per session and per poll, never the self-updating managed daemon (plan C1, C10; D-303).
# bin/codex is the native binary of the platform package, so halt's group kill reaches it directly. The accounts'
# CODEX_HOMEs (<data dir>/codex/<account>, `sbrain codex login`) are untouched by a reinstall.
PIN=$(sha256sum deploy/codex/package-lock.json | cut -d' ' -f1)
if [ "$(cat /opt/sbrain/codex/.pin 2>/dev/null || true)" != "$PIN" ]; then
  rm -rf /opt/sbrain/codex.new
  install -d /opt/sbrain/codex.new
  cp deploy/codex/package.json deploy/codex/package-lock.json deploy/codex/.npmrc /opt/sbrain/codex.new/
  (cd /opt/sbrain/codex.new && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --silent)
  case "$(uname -m)" in
    x86_64|amd64) carch=x64; triple=x86_64-unknown-linux-musl ;;
    aarch64|arm64) carch=arm64; triple=aarch64-unknown-linux-musl ;;
    *) echo "unsupported CPU $(uname -m)" >&2; exit 1 ;;
  esac
  install -d /opt/sbrain/codex.new/bin
  ln -sfn "/opt/sbrain/codex/node_modules/@openai/codex-linux-$carch/vendor/$triple/bin/codex" /opt/sbrain/codex.new/bin/codex
  echo "$PIN" > /opt/sbrain/codex.new/.pin
  rm -rf /opt/sbrain/codex
  mv /opt/sbrain/codex.new /opt/sbrain/codex
fi
/opt/sbrain/codex/bin/codex --version

say "Antigravity CLI for the Writer's gemini-plan lane (pinned by deploy/agy)"
# The unmodified binary of Google's release (D-354), SHA-512 checked, root-owned so the sbrain user cannot replace it;
# every agy child gets AGY_CLI_DISABLE_AUTO_UPDATE=true (runner/agy.ts), so it never self-updates either. The lane's
# home (<data dir>/agy, `sbrain agy login`) is untouched by a reinstall. Another CPU: no pin, the Writer runs on gemini-api.
. deploy/agy/pin
case "$(uname -m)" in
  x86_64|amd64)
    if [ "$(cat /opt/sbrain/agy/.pin 2>/dev/null || true)" != "$AGY_SHA512_X64" ]; then
      rm -rf /opt/sbrain/agy.new
      install -d /opt/sbrain/agy.new
      curl -fsSL "$AGY_URL_X64" -o /opt/sbrain/agy.new/agy.tar.gz
      got=$(sha512sum /opt/sbrain/agy.new/agy.tar.gz | cut -d' ' -f1)
      if [ "$got" != "$AGY_SHA512_X64" ]; then echo "checksum mismatch for agy $AGY_VERSION" >&2; rm -rf /opt/sbrain/agy.new; exit 1; fi
      tar -xzf /opt/sbrain/agy.new/agy.tar.gz -C /opt/sbrain/agy.new antigravity
      mv /opt/sbrain/agy.new/antigravity /opt/sbrain/agy.new/agy
      chmod 0755 /opt/sbrain/agy.new/agy
      rm -f /opt/sbrain/agy.new/agy.tar.gz
      echo "$AGY_SHA512_X64" > /opt/sbrain/agy.new/.pin
      rm -rf /opt/sbrain/agy
      mv /opt/sbrain/agy.new /opt/sbrain/agy
    fi
    echo "agy $(AGY_CLI_DISABLE_AUTO_UPDATE=true /opt/sbrain/agy/agy --version)"
    ;;
  *) echo "no agy pin for $(uname -m): the Writer runs on gemini-api" ;;
esac

say "WhatsApp sidecar (Go pinned by deploy/whatsapp/pin; whatsmeow by sbrain/sidecars/whatsapp/go.sum)"
# Built here, on the host, into the checkout (sbrain/sidecars/whatsapp/bin/sbrain-whatsapp, the connector's default
# path; D-369): a static binary (CGO_ENABLED=0, pure-Go SQLite), its modules from the Go proxy checked against go.sum.
# The toolchain is reinstalled only when its pin changes; the build cache makes an unchanged rebuild take seconds. The
# device store (/srv/sbrain/<instance>/secrets/whatsapp.db, `sudo sbrain whatsapp login`) is untouched.
. deploy/whatsapp/pin
case "$(uname -m)" in
  x86_64|amd64) GOARCH_PIN=amd64; GO_SHA=$GO_SHA256_AMD64 ;;
  aarch64|arm64) GOARCH_PIN=arm64; GO_SHA=$GO_SHA256_ARM64 ;;
  *) echo "unsupported CPU $(uname -m)" >&2; exit 1 ;;
esac
if [ "$(/opt/sbrain/go/bin/go env GOVERSION 2>/dev/null || true)" != "go$GO_VERSION" ]; then
  rm -rf /opt/sbrain/go.new
  install -d /opt/sbrain/go.new
  curl -fsSL "https://go.dev/dl/go$GO_VERSION.linux-$GOARCH_PIN.tar.gz" -o /opt/sbrain/go.new/go.tar.gz
  got=$(sha256sum /opt/sbrain/go.new/go.tar.gz | cut -d' ' -f1)
  if [ "$got" != "$GO_SHA" ]; then echo "checksum mismatch for go $GO_VERSION" >&2; rm -rf /opt/sbrain/go.new; exit 1; fi
  tar -xzf /opt/sbrain/go.new/go.tar.gz -C /opt/sbrain/go.new
  rm -rf /opt/sbrain/go
  mv /opt/sbrain/go.new/go /opt/sbrain/go
  rm -rf /opt/sbrain/go.new
fi
(cd sbrain/sidecars/whatsapp \
  && GOTOOLCHAIN=local GOFLAGS=-mod=readonly CGO_ENABLED=0 GOPATH=/opt/sbrain/gopath GOCACHE=/opt/sbrain/gocache \
     /opt/sbrain/go/bin/go build -trimpath -o bin/sbrain-whatsapp.new . \
  && mv bin/sbrain-whatsapp.new bin/sbrain-whatsapp)
sbrain/sidecars/whatsapp/bin/sbrain-whatsapp version

say "units, tmpfiles, wrapper"
# The same files as provision.sh installs. A running serve keeps its old settings until the restart below.
install -m 0644 deploy/systemd/*.service deploy/systemd/*.timer deploy/systemd/*.socket deploy/systemd/*.path /etc/systemd/system/
install -m 0644 deploy/tmpfiles.d/sbrain.conf /etc/tmpfiles.d/sbrain.conf
systemd-tmpfiles --create /etc/tmpfiles.d/sbrain.conf
install -m 0755 deploy/bin/sbrain /usr/local/bin/sbrain
systemctl daemon-reload

say "stop sbrain, migrate"
# A contracting migration must not run under the old serve (D-257); stopping an inactive unit is a no-op. Stopping it
# also kills every agent session (systemd kills the unit's whole cgroup, root-owned sudo children included); the Lead
# worktrees and their commits stay (D-273).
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
  # Started and holding its lock: from now on a reboot starts it too (a unit stopped by hand was left disabled).
  systemctl enable -q sbrain
fi

# After the start: a door that cannot be installed never keeps sbrain down.
say "the door (read-only search for the owner's Claude app; closed until sbrain-door on)"
sh deploy/door/install.sh

say "selftest"
/usr/local/bin/sbrain selftest
echo "deployed $REV"
