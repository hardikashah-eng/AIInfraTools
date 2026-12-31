# NVIDIA Dynamo upgrade preflight

NVIDIA Dynamo keeps a [breaking-change ledger](https://docs.nvidia.com/dynamo/dev/reference/releases/deprecations)
for every release. v1.6.0 (October 2026) listed 41 entries and v1.7.0 (November 23, 2026) listed 40. v1.8.0 went GA
on December 17, 2026 ([release notes](https://docs.nvidia.com/dynamo/latest/reference/releases/v1-8-0)), pinning
vLLM 0.35.0, SGLang 1.0.0 and NIXL 1.5.2, and the ledger now has a v1.9.0 section marked Upcoming. Some entries fail loudly: GlobalPlanner's per-setting flags
and the power-of-two router mode stop the process at startup, and workers refuse `--default-chat-template-kwargs`.
Others fail quietly. `DYN_ENABLE_RUST_NVTX` and `DYN_DISABLE_FRONTEND_ADMIN_API` are ignored, `NATS_SERVER` alone no
longer carries KV events, the admin routes leave the inference port, and a `grovePreflight.enabled` value no longer
does anything. A fleet sees all of these at once: a frontend on one image tag, workers on another, a planner on an
in-house image, and Helm values carried over from the last install.

This command reads what the fleet already has and reports the ledger entries each component will hit, without
starting anything.

```bash
aiinfra inference dynamo-preflight --profile <(kubectl get dynamographdeployments,dgdr,deploy -A -o yaml) --profile values.yaml --target 1.7
aiinfra inference dynamo-preflight --profile frontend.sh --target 1.8 --from 1.7     # what the v1.8.0 GA entries change
aiinfra inference dynamo-preflight --profile frontend.sh --target 1.9 --from 1.8     # what the Upcoming 1.9 entries change
```

The example ([examples/dynamo-upgrade.yaml](../examples/dynamo-upgrade.yaml) and
[examples/dynamo-values.yaml](../examples/dynamo-values.yaml), run by
[examples/dynamo-preflight.sh](../examples/dynamo-preflight.sh)) is a disaggregated vLLM graph on 1.6.2, a
GlobalPlanner on an in-house image, a deployment request and the operator's values. Going to 1.7 it is blocked three
times (a probe override with no handler, `--default-chat-template-kwargs` on a worker, the planner's flags) and has
eight warnings.

## Inputs

`--profile FILE`, repeatable (`-` reads stdin once). Each file is YAML (several documents), JSON, a `kubectl` List, or
a command line:

- **DynamoGraphDeployment**: each `spec.services.<name>` is a component, with its `componentType` and
  `subComponentType`, `envs`, `extraPodSpec.mainContainer` (image, command and args, `env`, probes), service-level
  probes, `multinode`, `roles`, `backendFramework` and `extraPodSpec.initContainers`. A shell string
  (`sh -c "python3 -m dynamo.vllm …"`) is split as a shell would.
- **Any other Kubernetes workload** (Deployment, StatefulSet, Pod, LeaderWorkerSet…): every container that runs
  `python -m dynamo.<component>` or uses an `ai-dynamo` image.
- **Documents**: every document is also read by dotted path: DynamoGraphDeploymentRequests (`spec.hardware.gpuSku`),
  Helm values for the operator and platform charts, and Router policy YAML.
- **A command line**: `DYN_X=1 python3 -m dynamo.frontend --router-mode kv …`. Leading `NAME=value` words (and
  `env`) are the environment.

**Version today**, per component: `--from` for all; else the tag of an `ai-dynamo` image
(`nvcr.io/nvidia/ai-dynamo/vllm-runtime:1.6.2`); else unknown. Removals and behavior changes apply when the component
runs an older version, or an unknown one, and `--target` reaches the release. Deprecations apply whenever the target
reaches them, because the setting is still on its way out. When a later release removes what an earlier one
deprecated, only the later finding is kept. Documents use `--from`, or every release up to the target.

## Checks

Each finding has `since` (the release), `kind` (`removed`, `deprecated` or `changed`, as the ledger labels it), and
`upcoming` (true for v1.9.0, whose entries may still change). Sources are the ledger's section for that
release and, where the ledger gives one, the Dynamo pull request.

| id | release | severity | when |
|---|---|---|---|
| `trtllm-autodeploy` | 1.6.0 removed | error | `backend _autodeploy`: use the PyTorch backend |
| `mocker-worker-module` | 1.6.0 removed | error | `python -m dynamo.mocker._worker`: use `python3 -m dynamo.mocker` |
| `parsers-v2-env` | 1.6.0 deprecated | warning | `DYN_ENABLE_EXPERIMENTAL_PARSERS_V2`: use `DYN_PARSER_VERSION`. With `=false`, the message adds that v1.7.0 maps it to `auto`, so the V1 parsers are no longer kept |
| `router-scoring-flags` | 1.6.0 deprecated | warning | `--load-aware` or `DYN_SHARED_CACHE_MULTIPLIER` ([#15202](https://github.com/ai-dynamo/dynamo/pull/15202)): move to `--router-policy-config`. Says when a policy file is also passed, because its parameters win |
| `trtllm-publish-flag` | 1.6.0 deprecated | warning | `--publish-events-and-metrics`: use `--publish-kv-events` and `--publish-metrics` |
| `histogram-env` | 1.6.0 deprecated | warning | `DYN_HISTOGRAM_DYN_METRICS_*`: rename to `DYN_METRICS_*` |
| `gpu-sku-gb200-sxm` | 1.6.0 deprecated | warning | a DGDR `hardware.gpuSku: gb200_sxm`: use `gb200` |
| `planner-power-awareness` | 1.6.0 deprecated | warning | the `planner.powerAwareness.enabled` Helm value |
| `global-planner-flags` | 1.7.0 removed | error | `--max-total-gpus`, `--min-total-gpus`, `--managed-namespaces`, `--no-operation`, `--environment`, `--intent-cache-ttl-seconds` on a `dynamo.*planner*` component: use one `--config` |
| `router-power-of-two` | 1.7.0 removed | error | `--router-mode power-of-two` or `DYN_ROUTER_MODE=power-of-two` |
| `kvbm` | 1.7.0 removed, 1.8.0 removed | error | `--connector kvbm`: KVBM is no longer built or shipped (1.7.0); v1.8.0 removes the option and `kvbm.trtllm_integration` ([#17229](https://github.com/ai-dynamo/dynamo/pull/17229)): use `--publish-kv-events` for KV events |
| `nvtx-env` | 1.7.0 removed | warning | `DYN_ENABLE_RUST_NVTX` is ignored: use `DYN_NVTX` |
| `grove-preflight` | 1.7.0 removed | warning | the operator chart's `grovePreflight.enabled` is ignored |
| `prefill-busy-threshold` | 1.7.0 deprecated | warning | `--active-prefill-tokens-threshold`, `DYN_ACTIVE_PREFILL_TOKENS_THRESHOLD` or a policy's `prefill_busy_threshold`: use the `_frac` forms |
| `router-policy-family` | 1.7.0 deprecated, 1.8.0 removed | warning, then error | `default_policy_family`, `uncached_isl_buckets`, `policy_family` or `cache_bucket` in a policy: use the flat policy classes |
| `pool-relay` | 1.7.0 changed | error (warning for the env var) | `dynamo.kv_dc_relay`, `--dc-id`, `DYN_DC_ID`: renamed to Pool Relay with no aliases (`dynamo.pool_relay`, `--cluster-id`, `DYN_CLUSTER_ID`; dashboards on `service="kv_dc_relay"`) |
| `frontend-admin-api` | 1.7.0 changed | info (warning with `DYN_DISABLE_FRONTEND_ADMIN_API`) | a frontend without `DYN_ENABLE_FRONTEND_ADMIN_API=1`: the admin routes are off by default and move to port 8002 on 127.0.0.1 |
| `chat-template-kwargs` | 1.7.0 changed | error | `--default-chat-template-kwargs` on a `dynamo.vllm` or `dynamo.sglang` worker: it fails at startup; move it to the frontend |
| `nats-event-plane` | 1.7.0 changed | warning | `NATS_SERVER` without `DYN_EVENT_PLANE`, `--event-plane` or a NATS request plane: it no longer opens a NATS connection by itself |
| `sglang-kv-events-format` | 1.7.0 changed | warning | `--kv-events-config` on an SGLang worker without `format`: events now use Dynamo's format |
| `probe-handler` | 1.7.0 changed | error | a supplied liveness, readiness or startup probe with no handler or more than one: each must define exactly one of `exec`, `httpGet`, `tcpSocket`, `grpc` |
| `multinode-roles` | 1.7.0 changed | error | a `multinode` component with a `runtime` init container and no `roles[]` leader template |
| `grove-crd-installer` | 1.7.0 changed | warning | `grove.crdInstaller.enabled`: use `crdInstaller.upgradeCRDs` |
| `gpu-sku-default` | 1.7.0 changed | info | a DGDR without `gpuSku`: it now picks the node type with the most GPUs |
| `lmcache-in-process` | 1.8.0 removed | error | `LMCacheConnectorV1`: use `LMCacheMPConnector` with an lmcache server, or vLLM's `OffloadingConnector` |
| `anthropic-api-option` | 1.8.0 deprecated, 1.9 removed | warning, then error | `--enable-anthropic-api`, `--no-enable-anthropic-api`, `DYN_ENABLE_ANTHROPIC_API` |
| `policy-with-router-mode` | 1.8.0 changed | error | `--router-policy-config` with a `--router-mode` other than `kv` |
| `dgdr-v1beta2-gate` | 1.8.0 changed | warning | `--dgdr-v1beta2-enabled`, or `dgdrV1Beta2.enabled` and `dgdrV1Beta2.plannerLiveRetune` in Helm values |
| `ais-perf-inputs` | 1.8.0 deprecated, 1.9.0 removed | warning, then error | the separate `--ais-*` and `--aic-*` inputs and their `DYN_AIS_*` variables: use `--ais-perf-model`; old and new together is already an error |
| `response-plane-default` | 1.8.0 deprecated | info | a frontend or worker with no response plane set: tcp stops being the default in v2.0.0 |
| `worker-id-labels` | 1.9.0 changed (upcoming) | info | once per fleet with a frontend: `worker_id`, `router_worker_id` and `router_id` labels become lowercase hex, so dashboard and alert selectors stop matching |
| `sglang-dp-attention` | 1.8.0 removed | error | `--enable-dp-attention` on a `dynamo.sglang` worker: SGLang 1.0.0 removed it ([#19471](https://github.com/ai-dynamo/dynamo/pull/19471)); use `--attention-data-parallel-size` (`--attn-dp-size`) |
| `kvbm-vllm-connector` | 1.8.0 removed | error | `DynamoConnector` or `kvbm.vllm_integration` in a vLLM worker's `--kv-transfer-config` ([#17229](https://github.com/ai-dynamo/dynamo/pull/17229)) |
| `mistral-parser` | 1.8.0 changed | warning | `--dyn-tool-call-parser mistral` or `--dyn-reasoning-parser mistral` without `DYN_PARSER_VERSION=1`: they map to `mistral_4` (v11+ Tekken) and pre-v11 tokenizers are rejected at registration ([#18417](https://github.com/ai-dynamo/dynamo/pull/18417)) |
| `chat-template-kwargs-scope` | 1.8.0 changed | warning | a frontend's `--default-chat-template-kwargs`: it now merges into every chat, Responses and Anthropic request for all backends ([#16570](https://github.com/ai-dynamo/dynamo/pull/16570)) |
| `indexer-idempotent-stores` | 1.8.0 changed | warning | once per fleet: a standalone KV indexer (a `dynamo.*indexer*` module) without `--idempotent-stores` while SGLang workers publish KV events: repeated stores are refcounted by default, so single removes no longer evict SGLang's blocks ([#18476](https://github.com/ai-dynamo/dynamo/pull/18476)) |
| `host-cache-hit-weight` | 1.8.0 changed | info | a frontend in KV router mode (`--router-mode kv`, `DYN_ROUTER_MODE=kv`, or a policy file) without `--router-host-cache-hit-weight`: ranking adds 0.75 × host-cached blocks; 0.0 keeps device-only ([#15689](https://github.com/ai-dynamo/dynamo/pull/15689)) |
| `frontend-request-encoding` | 1.8.0 changed | info | a frontend: control-token text encodes as ordinary text, NUL bytes answer 400, duplicate JSON keys are rejected, Responses `encrypted_content` uses a new replay encoding; names the switches not yet set ([#18159](https://github.com/ai-dynamo/dynamo/pull/18159), [#18307](https://github.com/ai-dynamo/dynamo/pull/18307)) |
| `graph-failed-state` | 1.8.0 changed | info | once per fleet with DynamoGraphDeployments below 1.8: a crash-looping graph now reports `failed` with `component_crash_looping` (it stayed `pending`), so Argo CD and CI waits change ([#16426](https://github.com/ai-dynamo/dynamo/pull/16426)) |
| `mocker-sglang-aliases` | 1.9.0 removed (upcoming) | error | the mocker's `--sglang-page-size` and `--sglang-schedule-policy fcfs` |
| `dyn-log-metrics-target` | 1.8.0 changed | warning | `DYN_LOG` naming `dynamo_runtime::metrics` or `dynamo_llm::http::service::metrics` without `dynamo_metrics`: metric log events moved to `dynamo_metrics` with no alias |
| `dgd-env-duplicates` | 1.8.0 changed | error | a DynamoGraphDeployment's `spec.env` with a name twice: admission rejects it, even on unchanged updates ([#15376](https://github.com/ai-dynamo/dynamo/pull/15376)) |
| `compilation-cache-mount` | 1.8.0 changed | error (warning when no `backendFramework` says which) | a `compilationCache` without `mountPath`, or a v1alpha1 `useAsCompilationCache` volume mount without `mountPoint`, on a non-vLLM DynamoGraphDeployment or DynamoComponentDeployment ([#19465](https://github.com/ai-dynamo/dynamo/pull/19465)) |
| `routing-pool-region` | 1.8.0 changed | error | a Pool Relay with `--routing-pool` and no `--routing-pool-region` ([#17716](https://github.com/ai-dynamo/dynamo/pull/17716), [#18077](https://github.com/ai-dynamo/dynamo/pull/18077)) |
| `realtime-endpoint-types` | 1.8.0 changed | error | `--endpoint-types` (or `DYN_ENDPOINT_TYPES`) with both `chat` and `realtime`: realtime workers refuse it at startup ([#20116](https://github.com/ai-dynamo/dynamo/pull/20116)) |
| `omni-realtime-selector` | 1.8.0 deprecated | warning | `--realtime` or `DYN_OMNI_REALTIME=true`: use `--endpoint-types realtime` ([#20116](https://github.com/ai-dynamo/dynamo/pull/20116)) |
| `muse-parser` | 1.8.0 deprecated | warning | `--dyn-tool-call-parser muse` or `--dyn-reasoning-parser muse`: use `muse_glimmer` (or `muse_spark_open`) ([#18252](https://github.com/ai-dynamo/dynamo/pull/18252)) |
| `kvbm-env` | 1.8.0 removed | warning | `DYN_KVBM_*` variables: KVBM and its variables are gone, so they are ignored |
| `aisim-rename` | 1.8.0 changed | error | `aisimulate` or `aisimulate_core` on a command line: renamed `aisim` and `aisim_core`, entry points `aisim.*` ([#18745](https://github.com/ai-dynamo/dynamo/pull/18745)) |
| `ais-perf-model-roles` | 1.8.0 changed | error | an `ais_perf_model` with `roles` or `dataset_profiles`, in a document or the `--ais-perf-model` JSON: it is one config or a list, each with `worker_type` ([#18680](https://github.com/ai-dynamo/dynamo/pull/18680)) |
| `durable-kv-events` | 1.9.0 removed (upcoming) | error | `durable_kv_events` in a Router config (document or flag): an unknown-field error, `false` included ([#20574](https://github.com/ai-dynamo/dynamo/pull/20574)) |
| `model-card-context-length` | 1.9.0 removed (upcoming) | error (warning when `runtime_config.context_length` is set) | a saved model card (a non-Kubernetes JSON or YAML with `runtime_config`, or a file named for a card) with a top-level `context_length`: no longer read, and without `runtime_config.context_length` the context length becomes 0 ([#20601](https://github.com/ai-dynamo/dynamo/pull/20601)) |
| `sweeper-flat-presets` | 1.9.0 removed (upcoming) | error | flat `scaling_policy`, `fpm_sampling`, `load_sensitivity` or `load_predictor_candidates` in a Planner Sweeper config: nest them under `preset` (`load_predictor: {preset: …}` for the candidates) ([#20558](https://github.com/ai-dynamo/dynamo/pull/20558)) |
| `grpc-metrics-port-routes` | 1.9.0 changed (upcoming) | error | a frontend probe on `/v1/models`, `/openapi.json` or `/docs` at its `--grpc-metrics-port`: that listener now serves only `/health`, `/live` and `/metrics` |
| `prefill-load-model-cards` | 1.9.0 changed (upcoming) | warning | once per fleet: a component sets `--router-prefill-load-model` or `DYN_ROUTER_PREFILL_LOAD_MODEL` while a frontend runs v1.5 or older: workers write `"ais"`, which those frontends do not recognise; upgrade frontends first ([#20621](https://github.com/ai-dynamo/dynamo/pull/20621)) |

## Output

`verdict` is `blocked` (an error), `warnings`, or `no_known_incompatibilities`. `blocking` counts errors and
`blockingReleased` those in released versions. `checksThrough` is the last ledger release at or below the target, and
`upcoming` says whether the target reaches the Upcoming entries. `components[]` lists each component's module, role,
image and `version: {current, source}`, and `documents[]` the documents read. Each finding has `id`, `component`
(the component, or the file and document), `severity`, `setting`, `message`, `advice`, `source`, `since`, `kind` and
`upcoming`. `--json` kind is `aiinfra.inference.dynamo-preflight`. `--fail` exits 3 when anything blocks. Wrong
arguments and inputs exit 2, and an unreadable file exits 1.

## Limits

- Only the ledger entries above: the ones that a manifest, value, flag or variable shows. Rust and Python API
  entries (router plugin paths, `WorkerInputs`), engine version pins, image contents (Python 3.10 dropped in v1.7.0)
  and behavior that needs traffic (`/health` returning status only, `/v1/responses` without `[DONE]`) are not checked.
- The v1.6.0 ledger names `--load-aware` and `DYN_SHARED_CACHE_MULTIPLIER` among the deprecated Router flags, but not
  the six scoring flags. Those six are not matched. The ledger says the flags were slated for removal in v1.7.0, but
  its v1.7.0 section doesn't list the removal, so the finding stays a warning.
- v1.8.0 is GA: its entries come from the ledger's v1.8.0 section and the v1.8.0 release notes. v1.9.0 comes from the
  ledger's Upcoming section, which can change before release; the lowercase-hex `worker_id` labels (#19460) sit there,
  not under v1.8.0. The ledger's v1.7.0 section planned the policy-family format's removal for v1.8.0; the v1.8.0
  section read here does not list it, so `router-policy-family` keeps its 1.8.0 error until the ledger says otherwise.
- The standalone KV indexer is matched on a module name containing `indexer`, and an SGLang event source as a
  `dynamo.sglang` worker with `--publish-kv-events` or `--kv-events-config`: the release notes name the setting, not
  the module. Indexer registrations in config files are not read.
- `graph-failed-state` and `frontend-request-encoding` are behaviour changes a manifest cannot show: they are reported
  as info so the people who own the waits and the clients know.
- The GlobalPlanner flags are matched on any `dynamo.*planner*` module, because the ledger names the component, not
  its module path. Router policies passed by path are read only when the file is given as a `--profile`.
- The entries added after GA come from the ledger as read on 29 December 2026. Those a file cannot show are not checked:
  workers requiring `agent_context.input_trigger` from v1.11 (custom `PreprocessedRequest` senders must set it), the
  `DYN_HTTP_GRACEFUL_SHUTDOWN_TIMEOUT_SECS` drain (5 s by default), and the Rust API removals.
- A Sweeper preset is matched when the document has two of the flat keys, or a `planner` or `sweep` key or file name:
  a lone `scaling_policy` in another chart's values is not a Sweeper preset. A model card is a document with no `kind`
  that has `runtime_config`, or a file whose name says `card`.
- Workers' metric renames for dashboards (`service="kv_dc_relay"`, `worker_id`) are reported once. `gpu-health
  metrics-lint` checks the dashboards themselves.
