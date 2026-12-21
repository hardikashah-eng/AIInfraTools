# `cuda-preflight`: a CUDA major alone in a tag (`cu13`) is CUDA 13, not 1.3

Date: 2026-12-21. Status: draft PR.

## Problem

`aiinfra inference cuda-preflight` reads an image's CUDA version from its tag when nothing better says it. The tag
pattern `cu<digit><digit><digit?>` turned two digits into major.minor, so `cu13` read as CUDA 1.3 and `cu12` as 1.2.

SGLang's install guide recommends `lmsysorg/sglang:dev-cu13` for CUDA 13 and B300/GB300 nodes
([SGLang install guide](https://sgl-project.github.io/_sources/get_started/install.md): "On B300/GB300 (SM103) or
CUDA 13 environment, we recommend using the nightly image at `lmsysorg/sglang:dev-cu13`"). On the repository's own
example fleet (`inference-ops/examples/cuda-nodes.json`) that image was reported as:

- `cuda 1.3 (tag)` and, on every NVIDIA node group, `cuda-major-unknown: CUDA 1 is not in the compatibility tables`;
- so the A100 group on driver 570.124.06 (below CUDA 13's 580 floor, CUDA 13.0 release notes, table 2) and the V100
  group (compute capability 7.0, below CUDA 13's 7.5 minimum, CUDA 13.0 release notes) came out `unknown`, not
  `blocker`, and no half-failing rollout was reported. Two real blockers were hidden behind an `unknown`.

## Fix

Two digits after `cu` are a major from `cu10` up, and stay major.minor below it. There was never a CUDA 1.x container
image, so `cu1X` has only one sensible reading; `cu92` and `cu80` (PyTorch's old CUDA 9.2 and 8.0 builds) keep their
meaning. Three digits are unchanged (`cu130` is 13.0, `cu128` is 12.8).

A major alone then goes through the existing major-only path: the major's driver floor and architecture minimum are
checked, and the toolkit-driver check is `unknown` below the newest toolkit driver of that major, exactly as for
`-cuda13`.

## After

The same image on the same fleet: `cuda 13 (tag)`, the A100 group `driver-below-floor` (blocker), the V100 group
`arch-removed` (blocker), the H100 groups `ok` (595.58.03) and `toolkit-driver-unknown` (580.95.05), and the rollout is
reported as half-failing (starts on 2 of 7 schedulable nodes, fails on 3).

## Trade-offs and assumptions

- A tag that meant CUDA 1.0 to 1.9 with `cu1X` would now read as 10 to 19. No such images exist (container
  images came long after CUDA 1.x), so nothing real changes reading.
- `cu10` reads as CUDA 10 (major only). PyTorch spelled CUDA 10.0 as `cu100`, which still reads as 10.0.
- Only `cudaFromTag` changes; `--cuda`, the container env and the known-image table still win over the tag, in the
  same order.

## Not done

- `Gt` and `Lt` in required node affinity are still not evaluated (documented), although the `driver-below-floor`
  action suggests `nvidia.com/cuda.driver.major Gt 579`: following that advice still counts every GPU node. Left for its
  own change.
