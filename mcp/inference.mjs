// MCP tools for `aiinfra inference` (inference-ops/): one typed tool per command. A tool is listed only when its
// command is installed (inference-ops/src/commands/<name>.mjs), so this file can name commands that arrive later; the
// coverage test fails when a command has no tool here.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, 'inference-ops', 'src', 'commands');

const str = (description, extra = {}) => Object.assign({ type: 'string', description }, extra);
const num = (description, extra = {}) => Object.assign({ type: 'number', description }, extra);
const bool = description => ({ type: 'boolean', description });
const strs = description => ({ type: 'array', items: { type: 'string' }, description });
const T = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITES = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }; // writes a local file only
const PROM = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }; // may query Prometheus

// --key value for every given input; arrays repeat the flag; true booleans are bare flags
const flags = (i, map) => Object.entries(map).flatMap(([k, flag]) => {
  const v = i[k];
  if (v === undefined || v === null || v === '' || v === false) return [];
  if (v === true) return [flag];
  if (Array.isArray(v)) return v.flatMap(x => [flag, String(x)]);
  return [flag, String(v)];
});
const gpuModel = { model: str('Sizer catalog model id, e.g. llama33-70b (list_catalog)'), gpu: str('Sizer catalog GPU id, e.g. H100'), tp: num('GPUs per replica (tensor parallel)') };

export const INFERENCE = {
  probes: {
    name: 'inference_probes', title: 'Engine health probes against what vLLM and SGLang serve and how long they load', annotations: T,
    description: 'Check the startup, readiness and liveness probes and termination settings of every vLLM and SGLang container in Kubernetes manifests (Deployment, StatefulSet, Pod, LeaderWorkerSet leader and worker templates, llm-d DisaggregatedSet roles, a kubectl List), without running anything: a liveness probe that restarts the pod before the model loads, probes on a port the engine does not serve, LeaderWorkerSet or Ray workers that carry HTTP probes they can never pass, paths not in the engine\'s known list (and /health_generate before vLLM 0.35), liveness probes that run a generation, short generation timeouts, missing readiness, and a grace period shorter than the engine\'s drain (--shutdown-timeout). Unknown ports are reported as unknown, never a pass.',
    input: { type: 'object', required: ['profiles'], properties: {
      profiles: strs('Paths to Kubernetes manifests (YAML or JSON, several documents or a List)'),
      load_seconds: num('How long an engine takes to load its model and serve, seconds (default 600, reported as an assumption; the pod annotation aiinfra.io/load-seconds overrides it)') } },
    cli: i => ['inference', 'probes', ...flags(i, { profiles: '--profile', load_seconds: '--load-seconds' }), '--json'],
  },
  'ngc-preflight': {
    name: 'inference_ngc_preflight', title: 'NGC vLLM and SGLang containers: the engine each release ships and the target release\'s known issues', annotations: T,
    description: 'Resolve NVIDIA NGC framework containers (nvcr.io/nvidia/vllm:YY.MM-py3, nvcr.io/nvidia/sglang:YY.MM-py3, or a mirror keeping NGC\'s tag) in Kubernetes manifests to the vLLM or SGLang version NVIDIA\'s release notes list for that release (vLLM 26.09 = 0.29.0, 26.10 = 0.31.0, 26.12 = 0.35.0; SGLang 26.12 = 1.0.0; any other release is reported as unknown), give the upstream preflight to run next with its --from and --target, and check the target release\'s documented known issues against each container without running anything: 26.12\'s move to Ubuntu 26.04 and Python 3.14 (pip installs, CPython 3.12 wheels, python3.12 paths in env or mounts), vLLM\'s aggressive default GPU memory use on DGX Spark and Jetson (--gpu-memory-utilization unset), Nemotron Nano/Super V3 NVFP4 on Spark above --max-num-seqs 4, NVFP4 MoE on x86 B200/B300 without --moe-backend flashinfer_cutlass, SGLang MTP on Nemotron 3 Super, FlashInfer autotune on by default from 26.09, and unpinned or digest-only NGC tags. Model families and unified-memory nodes are inferred from names and node labels.',
    input: { type: 'object', properties: {
      manifests: strs('Paths to Kubernetes manifests (YAML or JSON, several documents or a List)'),
      images: strs('Image references to resolve alone (no arguments or node targeting to check)'),
      target: str('The NGC release to move to: 26.09, 26.10 or 26.12 (default 26.12; SGLang notes are recorded for 26.12)') } },
    cli: i => ['inference', 'ngc-preflight', ...flags(i, { manifests: '--manifest', images: '--image', target: '--target' }), '--json'],
  },
  'sglang-preflight': {
    name: 'inference_sglang_preflight', title: 'SGLang 1.0 and 1.0.1 upgrade preflight for one profile or a fleet\'s manifests', annotations: T,
    description: 'Check SGLang for the known 0.5 to 1.0 changes without running an engine: one profile (launch arguments and config), or Kubernetes manifests (Deployments, StatefulSets, Jobs, CronJobs, LeaderWorkerSets, ConfigMaps, a kubectl List) where every SGLang server container is checked for removed flags and choice values, the legacy SGL_ environment prefix and renamed variables, settings 1.0 rejects at startup (DFLASH/DSpark speculative steps, pipeline parallel with scheduler-recv-interval, EPLB recorder modes), and the admin key 1.0 requires for admin routes: callers in the same namespace (RL trainers, scripts, hooks) that push weights, pause generation or load LoRA on a server with no admin key get 403, as do probes and hooks without Authorization; also literal admin keys, an admin key shared with the API key, sgl-model-gateway (removed, use sgl-router) and data_parallel_rank. Give profile, manifests, or both.',
    input: { type: 'object', required: ['target'], properties: {
      profile: str('Path to local JSON or YAML profile {args, config}'), manifests: strs('Paths to Kubernetes manifests (YAML or JSON, several documents or a List)'),
      target: str('Target SGLang version (0.5.x or 1.0.x); 1.0.1 or later adds 1.0.1\'s changes: --schedule-policy priority dropped, the sglang.runtime.v1 bridge removed, deprecated and renamed flags, per-platform image repositories, sgl-router chat routing and retry defaults, AllReduce Fusion off by default on Hopper, CUDA 13.4') } },
    cli: i => ['inference', 'sglang-preflight', ...flags(i, { profile: '--profile', manifests: '--manifest', target: '--target' }), '--json'],
  },
  'dynamo-preflight': {
    name: 'inference_dynamo_preflight', title: 'NVIDIA Dynamo upgrade preflight from the breaking-change ledger', annotations: T,
    description: 'Check NVIDIA Dynamo deployments (DynamoGraphDeployment and DynamoGraphDeploymentRequest manifests, Kubernetes workloads running python -m dynamo.<component>, operator and platform Helm values, Router policy YAML, or command lines) against Dynamo\'s breaking-change ledger for v1.6.0, v1.7.0 and v1.8.0 (released) and v1.9.0 (upcoming, marked so), without running anything: removed GlobalPlanner flags, the power-of-two router mode, KVBM, the KV DC Relay rename, workers refusing --default-chat-template-kwargs, the frontend admin API moving off the inference port, probes with no single handler, multinode components without roles, deprecated router scoring flags and environment variables, NATS_SERVER no longer opening NATS, the gb200_sxm SKU, the policy-family format, the Anthropic API options and the worker_id label change. Each component is checked only for the releases after the version it runs (from, else its ai-dynamo image tag); deprecations always.',
    input: { type: 'object', required: ['profiles', 'target'], properties: {
      profiles: strs('Paths to manifests, Helm values, Router policy files or command lines'),
      target: str('Target Dynamo version, 1.6 or later'), from: str('The Dynamo version the components run today (default: per component from its ai-dynamo image tag, else unknown: every release up to the target)') } },
    cli: i => ['inference', 'dynamo-preflight', ...flags(i, { profiles: '--profile', target: '--target', from: '--from' }), '--json'],
  },
  'nixl-telemetry': {
    name: 'inference_nixl_telemetry', title: 'NIXL KV-transfer telemetry across prefill/decode workloads: on, exported, scraped and fenced', annotations: T,
    description: 'Check whether NIXL\'s transfer telemetry is actually on and collected across a fleet\'s disaggregated and KV-transfer workloads (Kubernetes workloads whose containers move KV over NIXL: vLLM --kv-transfer-config with a Nixl kv_connector, a transfer-backend or connector flag set to nixl, NIXL_* variables; or that set NIXL_TELEMETRY_*; plus Services, ServiceMonitors and PodMonitors), without contacting anything, from NVIDIA\'s NIXL Telemetry Guide: NIXL_TELEMETRY_ENABLE values the agent does not accept (telemetry stays off), exporter settings with telemetry off, no or undocumented exporters, both exporters at once, non-integer buffer sizes, run intervals and ports, the beta Prometheus exporter\'s port (default 9090) colliding with another listener in the pod or not declared, not scraped by any monitor or annotation, bound to 127.0.0.1 while scraped, or bound to every interface, ENABLED_METRICS allowlists that match no documented event or drop agent_telemetry_events_dropped, and prefill/decode groups where one role reports and the other does not. Values from Secrets, ConfigMaps or envFrom are reported as unknown, never as off.',
    input: { type: 'object', required: ['profiles'], properties: {
      profiles: strs('Paths to Kubernetes manifests (workloads, Services, ServiceMonitors, PodMonitors; YAML or JSON, several documents or a List)') } },
    cli: i => ['inference', 'nixl-telemetry', ...flags(i, { profiles: '--profile' }), '--json'],
  },
  'trtllm-preflight': {
    name: 'inference_trtllm_preflight', title: 'TensorRT-LLM 1.3 and 1.4 upgrade preflight across a fleet\'s trtllm-serve servers', annotations: T,
    description: 'Check TensorRT-LLM servers (Kubernetes workloads running trtllm-serve or on tensorrt-llm images, the YAML they pass as --config or --extra_llm_api_options as files or ConfigMaps, disaggregated configs, LoRA adapter configs, ServiceMonitors, PodMonitors and scrape configs, or command lines) against the 1.3 release notes and the 1.4 release candidate (marked candidate), without running anything: the removed TensorRT backend, /perf_metrics probes and scrapes, removed options and config fields, TRTLLMSampler, the renamed and removed media environment variables, format or device in --media_io_kwargs, DoRA adapters, KV cache manager V1, the C++ cache transceiver and UCX, MPI or MOONCAKE transfers moving to NIXL, in-flight cancellation, probes shorter than a cold-cache warmup, context and generation servers on both sides of 1.4, flags that override the YAML, and usage telemetry on by default. Each server is checked only for the releases after the version it runs (from, else its tensorrt-llm image tag); deprecations always.',
    input: { type: 'object', required: ['profiles', 'target'], properties: {
      profiles: strs('Paths to manifests, ConfigMaps, --config YAML files, disaggregated configs, adapter configs, scrape objects or command lines'),
      target: str('Target TensorRT-LLM version, 1.3 or later (1.4 is a release candidate)'), from: str('The TensorRT-LLM version the servers run today (default: per server from its tensorrt-llm image tag, else unknown: every release up to the target)') } },
    cli: i => ['inference', 'trtllm-preflight', ...flags(i, { profiles: '--profile', target: '--target', from: '--from' }), '--json'],
  },
  'lmcache-preflight': {
    name: 'inference_lmcache_preflight', title: 'LMCache v0.5.7.post1 and v0.5.9 upgrade preflight across servers, coordinators and engines', annotations: T,
    description: 'Check an LMCache multiprocess deployment (Kubernetes workloads running lmcache server or lmcache coordinator, engines whose vLLM --kv-transfer-config or SGLang extra config carries lmcache.mp.* keys, containers on lmcache/* images, Services, ServiceMonitors, PodMonitors, LMCache operator resources, or command lines) for the known v0.5.7.post1 and v0.5.9 changes, without starting or contacting anything: the server transport default moving from ZMQ to gRPC (engines that dial tcp:// or run an older client can no longer reach it), server URLs without a scheme, ipc:// and inproc:// deprecated, the removed --rocm-host-event-wait, engines of one model and world size on one server with different chunk sizes, fp8 KV caches and the L2 serde, the coordinator /metrics behind the API key (probes and scrapes without credentials get 401), --public-endpoint replacing the public list, the deprecated operator pulling a server its engines cannot reach, and the non-root images (caches mounted under /root, volumes without fsGroup). Only the releases after the version each container runs (from, else its lmcache image tag) are checked.',
    input: { type: 'object', required: ['profiles', 'target'], properties: {
      profiles: strs('Paths to Kubernetes manifests (workloads, Services, ServiceMonitors, PodMonitors, operator resources) or command lines'),
      target: str('Target LMCache version, 0.5.7.post1 or later'), from: str('The LMCache version everything runs today (default: per container from its lmcache/* image tag, else unknown: every release up to the target)') } },
    cli: i => ['inference', 'lmcache-preflight', ...flags(i, { profiles: '--profile', target: '--target', from: '--from' }), '--json'],
  },
  'ray-preflight': {
    name: 'inference_ray_preflight', title: 'Ray 2.59 and 2.61 upgrade preflight across Ray Serve applications, KubeRay clusters and their scrapes', annotations: T,
    description: 'Check a Ray Serve and Ray cluster fleet (KubeRay RayCluster, RayService with its serveConfigV2, and RayJob resources; workloads that run ray start or use a rayproject/ray* image; Serve config files or ConfigMaps; Python Serve applications, scanned as text; Services, ServiceMonitors, PodMonitors and Prometheus scrape configs; or command lines) for the known Ray 2.59.0 and 2.61.0 changes, without starting or contacting anything: a "#" in a Serve deployment name (now a ValueError), the removed deploy_mode / ServeDeployMode, use_new_handle_api and RAY_AGENT_ADDRESS, target_ongoing_requests set to None (now rejected), token authentication on every cluster (a hand-run head no longer starts without a token; RAY_AUTH_MODE takes only token or disabled), the metrics endpoints behind the token (ServiceMonitors, PodMonitors, scrape jobs and prometheus.io/scrape annotations without credentials are refused unless RAY_AUTH_SKIP_METRICS=1), the HAProxy stats page on port 9101, the new 429 BackpressureConfig for deployments with max_queued_requests, and Ray Serve LLM moving to vLLM 0.27.0 and then 0.34.0. Only the releases after the version each cluster runs (from, else spec.rayVersion or its rayproject image tag) are checked.',
    input: { type: 'object', required: ['profiles', 'target'], properties: {
      profiles: strs('Paths to KubeRay resources, workloads, Serve configs, Python Serve applications, Services, ServiceMonitors, PodMonitors, Prometheus configs or command lines'),
      target: str('Target Ray version, 2.59 or later'), from: str('The Ray version everything runs today (default: per cluster from spec.rayVersion or its rayproject/ray* image tag, else unknown: every release up to the target)') } },
    cli: i => ['inference', 'ray-preflight', ...flags(i, { profiles: '--profile', target: '--target', from: '--from' }), '--json'],
  },
  'ascend-preflight': {
    name: 'inference_ascend_preflight', title: 'vllm-ascend upgrade preflight (v0.30.0.post2 to v0.35.0rc1) across a fleet\'s Huawei Ascend engines', annotations: T,
    description: 'Check vLLM engines on Huawei Ascend NPUs (Kubernetes workloads on a vllm-ascend image or running vllm serve with huawei.com/Ascend* NPUs, profiles, or command lines) against vllm-ascend\'s own deprecation and configuration changes, without starting or contacting anything: v0.30.0.post1, which must not be used; KV transfer QoS opt-in in v0.30.0.post2; Model Runner V2 as the default in v0.32.0rc1; and in v0.34.0rc1 Model Runner V1\'s removal (VLLM_USE_V2_MODEL_RUNNER=0, enable_block_verify, draft_window_size, V1-only speculative methods), profiling_chunk_config, DCP above 1, SimpleCPUOffloadConnector, AscendStore consumer_is_to_load/consumer_is_to_put, disable_padded_drafter_batch, MooncakeConnectorV1 with kv_both, the Mooncake abort timeout replaced by kv_lease_duration, new pull_transfer_mode and min_numel defaults, MiniMax-M2 without HCCL_OP_EXPANSION_MODE, and prefix cache retention scope; across the fleet, Mooncake prefill and decode engines of one model whose kv_lease_duration differs (it must match from v0.34.0rc1); and in v0.35.0rc1 VLLM_ASCEND_LW_DEFER_LAST_SAVE, the deprecated MooncakeLayerwiseConnector and MooncakeHybridConnector, mix_placement, and token_repeat counting steps. Release-candidate findings are marked candidate. Only the releases after the version each engine runs (from, else its vllm-ascend image tag) are checked; vLLM\'s own changes are vllm-preflight\'s.',
    input: { type: 'object', required: ['target'], properties: {
      manifests: strs('Paths to Kubernetes manifests (workloads with vllm-ascend containers)'),
      profiles: strs('Paths to profiles ({name, namespace, image, model, args, env, config}) or vllm serve command lines'),
      target: str('Target vllm-ascend version: 0.32, 0.34 or 0.35 (an rc such as 0.35.0rc1 is fine), or 0.30.0.post2'),
      from: str('The vllm-ascend version every engine runs today (default: per container from its vllm-ascend image tag, else unknown: every release up to the target)') } },
    cli: i => ['inference', 'ascend-preflight', ...flags(i, { manifests: '--manifest', profiles: '--profile', target: '--target', from: '--from' }), '--json'],
  },
  'litellm-preflight': {
    name: 'inference_litellm_preflight', title: 'LiteLLM v1.114 and v1.116 upgrade preflight across a gateway\'s proxy config, workloads, install files, alert rules and admin exports', annotations: T,
    description: 'Check a LiteLLM proxy (its config.yaml as a file or ConfigMap; Kubernetes workloads on a LiteLLM image or running litellm --config; Dockerfiles, requirements files or install scripts that install litellm; JSON exports of keys, teams, users and customers from the admin API) against the v1.114.0 release notes, without contacting anything: a pip requirement without the [proxy] extra (meteorjson: the proxy stops at startup), keys and teams without allowed_passthrough_routes where the config serves fal, gpt-sol-latest and gpt-astra-latest billing as GPT-6.2, access, budgets and limits set on provider -latest aliases, Claude Code effort defaulting to high, Claude 5 thinking models and Azure deployments without drop_params, exact cache entries now per caller, spend back on the spend queues, custom auth key model allowlists, pass-through endpoints with auth "true" or 1, stdio MCP servers with true_passthrough auth, model_max_budget on users and customers without a license, /audit readers that are not proxy admins, the database pool that now stops startup, and the LiteLLM_DailyTeamSpend migration lock. With target 1.116, the v1.116.0-rc.1 notes too (findings marked candidate): custom-priced deployments that now bill the provider\'s returned cost unless litellm_settings.custom_pricing_overrides_provider_returned_cost is true, partial custom prices whose unset token rates now bill at cost-map rates instead of $0, model_info nested under litellm_params (ignored), base_model deployments billing the provider\'s usage total, removed mode: evaluation and supabase logging and public_mcp_hub_strict_whitelist, fractional LANGSMITH_SAMPLING_RATE now honoured, the /metrics redirect fix, and PrometheusRule or rule-file thresholds on litellm_overhead_latency_metric that read as milliseconds (it is in seconds). Only components older than each release (from, else the image tag or litellm==X pin) are checked; v1.115.0 changes are not.',
    input: { type: 'object', required: ['profiles', 'target'], properties: {
      profiles: strs('Paths to the proxy config.yaml, ConfigMaps, workload manifests, Dockerfiles, requirements files, install scripts, PrometheusRules or rule files, or admin JSON exports'),
      target: str('Target LiteLLM version, 1.114 or later (1.116 adds the v1.116.0-rc.1 checks)'), from: str('The LiteLLM version the proxy runs today (default: per workload from its image tag, per install file from its litellm==X pin, else unknown: checked)') } },
    cli: i => ['inference', 'litellm-preflight', ...flags(i, { profiles: '--profile', target: '--target', from: '--from' }), '--json'],
  },
  'router-preflight': {
    name: 'inference_router_preflight', title: 'Endpoint picker move from the GIE EPP to llm-d-router v1.0', annotations: WRITES,
    description: 'Check Helm values (the GIE inferencepool chart or the llm-d-router charts), Kubernetes manifests (EPP Deployments, ConfigMaps holding an EndpointPickerConfig, InferencePools, InferenceObjectives, InferenceModelRewrites, Roles), Grafana dashboards and Prometheus rules for the known changes of the move from the Gateway API Inference Extension endpoint picker to llm-d-router v1.0, without rendering or installing anything: EndpointPickerConfig apiVersions v1.0 no longer registers (the EPP crash-loops), old chart keys the new charts refuse (inferenceExtension.*), tracing under the old key, the renamed EPP and sidecar images, InferenceObjectives and RBAC still under inference.networking.x-k8s.io, alpha InferencePools, queries on the inference_extension_*, inference_objective_* and inference_pool_* series v1.0 no longer exports (with the documented replacements), and EPP metrics and sidecar TLS flags KServe v0.21.0 moves. values_out writes the old values rewritten under router.* as a proposal to diff.',
    input: { type: 'object', required: ['profiles'], properties: {
      profiles: strs('Paths to Helm values, Kubernetes manifests, Grafana dashboards (JSON) or Prometheus rule files'),
      values_out: str('Write the inferencepool chart values rewritten for the llm-d-router charts to this path (a proposal; needs exactly one values file with old keys)') } },
    cli: i => ['inference', 'router-preflight', ...flags(i, { profiles: '--profile', values_out: '--values-out' }), '--json'],
  },
  'cuda-preflight': {
    name: 'inference_cuda_preflight', title: 'Will each engine image start on the GPU nodes it can schedule to', annotations: T,
    description: 'Check engine images (from Kubernetes manifests incl. LeaderWorkerSet and llm-d DisaggregatedSet, or {image, nodeSelector} profiles) against the nodes their nodeSelector and required node affinity allow (kubectl get nodes with GPU Feature Discovery labels, DRA ResourceSlices, or a CSV), without starting anything: the CUDA driver floor of the image\'s CUDA major (13.x needs 580+), GPU architectures CUDA 13 removed (Maxwell, Pascal, Volta), drivers below the toolkit\'s own driver (minor-version compatibility: runtime PTX JIT fails), and ROCm/CUDA vendor mismatches. Reports rollouts that would half-fail and the driver upgrade that clears them. Unknown evidence is reported as unknown, never as a pass.',
    input: { type: 'object', required: ['profiles', 'nodes'], properties: {
      profiles: strs('Paths to engine manifests or profiles {name?, image, env?, nodeSelector?, vendor?}'),
      nodes: strs('Paths to kubectl get nodes JSON/YAML, DRA ResourceSlices, or a CSV node,pool,vendor,driver,gpu,computeCapability'),
      cuda: strs('IMAGE=VERSION overrides: the CUDA an image was built with (a repository matches every tag; =rocm marks a ROCm image)') } },
    cli: i => ['inference', 'cuda-preflight', ...flags(i, { profiles: '--profile', nodes: '--nodes', cuda: '--cuda' }), '--json'],
  },
  'vllm-preflight': {
    name: 'inference_vllm_preflight', title: 'vLLM 0.34, 0.35 and 0.36 upgrade preflight across a fleet', annotations: T,
    description: 'Check vLLM engine configs (vllm serve command lines, Kubernetes manifests incl. LeaderWorkerSet and llm-d DisaggregatedSet P/D roles, or JSON/YAML profiles) for the known 0.34, 0.35 and 0.36 changes without running an engine. 0.34: removed Model Runner V1, fp_quant and Keye-VL, VLLM_MARLIN_INPUT_DTYPE, the block size default 16 to 64 and the extensible KV cache memory default; and across profiles, prefill/decode roles or replicas of one model whose KV block size will no longer match. 0.35: removed flags (--mamba-cache-mode, --log-config-file, --disable-cascade-attn), the removed lm-format-enforcer structured-outputs backend, removed models (Mamba1, DBRX, TeleChat2/3, TeleFLM, OpenPangu-VL, Jina embeddings v5), opt-in embedding/lm_head LoRA, TorchAO and legacy entrypoints deprecated for 0.37, and the Python 3.14 / CUDA 13.2.1 image defaults. 0.36: EPLB combined with LoRA refused at startup, forced GPTQ moving from the legacy gptq_gemm/Exllama kernels to Humming, nixl-cu12 dropped from the CUDA 13 images, prefix_cache_retention_interval restricted for Mamba models, the ROCm 10.1 / PyTorch 2.14 image, and stricter request validation (HTTP 400/422). Only the releases after the version each engine runs (from, else its vLLM image tag) are checked.',
    input: { type: 'object', required: ['profiles', 'target'], properties: {
      profiles: strs('Paths to command lines, Kubernetes manifests or JSON/YAML profiles {name?, role?, platform?, model?, args, env, config}'),
      target: str('Target vLLM version, 0.34 or later'), from: str('The vLLM version the engines run today (default: per engine from its vLLM image tag, else unknown: every release up to the target)'),
      platform: str('Platform for every profile (default: detected per profile, else cuda)', { enum: ['cuda', 'rocm'] }) } },
    cli: i => ['inference', 'vllm-preflight', ...flags(i, { profiles: '--profile', target: '--target', from: '--from', platform: '--platform' }), '--json'],
  },
  'spec-decode': {
    name: 'inference_spec_decode', title: 'Tune speculative decoding', annotations: PROM,
    description: 'The number of draft tokens (num_speculative_tokens) that is fastest at the batch a vLLM server runs, whether to turn speculation off, and the batch above which it stops paying, from vLLM\'s measured per-position acceptance. Give metrics (two /metrics scrapes), prom (a Prometheus URL), or accept (an acceptance curve to plan with).',
    input: { type: 'object', properties: Object.assign({
      metrics: strs('Paths to vLLM /metrics scrapes (two: the increase between them)'), prom: str('Prometheus base URL with vLLM metrics'), window: str('Prometheus window, e.g. 1h'),
      prom_token_env: str('Name of the environment variable holding a bearer token for the Prometheus'),
      select: str('Label matchers, e.g. model_name="llama-3.3-70b"'), accept: { type: 'array', items: { type: 'number' }, description: 'Cumulative acceptance by position, position 0 first' },
      batch: num('Running sequences per replica (default: measured)'), ctx: num('Mean context length in tokens'),
      kv_prec: str('KV cache precision the engine runs (vLLM --kv-cache-dtype), for the KV bytes each decode step reads (default bf16)', { enum: ['bf16', 'fp8'] }), method: str('Drafter', { enum: ['eagle', 'eagle3', 'mtp', 'ngram', 'suffix', 'draft-model'] }),
      draft_model: str('Draft model id (method draft-model)'), draft_cost: num('One draft token\'s cost relative to a decode step'), max_k: num('Largest k to consider') }, gpuModel) },
    cli: i => ['inference', 'spec-decode', ...flags(i, { metrics: '--metrics', prom: '--prom', window: '--window', prom_token_env: '--prom-token-env', select: '--select', batch: '--batch', model: '--model', gpu: '--gpu', tp: '--tp', ctx: '--ctx', kv_prec: '--kv-prec', method: '--method', draft_model: '--draft-model', draft_cost: '--draft-cost', max_k: '--max-k' }),
      ...(i.accept ? ['--accept', [].concat(i.accept).join(',')] : []), '--json'],
  },
  'kv-tiers': {
    name: 'inference_kv_tiers', title: 'Size KV cache tiers from a trace', annotations: T,
    description: 'How much of the prompt traffic each KV cache tier (GPU HBM, host DRAM, local NVMe, a shared store) serves, from the prefix reuse in a trace of block hashes (Mooncake format, or FreeInference agent-trace requests with block_ids), whether loading beats recomputing, and the tier size past which more stops paying. ttl or ttls bound a block\'s lifetime (a provider\'s prompt-cache TTL); cache_block replays a fine-grained trace at an engine\'s chunk size.',
    input: { type: 'object', required: ['trace'], properties: Object.assign({
      trace: str('Path to a trace with hash_ids (Mooncake JSON lines) or block_ids (FreeInference requests)'), replicas: num('Serving replicas'), routing: str('How sessions reach replicas', { enum: ['affinity', 'round-robin'] }),
      cpu_gb: num('Host DRAM for KV per replica, GB'), nvme_gb: num('NVMe for KV per replica, GB'), shared_gb: num('Shared store, GB'), gpu_kv_gb: num('HBM for KV per replica, GB (default from the catalog)'),
      size: str('Tier to sweep', { enum: ['gpu', 'cpu', 'nvme', 'shared'] }), sizes: { type: 'array', items: { type: 'number' }, description: 'Sizes to sweep, GB' }, block: num('Tokens per hash in the trace (default: from the trace; 16 for FreeInference block_ids, 512 for Mooncake)'),
      cache_block: num('The cache block or chunk size in tokens, a multiple of block'), ttl: num('Seconds a cached block lives after its last read'),
      ttls: { type: 'array', items: { type: 'number' }, description: 'TTLs in seconds to tabulate' }, by_model: bool('Keep each model\'s blocks apart'),
      kv_prec: str('KV cache precision', { enum: ['bf16', 'fp8'] }),
      bw_cpu: num('Load bandwidth from host DRAM into a replica, GB/s (default 25 per GPU, PCIe)'), bw_nvme: num('Load bandwidth from local NVMe, GB/s (default 12)'),
      bw_shared: num('Load bandwidth from the shared store, GB/s (default 12.5, network)') }, gpuModel) },
    cli: i => ['inference', 'kv-tiers', ...flags(i, { trace: '--trace', model: '--model', gpu: '--gpu', tp: '--tp', replicas: '--replicas', routing: '--routing', cpu_gb: '--cpu-gb', nvme_gb: '--nvme-gb', shared_gb: '--shared-gb', gpu_kv_gb: '--gpu-kv-gb', size: '--size', block: '--block', cache_block: '--cache-block', ttl: '--ttl', by_model: '--by-model', kv_prec: '--kv-prec', bw_cpu: '--bw-cpu', bw_nvme: '--bw-nvme', bw_shared: '--bw-shared' }),
      ...(i.sizes ? ['--sizes', [].concat(i.sizes).join(',')] : []), ...(i.ttls ? ['--ttls', [].concat(i.ttls).join(',')] : []), '--json'],
  },
  spill: {
    name: 'inference_spill', title: 'Hybrid spillover plan', annotations: WRITES,
    description: 'Where the demand on-prem GPUs can\'t carry should go (reserved cloud replicas, on-demand ones, or an API by the token), the cheapest mix over a year, whether one more on-prem replica pays, and the LiteLLM model group that routes that way (written to litellm_out when given).',
    input: { type: 'object', required: ['demand', 'options'], properties: {
      demand: str('Path to the demand series: rows { time, rps }'), options: str('Path to the options YAML/JSON (on-prem capacity and sites, GPU and API options)'),
      onprem_rps: num('On-prem SLO capacity, requests/s'), headroom: num('Share of on-prem capacity kept free'), isl: num('Mean prompt tokens'), osl: num('Mean output tokens'),
      litellm_out: str('Write the LiteLLM model group to this path') } },
    cli: i => ['inference', 'spill', ...flags(i, { demand: '--demand', options: '--options', onprem_rps: '--onprem-rps', headroom: '--headroom', isl: '--isl', osl: '--osl', litellm_out: '--litellm-out' }), '--json'],
  },
  residency: {
    name: 'inference_residency', title: 'Data residency of gateway routing', annotations: T,
    description: 'Every path from each model group a data class covers to every deployment that can serve it (fallbacks, default_fallbacks, aliases, wildcards included), each deployment\'s region, and the paths that leave the regions the class allows. An Amazon Bedrock model that is a cross-Region inference profile is checked where the profile processes it (its destination Regions and the calling Region), not only where it is called. Reads a LiteLLM config, or Agent Router (Envoy AI Gateway) resources (AIGatewayRoute, AIServiceBackend, BackendSecurityPolicy, Envoy Gateway Backend; YAML documents or a kubectl List), and a residency policy. On Agent Router each requested model (x-ai-eg-model) is a group, priority 1+ backendRefs are fallbacks, a rule with no model match is a catch-all, InferencePools take their region from the policy, and refs that resolve to nothing are reported as missing.',
    input: { type: 'object', required: ['config', 'policy'], properties: { config: str('Path to the LiteLLM proxy config, or to Agent Router resources (recognised by the API group aigateway.envoyproxy.io)'), policy: str('Path to the residency policy (classes, allowed regions, host patterns, InferencePool regions, regions.bedrockProfiles)'),
      bedrock_profiles: strs('Paths to `aws bedrock get-inference-profile` or list-inference-profiles output saved as JSON, one per source Region: a Bedrock model that is a cross-Region inference profile (global., eu., jp.… or an inference-profile ARN) is checked against the Regions these name. Without them a global profile is any commercial Region and a geographic or application profile is unknown unless the policy maps it') } },
    cli: i => ['inference', 'residency', '--config', i.config, '--policy', i.policy, ...flags(i, { bedrock_profiles: '--bedrock-profiles' }), '--json'],
  },
  policy: {
    name: 'inference_policy', title: 'Policy gate for gateway config and serving manifests', annotations: WRITES,
    description: 'Checks a LiteLLM gateway config and Kubernetes serving manifests against one policy before they deploy: residency leaks through fallbacks, unapproved models, missing limits or fallbacks, image registries and digests, forbidden engine flags (such as --trust-remote-code), required labels, region pinning for a data class. Each finding has a rule id, a file and a line; sarif writes SARIF 2.1.0 for code scanning.',
    input: { type: 'object', required: ['policy'], properties: {
      policy: str('Path to the policy YAML/JSON (classes, regions, gateway, workloads)'), config: str('Path to the LiteLLM proxy config'),
      manifests: strs('Paths to Kubernetes manifests (multi-document YAML, JSON, or a kubectl List)'), sarif: str('Write SARIF 2.1.0 to this path'),
      strict: bool('Count warnings as failures') } },
    cli: i => ['inference', 'policy', ...flags(i, { policy: '--policy', config: '--config', manifests: '--manifests', sarif: '--sarif', strict: '--strict' }), '--json'],
  },
  keys: {
    name: 'inference_keys', title: 'Gateway key and access governance', annotations: T,
    description: 'Audits LiteLLM virtual keys (/key/list export) and teams: keys with no owner, budget or expiry, long-lived or stale keys, keys that reach every model, and keys whose models serve a data class their team is not allowed to use.',
    input: { type: 'object', required: ['keys', 'policy'], properties: {
      keys: str('Path to the /key/list?return_full_object=true export (JSON)'), teams: str('Path to the /team/list export (JSON)'),
      policy: str('Path to the policy (classes with teams, keys thresholds)'), config: str('Path to the LiteLLM proxy config (to resolve model groups)'),
      now: str('Audit as of this ISO time (default: now)'), strict: bool('Count warnings as failures') } },
    cli: i => ['inference', 'keys', ...flags(i, { keys: '--keys', teams: '--teams', policy: '--policy', config: '--config', now: '--now', strict: '--strict' }), '--json'],
  },
  evidence: {
    name: 'inference_evidence', title: 'Evidence pack mapped to controls', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: 'Gathers the tools\' JSON reports (policy, residency, keys, bom, drift, exit, survive, trace lint, Path Doctor, gpu-health approvals and audit log) into a new directory with a SHA-256 per file, a root digest chained to the previous pack, and a map to ISO/IEC 42001, SOC 2, NIST AI RMF and EU AI Act control families; or verifies an existing pack. A starting point for an assessor, not a certification.',
    input: { type: 'object', properties: {
      in: strs('Report files or directories of them'), pack: str('A new directory for the pack'), previous: str('The previous pack\'s manifest.json, to chain'),
      sign: str('Ed25519 private key (PEM) to sign the root'), controls: str('YAML/JSON to extend or replace the control mapping'), at: str('Creation time (ISO)'),
      verify: str('A pack directory to verify instead of building one'), pubkey: str('The signer\'s public key (PEM), with verify') } },
    cli: i => ['inference', 'evidence', ...flags(i, { in: '--in', pack: '--pack', previous: '--previous', sign: '--sign', controls: '--controls', at: '--at', verify: '--verify', pubkey: '--pubkey' }), '--json'],
  },
  lora: {
    name: 'inference_lora', title: 'Multi-LoRA placement', annotations: T,
    description: 'Where to place LoRA adapters on replicas of a base model and the vLLM settings (max-loras, max-lora-rank, max-cpu-loras) from their ranks and request rates; how much KV cache the adapter slots take under each placement.',
    input: { type: 'object', required: ['adapters'], properties: Object.assign({ adapters: str('Path to adapters: rows { name, rank, rps | requests_per_day }'), replicas: num('Replicas of the base model'),
      duration_s: num('Seconds one request holds its adapter slot (default osl × tpot + 0.5)'), osl: num('Mean output tokens per request, for the slot time (default 300)'),
      tpot: num('Seconds per output token, for the slot time (default 0.03)') }, gpuModel) },
    cli: i => ['inference', 'lora', ...flags(i, { adapters: '--adapters', model: '--model', gpu: '--gpu', tp: '--tp', replicas: '--replicas', duration_s: '--duration-s', osl: '--osl', tpot: '--tpot' }), '--json'],
  },
  coldstart: {
    name: 'inference_coldstart', title: 'Scale-up time per site', annotations: T,
    description: 'How long a new replica takes to serve at each site (node, image, weights, load, engine start) for six ways of keeping capacity ready (cold, peer, prestaged weights, warm node, sleeping engine, hot standby), their standing cost, and the cheapest that meets a target.',
    input: { type: 'object', required: ['sites'], properties: { sites: str('Path to the sites YAML/JSON'), model: str('Sizer catalog model id'), wprec: str('Weight precision', { enum: ['bf16', 'fp8', 'fp4'] }),
      weights_gb: num('The weights\' size in GB, for a model the catalog doesn\'t have or a fine-tune with extra heads (default from the catalog)'), ready_within: num('Target seconds to serve'), standby: num('Replicas\' worth to keep ready per site') } },
    cli: i => ['inference', 'coldstart', ...flags(i, { sites: '--sites', model: '--model', wprec: '--wprec', weights_gb: '--weights-gb', ready_within: '--ready-within', standby: '--standby' }), '--json'],
  },
  mig: {
    name: 'inference_mig', title: 'Pack small models onto MIG', annotations: WRITES,
    description: 'Each small model\'s MIG profile (embedders, rerankers, guard and router models) on A100, H100, H200 or B200, the instances packed onto as few GPUs as the placement rules allow, the GPUs saved against whole GPUs, and an NVIDIA mig-parted config (written to mig_parted_out when given).',
    input: { type: 'object', required: ['workloads'], properties: { workloads: str('Path to workloads: rows { name, replicas, gpu_share, memory_gb | model }'), gpu: str('GPU', { enum: ['A100', 'H100', 'H200', 'B200'] }), price: num('Price per GPU-hour'), mig_parted_out: str('Write the mig-parted config to this path') } },
    cli: i => ['inference', 'mig', ...flags(i, { workloads: '--workloads', gpu: '--gpu', price: '--price', mig_parted_out: '--mig-parted-out' }), '--json'],
  },
  shift: {
    name: 'inference_shift', title: 'Carbon- and price-aware batch inference', annotations: WRITES,
    description: 'A schedule for deferrable inference (batch, evals, backfills, synthetic data) across sites and hours inside each job\'s window and allowed sites, by cost, grid carbon, or cost with a carbon price, against running everything at once (written to schedule_out when given).',
    input: { type: 'object', required: ['slots', 'jobs'], properties: { slots: str('Path to site-hour slots'), jobs: str('Path to jobs'), objective: str('What to minimise', { enum: ['blend', 'cost', 'carbon'] }), carbon_price: num('$ per tCO2e (blend)'), gpu_kw: num('kW per GPU before PUE'), schedule_out: str('Write the hourly schedule CSV to this path') } },
    cli: i => ['inference', 'shift', ...flags(i, { slots: '--slots', jobs: '--jobs', objective: '--objective', carbon_price: '--carbon-price', gpu_kw: '--gpu-kw', schedule_out: '--schedule-out' }), '--json'],
  },
  survive: {
    name: 'inference_survive', title: 'Failure domains of a serving fleet', annotations: T,
    description: 'Whether each model\'s peak demand is carried with any site, zone or provider down (and listed correlated failures), and the cheapest replicas to add, where, so that it is.',
    input: { type: 'object', required: ['fleet'], properties: { fleet: str('Path to the fleet YAML/JSON (models, deployments, scenarios)') } },
    cli: i => ['inference', 'survive', '--fleet', i.fleet, '--json'],
  },
  exit: {
    name: 'inference_exit', title: 'Provider exit readiness', annotations: T,
    description: 'For each provider (neocloud, cloud, API vendor): its share of each model\'s capacity and of spend, how short each model falls without it, the cheapest additions from existing deployments and allowed alternatives, whether they are in place before the provider\'s notice runs out, and a verdict (ready, ready-with-adds, at-risk, not-ready). Reads the survive fleet with notice_days, lead_time_days, alternatives and allowed_regions.',
    input: { type: 'object', required: ['fleet'], properties: { fleet: str('Path to the fleet YAML/JSON (models, deployments, providers with notice_days, alternatives)'),
      provider: str('Only this provider'), notice_days: num('Notice in days for providers that set none') } },
    cli: i => ['inference', 'exit', ...flags(i, { fleet: '--fleet', provider: '--provider', notice_days: '--notice-days' }), '--json'],
  },
  drift: {
    name: 'inference_drift', title: 'Engine config drift across sites', annotations: T,
    description: 'Engine settings for one model that differ between sites (from vLLM command lines, Kubernetes manifests and /metrics), classed by what they change: behavior (answers, context limits, tool-call parsing) or capacity.',
    input: { type: 'object', required: ['sites'], properties: {
      sites: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } }, description: 'Site name → paths of its files (vLLM command lines, Kubernetes manifests or a kubectl list, /metrics scrapes), e.g. {"dc1": ["deploy.yaml"], "cloud": ["args.txt", "metrics.prom"]}' },
      model: str('Compare every site as this model'), all: bool('Also list settings that change neither behavior nor capacity') } },
    cli: i => ['inference', 'drift', ...Object.entries(i.sites || {}).flatMap(([s, f]) => ['--site', `${s}=${[].concat(f).join(',')}`]), ...flags(i, { model: '--model', all: '--all' }), '--json'],
  },
  bom: {
    name: 'inference_bom', title: 'AI bill of materials across sites', annotations: WRITES,
    description: 'What each site serves (model repository and revision, engine and version, image and digest, precision, LoRA adapters) and what the gateway routes to; where sites sharing a model name differ, what is unpinned, and which engine versions match security advisories (OSV). cyclonedx writes a CycloneDX 1.6 BOM.',
    input: { type: 'object', required: ['sites'], properties: {
      sites: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } }, description: 'Site name → paths of its files (vLLM command lines, Kubernetes manifests, /metrics scrapes)' },
      gateway: str('Path to a LiteLLM config: its routes join the BOM'), policy: str('Path to a residency policy, for route regions'),
      advisories: strs('Paths to OSV advisories (an OSV query response, a list, or one advisory)'),
      engine_versions: { type: 'object', additionalProperties: { type: 'string' }, description: 'Site → engine version, for images pinned by digest only' },
      cyclonedx: str('Write a CycloneDX 1.6 JSON BOM to this path'), at: str('The BOM timestamp (ISO)'), strict: bool('Count warnings as failures') } },
    cli: i => ['inference', 'bom', ...Object.entries(i.sites || {}).flatMap(([s, f]) => ['--site', `${s}=${[].concat(f).join(',')}`]),
      ...Object.entries(i.engine_versions || {}).flatMap(([s, v]) => ['--engine-version', `${s}=${v}`]),
      ...flags(i, { gateway: '--gateway', policy: '--policy', advisories: '--advisories', cyclonedx: '--cyclonedx', at: '--at', strict: '--strict' }), '--json'],
  },  retire: {
    name: 'inference_retire', title: 'Which gateway model groups survive their models\' retirement', annotations: T,
    description: 'For each LiteLLM model group on one or more gateways, whether requests are still served once its models retire: ok, degraded (some deployments retire; share of rpm/tpm lost), fallback-only, dead or retired-now, and fallback targets that retire (the failover of the groups pointing there dies). Dates from model_info.deprecation_date, provider notices and the LiteLLM cost map\'s deprecation_date; a deployment with no date is unknown, never safe. Offline: reads files only.',
    input: { type: 'object', required: ['configs'], properties: {
      configs: strs('Paths to LiteLLM proxy configs, optionally SITE=PATH to name each gateway'),
      catalog: str('Path to LiteLLM\'s model cost map (model_prices_and_context_window.json) with deprecation_date per model'),
      retire: strs('Paths to notices (CSV/JSON: model,date[,source,replacement]; model may be a glob) for models the cost map does not date'),
      usage: strs('Paths to usage rows (model_group, requests, spend?, site?) to rank groups by traffic'),
      date: str('The day to judge from, YYYY-MM-DD (default today, UTC)'), days: num('How far ahead a retirement counts (default 30)') } },
    cli: i => ['inference', 'retire', ...flags(i, { configs: '--config', catalog: '--catalog', retire: '--retire', usage: '--usage', date: '--date', days: '--days' }), '--json'],
  },
};

export const installed = () => (fs.existsSync(DIR) ? fs.readdirSync(DIR).filter(f => f.endsWith('.mjs')).map(f => f.slice(0, -4)).sort() : []);

// the tools for the installed commands
export const inferenceTools = () => installed().filter(c => INFERENCE[c]).map(c => INFERENCE[c]);
