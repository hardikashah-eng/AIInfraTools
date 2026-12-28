# vllm-ascend upgrade preflight

vLLM runs on Huawei Ascend NPUs through the [vllm-ascend](https://github.com/vllm-project/vllm-ascend) plugin,
whose images (`quay.io/ascend/vllm-ascend`) follow their own release line. Each release has a "Deprecation and
Configuration Changes" section on top of vLLM's: Ascend-only `additional_config` fields, AscendStore and Mooncake
connector keys, and environment variables. [vllm-preflight](vllm-preflight.md) knows vLLM's changes. It does not know
these, so an Ascend fleet that passes it can still fail at startup.

Five releases in the last seven weeks ([release notes](https://docs.vllm.ai/projects/ascend/en/latest/user_guide/release_notes.html)):

- **v0.32.0rc1** (2026.11.10): Model Runner V2 is the default when `VLLM_USE_V2_MODEL_RUNNER` is unset.
- **v0.34.0rc1** (2026.12.03): Model Runner V1 is removed. `VLLM_USE_V2_MODEL_RUNNER=0`,
  `rejection_sampler_config.enable_block_verify`, `additional_config.draft_window_size` and the V1-only speculative
  methods now fail at startup. Dynamic chunk size CPP (`profiling_chunk_config`), DCP for GQA/MQA models,
  `SimpleCPUOffloadConnector` and `disable_padded_drafter_batch` are removed too. AscendStore's
  `consumer_is_to_load` and `consumer_is_to_put` become `enable_lookup` and `save_decode_cache`, and the old keys
  raise an error. `MooncakeConnectorV1` rejects `kv_role="kv_both"`. Mooncake V2 pull replaces its fixed 480-second
  timeout with a lease, `kv_lease_duration` (default 120), which must match on Prefill and Decode. Other changes:
  - `pull_transfer_mode` and `quantized_all_reduce_config.min_numel` have new defaults;
  - MiniMax-M2 no longer gets `HCCL_OP_EXPANSION_MODE=AIV` automatically;
  - `--prefix-cache-retention-interval` now also applies to Ascend hybrid caches and AscendStore.
- **v0.30.0.post1** (2026.12.04): "This release has a known issue and must not be used."
- **v0.30.0.post2** (2026.12.08) replaces it. KV transfer QoS becomes opt-in: with no `qos_priority`, transport QoS
  is left untouched instead of being forced to priority 1.
- **v0.35.0rc1** (2026.12.22) changes these:
  - `VLLM_ASCEND_LW_DEFER_LAST_SAVE` comes out of deployments, since deferring is now the default;
  - `MooncakeLayerwiseConnector` and `MooncakeHybridConnector` are deprecated for `MooncakeConnectorV2` with
    `use_layerwise`;
  - `additional_config.mix_placement` is deprecated, and the transition release will reject `mix_placement=true`;
  - `detector.token_repeat.consecutive_hits` now counts steps, not tokens;
  - a `suffix` speculative method is listed again.

One of these fails between two pods, not inside one. A prefill engine set to `kv_lease_duration: 300` and a decode
engine on the default 120 both start, but they no longer agree on the lease. This command reads the manifests a fleet
already has. It reports the changes each vllm-ascend engine will hit between the version it runs and the target, and
it flags prefill/decode pairs that disagree. Nothing is started or contacted.

```bash
aiinfra inference ascend-preflight --manifest <(kubectl get deploy,sts,lws -n serving -o yaml) --target 0.35
aiinfra inference ascend-preflight --manifest pd.yaml --target 0.34 --fail
aiinfra inference ascend-preflight --profile serve.sh --target 0.34 --from 0.30.0     # a command line: give --from
aiinfra inference ascend-preflight --manifest stable.yaml --target 0.30.0.post2        # staying on the 0.30 line
```

The example is [examples/ascend-fleet.yaml](../examples/ascend-fleet.yaml), run by
[examples/ascend-preflight.sh](../examples/ascend-preflight.sh). It is synthetic: a Mooncake prefill/decode pair on
v0.30.0 and an aggregated MiniMax-M2 engine on v0.30.0.post1. Going to 0.35 it is blocked seven times and has five
warnings and one info:

- the post1 image;
- the lease mismatch, on both sides;
- `VLLM_USE_V2_MODEL_RUNNER=0`;
- `profiling_chunk_config`;
- `disable_padded_drafter_batch`;
- an AscendStore `consumer_is_to_load` inside a MultiConnector.

## Inputs

- `--manifest FILE`, repeatable (`-` reads stdin once). Kubernetes YAML or JSON with several documents, or a `kubectl`
  List. Every container on a `vllm-ascend` image is read, and so is every container that runs `vllm serve` and requests
  `huawei.com/Ascend*` NPUs (the resource the Ascend device plugin advertises). Other containers are ignored. The
  checks read the command line and arguments, the JSON in `--kv-transfer-config`, `--additional-config`,
  `--speculative-config`, `--scheduler-config` and any other JSON-valued flag (as `--flag '{…}'` or
  `--flag={…}`), and the environment. An environment variable taken from a Secret or ConfigMap counts as set, with
  its value unknown.
- `--profile FILE`, repeatable. JSON or YAML in the form `{name?, namespace?, image?, model?, args: [...], env: {...},
  config: {...}}`, or a `vllm serve` command line, whose leading `NAME=value` words are its environment.
- `--target`: `0.32`, `0.34` or `0.35`, or an rc of one (`0.35.0rc1`). All three lines are release candidates today,
  so their findings carry `candidate: true`. `0.30.0.post2` checks only the 0.30 post releases, for engines staying
  on the stable line.
- `--from`: the version every engine runs today. By default each container's version comes from its
  `vllm-ascend` image tag (`v0.30.0`, `v0.32.0rc1`, `v0.30.0-a3`). If it is unknown (`latest`, a digest, another
  image), every release up to the target is checked and the finding is marked `assumed`.

Only the releases above what an engine runs and at or below the target are checked. An engine at or past the target
is listed with `status: at-or-past-target`. Order: `0.30.0 < 0.30.0.post1 < 0.30.0.post2 < 0.32.0rc1 < 0.32.0`.

## Findings

| Rule | Level | Release | What it finds |
| --- | --- | --- | --- |
| `post1-do-not-use` | error | 0.30.0.post1 | An engine on v0.30.0.post1, whatever the target |
| `kv-qos-opt-in` | info | 0.30.0.post2 | A Mooncake connector without `qos_priority` (only for a 0.30.0.post2 target) |
| `model-runner-v2-default` | info | 0.32.0rc1 | `VLLM_USE_V2_MODEL_RUNNER` unset (not repeated when the target reaches 0.34) |
| `v1-runner-removed` | error | 0.34.0rc1 | `VLLM_USE_V2_MODEL_RUNNER=0`/`false`; a warning when the value comes from a reference |
| `block-verify-removed` | error | 0.34.0rc1 | `enable_block_verify` anywhere in a JSON setting (use `enable_entropy_verify`) |
| `draft-window-size-removed` | error | 0.34.0rc1 | `draft_window_size` |
| `v1-spec-method` | error | 0.34.0rc1 | `custom_class`, EAGLE `parallel_drafting`, and `suffix` when the target is 0.34. On 0.35 `suffix` is an info: the method is listed again |
| `profiling-chunk-removed` | error | 0.34.0rc1 | `profiling_chunk_config` in `scheduler_config` or at the top level |
| `dcp-gqa-removed` | warning | 0.34.0rc1 | `decode_context_parallel_size` above 1 (whether the model is GQA/MQA is not in the manifest) |
| `simple-cpu-offload-removed` | error | 0.34.0rc1 | `SimpleCPUOffloadConnector`; `VLLM_USE_SIMPLE_KV_OFFLOAD` set is a warning |
| `ascendstore-keys` | error | 0.34.0rc1 | `consumer_is_to_load` or `consumer_is_to_put`, at any depth (MultiConnector lists too) |
| `padded-drafter-removed` | error | 0.34.0rc1 | `disable_padded_drafter_batch` in `--speculative-config` |
| `mooncake-v1-kv-both` | error | 0.34.0rc1 | `MooncakeConnectorV1` with `kv_role: kv_both` |
| `kv-lease-mismatch` | error | 0.34.0rc1 | Prefill (`kv_producer`) and decode (`kv_consumer`) Mooncake engines of one model in one namespace with different `kv_lease_duration` (unset is 120) |
| `mooncake-abort-timeout` | warning | 0.34.0rc1 | `VLLM_MOONCAKE_ABORT_REQUEST_TIMEOUT`, replaced by the lease |
| `pull-transfer-mode` | info | 0.34.0rc1 | `MooncakeConnectorV2` without `pull_transfer_mode` (now `request`; `batch` is the old behaviour) |
| `min-numel-default` | info | 0.34.0rc1 | `quantized_all_reduce_config` without `min_numel` (now null, was 16777216) |
| `minimax-hccl-aiv` | warning | 0.34.0rc1 | A MiniMax-M2 model without `HCCL_OP_EXPANSION_MODE` |
| `prefix-retention-scope` | info | 0.34.0rc1 | `--prefix-cache-retention-interval` set to something other than None |
| `lw-defer-env` | warning | 0.35.0rc1 | `VLLM_ASCEND_LW_DEFER_LAST_SAVE` set |
| `mooncake-layerwise-deprecated` | warning | 0.35.0rc1 | `MooncakeLayerwiseConnector` or `MooncakeHybridConnector` |
| `mix-placement` | warning | 0.35.0rc1 | `mix_placement`. With `true` the message says the transition release will reject it |
| `token-repeat-semantics` | info | 0.35.0rc1 | `detector.token_repeat.consecutive_hits`, which now counts steps |

## Output

`verdict` is `blocked` (an error), `warnings`, or `no_known_incompatibilities`, and `blocking` counts the errors.
`checksThrough` is the last release checked at or below the target, and `candidate` says whether that is a release
candidate. `engines[]` gives each engine's name, namespace, image, `version: {current, source}`, model, KV role,
connectors and status. `pd[]` gives each prefill/decode group and the leases it uses. Each finding has `id`,
`severity`, `since`, `candidate`, `engine`, `workload`, `container`, `setting`, `message`, `fix` and `source`, plus
`assumed` when the engine's version is unknown. `--json` kind is `aiinfra.inference.ascend-preflight`. `--fail`
exits 3 when anything blocks. Wrong arguments and inputs exit 2, and an unreadable file exits 1. Also an MCP tool
(`inference_ascend_preflight`).

## Limits

- The checks come from the release notes and cover only what a manifest, flag, JSON setting or variable shows. The
  rc findings may change before the final releases. The notes were read on 28 December 2026.
- Not checked, because the notes give no setting to read:
  - the A3 MemCache capacity rule (worker-local DRAM, HBM and storage must be zero with `AscendStoreConnector`): its
    field names are not in the notes;
  - the `rejection_sample` keyword rename (a Python API) and the renamed sparse MLA operators;
  - the removed `mla_preprocess` operator;
  - the P/D example proxies' new default port 9000;
  - the model-level `torch.compile` deprecation warning;
  - `mega_moe_max_tokens` and `sparse_kv_offload_config.store_port_base`;
  - the known model issues of each release.
- v0.30.0.post2's QoS change is checked only for a 0.30.0.post2 target. The 0.32 and 0.34 release candidates came
  out before it, and the notes do not say whether they carry it.
- Prefill and decode are paired by namespace and model name: the `llm-d.ai/model` label, else the `vllm serve` model,
  else `--served-model-name`. Engines whose model cannot be read pair with each other in their namespace.
- Mooncake "pull" mode is not visible in a manifest, so `pull-transfer-mode` is an info on every `MooncakeConnectorV2`
  without the key.
- DCP findings are warnings, because the attention type (GQA/MQA or MLA) is not in the manifest.
- Config files mounted from ConfigMaps are not read. Only command lines, arguments and the environment are.
- vLLM's own changes are not checked here. Run [vllm-preflight](vllm-preflight.md) with the vLLM version the image
  bundles.
