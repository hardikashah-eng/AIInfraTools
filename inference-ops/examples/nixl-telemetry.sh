#!/usr/bin/env bash
# A disaggregated vLLM model on NixlConnector, a second model, an SGLang decode pool on the NIXL transfer backend and a
# PodMonitor: where NIXL's transfer telemetry is silently off, where its exporter collides or cannot be scraped, and
# which roles of one model report while the other does not.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs nixl-telemetry --profile examples/nixl-fleet.yaml
