#!/usr/bin/env bash
# Inventory two sites and the gateway, match a (synthetic) advisory, and write a CycloneDX 1.6 BOM.
set -euo pipefail
cd "$(dirname "$0")/.."
out=$(mktemp -d); trap 'rm -rf "$out"' EXIT
node tools/inference.mjs bom --site dc1=examples/bom-dc1.yaml --site neocloud=examples/bom-neocloud.yaml \
  --gateway examples/residency-litellm.yaml --policy examples/residency-policy.yaml \
  --advisories examples/bom-advisories.json --cyclonedx "$out/bom.cdx.json" --at 2026-12-06T00:00:00Z
