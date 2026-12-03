#!/usr/bin/env bash
# Two days, three sites, four deferrable jobs: what moving them in time and place saves over running them at once.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs shift --slots examples/shift-slots.csv --jobs examples/shift-jobs.csv --objective blend --carbon-price 100
