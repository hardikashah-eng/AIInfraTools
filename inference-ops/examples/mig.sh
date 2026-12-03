#!/usr/bin/env bash
# The models around an agent's LLM, each on its own H100 today.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs mig --workloads examples/mig-workloads.csv --gpu H100 --price 2.49 --mig-parted-out "${TMPDIR:-/tmp}/mig-parted.yaml"
