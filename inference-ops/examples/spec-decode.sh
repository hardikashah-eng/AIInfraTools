#!/usr/bin/env bash
# Two scrapes of a vLLM server running EAGLE-3 with 3 draft tokens, an hour apart.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs spec-decode --metrics examples/spec-decode-before.prom --metrics examples/spec-decode-after.prom \
  --model llama31-8b --gpu H100 --method eagle3
