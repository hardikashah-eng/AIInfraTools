#!/usr/bin/env bash
# How fast can each site add a Llama 3.3 70B replica, and what does it cost to make that 2 minutes?
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs coldstart --sites examples/coldstart-sites.yaml --model llama33-70b --ready-within 120
