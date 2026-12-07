#!/usr/bin/env bash
# The residency example's gateway and two serving workloads, against one policy; SARIF for code scanning.
set -euo pipefail
cd "$(dirname "$0")/.."
out=$(mktemp -d)
node tools/inference.mjs policy --policy examples/policy.yaml --config examples/residency-litellm.yaml \
  --manifests examples/policy-serving.yaml --sarif "$out/policy.sarif"
