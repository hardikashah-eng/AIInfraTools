#!/usr/bin/env bash
# A disaggregated DeepSeek deployment on TensorRT-LLM 1.2.1 (context and generation servers, the disaggregated
# router, their ConfigMap and a ServiceMonitor) and a multimodal server on an in-house image, before an upgrade to 1.4:
# what fails at startup, what is ignored, what must move to NIXL, and what the release candidate changes.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs trtllm-preflight --profile examples/trtllm-upgrade.yaml --target 1.4
