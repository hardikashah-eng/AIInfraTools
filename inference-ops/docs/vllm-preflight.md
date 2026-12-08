# vLLM upgrade preflight

vLLM 0.34 removes Model Runner V1, `fp_quant` checkpoints and the Keye-VL models, and changes two defaults that
change how every engine uses its GPU: the KV block size goes from 16 to 64 tokens, and the extensible KV cache takes
all memory free after warmup. A single engine either starts or it doesn't. A fleet has a harder problem: an llm-d
prefill role that pins `--block-size=16` and a decode role that relied on the default ran the same 16-token blocks
yesterday and run 16 and 64 after the upgrade. Nothing fails at startup; the KV transfer path between them changes.
The same happens to replicas of one model on NVIDIA and AMD GPUs, because ROCm stays at 16.

This command reads the engine configs a fleet already has and reports the known 0.34 changes for each engine and
across them, without starting anything.

```bash
aiinfra inference vllm-preflight --profile deploy/pd.yaml --profile neocloud/serve.sh --target 0.34
aiinfra inference vllm-preflight --profile <(kubectl get lws,deploy,disaggregatedset -A -o yaml) --target 0.34 --fail
```

The example ([examples/vllm-upgrade.yaml](../examples/vllm-upgrade.yaml), run by
[examples/vllm-preflight.sh](../examples/vllm-preflight.sh)) is llm-d's P/D guide changed so prefill pins 16 and decode
relies on the default, plus an aggregated replica that still sets `VLLM_USE_V2_MODEL_RUNNER=0`: blocked, with a
`pd-block-size` warning.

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

**Model**: the served model (positional or `--model`), else the profile's `model`, else the `llm-d.ai/model` label.
Engines with no model are checked on their own but left out of the fleet checks (listed as `ungrouped`). Workers
started with `--headless` follow their leader and are left out of the fleet checks too.

## Checks on each engine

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
`setting`, `message`, `advice` and `source`; fleet findings add `model`. `--json` kind
`aiinfra.inference.vllm-preflight`. `--fail` exits 3 when anything blocks; wrong arguments and invalid profiles exit 2,
an unreadable or unparsable file exits 1.

## Limits

- Only the changes listed above, through vLLM 0.34.0, from the release notes. A later `--target` is accepted and the
  scope says its own changes are not checked. This is not a startup, model, kernel or hardware check; stage a startup
  before rollout.
- The "before" block size assumes the documented default of 16; some attention backends and hybrid models choose their
  own. A `vllm:cache_config_info` scrape (see [drift](drift.md)) shows what an engine really runs.
- A checkpoint quantized with `fp_quant` but served without `--quantization` (detected from the model's config) is not
  seen. Settings from `envFrom`, mounted `--config` files and ConfigMaps are not read.
- The fleet checks see only the files given: pass every site's configs for one model together.
