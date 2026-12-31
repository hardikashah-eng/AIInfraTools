#!/usr/bin/env bash
# Ray 2.58.0 → 2.61 across a RayService, a hand-run head and their scrapes (examples/ray-fleet.yaml).
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs ray-preflight --profile examples/ray-fleet.yaml --target 2.61
node tools/inference.mjs ray-preflight --profile examples/ray-fleet.yaml --target 2.61 --json > /dev/null
