# vLLM upgrade preflight (0.34, 0.35 and 0.36)

vLLM 0.34 removes Model Runner V1, `fp_quant` checkpoints and the Keye-VL models, and changes two defaults that
change how every engine uses its GPU: the KV block size goes from 16 to 64 tokens, and the extensible KV cache takes
all memory free after warmup. A single engine either starts or it doesn't. A fleet has a harder problem: an llm-d
prefill role that pins `--block-size=16` and a decode role that relied on the default ran the same 16-token blocks
yesterday and run 16 and 64 after the upgrade. Nothing fails at startup; the KV transfer path between them changes.
The same happens to replicas of one model on NVIDIA and AMD GPUs, because ROCm stays at 16.

vLLM 0.35 (December 2026, [release notes](https://newreleases.io/project/github/vllm-project/vllm/release/v0.35.0))
removes three flags, the lm-format-enforcer structured-outputs backend and several model implementations, makes
embedding and `lm_head` LoRA opt-in, and moves its images to Python 3.14 and CUDA 13.2.1. Fleets rarely move in one
step: the on-prem site runs 0.34.1 from last month, the neocloud an in-house image of unknown vintage.

vLLM 0.36 (25 December 2026, [release notes](https://newreleases.io/project/pypi/vllm/release/0.36.0)) refuses
EPLB combined with LoRA at startup, moves GPTQ from the legacy `gptq_gemm` and Exllama kernels to Humming, drops
`nixl-cu12` from its CUDA 13 images, restricts `prefix_cache_retention_interval` for Mamba models, moves its ROCm image
to ROCm 10.1 on PyTorch 2.14, and answers out-of-range sampling parameters and unreachable media with 4xx.

This command reads the engine configs a fleet already has and reports the known 0.34, 0.35 and 0.36 changes for each engine
and across them, without starting anything. For each engine, only the releases after the version it runs today and
up to `--target` are checked.

```bash
aiinfra inference vllm-preflight --profile deploy/pd.yaml --profile neocloud/serve.sh --target 0.35
aiinfra inference vllm-preflight --profile <(kubectl get lws,deploy,disaggregatedset -A -o yaml) --target 0.35 --fail
aiinfra inference vllm-preflight --profile serve.sh --target 0.35 --from 0.34     # the engines run 0.34 today
aiinfra inference vllm-preflight --profile <(kubectl get deploy,lws -A -o yaml) --target 0.36 --fail
```

The example ([examples/vllm-upgrade.yaml](../examples/vllm-upgrade.yaml), run by
[examples/vllm-preflight.sh](../examples/vllm-preflight.sh)) is llm-d's P/D guide changed so prefill pins 16 and decode
relies on the default, plus an aggregated replica that still sets `VLLM_USE_V2_MODEL_RUNNER=0`: blocked, with a
`pd-block-size` warning. The second example ([examples/vllm-035-upgrade.yaml](../examples/vllm-035-upgrade.yaml)) goes
to 0.35: an engine on `vllm/vllm-openai:v0.34.1` that still uses lm-format-enforcer and serves LoRA adapters (0.35's
changes only), and a DBRX engine on an in-house image (both releases, blocked twice). The third
([examples/vllm-036-upgrade.yaml](../examples/vllm-036-upgrade.yaml)) takes three engines on `v0.35.0` images to 0.36:
an MoE engine with EPLB and LoRA (blocked), a GPTQ prefill role that forces `--quantization gptq` and installs
`nixl-cu12`, and a Mamba model on ROCm with a prefix cache retention interval (blocked).

## Inputs

`--profile FILE`, repeatable (`-` reads stdin once). Each file is one of:

- a **command line**: `vllm serve MODEL --flag value …` or `python -m vllm.entrypoints.openai.api_server …`, split as a
  shell would; leading `NAME=value` words (and `env`, `export`) are the engine's environment;
- **Kubernetes manifests**: Deployment, StatefulSet, Pod, LeaderWorkerSet (leader and worker templates told apart),
  llm-d's DisaggregatedSet (each role's name: prefill, decode), several in one file or a `kubectl get -o yaml` List.
  Every container that runs `vllm serve` (also through `sh -c`) or is a vLLM image started by its own entrypoint, with
  its args, `env` (a `valueFrom` counts as set, value unknown), image, GPU resource keys and the nearest
  `metadata.labels`;
- a **JSON/YAML profile**: `{name?, role?, platform?, model?, args: [...], env: {...}, config: {...}}`, or a list of
  them. `config` holds vLLM settings as a `--config` YAML would; `args` win over it. `env` is a mapping or a
  Kubernetes-style list.

Anything after a bare `--` in the arguments is not read as an engine flag.

**Platform**, per engine: `--platform` for all; else the profile's `platform`; else the container's GPU resources
(`amd.com/gpu` → rocm, `nvidia.com/gpu` → cuda); else an image name with `rocm`; else the
`llm-d.ai/accelerator-vendor` label; else cuda.

**Role**, per engine: the profile's `role`; else the DisaggregatedSet role name; else the `llm-d.ai/role` label;
else `kv_role` in `--kv-transfer-config` (JSON, or the dotted `--kv-transfer-config.kv_role`): `kv_producer` is
prefill, `kv_consumer` decode, `kv_both` neither.

**Version today**, per engine: `--from` for all; else the tag of an upstream vLLM image (`vllm/vllm-openai:v0.34.1`,
`vllm/vllm-openai-rocm:v0.35.0`, `…/vllm/vllm:0.33.2`; `latest`, nightlies and other images are unknown); else
unknown. A release's checks apply when the engine runs an older version, or an unknown one, and `--target` reaches
it. An engine already on 0.34 is not warned about 0.34's defaults, and its block size before the upgrade is 0.34's
default. Each finding says which release made the change (`since`); `profiles[].version` says what the engine runs
and where that came from (`flag`, `image` or null).

**Model**: the served model (positional or `--model`), else the profile's `model`, else the `llm-d.ai/model` label.
Engines with no model are checked on their own but left out of the fleet checks (listed as `ungrouped`). Workers
started with `--headless` follow their leader and are left out of the fleet checks too.

## Checks on each engine: 0.34

| id | severity | when | source |
|---|---|---|---|
| `v1-runner` | error | `VLLM_USE_V2_MODEL_RUNNER=0` (or `false`): Model Runner V1 is removed and this now fails at startup; port V1 logits processors to `vllm.v1.worker.gpu.sample.logits_processor`. A `valueFrom` is a warning, `=1` an info (drop it) | [#63373](https://github.com/vllm-project/vllm/pull/63373) |
| `fp-quant` | error | `--quantization fp_quant`: these checkpoints no longer load | [#65230](https://github.com/vllm-project/vllm/pull/65230) |
| `removed-model` | error | a model matching `keye-vl`: Keye-VL and Keye-VL-1.5 are removed | [#64287](https://github.com/vllm-project/vllm/pull/64287) |
| `marlin-input-dtype` | warning | `VLLM_MARLIN_INPUT_DTYPE` is set: removed; use `--quantization humming` with `VLLM_HUMMING_INPUT_QUANT_CONFIG`. The notes don't say whether a leftover setting errors | [#65542](https://github.com/vllm-project/vllm/pull/65542) |
| `block-size-default` | warning (info on ROCm) | no `--block-size` on CUDA: 16 → 64. Prefix caching shares only full blocks, so the shortest shareable prefix becomes 64 tokens and hit rates on short shared prompts can drop; KV event consumers, external KV indexes and offload tiers see a different layout. Pin `--block-size 16`, or adopt 64 on every replica and role together. ROCm paged attention stays at 16 | [#63231](https://github.com/vllm-project/vllm/pull/63231) |
| `gpu-memory-default` | warning | no `--gpu-memory-utilization` and the extensible KV cache not turned off: `gpu_memory_utilization` defaults to 1.0 and the cache is sized from memory free after CUDA graph capture and warmup, so a second engine (time-slicing, MPS) or a sidecar on the GPU loses headroom; the notes report TPOT +6–18% on some H200 models at concurrency 128. Opt out with `--gpu-memory-utilization 0.9` or `--no-enable-extensible-kv-cache` | [#56492](https://github.com/vllm-project/vllm/pull/56492) |
| `gpu-memory-explicit` | info | an explicit value below 1: kept, and 0.34 warns at startup that it withholds memory from the extensible cache | [#66704](https://github.com/vllm-project/vllm/pull/66704) |
| `deprecated` | info | `enable_layerwise_nvtx_tracing` or `capture_torch_profiler` as a flag, a dotted flag, a key inside a JSON-valued flag, or a `config` key | [release notes](https://newreleases.io/project/github/vllm-project/vllm/release/v0.34.0) |

## Checks on each engine: 0.35

From the [v0.35.0 release notes](https://newreleases.io/project/github/vllm-project/vllm/release/v0.35.0); `--target`
0.35 or later.

| id | severity | when | source |
|---|---|---|---|
| `removed-flag` | error | `--mamba-cache-mode`, `--log-config-file` or `--disable-cascade-attn` (as a flag, `--flag=value` or a `config` key): removed, and vLLM's argument parser refuses unknown flags, so the engine does not start | [#63830](https://github.com/vllm-project/vllm/pull/63830), [#67679](https://github.com/vllm-project/vllm/pull/67679), [#68789](https://github.com/vllm-project/vllm/pull/68789) |
| `structured-outputs-backend` | error | the lm-format-enforcer backend anywhere in the settings: `--structured-outputs-config.backend`, inside a JSON `--structured-outputs-config`, the older `--guided-decoding-backend`, or a `config` key. Switch to xgrammar or guidance (or auto) and re-check schema and regex requests | [#69564](https://github.com/vllm-project/vllm/pull/69564) |
| `removed-model` | error | the served model is a Mamba1 checkpoint (`state-spaces/mamba-<size>`), DBRX, TeleChat2/3, TeleFLM, OpenPangu-VL or Jina embeddings v5. FalconMamba and Jamba (built on Mamba1 layers) are a warning: check them against the notes' removed-architectures list. Mamba2 and Codestral Mamba are not flagged | [#68177](https://github.com/vllm-project/vllm/pull/68177), [#70133](https://github.com/vllm-project/vllm/pull/70133), [#67035](https://github.com/vllm-project/vllm/pull/67035), [#69929](https://github.com/vllm-project/vllm/pull/69929), [#67632](https://github.com/vllm-project/vllm/pull/67632), [#70800](https://github.com/vllm-project/vllm/pull/70800) |
| `lora-vocab-modules` | warning | `--enable-lora` without `--lora-enable-vocab-modules`: embedding and `lm_head` LoRA is opt-in, so adapters that train them (often ones that add tokens) need the flag. The notes don't say whether such an adapter then fails to load or loads without those modules; the message lists `--lora-modules` | [#69354](https://github.com/vllm-project/vllm/pull/69354) |
| `torchao` | info | `--quantization torchao`: deprecated, removal planned for 0.37.0 | [#69066](https://github.com/vllm-project/vllm/pull/69066) |
| `legacy-entrypoint` | info | `python -m vllm.entrypoints…api_server`, `…run_batch` or `…grpc_server`: the notes deprecate the legacy `api_server`, `run_batch` and `grpc_server` entrypoints for removal in 0.37.0. They name the entrypoints, not module paths, so check the match; `vllm serve` and `vllm run_batch` are the way to start | [#66688](https://github.com/vllm-project/vllm/pull/66688) |
| `image-defaults` | info | an upstream vLLM image: 0.35's images use Python 3.14 (was 3.12) and CUDA 13.2.1, so derived images and mounted extensions need a rebuild and nodes a driver for CUDA 13.2 (check with [cuda-preflight](cuda-preflight.md)) | [#68457](https://github.com/vllm-project/vllm/pull/68457), [#55387](https://github.com/vllm-project/vllm/pull/55387) |

0.35's new `/health_generate` readiness endpoint is checked by [probes](probes.md), and its CUDA 13.2.1 driver floor
by [cuda-preflight](cuda-preflight.md).

## Checks on each engine: 0.36

From the [v0.36.0 release notes](https://newreleases.io/project/pypi/vllm/release/0.36.0) ("Breaking Changes &
Deprecations"); `--target` 0.36 or later. The rules live in `src/vllm-036.mjs`.

| id | severity | when | source |
|---|---|---|---|
| `eplb-lora` | error | `--enable-eplb` and `--enable-lora` on one engine (flags or `config` keys): 0.36 fails fast at startup. Serve the adapters from replicas without EPLB | [#72374](https://github.com/vllm-project/vllm/pull/72374) |
| `gptq-kernels` | warning | `--quantization gptq` (not `gptq_marlin`): the legacy `gptq_gemm` and `ExllamaLinearKernel` are replaced by Humming, so the engine runs another kernel; stage a throughput and output comparison. A model name with `gptq` and no `--quantization` is an info: whether it used a legacy kernel shows in its startup log | [#73517](https://github.com/vllm-project/vllm/pull/73517) |
| `nixl-cu12` | warning | `nixl-cu12` (or `nixl_cu12`) in the start command or an environment value, such as a `pip install` in `sh -c` or a library path: no longer in the CUDA 13 release images. A NIXL connector alone is not flagged | [#71639](https://github.com/vllm-project/vllm/pull/71639) |
| `mamba-prefix-retention` | error / warning | `--prefix-cache-retention-interval` other than 0 or None on a Mamba model (a served name with `mamba`): 0.36 restricts it to 0 or None. Known hybrids with Mamba layers (Jamba, Nemotron-H, Falcon-H1, Granite 4.0) are a warning, because the notes don't say whether hybrids count | [#72081](https://github.com/vllm-project/vllm/pull/72081) |
| `rocm-image` | info | an upstream vLLM image on a ROCm engine: the 0.36 ROCm image is ROCm 10.1 on PyTorch 2.14, so derived images and mounted extensions need a rebuild | [#62530](https://github.com/vllm-project/vllm/pull/62530) |
| `request-validation` | info, once per run | any engine that takes 0.36: out-of-range `top_k` or `stream_interval` now gets HTTP 400 and a media URL still unreachable after retries HTTP 422. Check gateway logs for such requests and make retries and alerts treat these as client errors | [#71061](https://github.com/vllm-project/vllm/pull/71061), [#63916](https://github.com/vllm-project/vllm/pull/63916) |

Not checked, because an engine config does not show them: `LLM(chat_template=...)` (Python API, deprecated for
`ChatTemplateConfig`), the Rust frontend's removed gRPC `Render` service and its refusal of a positive
`--video-pruning-rate`, mixed page sizes in a layer-compact KV layout, and the deprecated KV offload tiering lookup
sync delay histogram (the notes do not give the metric's name; check dashboards with [drift](drift.md) scrapes).

## Checks across engines

Engines are grouped by model. Each gets an effective block size before the upgrade (explicit, or 16) and after
(explicit, or 64 on CUDA and 16 on ROCm); both are in the output under `profiles[].blockSize`.

- `pd-block-size` (warning): a model has prefill and decode engines whose block sizes differ after the upgrade. The
  message says whether they match today (the new default splits them: one role pinned 16, the other relied on the
  default) or already differ. 0.34's KV connectors pair blocks across different P/D block sizes
  ([#59746](https://github.com/vllm-project/vllm/pull/59746)) and reject mismatched push handshakes
  ([#59747](https://github.com/vllm-project/vllm/pull/59747)); when a role sets NIXL push mode (`transfer_mode: push`,
  [#64230](https://github.com/vllm-project/vllm/pull/64230)) the message says so. Pin the same `--block-size` on both
  roles and roll them out together.
- `replica-block-size` (warning): plain replicas of one model (no P/D role) that share a block size today and will not
  after the upgrade, typically CUDA replicas moving to 64 beside ROCm replicas staying at 16. A prefix-aware router or
  KV index that compares block hashes across replicas may treat them as different caches; how much that matters
  depends on the router. A difference that exists today is left to [drift](drift.md).

## Output

`verdict` is `blocked` (an error), `warnings`, or `no_known_incompatibilities` (info findings only, or none);
`blocking` counts errors. Each finding has `id`, `profile` (the engine, or the engines of a fleet finding), `severity`,
`setting`, `message`, `advice`, `source` and `since` (the release that made the change); fleet findings add `model`.
`from` is `--from` (or null), `checksThrough` the last release checked at or below the target (0.34.0, 0.35.0 or 0.36.0), and
each profile has `version: {current, source}`. `--json` kind
`aiinfra.inference.vllm-preflight`. `--fail` exits 3 when anything blocks; wrong arguments and invalid profiles exit 2,
an unreadable or unparsable file exits 1.

## Limits

- Only the changes listed above, through vLLM 0.36.0, from the release notes. 0.36's notes were read from the PyPI
  release mirror; its Mamba match is on the served model name, and a hybrid not in the list is not seen. A later `--target` is accepted and the
  scope says its own changes are not checked. 0.35's notes were read from the release mirror; the full GitHub release
  page lists more (new defaults on Blackwell and Rubin, `VLLM_RELOAD_MODE=auto`, `--renderer-num-workers 4`) that
  change performance, not whether an engine starts, and are not checked.
- The version today comes only from `--from` or an upstream image tag; an in-house image is unknown, so every
  release up to the target is checked for it. Removed models are matched on the served model name, not the
  checkpoint's architecture: a fine-tune under another name is not seen. This is not a startup, model, kernel or hardware check; stage a startup
  before rollout.
- The "before" block size assumes the documented default of 16; some attention backends and hybrid models choose their
  own. A `vllm:cache_config_info` scrape (see [drift](drift.md)) shows what an engine really runs.
- A checkpoint quantized with `fp_quant` but served without `--quantization` (detected from the model's config) is not
  seen. Settings from `envFrom`, mounted `--config` files and ConfigMaps are not read.
- The fleet checks see only the files given: pass every site's configs for one model together.
