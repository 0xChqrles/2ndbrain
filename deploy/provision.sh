#!/bin/sh
# deploy/provision.sh: turn a fresh Debian 13 / Ubuntu 24.04 host (x64 or arm64) into an sbrain instance. Run as root;
# idempotent (safe to run again after an upgrade or a partial failure). ROADMAP.md §15.6 M4; ARCHITECTURE.md §13.4;
# as built: D-226, D-234.
#
#   sudo sh provision.sh [--repo <git url>] [--ref <branch>] [--from <local checkout>] [--no-start] [--tailscale]
#
# It installs: PostgreSQL 18 + pgvector (PGDG), Docker (a tool for the agents; sbrain itself no longer uses it), git, a
# pinned Node 24 and restic (SHA-256 checked), the pinned Claude Code CLI (deploy/claude), Codex CLI (deploy/codex) and
# Antigravity CLI (deploy/agy, SHA-512 checked; all three through deploy.sh); creates the `sbrain` user
# (a bash shell and passwordless sudo: agent sessions run as this user with full tools, D-242, D-273), /srv/sbrain, the
# database role (LOGIN CREATEDB, a random password) and database; writes /etc/sbrain/creds/db-url; installs the units,
# tmpfiles and the /usr/local/bin/sbrain wrapper; then runs deploy/deploy.sh (build, migrate, restart, selftest).
# What it leaves to the owner (printed at the end): the other secrets, the Telegram owner id, the backup target and the
# heartbeat URL, then enabling the timers and `sbrain ops arm`. With --tailscale it also installs Tailscale from its
# official package repository (skipped when already installed) and enables tailscaled; it never signs in (`sudo
# tailscale up` needs the owner) and never publishes anything (`sudo sbrain cockpit expose` does, D-413). Without the
# flag nothing about Tailscale changes. No firewall change is made here: see deploy/README.md "Network" and "Reach the
# cockpit over Tailscale".
set -eu

NODE_VERSION=24.22.3
RESTIC_VERSION=0.19.1
REPO_URL=https://github.com/0xChqrles/2ndbrain.git
REF=main
FROM=
START=1
TAILSCALE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) REPO_URL=$2; shift 2 ;;
    --ref) REF=$2; shift 2 ;;
    --from) FROM=$2; shift 2 ;;
    --no-start) START=0; shift ;;
    --tailscale) TAILSCALE=1; shift ;;
    *) echo "unknown option $1" >&2; exit 64 ;;
  esac
done
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }

say() { printf '\n== %s\n' "$*"; }
case "$(uname -m)" in
  x86_64|amd64) NARCH=x64; RARCH=amd64 ;;
  aarch64|arm64) NARCH=arm64; RARCH=arm64 ;;
  *) echo "unsupported CPU $(uname -m)" >&2; exit 1 ;;
esac
case "$NARCH" in
  x64)   NODE_SHA=061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2
         RESTIC_SHA=f415415624dcc452f2a02b8c33641791a8c6d6d3b65bbb3543fcf9a25151585c ;;
  arm64) NODE_SHA=261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8
         RESTIC_SHA=a5f64aaab53d51e311fa3829124c5b703f2d14cf187d8640b6be3b2b49376465 ;;
esac

fetch_checked() { # url sha256 dest
  tmp=$(mktemp)
  curl -fsSL "$1" -o "$tmp"
  got=$(sha256sum "$tmp" | cut -d' ' -f1)
  if [ "$got" != "$2" ]; then echo "checksum mismatch for $1" >&2; rm -f "$tmp"; exit 1; fi
  mv "$tmp" "$3"
}

say "packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl gnupg git sudo bzip2 lsb-release >/dev/null
. /etc/os-release
CODENAME=${VERSION_CODENAME:-$(lsb_release -cs)}
if [ ! -f /etc/apt/sources.list.d/pgdg.list ]; then
  install -d /usr/share/postgresql-common/pgdg
  curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc
  echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt $CODENAME-pgdg main" \
    > /etc/apt/sources.list.d/pgdg.list
  apt-get update -qq
fi
apt-get install -y -qq postgresql-18 postgresql-18-pgvector docker.io >/dev/null
systemctl enable --now postgresql docker >/dev/null

if [ "$TAILSCALE" = 1 ]; then
  say "tailscale (official package repository)"
  if ! command -v tailscale >/dev/null 2>&1; then
    case "$ID" in
      debian|ubuntu) ;;
      *) echo "--tailscale: no Tailscale package path for $ID; install it by hand (deploy/README.md)" >&2; exit 1 ;;
    esac
    install -d -m 0755 /usr/share/keyrings
    curl -fsSL "https://pkgs.tailscale.com/stable/$ID/$CODENAME.noarmor.gpg" -o /usr/share/keyrings/tailscale-archive-keyring.gpg
    curl -fsSL "https://pkgs.tailscale.com/stable/$ID/$CODENAME.tailscale-keyring.list" -o /etc/apt/sources.list.d/tailscale.list
    apt-get update -qq
    apt-get install -y -qq tailscale >/dev/null
  fi
  systemctl enable --now tailscaled >/dev/null
  echo "tailscale $(tailscale version 2>/dev/null | head -n 1) installed; not signed in by this script (see the steps at the end)"
fi

say "node $NODE_VERSION and restic $RESTIC_VERSION (pinned, sha256-checked)"
install -d /opt/sbrain
if [ "$(/opt/sbrain/node/bin/node -v 2>/dev/null || true)" != "v$NODE_VERSION" ]; then
  fetch_checked "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$NARCH.tar.gz" "$NODE_SHA" /tmp/node.tar.gz
  rm -rf "/opt/sbrain/node-v$NODE_VERSION-linux-$NARCH"
  tar -xzf /tmp/node.tar.gz -C /opt/sbrain
  rm -f /tmp/node.tar.gz
  ln -sfn "/opt/sbrain/node-v$NODE_VERSION-linux-$NARCH" /opt/sbrain/node
fi
if ! /usr/local/bin/restic version 2>/dev/null | grep -q "restic $RESTIC_VERSION "; then
  fetch_checked "https://github.com/restic/restic/releases/download/v$RESTIC_VERSION/restic_${RESTIC_VERSION}_linux_$RARCH.bz2" "$RESTIC_SHA" /tmp/restic.bz2
  bunzip2 -f /tmp/restic.bz2
  install -m 0755 /tmp/restic /usr/local/bin/restic
  rm -f /tmp/restic
fi

say "users and directories"
id sbrain >/dev/null 2>&1 || useradd --system --home-dir /srv/sbrain/home --shell /bin/bash --user-group sbrain
# Agent sessions (Claude Code with full tools, D-242) run as sbrain: a login shell for their Bash tool, Docker, and
# passwordless sudo for anything that needs root (installing packages, …). Halt kills their sudo children through the
# same rule (core/proctree.ts, D-273).
usermod -s /bin/bash -aG docker sbrain
install -d -m 0755 /srv/sbrain /srv/sbrain/app
install -d -m 0750 -o sbrain -g sbrain /srv/sbrain/home /srv/sbrain/home/data
install -d -m 0700 -o sbrain -g sbrain /srv/sbrain/home/secrets
# The owner's knowledge repository and the agents' only memory (D-279, D-337): the main agent works at its root, a
# Project Lead in projects/<slug>/. sbrain serve adds the layout (SOUL, USER, MEMORY, STYLE, notes/, people/, …) and
# the first commit at boot.
install -d -m 0750 -o sbrain -g sbrain /srv/sbrain/home/knowledge
[ -d /srv/sbrain/home/knowledge/.git ] || sudo -u sbrain -H git -C /srv/sbrain/home/knowledge init -q
install -d -m 0755 /etc/sbrain
install -d -m 0750 -g sbrain /etc/sbrain/creds
# The agents commit in their worktrees (Lead branches lead/<project>, D-273): a git identity of their own.
sudo -u sbrain -H git config --global user.name >/dev/null 2>&1 \
  || sudo -u sbrain -H git config --global user.name "sbrain agent"
sudo -u sbrain -H git config --global user.email >/dev/null 2>&1 \
  || sudo -u sbrain -H git config --global user.email "sbrain@localhost"

say "code"
if [ -n "$FROM" ]; then
  # A local checkout (testing a branch on a VM): its working tree, tracked and untracked files, minus ignored ones.
  # The copy replaces the app directory (a file deleted in the checkout must not linger), then swaps it in.
  git config --global --add safe.directory "$FROM" 2>/dev/null || true
  rm -rf /srv/sbrain/app.new
  install -d -m 0755 /srv/sbrain/app.new
  (cd "$FROM" && git ls-files -z --cached --others --exclude-standard | xargs -0 -I{} sh -c 'test -e "{}" && printf "%s\0" "{}"' \
    | tar --null -cf - -T -) | tar -xf - -C /srv/sbrain/app.new
  rm -rf /srv/sbrain/app.old
  mv /srv/sbrain/app /srv/sbrain/app.old
  mv /srv/sbrain/app.new /srv/sbrain/app
  rm -rf /srv/sbrain/app.old
elif [ -d /srv/sbrain/app/.git ]; then
  git -C /srv/sbrain/app fetch -q origin "$REF" && git -C /srv/sbrain/app checkout -q "$REF" && git -C /srv/sbrain/app pull -q --ff-only
else
  git clone -q --branch "$REF" "$REPO_URL" /srv/sbrain/app
fi

say "database"
if ! su postgres -c "psql -tAc \"SELECT 1 FROM pg_roles WHERE rolname = 'sbrain'\"" | grep -q 1; then
  PW=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')
  su postgres -c "psql -q -c \"CREATE ROLE sbrain LOGIN CREATEDB PASSWORD '$PW'\""
  umask 027
  printf 'postgres://sbrain:%s@127.0.0.1:5432/sbrain\n' "$PW" > /etc/sbrain/creds/db-url
  chgrp sbrain /etc/sbrain/creds/db-url
  umask 022
fi
su postgres -c "psql -tAc \"SELECT 1 FROM pg_database WHERE datname = 'sbrain'\"" | grep -q 1 \
  || su postgres -c "createdb -O sbrain sbrain"
# Extensions need a superuser; installing them in template1 too gives every scratch database (replay, selftest, the
# restore test) the same set, so the migrations' CREATE EXTENSION IF NOT EXISTS is a no-op everywhere.
for db in template1 sbrain; do
  su postgres -c "psql -q -d $db -c 'CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS pg_trgm; CREATE EXTENSION IF NOT EXISTS unaccent; CREATE EXTENSION IF NOT EXISTS btree_gist;'"
done

say "units, tmpfiles, wrapper, settings"
install -m 0644 /srv/sbrain/app/deploy/systemd/*.service /srv/sbrain/app/deploy/systemd/*.timer /etc/systemd/system/
install -m 0644 /srv/sbrain/app/deploy/tmpfiles.d/sbrain.conf /etc/tmpfiles.d/sbrain.conf
systemd-tmpfiles --create /etc/tmpfiles.d/sbrain.conf
install -m 0755 /srv/sbrain/app/deploy/bin/sbrain /usr/local/bin/sbrain
if [ ! -f /etc/sbrain/sbrain.env ]; then
  install -m 0640 -g sbrain /srv/sbrain/app/deploy/sbrain.env.example /etc/sbrain/sbrain.env
fi
# The owner runs `sudo sbrain …`; the wrapper re-enters as sbrain. Admins (sudo group) may do that without a password
# prompt for this one command only.
printf '%%sudo ALL=(sbrain) NOPASSWD: /usr/local/bin/sbrain\n' > /etc/sudoers.d/sbrain
chmod 0440 /etc/sudoers.d/sbrain
# The sbrain user (the service and its agent sessions) may run anything as root without a password (D-242, D-273).
printf 'sbrain ALL=(ALL:ALL) NOPASSWD: ALL\n' > /etc/sudoers.d/sbrain-agent.new
chmod 0440 /etc/sudoers.d/sbrain-agent.new
visudo -cqf /etc/sudoers.d/sbrain-agent.new
mv /etc/sudoers.d/sbrain-agent.new /etc/sudoers.d/sbrain-agent
systemctl daemon-reload

say "build, migrate, restart, selftest (deploy.sh)"
# serve refuses to start without a Claude plan (D-288, D-289; a Console key alone is not enough): restart it only
# once a plan token is in place.
if [ "$START" = 1 ] && { [ -s /etc/sbrain/creds/claude-oauth-token ] || [ -s /etc/sbrain/creds/claude-oauth-token-b ]; }; then
  sh /srv/sbrain/app/deploy/deploy.sh --no-pull
else
  sh /srv/sbrain/app/deploy/deploy.sh --no-pull --no-restart
fi

cat <<'EOF'

== provisioned. Next, as the owner:
  1. secrets, one file each in /etc/sbrain/creds (then: chgrp sbrain <file>; chmod 0640 <file>):
       claude-oauth-token (claude setup-token), telegram-bot-token, gemini-api-key, backup-password [, backup-env]
       [, claude-oauth-token-b (plan B), anthropic-api-key (Console key)]
  2. /etc/sbrain/sbrain.env: SBRAIN_TELEGRAM_OWNER_ID, SBRAIN_BACKUP_REPO, SBRAIN_HEARTBEAT_URL
  3. systemctl enable --now sbrain sbrain-backup.timer sbrain-restore-test.timer sbrain-heartbeat.timer sbrain-nightly.timer
  4. sudo sbrain backup && sudo sbrain restore-test && sudo sbrain ops arm
  5. sudo sbrain status, then the web cockpit from your phone or laptop, over Tailscale (deploy/README.md "Reach the
     cockpit over Tailscale"): Tailscale on this host (sudo sh provision.sh --tailscale, or by hand); sudo tailscale up
     (open the login URL); in the Tailscale admin console, DNS: MagicDNS and HTTPS Certificates on;
     sudo sbrain cockpit expose (publishes https://<host>.<tailnet>.ts.net, writes SBRAIN_COCKPIT_URL);
     sudo systemctl restart sbrain; sudo sbrain cockpit pair, and open the link on a device signed in to the tailnet
  6. optional, the codex lane (a ChatGPT plan): sudo sbrain codex login <account>, then systemctl restart sbrain
     (on this host, never a copied ~/.codex; not backed up: sign in again after a restore)
  7. the Writer's gemini-plan lane (the owner's Google AI plan, D-354): sudo sbrain agy login (open the URL, paste
     the code, then /exit), then systemctl restart sbrain; sudo sbrain agy status (not backed up: sign in again after
     a restore). Without it the Writer runs on gemini-api-key
EOF
