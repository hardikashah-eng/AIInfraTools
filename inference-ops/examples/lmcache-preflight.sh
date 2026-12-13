#!/usr/bin/env bash
# An LMCache 0.5.8 server and coordinator, two vLLM deployments of one model on it (one on an LMCache image, one on
# the stock vLLM image) and the coordinator's ServiceMonitor, before the server moves to 0.5.9: which engines can no
# longer reach it, what stops at startup, and which scrape and probe start getting 401.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs lmcache-preflight --profile examples/lmcache-fleet.yaml --target 0.5.9
