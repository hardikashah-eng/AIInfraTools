#!/usr/bin/env bash
# Two hours of four Azure OpenAI deployments in one Microsoft Foundry resource, as `az monitor metrics list -o json` returns
# them, with the deployment list: a global PTU deployment that spills to a standard one (the overflow shows up only there),
# a data zone PTU deployment with no spillover that answered 429, and an idle one. Synthetic values.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/hybrid.mjs foundry-ptu --metrics examples/foundry-ptu-utilization.json --metrics examples/foundry-ptu-requests.json \
  --deployments examples/foundry-ptu-deployments.json
