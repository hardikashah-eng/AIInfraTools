# inference probes: an NGC container release is not the vLLM version

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`aiinfra inference probes` reads a vLLM version from a vLLM image's tag (`versionOf` in
`inference-ops/src/probes.mjs`) and uses it for the vLLM 0.35 `/health_generate` checks: the `health-generate-available`
note, the `/health_generate`-before-0.35 warning (`unknown-path`), and the `readiness-missing` advice. `versionOf` takes
the first `N.N[.N]` at the start of the tag. NVIDIA's NGC vLLM container is tagged by its monthly release, `YY.MM`,
then a variant (`nvcr.io/nvidia/vllm:25.09-py3`), so it read as vLLM 25.9.0, which compares above 0.35. The NGC tag
format and the frameworks support matrix
(<https://docs.nvidia.com/deeplearning/frameworks/support-matrix/index.html>), which lists what each `YY.MM` container
ships, are from memory; neither was re-read for this change.

Reproduced on main with two Deployments on `nvcr.io/nvidia/vllm:25.09-py3`, one with a `/health` readiness probe and one
with `/health_generate`:

```
engine            kind         port  readiness              …
ngc-vllm/vllm     vllm 25.9.0  8000  /health:8000
ngc-vllm-hg/vllm  vllm 25.9.0  8000  /health_generate:8000

info    health-generate-available  ngc-vllm/vllm  readiness
        This image is vLLM 25.9.0: /health_generate (new in 0.35) checks that the engine can generate, …
```

The first is told to switch readiness to `/health_generate`, an endpoint its vLLM may not serve; the second is passed
with no word, though if its vLLM is older than 0.35 the probe gets 404 and the pod never becomes Ready.

## Fix

A local `ngcReleaseOf(image)` applies the same rule as the inference BOM's fix in the open PR #412 (`engineOf` in
`inference-ops/src/bom.mjs`): the tag starts with `YY.MM` (two digits, a month 01–12, not followed by another digit or
dot) and the image is NGC's: on `nvcr.io`, named `tritonserver` (mirrors), or tagged with NGC's `-py3` suffix.
`versionOf` returns `null` for such a tag, so the version is unknown and the 0.35 checks make no claim either way, as
they already did for `nightly` or `latest`. A non-worker vLLM engine on an NGC release also gets a `version-unknown`
info finding (probe `image`) that names the release and points to NGC's support matrix.

The helper is local rather than imported from `bom.mjs`: #412 adds its helper there, unexported, and importing it would
make this change depend on #412 and touch the same file.

No `--json` shape changes: `engine.version` was already nullable and findings already free-form; `version-unknown` is a
new id. The verdict does not change (an info finding).

## Not changed

- No `--engine-version` flag for probes and no NGC-release-to-vLLM table: a table would need a source per row and go
  stale monthly. The note tells the operator where to look.
- A `YY.MM` tag with none of the three NGC marks (`myco/vllm:24.05`) still reads as 24.5.0: nothing says it is a
  calendar tag. Same as #412.
- Triton images (`tritonserver:24.05-vllm-python-py3`) already gave no version in probes, because only an image whose
  name contains `vllm` is read; they get no note either.
- Workers get no note: their probes are judged only by `worker-probe`.
