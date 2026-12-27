# bom: what each site actually serves

A model name at the gateway is a promise that every site serves the same thing. In a hybrid fleet that promise drifts
quietly: the neocloud was set up from an older manifest, so `llama-3.3-70b` there is an FP8 build on last quarter's
vLLM, loaded from the hub's `main` branch with no revision, and the image is a tag that can move. Nobody decided that;
nothing records it. When a security advisory for the engine lands, the question "which sites run an affected version?"
takes a day of asking around.

This command reads the files the sites already have and answers from them: an inventory per site, where sites that
share a name differ, what is unpinned, which engines match an advisory. It writes the same inventory as a CycloneDX 1.6
BOM for the tools that take one.

```bash
aiinfra inference bom --site dc1=deploy/dc1.yaml --site neocloud=deploy/neocloud.yaml \
  --gateway litellm.yaml --advisories vllm-osv.json --cyclonedx bom.cdx.json
```

## Inputs

- `--site NAME=FILE[,FILE…]`: the same files as [drift](drift.md). A `vllm serve` command line, Kubernetes manifests
  (each vLLM container's image and arguments), and `/metrics` scrapes. From them it reads:
  - the model repository and `--revision`
  - `--tokenizer` and its revision
  - `--quantization`, `--dtype` and the KV cache dtype
  - `--lora-modules`
  - `--task` or `--runner`
  - the image and its digest
  - the engine version, from the image tag (`vllm/vllm-openai:v0.11.2`). An NGC container tag
    (`nvcr.io/nvidia/tritonserver:24.05-trtllm-python-py3`, `nvcr.io/nvidia/vllm:25.09-py3`) is the container's
    year.month release, not the engine's version, so it leaves the version unknown and the site gets a
    `bom/unknown-engine-version` note.
- `--engine-version SITE=VERSION`: for an image pinned by digest only, or an NGC container, where the version can't be
  read from the reference (NGC's support matrix lists the engine version in each container release).
- `--gateway`: a LiteLLM config. Every deployment it can route to joins the inventory with its provider, endpoint host
  and, with `--policy`, its region (as [residency](residency.md) reads it). This covers the hosted APIs that no
  manifest describes.
- `--advisories`: security advisories in [OSV](https://ossf.github.io/osv-schema/) format: an OSV query response, a
  list, or one advisory. To fetch the advisories for the engines you run:

  ```bash
  curl -s -d '{"package":{"name":"vllm","ecosystem":"PyPI"}}' https://api.osv.dev/v1/query > vllm-osv.json
  ```

  Matching is by package name (`vllm`, `sglang`, `tensorrt-llm`, `text-generation-inference`) and version, against
  `ECOSYSTEM` and `SEMVER` ranges (`introduced`, `fixed`, `last_affected`, `limit`) and listed versions. Versions
  compare as PEP 440 does for the common cases (`rc`, `post`, `dev`).

The example advisory file is synthetic and labelled as such.

## Findings

| Rule | Level | What it finds |
| --- | --- | --- |
| `bom/model-skew` | error | One served name is a different repository or revision at different sites |
| `bom/advisory` | error | An engine version is affected by an advisory; the fix names the first fixed version above it |
| `bom/engine-skew` | warning | One served name runs on different engine versions (only when every site's version is known) |
| `bom/precision-skew` | warning | One served name runs with different quantization, dtype or KV cache dtype |
| `bom/unpinned-revision` | warning | A hub model is loaded without `--revision`. A local path is not flagged. |
| `bom/unpinned-image` | warning | An engine image is referenced by tag |
| `bom/unknown-engine-version` | note | The version can't be read, so advisories can't be matched |

`--fail` exits 3 on an error finding; with `--strict`, on a warning too. `--json` prints the report
(`kind: aiinfra.inference.bom`), which [evidence](evidence.md) packs. Behavior settings beyond precision (context
length, parsers, chat template) are [drift](drift.md)'s job.

## CycloneDX

`--cyclonedx FILE` writes a CycloneDX 1.6 JSON BOM that validates against the official schema. It contains:

- `machine-learning-model` components for models and LoRA adapters. A hub model carries a
  `pkg:huggingface/ORG/NAME@REVISION` purl, and a model card task when `--task` names one.
- `framework` components for engines, with `pkg:pypi/vllm@VERSION`.
- `container` components for images, with a `pkg:oci` purl and the SHA-256 digest as a hash.
- `services` for gateway routes, with provider, endpoint and region.
- `vulnerabilities` for matched advisories, each pointing at the affected engine.
- `dependencies`: image → engine and model, adapter → base model.

Each component lists the sites it runs at as `aiinfra:site` properties. The serial number is derived from the content,
so the same inventory gives the same serial.

## Limits

It reads what the files say, not what a running pod pulled. A tag's digest at pull time, or a model revision resolved
at startup, is not seen. Pin both to make them visible. Weights served from a local path are named by the path, not
hashed. A gateway route to a hosted API is listed, but the provider's model version behind the name is not known.
