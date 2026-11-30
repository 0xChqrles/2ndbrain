#!/usr/bin/env bash
# S01 harness-container spike: reproduces every measurement. No real API key, no outbound call.
# Requires: docker (OrbStack/Docker Desktop/Linux), node on the host (only for ms timestamps).
set -euo pipefail
cd "$(dirname "$0")"
HERE=$PWD
OUT=$HERE/out
rm -rf "$OUT"; mkdir -p "$OUT"
now_ms() { node -e 'console.log(Date.now())'; }

echo "== build"
docker build -q -t sbrain-s01-agent:spike agent >/dev/null
docker build -q -t sbrain-s01-host:spike host >/dev/null
docker image inspect sbrain-s01-agent:spike --format 'agent image size: {{.Size}}' | tee "$OUT/images.txt"
docker run --rm --network none --entrypoint sh sbrain-s01-agent:spike -c \
  'ls /app/node_modules/@anthropic-ai/; /app/node_modules/@anthropic-ai/claude-agent-sdk-linux-*/claude --version' | tee -a "$OUT/images.txt"

cleanup() { docker rm -f s01-host s01-agent >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup
docker volume rm -f sbrain-s01-sock >/dev/null 2>&1 || true
docker volume create sbrain-s01-sock >/dev/null

start_host() { # $1 = run name
  mkdir -p "$OUT/$1"
  docker run -d --name s01-host --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
    -e HOST_LOG="/out/$1/host-requests.jsonl" -v sbrain-s01-sock:/run/sbrain -v "$OUT:/out" sbrain-s01-host:spike >/dev/null
  wait_sockets
}
wait_sockets() {
  for _ in $(seq 1 100); do
    if [ "$(docker exec s01-host sh -c 'ls /run/sbrain/llm.sock /run/sbrain/gate.sock 2>/dev/null | wc -l')" = 2 ]; then return; fi
    sleep 0.1
  done
  echo "host sockets did not appear"; exit 1
}
wait_for() { for _ in $(seq 1 600); do [ -e "$1" ] && return; sleep 0.2; done; echo "timeout waiting $1"; exit 1; }

# Production-like flags for the agent container (spec §3.2 launcher template + §5.2 mounts).
AGENT_FLAGS=(--network none --read-only --tmpfs /tmp --tmpfs /session --cap-drop ALL
  --security-opt no-new-privileges --pids-limit 256 --memory 1g
  -v sbrain-s01-sock:/run/sbrain:ro -v "$HERE/fixtures/repo:/repo:ro" -v "$OUT:/out")
SINK_FLAGS=(--sysctl net.ipv4.ip_unprivileged_port_start=0 -v "$HERE/fixtures/resolv.sinkhole.conf:/etc/resolv.conf:ro")

run_agent() { # $1 run name, then extra docker args before the image
  local name=$1; shift
  local t0; t0=$(now_ms)
  echo "$t0" > "$OUT/$name/docker-run-epoch-ms"
  docker run -d --name s01-agent "${AGENT_FLAGS[@]}" -e RUN="$name" "$@" sbrain-s01-agent:spike >/dev/null
}
sample_stats() { # $1 run name; until agent exits
  while [ "$(docker inspect -f '{{.State.Running}}' s01-agent 2>/dev/null)" = true ]; do
    docker stats --no-stream --format '{{.Name}},{{.MemUsage}},{{.CPUPerc}},{{.PIDs}}' s01-agent s01-host 2>/dev/null \
      | sed "s/^/$(date +%H:%M:%S),/" >> "$OUT/$1/stats.csv" || true
  done
}
finish_agent() { # $1 run name
  docker wait s01-agent >/dev/null
  docker logs s01-agent > "$OUT/$1/agent-stdout.log" 2>&1 || true
  docker logs s01-host > "$OUT/$1/host-stdout.log" 2>&1 || true
  docker rm -f s01-agent s01-host >/dev/null
}

echo "== P: egress probe (production flags, no sinkhole)"
mkdir -p "$OUT/P-probe"
start_host P-probe
docker run --rm --name s01-agent "${AGENT_FLAGS[@]}" --entrypoint node sbrain-s01-agent:spike /app/probe.mjs | tee "$OUT/P-probe/probe.json"
docker rm -f s01-host >/dev/null

echo "== A: diagnostic, sinkhole on, WITHOUT the non-essential-traffic env vars, MCP config on argv"
start_host A-diag-default
run_agent A-diag-default -e SINKHOLE=1 -e SUPPRESS=0 -e PHASES=1 -e MCP_DELIVERY=argv "${SINK_FLAGS[@]}"
sample_stats A-diag-default & finish_agent A-diag-default; wait

echo "== B: diagnostic, sinkhole on, WITH the env vars, MCP config via initialize"
start_host B-diag-suppressed
run_agent B-diag-suppressed -e SINKHOLE=1 -e SUPPRESS=1 -e PHASES=1 -e MCP_DELIVERY=initialize "${SINK_FLAGS[@]}"
sample_stats B-diag-suppressed & finish_agent B-diag-suppressed; wait

echo "== C: production-like (--network none, ro rootfs, tmpfs), 3 phases with host restart and downtime"
C=C-prod
start_host $C
run_agent $C -e SINKHOLE=0 -e SUPPRESS=1 -e PHASES=3 -e MCP_DELIVERY=initialize
sample_stats $C &
wait_for "$OUT/$C/phase1.done"
echo "-- restart host side (sockets unlinked+recreated by the new process)"
docker exec s01-host sh -c 'stat -c "%n ino=%i ctime=%z" /run/sbrain/*.sock' > "$OUT/$C/sock-inode-before.txt"
docker restart -t 2 s01-host >/dev/null; wait_sockets
docker exec s01-host sh -c 'stat -c "%n ino=%i ctime=%z" /run/sbrain/*.sock' > "$OUT/$C/sock-inode-after.txt"
touch "$OUT/$C/go-phase2"
wait_for "$OUT/$C/phase2.done"
echo "-- stop host side, issue PHASE3 while it is down, start it again after 6 s"
docker stop -t 2 s01-host >/dev/null
echo "$(now_ms) host stopped" > "$OUT/$C/downtime.txt"
touch "$OUT/$C/go-phase3"
sleep 6
docker start s01-host >/dev/null; wait_sockets
echo "$(now_ms) host started" >> "$OUT/$C/downtime.txt"
finish_agent $C; wait

echo "== D: which variable suppresses what (sinkhole on, one variable at a time)"
for v in CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC DISABLE_TELEMETRY DISABLE_ERROR_REPORTING; do
  r="D-only-$v"
  start_host "$r"
  run_agent "$r" -e SINKHOLE=1 -e SUPPRESS=0 -e PHASES=1 -e MCP_DELIVERY=initialize -e EXTRA_ENV="{\"$v\":\"1\"}" "${SINK_FLAGS[@]}"
  finish_agent "$r"
done

echo "== E: production flags + ENABLE_TOOL_SEARCH=false (does DeferredToolPlaceholder disappear?)"
start_host E-no-tool-search
run_agent E-no-tool-search -e SINKHOLE=0 -e SUPPRESS=1 -e PHASES=1 -e MCP_DELIVERY=initialize -e EXTRA_ENV='{"ENABLE_TOOL_SEARCH":"false"}'
finish_agent E-no-tool-search

echo "== summaries"
for r in A-diag-default B-diag-suppressed C-prod E-no-tool-search; do echo "--- $r"; cat "$OUT/$r/summary.json" | head -c 4000; echo; done
