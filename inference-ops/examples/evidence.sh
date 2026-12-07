#!/usr/bin/env bash
# Run the policy, key and residency checks, gather their reports into a signed evidence pack, and verify it.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
mkdir "$work/reports"
node tools/inference.mjs policy --policy examples/policy.yaml --config examples/residency-litellm.yaml \
  --manifests examples/policy-serving.yaml --sarif "$work/reports/policy.sarif" --out "$work/reports/policy.json" > /dev/null
node tools/inference.mjs keys --keys examples/keys.json --teams examples/keys-teams.json --policy examples/policy.yaml \
  --now 2026-12-06T00:00:00Z --out "$work/reports/keys.json" > /dev/null
node tools/inference.mjs residency --config examples/residency-litellm.yaml --policy examples/residency-policy.yaml \
  --out "$work/reports/residency.json" > /dev/null
openssl genpkey -algorithm ed25519 -out "$work/evidence.key" 2> /dev/null
openssl pkey -in "$work/evidence.key" -pubout -out "$work/evidence.pub"
node tools/inference.mjs evidence --in "$work/reports" --pack "$work/pack" --sign "$work/evidence.key" --at 2026-12-06T00:00:00Z
node tools/inference.mjs evidence --verify "$work/pack" --pubkey "$work/evidence.pub"
