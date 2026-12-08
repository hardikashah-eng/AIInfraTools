#!/usr/bin/env bash
# An llm-d P/D pair and an aggregated replica of one model, before a vLLM 0.34 upgrade: what blocks it, and where the
# new block size default splits prefill from decode.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs vllm-preflight --profile examples/vllm-upgrade.yaml --target 0.34
