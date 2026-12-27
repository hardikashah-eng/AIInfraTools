# TensorRT-LLM upgrade preflight

TensorRT-LLM's [release notes](https://nvidia.github.io/TensorRT-LLM/latest/release-notes.html) tag each breaking
change and deprecation inline. 1.3 removed the TensorRT backend, `/perf_metrics`,
`--fail_fast_on_attention_window_too_large` and Eagle `choices`, deprecated several `trtllm-serve` options, and turned
usage telemetry on by default. 1.4 is a release candidate today (the notes build is `1.4.0rc8`, and its deprecations are
dated 2026-11). It renames the local-media environment variables, removes four others, rejects `format` and `device` in
`--media_io_kwargs` and DoRA adapters at load, deprecates KV cache manager V1 and the C++ cache transceiver (so UCX, MPI
and MOONCAKE deployments must move to NIXL), and moves the disaggregated transfer protocol to version 6.

Some of these fail loudly. A VisualGen server refuses to start with the old `TRTLLM_DISALLOW_LOCAL_MEDIA_PATH`, a
`format` key in `--media_io_kwargs` stops startup, and a readiness probe on `/perf_metrics` never passes. Others fail
quietly. The old `TRTLLM_MEDIA_ALLOWED_LOCAL_PATH` is no longer read, so local media is refused. Removed variables do
nothing, a ServiceMonitor scrapes a 404, and context and generation servers on either side of 1.4 can no longer talk.
A fleet sees all of these at once: servers on one image tag, a disaggregated router on another, an in-house image, and
the YAML in a ConfigMap carried over from the last release.

This command reads what the fleet already has and reports the release-note entries each server will hit, without
starting anything.

```bash
aiinfra inference trtllm-preflight --profile <(kubectl get deploy,sts,cm,servicemonitor -n llm -o yaml) --target 1.4
aiinfra inference trtllm-preflight --profile serve.sh --profile extra.yaml --target 1.3 --from 1.2
```

The example ([examples/trtllm-upgrade.yaml](../examples/trtllm-upgrade.yaml), run by
[examples/trtllm-preflight.sh](../examples/trtllm-preflight.sh)) has a disaggregated DeepSeek deployment on 1.2.1:
context and generation servers, the `trtllm-serve disaggregated` router, their ConfigMap and a ServiceMonitor. It also
has a multimodal server on an in-house image. Going to 1.4 it is blocked three times: a readiness probe on
`/perf_metrics` (1.3), the old local-media variable, and `format` in `--media_io_kwargs`. It also has thirteen warnings,
including UCX transfers that must move to NIXL and context and generation servers that must be upgraded together.

## Inputs

`--profile FILE`, repeatable (`-` reads stdin once). Each file is YAML (several documents), JSON, a `kubectl` List, or
a command line:

- **Kubernetes workloads** (Deployment, StatefulSet, Pod, LeaderWorkerSet…): every container that runs `trtllm-serve`
  (or `trtllm-build`), or uses an `nvcr.io/nvidia/tensorrt-llm/…` image. The tool reads its command and args, `env` (a
  `valueFrom` counts as set, value unknown), and its startup, readiness and liveness probes. A shell string
  (`sh -c "trtllm-serve …"`) is split as a shell would. Options are read in either spelling
  (`--metrics-log-interval` and `--metrics_log_interval`).
- **Configs**: the YAML passed as `--config` or `--extra_llm_api_options` (or `-c` for `trtllm-serve disaggregated`),
  as a file of its own or as a `.yaml`, `.yml` or `.json` key of a ConfigMap. A config is linked to the server whose
  option names the same file name. It is then checked at that server's version, against its command-line flags. A
  config that no server names is checked at `--from`. A config a server names that is not given is listed in `scope`.
  A LoRA `adapter_config.json` is read the same way.
- **Other documents**: ServiceMonitors, PodMonitors and Prometheus `scrape_configs` are searched for `/perf_metrics`.
- **A command line**: `TRTLLM_X=1 trtllm-serve MODEL --config extra.yaml …`. Leading `NAME=value` words (and `env`)
  are the environment.

**Version today**, per server: `--from` for all; else the tag of a `tensorrt-llm` image
(`nvcr.io/nvidia/tensorrt-llm/release:1.3.0`; a candidate tag such as `1.4.0rc5` counts as its release); else unknown.
Dynamo's `tensorrtllm-runtime` images carry Dynamo's version, not TensorRT-LLM's, and are not read. Removals and
behavior changes apply when the server runs an older version, or an unknown one, and `--target` reaches the release.
Deprecations apply whenever the target reaches them, because the setting is still on its way out.

**Roles** for the disaggregated checks come from the workload's name: `ctx`, `context` or `prefill` is a context
server, and `gen`, `generation` or `decode` is a generation server. Servers are grouped by namespace.

## Checks

Each finding has `since` (the release), `kind` (`removed`, `deprecated` or `changed`) and `candidate` (true for 1.4,
whose notes may still change). The source is the release notes.

| id | release | severity | when |
|---|---|---|---|
| `tensorrt-backend` | 1.3 removed | error | `trtllm-build`, `--backend tensorrt` or `backend: tensorrt` (the 1.2 and 1.3 notes remove the TensorRT backend) |
| `fail-fast-attention-window` | 1.3 removed | error | `--fail_fast_on_attention_window_too_large` |
| `perf-metrics-endpoint` | 1.3 removed | error on a probe, warning on a scrape | `/perf_metrics` in an `httpGet` probe, a ServiceMonitor, PodMonitor or scrape config: use `/health`, and the `X-TRTLLM-return-metrics: 1` header for per-request metrics |
| `eagle-choices` | 1.3 removed | error | `speculative_config.choices` or `eagle_choices` |
| `two-model-spec-decoding` | 1.3 removed | error | `speculative_config.eagle3_one_model` or `mtp_eagle_one_model` |
| `trtllm-sampler` | 1.3 removed | error (`disable_flashinfer_sampling`), warning (`sampler_type`, ignored with a warning) | TRTLLMSampler's options |
| `acceptance-rate-threshold` | 1.3 changed | error | `speculative_config.acceptance_rate_threshold` above 1: it is a fraction in [0, 1] |
| `serve-deprecated-options` | 1.3 deprecated | warning | `--backend`, `--moe_cluster_parallel_size`, `--metrics-log-interval` |
| `moe-triton-backend` | 1.3 deprecated | warning | `moe_config.backend: TRITON`: use `CUTLASS` on Hopper |
| `config-deprecated-fields` | 1.3 deprecated | warning | `torch_compile_config.enable_piecewise_cuda_graph`, `capture_num_tokens`, `perf_metrics_max_requests`, `speculative_config.num_nextn_predict_layers` |
| `disagg-auth-key` | 1.3 deprecated | warning | a disaggregated config (`context_servers`, `generation_servers`) without `internal_request_auth_key` |
| `kv-transfer-timeout` | 1.3 changed | info | a `cache_transceiver_config` without `kv_transfer_timeout_ms`: transfers now time out after 60 seconds |
| `cli-overrides-yaml` | 1.3 changed | info | a flag and the linked config set the same key to different values: the flag wins |
| `usage-telemetry` | 1.3 changed | info | a server with no `TRTLLM_NO_USAGE_STATS=1`, `DO_NOT_TRACK=1` or `--no-telemetry`: usage telemetry is on by default |
| `media-env-renamed` | 1.4 changed | error, or warning when harmless | `TRTLLM_MEDIA_ALLOWED_LOCAL_PATH` (no longer read: use `TRTLLM_MEDIA_ALLOWED_INPUT_DIR`), `TRTLLM_DISALLOW_LOCAL_MEDIA_PATH` (a VisualGen server refuses to start unless it is 0 or empty: use `TRTLLM_MEDIA_DISABLE_PATH_RESPONSE`) |
| `media-env-value` | 1.4 changed | error | `TRTLLM_MEDIA_DISABLE_PATH_RESPONSE` other than 1, 0 or empty |
| `removed-env` | 1.4 removed | warning | `TLLM_VISUALGEN_MODELING2_H3`, `TRTLLM_GEN_FUSED_MOE_USE_FLASHINFER`, `TRTLLM_PRIMS_TS_SCOPED_WORKTILE`, `TLLM_EXECUTOR_PERIODICAL_RESP_IN_AWAIT`: no effect |
| `media-io-kwargs` | 1.4 changed | error | `format` or `device` in the server's `--media_io_kwargs`: startup fails |
| `dora-adapter` | 1.4 changed | error | `use_dora: true` in an adapter config: the PyTorch backend rejects DoRA adapters at load |
| `kv-cache-manager-v1` | 1.4 deprecated | warning | `kv_cache_config.use_kv_cache_manager_v2: false`: removal after a 3-month migration |
| `cpp-cache-transceiver` | 1.4 deprecated | warning | `cache_transceiver_config.transceiver_runtime: CPP` (or null) |
| `transceiver-to-nixl` | 1.4 deprecated | warning | a `UCX`, `MPI` or `MOONCAKE` value anywhere in `cache_transceiver_config`: the Python transceiver runs on NIXL |
| `inflight-cancel-cpp-transceiver` | 1.4 deprecated | warning | `TRTLLM_DISAGG_ENABLE_INFLIGHT_CANCEL=1`: it still needs a supported C++ transceiver during the migration |
| `cold-cache-warmup` | 1.4 changed | warning | a startup probe (else liveness probe) that restarts the container in less than the notes' 195 s cold-cache first warmup example |
| `disagg-protocol-skew` | 1.4 changed | error | context and generation servers of one namespace on releases on both sides of 1.4: the transfer protocol is now version 6 |
| `disagg-same-release` | 1.4 changed | warning | context and generation servers not yet on 1.4: upgrade both roles together |

## Output

`verdict` is `blocked` (an error), `warnings`, or `no_known_incompatibilities`. `blocking` counts errors and
`blockingReleased` those in released versions (1.3). `checksThrough` is the last release at or below the target, and
`candidate` says whether the target reaches 1.4. `servers[]` lists each server's subcommand (`serve`,
`disaggregated`, `trtllm-build`), role, image, config and `version: {current, source}`. `configs[]` lists each config
and whether a server links it, and `documents[]` lists the documents read. Each finding has `id`, `component` (the
server, the server and its config, or the file and document), `severity`, `setting`, `message`, `advice`, `source`,
`since`, `kind` and `candidate`. The `--json` kind is `aiinfra.inference.trtllm-preflight`. `--fail` exits 3 when
anything blocks. Wrong arguments and inputs exit 2, and an unreadable file exits 1.

## Limits

- Only the release-note entries above: the ones a command line, variable, config, probe or scrape shows. Python API
  changes (removed import paths, `MultimodalParams`, `LLM.release()` replacing `collective_rpc("sleep")`), request
  fields (`media_io_kwargs` in a request, logprobs over 100, `previous_response_id` on the disaggregated Responses
  API) and image contents are not checked.
- 1.4 is a release candidate: its entries can change before the release. Findings from it carry `candidate: true` and
  don't count in `blockingReleased`.
- The notes say UCX, MPI and MOONCAKE deployments must move to NIXL but don't name the config key, so any of those
  values anywhere under `cache_transceiver_config` is reported, at the path where it was found.
- The cold-cache warmup time depends on the model, kernels and GPUs. The notes give one example (195 s for a four-B200
  DeepSeek-V4-Flash TP4/EP4 eager run) and a 1800 s default for `TLLM_PRIMTS_WARM_TIMEOUT`, so a shorter budget is a
  warning, not a verdict.
- The two 1.4 changes that depend on the model are not checked. One is the automatic host KV tier for DSpark with
  aggregated Helix context parallelism (keep GPU-only with `kv_cache_config.host_cache_size: 0`). The other is video
  requests over the default `max_num_tokens` of 8192 with chunked prefill off.
- Disaggregated roles come from workload names, and are grouped by namespace. A deployment whose names don't say
  context or generation is not checked for the protocol change.
- Configs are linked by file name. Two configs with the same name in different ConfigMaps link to the first one given.
