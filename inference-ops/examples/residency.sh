#!/usr/bin/env bash
# An EU support agent whose primaries are all in the EU, and a fallback that is not.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs residency --config examples/residency-litellm.yaml --policy examples/residency-policy.yaml
