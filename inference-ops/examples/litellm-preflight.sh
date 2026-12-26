#!/usr/bin/env bash
# A LiteLLM proxy on v1.113.2 (its Deployment and config.yaml ConfigMap, an in-house image built from a plain pip
# requirement, and a key/team/user export from the admin API) before an upgrade to v1.114.0: what stops the proxy at
# startup, what is refused, and what now costs more.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs litellm-preflight --profile examples/litellm-gateway.yaml --profile examples/litellm-Dockerfile --profile examples/litellm-keys.json --target 1.114
# The same proxy family on v1.115.1, with custom prices, a base_model deployment, Supabase logging and an alert on
# litellm_overhead_latency_metric, before the v1.116.0 release candidate: what bills differently with no error.
node tools/inference.mjs litellm-preflight --profile examples/litellm-116-pricing.yaml --target 1.116
