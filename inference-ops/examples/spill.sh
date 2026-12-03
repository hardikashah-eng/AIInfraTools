#!/usr/bin/env bash
# A week of hourly demand for a 70B chat model: on-prem carries 16 req/s at SLO; where should the rest go?
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs spill --demand examples/spill-demand.csv --options examples/spill-options.yaml --litellm-out "${TMPDIR:-/tmp}/spill-litellm.yaml"
