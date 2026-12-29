#!/bin/sh
# Loads the demo into the store at /data: run inside the fleetops container by `aiinfra up --demo` (install-docker.sh
# --demo, and deploy/cloud/up.sh on a cluster), as `sh -s < load-demo.sh`. All synthetic, with source "demo":
#   - a small fleet's last day, with one GPU fault behind a burst of failed jobs (the incident ends a minute ago)
#   - a week of three training jobs, each losing GPU-hours for a different reason
# Only into an empty store: a store with GPU records or jobs in it is left alone, so it never mixes with real data and
# a rerun adds nothing. The server can be running (the store takes writes from several processes).
set -eu
f="node tools/fleetops.mjs"
have=$($f data summary --store /data --json)
if printf '%s' "$have" | grep -qE '"(device|job)"'; then
  echo "this store already has GPU records or jobs: demo not loaded, nothing changed"
  exit 0
fi
$f demo --now --store /data >/dev/null
$f demo --training --days 7 --store /data >/dev/null
echo "demo loaded (synthetic): a GPU fault behind a burst of failed jobs in the last day, and a week of three training jobs"
