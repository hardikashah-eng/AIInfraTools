#!/usr/bin/env bash
# One gateway on 2026-12-10, looking 45 days ahead: a group that already fails, one that will lean on its fallback,
# one that loses 40% of its rpm, and a context-window fallback whose on-prem model is being decommissioned.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs retire --config examples/retire-litellm.yaml --catalog examples/retire-costmap.json \
  --retire examples/retire-notices.csv --usage examples/retire-usage.csv --date 2026-12-10 --days 45
