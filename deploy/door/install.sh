#!/bin/sh
# Install or update the door (D-449) as root, from deploy.sh after the migrations, or by hand; safe to run again. It
# never opens it: `sudo sbrain-door on <live domain>` does.
set -eu
APP=${APP:-/srv/sbrain/app}
DB=${DB:-sbrain}; OWNER=${OWNER:-sbrain}
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }

getent group caddy >/dev/null || groupadd --system caddy
id sbrain_door >/dev/null 2>&1 || useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin sbrain_door
install -d -o root -g root -m 0755 /opt/sbrain/door-root
install -d -o root -g sbrain_door -m 0750 /etc/sbrain-door
[ -e /etc/sbrain-door/keys ] || install -o root -g sbrain_door -m 0640 /dev/null /etc/sbrain-door/keys
install -m 0755 "$APP/deploy/door/sbrain-door" /usr/local/sbin/sbrain-door
# The archive's uid can be a real user's here; the program that reads the messages belongs to root.
chown -R -h root:root "$(readlink -f /opt/sbrain/node)"

# The door's login works over the local socket only, and only into this database.
HBA=$(su postgres -c "psql -Atqc 'SHOW hba_file'")
if ! grep -q 'sbrain_door' "$HBA"; then
  cp -p "$HBA" "$HBA.before-door"
  { printf 'local %s sbrain_door peer\nlocal all sbrain_door reject\nhost all sbrain_door all reject\n' "$DB"; cat "$HBA.before-door"; } > "$HBA.new"
  cat "$HBA.new" > "$HBA"; rm -f "$HBA.new"
  bad=$(su postgres -c "psql -Atqc 'SELECT count(*) FROM pg_hba_file_rules WHERE error IS NOT NULL'")
  if [ "$bad" != 0 ]; then cat "$HBA.before-door" > "$HBA"; echo "pg_hba.conf did not parse; put back as it was" >&2; exit 1; fi
  su postgres -c "psql -Atqc 'SELECT pg_reload_conf()'" >/dev/null
fi
su postgres -c "psql -q -d '$DB' -v db='$DB' -v owner='$OWNER' -f -" < "$APP/deploy/door/grants.sql"

systemctl daemon-reload
# New code for a door that is open; a closed one stays closed.
systemctl try-restart sbrain-door.service sbrain-door-gpt.service
