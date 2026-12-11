#!/usr/bin/env bash
# A Dynamo 1.6.2 deployment, a GlobalPlanner on an in-house image, a deployment request and the operator's Helm
# values, before an upgrade to 1.7: what fails at startup, what is silently ignored, and what is on its way out.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs dynamo-preflight --profile examples/dynamo-upgrade.yaml --profile examples/dynamo-values.yaml --target 1.7
