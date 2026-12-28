#!/usr/bin/env bash
# NGC containers on 26.09, 26.10, 26.12 and an unpinned tag: which vLLM or SGLang each ships, the upstream preflight to
# run next, and what NGC 26.12's own notes (Python 3.14, memory defaults, NVFP4 MoE on B200, MTP on Nemotron 3 Super) say.
set -euo pipefail
cd "$(dirname "$0")/.."
node tools/inference.mjs ngc-preflight --manifest examples/ngc-fleet.yaml --target 26.12
