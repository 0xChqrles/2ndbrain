#!/usr/bin/env bash
# Install or update the live links. Run as root on the dev machine, from a folder that holds these files; safe to run
# again. Needs /etc/devbox/caddy.env (the key dns.yaml's user got) and caddy with the route53 plugin.
#   install.sh <user> <live domain> <public address>
set -euo pipefail
U=${1:?user}; DOMAIN=${2:?domain}; ADDR=${3:?address}
HERE=$(cd "$(dirname "$0")" && pwd); H=$(getent passwd "$U" | cut -d: -f6)
install -d /opt/devbox && install -m 0644 "$HERE/live.ts" /opt/devbox/live.ts
getent group caddy >/dev/null || groupadd --system caddy
id caddy >/dev/null 2>&1 || useradd --system -g caddy --home-dir /var/lib/caddy --create-home --shell /usr/sbin/nologin caddy
# Only the public address: Tailscale already serves 443 on its own.
# live.d: sites of their own under the same certificate (sbrain's door, D-449), ahead of the dev servers. A name that
# starts with sbdoor- never reaches live.ts, even when the door's file is gone: its key would go with it.
install -d -m 0755 /etc/devbox/live.d
caddy version | grep -qE '^v2\.(1[2-9]|[2-9][0-9]|11\.([89]|[1-9][0-9]))' || { echo "caddy 2.11.8 or later is needed" >&2; exit 1; }
cat > /etc/devbox/Caddyfile <<C
{
	# No local control port: any program on this machine could point the sites elsewhere.
	admin off
}
*.$DOMAIN {
	bind $ADDR
	tls {
		dns route53
		# Route 53 needs a moment before all its servers know the record.
		propagation_delay 45s
	}
	import /etc/devbox/live.d/*.caddy
	@reserved header_regexp Host (?i)^sbdoor-
	handle @reserved {
		respond 404
	}
	handle {
		header X-Robots-Tag noindex
		reverse_proxy 127.0.0.1:8700 {
			flush_interval -1
		}
	}
}
C
cat > /etc/systemd/system/devbox-live.service <<C
[Unit]
Description=Dev machine: a link for every dev server
[Service]
User=$U
Environment=LIVE_DOMAIN=$DOMAIN
ExecStart=$H/.local/share/mise/installs/node/24/bin/node /opt/devbox/live.ts serve
Restart=always
RestartSec=2
[Install]
WantedBy=multi-user.target
C
cat > /etc/systemd/system/devbox-caddy.service <<C
[Unit]
Description=Dev machine: HTTPS for the live links
Wants=network-online.target
After=network-online.target
[Service]
User=caddy
AmbientCapabilities=CAP_NET_BIND_SERVICE
EnvironmentFile=/etc/devbox/caddy.env
ExecStart=/usr/local/bin/caddy run --config /etc/devbox/Caddyfile --adapter caddyfile
Restart=always
RestartSec=5
[Install]
WantedBy=multi-user.target
C
cat > /usr/local/bin/live <<C
#!/bin/sh
LIVE_DOMAIN=$DOMAIN exec $H/.local/share/mise/installs/node/24/bin/node /opt/devbox/live.ts "\$@"
C
chmod 755 /usr/local/bin/live
chmod 755 /etc/devbox; chmod 644 /etc/devbox/Caddyfile; chmod 600 /etc/devbox/caddy.env
caddy validate --config /etc/devbox/Caddyfile --adapter caddyfile --envfile /etc/devbox/caddy.env >/dev/null 2>&1 || { echo "bad Caddyfile" >&2; exit 1; }
# The links are public. A host firewall that drops by default must let 80 and 443 in, now and after a reboot.
F=/etc/nftables.conf
if [ -f "$F" ] && grep -q 'hook input.*policy drop' "$F" && ! grep -q 'devbox live links' "$F"; then
	cp -p "$F" /etc/devbox/nftables.conf.before
	sed '/hook input.*policy drop/a\    tcp dport { 80, 443 } accept comment "devbox live links"' "$F" > "$F.new"
	nft -c -f "$F.new" || { rm -f "$F.new"; echo "the firewall rules did not parse; nothing changed" >&2; exit 1; }
	cat "$F.new" > "$F"; rm -f "$F.new"
	nft -f "$F"
fi
systemctl daemon-reload
systemctl enable -q devbox-live devbox-caddy
systemctl restart devbox-live devbox-caddy
systemctl is-active devbox-live devbox-caddy
