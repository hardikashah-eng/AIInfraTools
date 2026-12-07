#!/usr/bin/env bash
# Could each provider be left on its notice? Concentration, the adds that cover each exit, lead time against notice.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs exit --fleet examples/exit-fleet.yaml
