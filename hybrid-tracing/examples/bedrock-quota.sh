#!/usr/bin/env bash
# Ten minutes of two Claude Sonnet inference profiles on Amazon Bedrock, as `aws cloudwatch get-metric-data` returns them
# for the queries in bedrock-quota-queries.json: how close each comes to its tokens-per-minute quota, how much faster
# output burns it, and whether max_tokens 32000 is what throttled the busier one. Synthetic values.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/hybrid.mjs bedrock-quota --metrics examples/bedrock-quota-metrics.json \
  --quota us.anthropic.claude-sonnet-4-6-v1=1000000 --quota us.anthropic.claude-sonnet-4-5-v1=400000 \
  --max-tokens us.anthropic.claude-sonnet-4-6-v1=32000
