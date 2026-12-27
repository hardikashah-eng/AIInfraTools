# inference bom: an NGC container release is not the engine version

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`aiinfra inference bom` reads each site's engine and engine version from the image reference (`engineOf` in
`inference-ops/src/bom.mjs`): the engine from the image name, the version from the first `N.N[.N]` at the start of the
tag. That is right for engine images tagged with the engine's own version (`vllm/vllm-openai:v0.11.2`,
`nvcr.io/nvidia/tensorrt-llm/release:0.17.0`). It is wrong for NVIDIA's NGC containers, which are tagged by their
monthly release, `YY.MM`, then a variant: Triton Inference Server's `nvcr.io/nvidia/tritonserver:24.05-trtllm-python-py3`
and `…:24.05-vllm-python-py3`, and the framework containers such as `nvcr.io/nvidia/vllm:25.09-py3`. The tag format is
from NVIDIA's Triton and NGC documentation (the Triton README pulls `nvcr.io/nvidia/tritonserver:<xx.yy>-py3`; the
release notes and the frameworks support matrix,
<https://docs.nvidia.com/deeplearning/frameworks/support-matrix/index.html>, list which engine version each `xx.yy`
container ships). This is from memory; it was not re-read for this change.

Reproduced on main with two Kubernetes manifests serving one model, one on `tritonserver:24.05-vllm-python-py3` (running
`python3 -m vllm.entrypoints.openai.api_server`), one on `tritonserver:24.05-trtllm-python-py3`, and two OSV
advisories (vLLM fixed in 0.5.5, TensorRT-LLM fixed in 0.10.0):

```
BOM: 2 served models at 2 sites; 1 skewed across sites, 0 advisories matched (of 2)
≠ llama  a  …  vllm 24.05          nvcr.io/nvidia/tritonserver:24.05-vllm-python-py3
≠ llama  b  …  tensorrt-llm 24.05  nvcr.io/nvidia/tritonserver:24.05-trtllm-python-py3
  ! llama runs vllm 24.05 at a, tensorrt-llm 24.05 at b. Roll every site to the same engine version, …
```

"24.05" compares above every real vLLM (0.x) and TensorRT-LLM (0.x, 1.x) release, so every advisory with a fixed
version reads as fixed and is missed; an advisory with only `last_affected` is missed the same way. No
`bom/unknown-engine-version` note fires, so nothing asks for the real version, and the CycloneDX BOM records
`pkg:pypi/vllm@24.05`, a version that does not exist.

## Fix

Before reading a version from the tag, `engineOf` checks for an NGC release: the tag starts with `YY.MM` (two digits,
a month 01–12, not followed by another digit or dot) and the image is NGC's: on `nvcr.io`, named `tritonserver`
(for mirrors in a private registry), or tagged with NGC's `-py3` suffix. Then the version is `null` and `engineSource`
says `NGC container release 24.05 (the container's year.month, not the vllm version)`. The existing rules do the rest:
the site gets the `bom/unknown-engine-version` note with its fix (`--engine-version SITE=<version>`), advisories are
not matched against a made-up version, and the CycloneDX framework component carries no version. `--engine-version`
still wins over the tag.

No `--json` shape changes: `engineVersion` was already nullable and `engineSource` already a free-text string.

## Not changed

- No table from NGC release to engine version. It would need a source for every row and would go stale monthly; the
  operator passes `--engine-version` from the support matrix instead.
- A tag that reads `YY.MM` on an image with none of the three NGC marks (`myco/vllm:24.05`) still reads as version
  24.05: nothing says it is a calendar tag.
- With the versions unknown, two sites on different engines behind one name (vLLM at one, TensorRT-LLM at the other)
  get no `bom/engine-skew` warning, as for any site with an unknown version; they did get one before, with made-up
  versions. Passing `--engine-version` brings it back.
- `inference-ops/src/probes.mjs` `versionOf` has the same reading for an image named `vllm` (`nvcr.io/nvidia/vllm:25.09-py3`
  reads as vLLM 25.9.0, so above 0.35); left for its own change.
