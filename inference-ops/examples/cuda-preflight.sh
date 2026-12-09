#!/usr/bin/env bash
# A mixed fleet the week vLLM 0.35 moved to CUDA 13.2.1: which engines start on which node pools, where a rollout
# would half-fail, and the driver that clears it.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs cuda-preflight --profile examples/cuda-engines.yaml --nodes examples/cuda-nodes.json
