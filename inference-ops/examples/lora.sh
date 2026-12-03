#!/usr/bin/env bash
# 40 per-customer adapters on Llama 3.1 8B, 4 replicas on one H100 each.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs lora --adapters examples/lora-adapters.csv --model llama31-8b --gpu H100 --replicas 4
