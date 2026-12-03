#!/usr/bin/env bash
# One model group, three sites: what differs, and which differences change the answers or break tool calls.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs drift --site dc1=examples/drift-dc1.yaml --site neocloud=examples/drift-neocloud.args \
  --site cloud=examples/drift-cloud.args,examples/drift-cloud.prom
