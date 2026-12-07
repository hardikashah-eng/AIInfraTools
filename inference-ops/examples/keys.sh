#!/usr/bin/env bash
# Five gateway keys: one that can send EU personal data from an uncleared team, one that can call every model,
# one never used, one with no owner; and a blocked key that is skipped.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs keys --keys examples/keys.json --teams examples/keys-teams.json --policy examples/policy.yaml \
  --config examples/residency-litellm.yaml --now 2026-12-06T00:00:00Z
