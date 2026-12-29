#!/usr/bin/env bash
# A synthetic vllm-ascend fleet on Huawei Ascend NPUs (a Mooncake prefill/decode pair and an aggregated MiniMax-M2
# engine) before moving to vllm-ascend 0.35: what fails at startup, which deprecated connectors and settings remain,
# and whether prefill and decode still agree on the Mooncake lease.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs ascend-preflight --manifest examples/ascend-fleet.yaml --target 0.35
