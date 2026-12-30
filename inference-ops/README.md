# inference-ops

Inference optimization for hybrid fleets: on-prem GPUs, neoclouds, cloud GPUs and API providers serving the same
models. Each command answers one question that the serving stack (vLLM, SGLang, llm-d, KServe, LiteLLM) leaves to
you, from data you already collect: vLLM and LiteLLM metrics, request traces, gateway configs, price and carbon
tables.

```bash
npx aiinfra-tools inference --help            # the commands
npx aiinfra-tools inference <command> --help  # one command's options
```

Every command:

- is read-only toward your systems. It reads files or queries Prometheus and prints a plan or a report; the files it
  writes (`--out`, `policy --sarif`, an `evidence` pack) are local. Nothing is changed, deployed or sent.
- takes `--json` for machine-readable output and `--out FILE` (`.json`, `.yaml`, or text).
- has its method, inputs and limits written up in [docs/](docs/), one page per command, with an example in
  [examples/](examples/) that the tests run.
- uses the Inference Sizer's catalog for model and GPU facts (KV bytes per token, weight size, HBM), so its numbers
  agree with `aiinfra sizer` and FleetScope.

## Governance

These commands check a hybrid fleet's rules rather than its performance, from the same policy file as
[residency](docs/residency.md). Residency walks every path a request can take through a LiteLLM or Agent Router (Envoy
AI Gateway) gateway, fallbacks included (LiteLLM fallbacks, aliases and wildcards; Agent Router priority fallbacks,
catch-all rules and InferencePools), and reports each one that leaves the regions its data may go to. The others:

- [policy](docs/policy.md): a pre-deploy gate for the gateway config and serving manifests, with SARIF for CI.
- [keys](docs/keys.md): who can call which model through the gateway, and what caps them.
- [exit](docs/exit.md): whether each provider could be left on its notice, and what would replace it.
- [retire](docs/retire.md): which gateway model groups survive their models' retirement (LiteLLM's cost map
  `deprecation_date` and provider notices), fallbacks included, across gateways; a CI gate.
- [bom](docs/bom.md): what each site serves, where sites differ, what is unpinned, which engines match an advisory;
  CycloneDX 1.6.
- [evidence](docs/evidence.md): the reports gathered into a hashed, chained, optionally signed pack mapped to
  control families, for an assessor.

## Engine upgrades

These commands read engine configs and report the known changes of a release before it rolls out, without starting
an engine:

- [vllm-preflight](docs/vllm-preflight.md): vLLM 0.34, 0.35 and 0.36 across a fleet's command lines, manifests and llm-d P/D
  roles, including prefill and decode (or CUDA and ROCm replicas) whose KV block size will no longer match, and 0.35's
  removed flags, models and lm-format-enforcer backend; only the releases after what each engine runs (its image tag).
- [sglang-preflight](docs/sglang-preflight.md): SGLang 1.0 and 1.0.1 in one profile or across a fleet's manifests: removed flags
  and choice values, the `SGL_` prefix, settings 1.0 rejects, sgl-model-gateway, and trainers, scripts and hooks that call
  admin routes (weight updates, pause, LoRA load) on servers with no admin key, which answer 403 from 1.0.
- [cuda-preflight](docs/cuda-preflight.md): whether each engine image starts on the GPU nodes it can be scheduled to:
  the CUDA driver floor, architectures CUDA 13 removed, minor-version compatibility and ROCm/CUDA mismatches, from
  manifests and `kubectl get nodes` or DRA ResourceSlices; rollouts that would half-fail and the driver that clears them.
- [ngc-preflight](docs/ngc-preflight.md): NVIDIA's NGC vLLM and SGLang containers (`nvcr.io/nvidia/vllm:26.12-py3`):
  the engine version each monthly release ships (26.12 is vLLM 0.35.0, not 0.36), the upstream preflight to run next,
  and the target release's own known issues: Python 3.14 against 3.12 wheels and paths, default GPU memory on DGX
  Spark and Jetson, NVFP4 MoE on B200/B300, MTP on Nemotron 3 Super.
- [dynamo-preflight](docs/dynamo-preflight.md): NVIDIA Dynamo's breaking-change ledger (v1.6, v1.7, and the upcoming
  v1.8 and v1.9) against DynamoGraphDeployments, Helm values, Router policies and command lines, per component.
- [trtllm-preflight](docs/trtllm-preflight.md): TensorRT-LLM 1.3 and the 1.4 release candidate across a fleet's
  trtllm-serve servers, their `--config` YAML (files or ConfigMaps), disaggregated configs and scrapes: the renamed and
  removed media variables, `--media_io_kwargs` and DoRA adapters 1.4 rejects, KV cache manager V1 and the C++ cache
  transceiver (UCX, MPI and MOONCAKE moving to NIXL), `/perf_metrics` probes and scrapes, and context and generation
  servers that must move to 1.4 together.
- [litellm-preflight](docs/litellm-preflight.md): LiteLLM v1.114 across a gateway's proxy `config.yaml`, the workloads
  and in-house images that run it, and its key, team and user exports: the `[proxy]` extra a plain pip install now
  stops at startup without, `/fal_ai` routes, `-latest` aliases that now resolve before access, budgets and limits,
  repriced aliases, Claude Code's high default effort, per-caller exact caching, `/audit` roles and the spend table
  migration. With `--target 1.116`, the v1.116.0 release candidate's billing changes too: custom and partial custom
  prices, `base_model` deployments, removed `mode: evaluation` and Supabase logging, and alert thresholds on
  `litellm_overhead_latency_metric` written in milliseconds.
- [ray-preflight](docs/ray-preflight.md): Ray 2.59 and 2.61 across a fleet's Ray Serve applications and KubeRay
  clusters: token authentication on every cluster (hand-run heads that no longer start), the metrics endpoints behind
  the token (and the ServiceMonitors, PodMonitors and scrape jobs that start being refused), `#` in deployment names,
  removed Serve APIs, `target_ongoing_requests: null`, the HAProxy stats port, and Ray Serve LLM's vLLM moves.
- [lmcache-preflight](docs/lmcache-preflight.md): LMCache v0.5.7.post1 and v0.5.9 across a fleet's servers,
  coordinators and engines: the server's move from ZMQ to gRPC and the engines that can no longer reach it, server URLs
  without a scheme, chunk sizes that must now agree, the coordinator's `/metrics` behind the API key (and the
  ServiceMonitors and probes that start getting 401), the deprecated operator, and the non-root images.
- [ascend-preflight](docs/ascend-preflight.md): vllm-ascend's own changes (v0.30.0.post2 to the v0.35.0rc1 release
  candidate) across a fleet's Huawei Ascend engines: Model Runner V1's removal, AscendStore keys that now raise
  errors, removed and deprecated Mooncake connectors and settings, the post1 image not to use, and Mooncake prefill
  and decode engines whose `kv_lease_duration` no longer matches. Complements vllm-preflight, which checks vLLM itself.
- [router-preflight](docs/router-preflight.md): the move from the Gateway API Inference Extension's endpoint picker to
  llm-d-router v1.0 across Helm values, manifests, RBAC, dashboards and alert rules: EndpointPickerConfig apiVersions
  the EPP no longer loads, chart keys the new charts refuse (and the values rewritten for them), renamed images, the
  `llm-d.ai` API group, and the `inference_extension_*`, `inference_objective_*` and `inference_pool_*` series v1.0
  stops exporting.

## Serving health

- [probes](docs/probes.md): whether each vLLM and SGLang container's startup, readiness and liveness probes fit the
  engine: its serving port, the paths it serves, how long it takes to load, LeaderWorkerSet workers that serve no
  HTTP, generation probes on liveness, and a grace period shorter than the engine's drain.
- [nixl-telemetry](docs/nixl-telemetry.md): whether NIXL's KV-transfer telemetry is on, exported, scraped and fenced
  across prefill/decode workloads: `NIXL_TELEMETRY_ENABLE` values that leave it off, exporters set with telemetry off,
  the (beta) Prometheus exporter's port clashing in the pod, unscraped, bound to 127.0.0.1 under a scrape or open on
  every interface, allowlists that match nothing, and models where one role reports and the other does not.
