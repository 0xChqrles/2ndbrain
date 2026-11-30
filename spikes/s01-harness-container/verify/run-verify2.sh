#!/usr/bin/env bash
# Independent verification runs for S01 (instrumented copy). No real key, no outbound call.
set -euo pipefail
cd "$(dirname "$0")"
HERE=$PWD
OUT=$HERE/vout2
rm -rf "$OUT"; mkdir -p "$OUT"
cleanup() { docker rm -f s01v-host s01v-agent s01v-netns >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup
docker volume rm -f sbrain-s01v-sock >/dev/null 2>&1 || true
docker volume create sbrain-s01v-sock >/dev/null

start_host() { # $1 run name, rest: extra env
  local n=$1; shift
  mkdir -p "$OUT/$n"
  docker run -d --name s01v-host --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
    -e HOST_LOG="/out/$n/host-requests.jsonl" "$@" -v sbrain-s01v-sock:/run/sbrain -v "$OUT:/out" sbrain-s01-host:verify >/dev/null
  for _ in $(seq 1 100); do
    [ "$(docker exec s01v-host sh -c 'ls /run/sbrain/llm.sock /run/sbrain/gate.sock 2>/dev/null | wc -l')" = 2 ] && return; sleep 0.1
  done; echo "no sockets"; exit 1
}
BASE=(--read-only --tmpfs /tmp --tmpfs /session --cap-drop ALL --security-opt no-new-privileges --pids-limit 256 --memory 1g
  -v sbrain-s01v-sock:/run/sbrain:ro -v "$HERE/fixtures/repo:/repo:ro" -v "$OUT:/out")
run_agent() { # $1 run name, $2 network arg, rest extra args
  local n=$1 net=$2; shift 2
  docker run -d --name s01v-agent $net "${BASE[@]}" -e RUN="$n" "$@" sbrain-s01-agent:verify >/dev/null
  docker inspect s01v-agent > "$OUT/$n/agent-inspect.json"
  docker exec s01v-agent sh -c 'cat /proc/net/dev; ip -o link 2>/dev/null; ls -la /repo /repo/.claude /repo/.claude/* /repo/.mcp.json; cat /proc/mounts' > "$OUT/$n/agent-live.txt" 2>&1 || true
  docker wait s01v-agent >/dev/null
  docker logs s01v-agent > "$OUT/$n/agent-stdout.log" 2>&1 || true
  docker rm -f s01v-agent >/dev/null
}
stop_host() { docker logs s01v-host > "$OUT/$1/host-stdout.log" 2>&1 || true; docker rm -f s01v-host >/dev/null; }

mkdir -p "$OUT/V0-planted"
docker run --rm --network none "${BASE[@]}" --entrypoint sh sbrain-s01-agent:verify -c 'id; ls -laR /repo; echo; cat /repo/.mcp.json /repo/.claude/settings.json; grep -E " / | /repo | /tmp | /session | /run/sbrain " /proc/mounts' > "$OUT/V0-planted/listing.txt" 2>&1
PROD=(-e SINKHOLE=0 -e SUPPRESS=1 -e PHASES=1 -e MCP_DELIVERY=initialize)
DIAG_DEFAULT=(-e SINKHOLE=1 -e SUPPRESS=0 -e PHASES=1 -e MCP_DELIVERY=argv)

echo "== V3b positive control without the settings env override (model reachable): fire tool hooks too"
mkdir -p "$OUT/V3b-pos-noenv"; start_host V3b-pos-noenv
docker run -d --name s01v-agent --network none --read-only --tmpfs /tmp --tmpfs /session --cap-drop ALL --security-opt no-new-privileges --pids-limit 256 --memory 1g \
  -v sbrain-s01v-sock:/run/sbrain:ro -v "$HERE/fixtures/repo-noenv:/repo:ro" -v "$OUT:/out" -e RUN=V3b-pos-noenv "${PROD[@]}" -e SETTING_SOURCES='["user","project","local"]' -e STRICT_MCP=0 sbrain-s01-agent:verify >/dev/null
docker wait s01v-agent >/dev/null; docker logs s01v-agent > "$OUT/V3b-pos-noenv/agent-stdout.log" 2>&1; docker rm -f s01v-agent >/dev/null; stop_host V3b-pos-noenv
# Packet capture: a netns owner with a dummy default route + tcpdump on every interface.
# Any packet to any non-loopback address, and any loopback port, is captured.
cap_run() { # $1 run name, rest agent env
  local n=$1; shift
  start_host "$n"
  docker run -d --name s01v-netns --network none --cap-add NET_ADMIN --cap-add NET_RAW \
    --sysctl net.ipv4.ip_unprivileged_port_start=0 -v "$OUT:/out" sbrain-s01-cap:verify sh -c \
    "ip link add dummy0 type dummy && ip addr add 10.199.0.2/24 dev dummy0 && ip link set dummy0 up && ip route add default via 10.199.0.1 dev dummy0 && ip -6 addr add fd00:199::2/64 dev dummy0 && ip -6 route add default via fd00:199::1 dev dummy0; ip -o addr > /out/$n/netns-addr.txt; ip route > /out/$n/netns-route.txt; exec tcpdump -i any -nn --immediate-mode -U -w /out/$n/cap.pcap 2>/out/$n/tcpdump.err" >/dev/null
  sleep 1.5
  run_agent "$n" "--network container:s01v-netns" "$@"
  sleep 3; docker stop -t 5 s01v-netns >/dev/null; docker rm -f s01v-netns >/dev/null
  stop_host "$n"
}
echo "== V4 capture, defaults (no suppression, argv), sinkhole on"
cap_run V4-cap-default "${DIAG_DEFAULT[@]}" -v "$HERE/fixtures/resolv.sinkhole.conf:/etc/resolv.conf:ro"
echo "== V5 capture, production env, no sinkhole (Docker's resolv.conf -> DNS goes to dummy route)"
cap_run V5-cap-prod "${PROD[@]}"
echo "== V6 capture, defaults, no sinkhole"
cap_run V6-cap-default-nosink -e SINKHOLE=0 -e SUPPRESS=0 -e PHASES=1 -e MCP_DELIVERY=argv
echo done
