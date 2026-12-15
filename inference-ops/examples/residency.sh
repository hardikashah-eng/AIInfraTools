#!/usr/bin/env bash
# An EU support agent whose primaries are all in the EU, and a fallback that is not: on LiteLLM, then on Agent Router.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs residency --config examples/residency-litellm.yaml --policy examples/residency-policy.yaml
# The same policy on Agent Router (Envoy AI Gateway) resources: a priority 1 fallback to us-east-1 Bedrock, a
# catch-all rule, an InferencePool and two backendRefs that resolve to nothing.
node tools/inference.mjs residency --config examples/residency-agent-router.yaml --policy examples/residency-policy.yaml
