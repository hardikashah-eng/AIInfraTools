#!/usr/bin/env bash
# A mixed fleet the week vLLM 0.35 and SGLang 1.0 shipped: which engine probes restart pods while they load, point at
# the wrong port or path, or sit on a worker that serves no HTTP.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs probes --profile examples/probes-engines.yaml
