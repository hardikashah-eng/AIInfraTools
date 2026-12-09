#!/usr/bin/env bash
# The node agent: what the metrics collector can't see, from this node, to fleetops, every few minutes.
# Runs as the Helm chart's node-agent DaemonSet (one per GPU node), or by hand on a bare server.
#
#   tools/node-agent.sh --hub http://fleetops:9400 --token-file /etc/agent/token [--every 300] [--node NAME] [--once]
#
# Each round: tools/collect.sh for the last interval (kernel log: XIDs, AER, NVLink, OOM; nvidia-smi -q or amd-smi:
# GPU UUIDs, PCI addresses, serials, versions; NIC and InfiniBand counters; NFS latency), then the bundle is sent to
# POST /v1/bundle with the ingest token. GPU metrics are left to the collector (no DCGM scrape here). Read-only on the
# node; a failed round is logged and retried next interval.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HUB=""; TOKEN_FILE=""; EVERY=300; NODE="${NODE_NAME:-$(hostname -s 2>/dev/null || hostname)}"; ONCE=0
while [ $# -gt 0 ]; do case "$1" in
  --hub) HUB="$2"; shift 2;; --token-file) TOKEN_FILE="$2"; shift 2;; --every) EVERY="$2"; shift 2;; --node) NODE="$2"; shift 2;; --once) ONCE=1; shift;;
  -h|--help) sed -n '2,11p' "$0"; exit 0;; *) echo "node-agent: unknown option $1" >&2; exit 2;; esac; done
[[ "$HUB" =~ ^https?://[A-Za-z0-9.:_-]+(/.*)?$ ]] || { echo "node-agent: --hub is fleetops' URL, e.g. http://fleetops:9400" >&2; exit 2; }
[[ "$EVERY" =~ ^[0-9]+$ ]] && [ "$EVERY" -ge 60 ] || { echo "node-agent: --every is seconds, at least 60" >&2; exit 2; }
[[ "$NODE" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "node-agent: node name must be letters, digits, . _ -" >&2; exit 2; }
TOKEN=""; [ -z "$TOKEN_FILE" ] || TOKEN="$(cat "$TOKEN_FILE")"
WORK="${TMPDIR:-/tmp}/node-agent"; mkdir -p "$WORK"
stop=0; trap 'stop=1' TERM INT
round() {
  local out; out="$WORK/b-$(date -u +%Y%m%dT%H%M%SZ)"
  # the window overlaps the last one by a minute; fleetops drops records it already holds
  if ! bash "$HERE/collect.sh" --since "$((EVERY + 60))s" --out "$out" --node "$NODE" --dcgm http://127.0.0.1:1/none-collector-scrapes-dcgm >"$WORK/collect.log" 2>&1; then
    echo "node-agent: collect failed: $(tail -1 "$WORK/collect.log")" >&2; rm -rf "$out" "$out.tar.gz"; return 1; fi
  local code=000
  if command -v node >/dev/null 2>&1 && [ -f "$HERE/fleetops.mjs" ]; then
    # the token goes through the environment, not the command line
    FLEETOPS_TOKEN="$TOKEN" node "$HERE/fleetops.mjs" send "$out.tar.gz" --to "$HUB" >"$WORK/send.out" 2>&1 && code=200
  elif command -v curl >/dev/null 2>&1; then
    code=$(curl -sS -m 120 -o "$WORK/send.out" -w '%{http_code}' -X POST --data-binary @"$out.tar.gz" -H 'Content-Type: application/gzip' -H @<(printf 'Authorization: Bearer %s\n' "$TOKEN") "${HUB%/}/v1/bundle") || code=000
  else echo "node-agent: needs node (fleetops send) or curl to send" >&2
  fi
  rm -rf "$out" "$out.tar.gz"
  if [ "$code" != 200 ]; then echo "node-agent: send to $HUB failed: $(head -c 300 "$WORK/send.out" 2>/dev/null)" >&2; return 1; fi
  echo "node-agent: $(date -u +%H:%M:%SZ) $NODE → $HUB: $(head -c 300 "$WORK/send.out")"
}
while :; do
  round; rc=$?
  [ "$ONCE" = 1 ] && exit "$rc"
  for _ in $(seq "$EVERY"); do [ "$stop" = 1 ] && exit 0; sleep 1; done
done
