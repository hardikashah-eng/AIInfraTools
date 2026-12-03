#!/usr/bin/env bash
# Three models over two data centres, a neocloud and two API providers: which failure leaves which model short?
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs survive --fleet examples/survive-fleet.yaml
