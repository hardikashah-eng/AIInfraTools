#!/usr/bin/env bash
# An hour of agent sessions (a shared 8k-token system prompt and tools, growing contexts, tool pauses up to 10
# minutes) on two Qwen3 32B replicas, one H100 each: how much host DRAM to give the KV cache.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs kv-tiers --trace examples/kv-tiers-trace.jsonl --model qwen3-32b --gpu H100 --replicas 2 --size cpu
