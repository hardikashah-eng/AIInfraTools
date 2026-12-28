#!/usr/bin/env bash
# An llm-d P/D pair and an aggregated replica of one model, before a vLLM 0.34 upgrade: what blocks it, and where the
# new block size default splits prefill from decode. Then two engines before a 0.35 upgrade, one already on 0.34.1
# (only 0.35's changes apply) and one of unknown version (both releases apply). Then three engines on 0.35.0 before a
# 0.36 upgrade: EPLB with LoRA, forced GPTQ with nixl-cu12, and a Mamba model on ROCm with prefix cache retention.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs vllm-preflight --profile examples/vllm-upgrade.yaml --target 0.34
echo
node tools/inference.mjs vllm-preflight --profile examples/vllm-035-upgrade.yaml --target 0.35
echo
node tools/inference.mjs vllm-preflight --profile examples/vllm-036-upgrade.yaml --target 0.36
