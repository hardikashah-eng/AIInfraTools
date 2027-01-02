# Changelog

All notable changes. Versions follow [Semantic Versioning](https://semver.org/); before 1.0, a minor version may
change the `--json` output, and when it does the change is listed here (see [schemas/](schemas/README.md)).

## Unreleased

### Changed: `aiinfra inference residency` checks Amazon Bedrock cross-Region inference profiles where they process

- **`bedrock/global.anthropic.claude-…` with `aws_region_name: eu-central-1` passed an EU residency gate. It is a global
  inference profile: Bedrock can run the request in "supported commercial AWS Regions worldwide"
  ([AWS](https://docs.aws.amazon.com/bedrock/latest/userguide/global-cross-region-inference.html)).** A Bedrock model
  that is a cross-Region inference profile (`global.`, `us.`, `eu.`, `jp.`, `in.`… or an inference-profile or
  application-inference-profile ARN) is now checked on its destination Regions and the calling Region, on LiteLLM and
  on Agent Router (`AWSBedrock` backends). AWS says not to read the destinations from the prefix, so they come from
  `aws bedrock get-inference-profile` / `list-inference-profiles` output: `--bedrock-profiles F[,F]` (MCP:
  `bedrock_profiles`). Without it a global profile is any Region, the policy's new `regions.bedrockProfiles` can name
  the Regions, and anything else is unknown instead of a pass. Bedrock's December profiles (EU for Claude Fable 5.2
  and Mythos 5.2, Japan and India for the 5.5 models) are why it matters now: moving a class from `global.` to its
  geography is the fix, and an India profile reaches Hyderabad as well as Mumbai. Rows gain `profile`, `sourceRegion`
  and `destinations`. The example policy maps `eu.*` to EU Regions. See
  [inference-ops/docs/residency.md](inference-ops/docs/residency.md#amazon-bedrock-cross-region-inference-profiles).

### New: planning accuracy, a PR's plan before its code against what it did

- **A pull request can now commit a plan before any code, and Forge's workflow scores how close it came.** The plan,
  `.forge/plans/<branch>.yaml` from [the template](.forge/plans/TEMPLATE.yaml), names the areas the change will touch,
  its size in files and lines, and the Forge scores it expects. When the PR is done,
  [`scripts/plan-accuracy.mjs`](scripts/plan-accuracy.mjs) scores it from 0 to 100:
  - areas, 50%: F1 of planned areas touched and changed files inside the plan;
  - size, 25%: relative error;
  - Forge scores, 25%: mean absolute difference.

  It lists the files outside the plan and the areas left untouched. The estimate is the plan as it stood at the first
  code commit. A plan edited afterwards is scored on its earlier version, and one added after the code is marked late
  and not trusted.
- **On every PR with a plan**, the Forge workflow posts the result as its own comment, updated on each push. It runs
  the base branch's copy of the script, so a PR cannot change what grades it, and it never blocks.
  `--fail-below N` is there for when it should. See [docs/FORGE-PLAN-ACCURACY.md](docs/FORGE-PLAN-ACCURACY.md).

### Changed: gpu-health reads DCGM 4.6/4.7's canonical field names, and `gpu-health collectors` reports them

- **DCGM 4.6.0 and 4.7.0 renamed most fields and kept the old names as "deprecated aliases"
  ([DCGM release notes](https://docs.nvidia.com/datacenter/dcgm/latest/release-notes/changelog.html)):
  `DCGM_FI_DEV_POWER_USAGE` → `DCGM_FI_DEV_BOARD_POWER_WATTS`, `DCGM_FI_DEV_GPU_TEMP` → `DCGM_FI_DEV_GPU_TEMP_CELSIUS`,
  `DCGM_FI_PROF_SM_ACTIVE` → `DCGM_FI_PROF_SM_UTIL_RATIO` and 359 more.** A collector list moved to the canonical names
  left gpu-health blind to temperature, power, utilization, row remapping and NVLink errors, and `collectors` reported
  those checks blind. The NVIDIA profile now reads both names of each field it maps (same unit and scale), and
  `collectors` counts either name.
- **`gpu-health collectors`** lists each list's deprecated names with their canonical names (`sources[].deprecated`,
  one line per list; not a finding, since DCGM keeps them), warns on a field listed under both names (`both-names`:
  exported twice), and flags a canonical name gpu-health does not read (`canonical-unread`: an error for
  `DCGM_FI_DEV_XID_ERROR`, since faults are read from `DCGM_FI_DEV_XID_ERRORS` only). `DCGM_FI_DEV_GPU_UTIL_RATIO`
  (field 1613, 0.0–1.0) and `DCGM_FI_DEV_FB_USED_RATIO` (unit not stated) are not treated as aliases.

### New: `gpu-health dcgm-migrate` rewrites DCGM 4.6/4.7 legacy field names to their canonical names

- **Dashboards, rule files and collector lists** that still use a legacy DCGM field name can be rewritten to the
  canonical alias in place, token by token: `DCGM_FI_DEV_GPU_TEMP` → `DCGM_FI_DEV_GPU_TEMP_CELSIUS`, and so on for the
  362 pairs in `src/dcgm-canonical.mjs`. The plan prints each rewrite with its count. `--out DIR` writes copies, and the
  inputs are never changed. Run it after the exporter upgrade: the canonical names exist from dcgm-exporter 4.6.0, and a
  panel rewritten before then goes blank.
- **Left alone on purpose:** `DCGM_FI_DEV_GPU_UTIL` (field 203 is an integer percentage, its alias 1613 a 0.0–1.0
  ratio) and `DCGM_FI_DEV_FB_USED_PERCENT` (unit not stated). They are listed under "not rewritten" with the reason.

### Changed: `aiinfra inference dynamo-preflight` checks the ledger entries Dynamo added after v1.8.0 went GA

- **Since 17 December, Dynamo's [breaking-change ledger](https://docs.nvidia.com/dynamo/reference/releases/deprecations)
  has grown in both its v1.8.0 and Upcoming v1.9.0 sections.** [`dynamo-preflight`](inference-ops/docs/dynamo-preflight.md)
  now reports fifteen more. From v1.8.0: `DYN_LOG` filters on metric targets that moved to `dynamo_metrics` with no
  alias, duplicate names in a DynamoGraphDeployment's `spec.env` (refused by admission), a compilation cache with no
  `mountPath` on a non-vLLM backend, `--routing-pool` without `--routing-pool-region`, `--endpoint-types chat,realtime`,
  the deprecated `--realtime` and `muse` parser aliases, leftover `DYN_KVBM_*` variables, the `aisimulate` → `aisim`
  rename and `ais_perf_model.roles`. From v1.9.0 (Upcoming): `durable_kv_events` in a Router config (an unknown-field
  error), a model card's top-level `context_length` (read as 0 without `runtime_config.context_length`), flat Planner
  Sweeper presets, probes on `/v1/models` at the `--grpc-metrics-port`, and workers whose `"ais"` prefill load model
  a v1.5 frontend cannot read. Each names its ledger entry and pull request.

### New: `aiinfra inference ray-preflight`, Ray 2.59 and 2.61 across Ray Serve applications, KubeRay clusters and their scrapes

- **Ray 2.61 runs every cluster with token authentication and puts the metrics endpoints behind the token.** A head
  started by hand with `ray start --head` no longer comes up without a token, `RAY_AUTH_MODE` accepts only `token` and
  `disabled`, and Prometheus is refused unless `RAY_AUTH_SKIP_METRICS=1`: the cluster keeps serving while every Ray and
  Ray Serve panel goes blank. [`ray-preflight`](inference-ops/docs/ray-preflight.md) reads RayCluster, RayService and
  RayJob resources, workloads that run `ray start`, Serve configs (files, ConfigMaps, `serveConfigV2`), Python Serve
  applications (as text), Services, ServiceMonitors, PodMonitors and Prometheus scrape configs, and names the heads,
  scrapes and annotations that break, per cluster and from the version each runs.
- **Ray Serve's own changes**: a `#` in a deployment name (a `ValueError` from 2.59), the removed `deploy_mode`,
  `ServeDeployMode`, `use_new_handle_api` and `RAY_AGENT_ADDRESS`, `target_ongoing_requests: null` (rejected from
  2.61), the HAProxy stats page on port 9101, the new 429 `BackpressureConfig` for deployments with
  `max_queued_requests`, and Ray Serve LLM moving to vLLM 0.27.0 and then 0.34.0 (checked further by `vllm-preflight`).
- Read-only, offline and exposed over MCP as `inference_ray_preflight`. `--fail` exits 3 when something blocks.

### Fixed: imports covering more than one day lost records in the Docker and Helm installs

- **A deduplicated import into a Parquet store kept only the first day's records, and counted the rest as written.**
  The Docker and Helm installs use Parquet; the CLI's own default (JSON lines) was not affected, and neither were
  metrics streamed by a collector. It hit `fleetops data import`, `send`, `pull` and `demo` run against such a store
  when one batch covered several days: the write buffer was replaced at the first new day while the import kept filling
  the old one. All releases up to 0.8.1 have it. If you imported history into a hub, upgrade and run the import again:
  records already there are skipped.

### Changed: `aiinfra hybrid bedrock-quota` checks Bedrock's cross-model tokens-per-day quota

- **Since 21 September 2026, Amazon Bedrock's daily quota is one "Cross-Model Max Tokens Per Day" per account and
  Region, across every model, in place of a quota per model
  ([document history](https://docs.aws.amazon.com/bedrock/latest/userguide/doc-history.html)).** One model's burst now
  spends every other model's day, and nothing in CloudWatch adds the models up. `bedrock-quota` now does, from the
  same metrics: quota use per UTC day and the worst rolling 24 hours (AWS's pages don't say when the day resets), each
  model's share, and with `--tpd TOKENS` the day that ran out, the minute it did (`daily-quota-exceeded`, an error;
  `--fail` exits 3), 24 hours over it across midnight (`daily-quota-rolling`), days near it, and data shorter than a
  day. The JSON gains `daily`.
- **`--burndown [MODEL=]RATE`** for a model with no `EstimatedTPMQuotaUsage`, which was counted 1:1. AWS's stated rates
  are applied by default: 10x for GPT-5.6 Sol, Terra and Luna on `bedrock-runtime`, 2.5x for Claude Mythos 5, 5.1 and
  5.2 (added 9 November 2026). See [hybrid-tracing/docs/BEDROCK-QUOTA.md](hybrid-tracing/docs/BEDROCK-QUOTA.md).

### New: the PR board, every pull request in one view

- **What's done, what's in progress or in review, and why, in one GitHub issue (📋 PR board) and one dashboard
  (`/board/` on the Pages site).** [`scripts/pr-board.mjs`](scripts/pr-board.mjs) reads the last 30 days of pull
  requests. For each PR it shows:
  - its state and its source (the routine or session, from the branch);
  - its lines, hand-written apart from generated `dist/`, skills and schemas;
  - the CHANGELOG entries it adds, and why it was made (from its body);
  - for open PRs, its plan and CI, plus planning accuracy where scored.

  Totals run by week, source and area.
  [`.github/workflows/pr-board.yml`](.github/workflows/pr-board.yml) rewrites the issue on every push to main and
  every 3 hours, and the Pages workflow rebuilds the dashboard every 6 hours. Closed PRs are cached, so a run fetches only
  what changed. Both views cover this repository only, since it and its site are public. `--repo` (repeatable) and
  `--gh` build a board across several repositories for a private place. See [docs/PR-BOARD.md](docs/PR-BOARD.md).

### New: `gpu-health amd-operator`, AMD GPU Operator DeviceConfigs against operator and exporter v1.5.x

- **An AMD GPU Operator DeviceConfig can look healthy while its nodes publish no GPUs or its remediation sees no
  faults.** [`amd-operator`](gpu-health/docs/AMD-OPERATOR.md) reads DeviceConfigs, the Device Metrics Exporter config
  each one loads and the nodes each one selects, and reports per DeviceConfig what the operator's v1.4.1 to v1.5.1
  releases and the exporter's v1.5.0 to v1.5.5 releases refuse or leave blind:
  - the DRA driver with the device plugin (the operator rejects it), a DRA driver older than v1.0.1 with amdgpu
    31.40 and later (it stops advertising GPUs), an unpinned DRA image, and Kubernetes below 1.32;
  - a ROCm version in `driver.version` where the amdgpu version is due from ROCm 7.1;
  - Auto Node Remediation on MI350P and Radeon AI nodes (not fully validated in v1.5.1), or with the exporter's
    high-resolution mode on, which drops the AFID and in-band RAS / CPER health checks remediation acts on;
  - the `KFD_PROCESS_ID` label going off by default in exporter v1.5.0, `SlowPeriodSecs` with no effect,
    `FastPeriodMs` values other than 1, 10 or 100, `PollingRate` outside 30s to 24h, and the profiler on MI350P with
    driver 31.60.
- Read-only, offline, with `--json` and `--fail` (exit 3 on an error); reachable over MCP through `run_command`.

### New: install without surprises

- **`aiinfra up --demo`: a hub with something to see, on a machine with no GPUs.** A synthetic GPU fault behind a burst of
  failed jobs, and a week of training. It collects nothing, is refused over a real install, and `aiinfra doctor` says it
  is a demo. See [docs/DEPLOY.md](docs/DEPLOY.md#look-around-first-aiinfra-up---demo).
- **Grafana starts without grafana.com.** The chart and the Docker install use `aiinfratools-grafana`, Grafana 11.6.16
  with the Infinity plugin 4.1.8 baked in and pinned by checksum; `up vm` falls back to Grafana's own image when it
  can't pull ours. The chart takes it from `image.registry`: if you mirror images, mirror this one too. `aiinfra airgap`
  no longer needs to build one. `grafana.image` with a full reference works as before, and Grafana now gets
  `imagePullSecrets`.
- **The Helm chart as an OCI artifact** with each release, signed:
  `helm install aiinfratools oci://ghcr.io/hardikashah-eng/charts/aiinfratools`.
- **CI installs what users install:** the packed npm package in an empty project, then `scan`, `plan`, `up`, `doctor` and
  `down`, with Docker and on a kind cluster; and every Monday the package npm serves. A release reaches npm only once
  the images it installs can be pulled by anyone.


### Changed: `gpu-health metrics-lint` checks that each query reads a metric as the type the exporter declares

- **dcgm-exporter 4.6.0-4.8.3 moved NVLink bandwidth metrics from counters to gauges
  ([#658](https://docs.nvidia.com/datacenter/dcgm/latest/release-notes/dcgm-exporter.html)). A `rate()` panel written
  for the counters still draws after the upgrade, and the number means nothing.** The new rule `metric-type` reads the
  scrape's `# TYPE` lines and flags `rate()`, `irate()`, `increase()` or `resets()` on a gauge, and `delta()`,
  `idelta()`, `deriv()` or `predict_linear()` on a counter (Prometheus says each "should only be used with" the
  other type):
  - an error for a dcgm-exporter NVLink series declared a gauge;
  - a warning when the scrapes disagree on a series' type, which is two exporter versions in one fleet, and for a gauge
    function on a counter;
  - info for a counter function on any other gauge.

  Gauges named like counts (`_total`, `_errors`, `_accumulated`…) are skipped, since exporters type those loosely and
  `increase()` is the idiom. See [gpu-health/docs/METRICS-LINT.md](gpu-health/docs/METRICS-LINT.md).

### New: `fleetops cluster-watcher`, and following a Kubernetes cluster instead of listing it every round

- **`fleetops/src/k8s-stream.mjs` lists pods and events once, in pages, then watches them.** Each accelerator pod gets
  one placement from start to end, with its queue wait, exit code and reason; pods no node can take get a `queue`
  record. It can write to a store in the same process or send to a hub in another cluster, and ends nobody saw are
  closed afterwards and marked `endApprox`. `fleetops serve --watch-k8s` now works this way.
- **Sites have Kubernetes data on the hub.** In site mode the Helm chart runs `fleetops cluster-watcher`, one read-only pod
  that sends to the hub's new `POST /v1/k8s` (`clusterWatcher.enabled: false` turns it off). **Upgrade the hub before
  its sites.** fleetops' own ClusterRole gains the `watch` verb on nodes, pods and events.
- **`data import k8s-pods` sees MIG slices**, which it skipped. They count as `partitions`, not whole GPUs.
- **Fixed: the in-cluster reader kept its first service-account token**, which the kubelet rotates; it now reads it each time.

### New: the AMD Instinct MI350P in the accelerator registry, and MI350P nodes no longer read as MI350X

- **The MI350P, AMD's CDNA 4 PCIe card, is sized and planned like any built-in chip**: 144 GB HBM3E at 4 TB/s,
  1.15 / 2.3 / 4.6 PF dense BF16 / FP8 / MXFP4 and 600 W, from
  [AMD's product page](https://www.amd.com/en/products/accelerators/instinct/mi350/mi350p.html), in the Inference
  Sizer (`--gpu MI350P`, `--compare`, the fit page), FleetScope and fleetops' serving manifests (`amd.com/gpu`). It is a
  PCIe card: chips talk over PCIe 5.0 x16, and eight per server with 400 Gb/s each are assumed, as for the RTX PRO
  6000.
- **Fixed: telemetry and node labels naming an MI350P resolved to the MI350X**, so fleetops' power model read a 600 W
  card as a 1000 W one, and gpu-ledger and `gpu-health accept` took the MI350X's entry for it. `AMD_Instinct_MI350P` (the node labeller's
  `amd.com/gpu.product-name`) and `AMD Instinct MI350P` now resolve to the MI350P; the MI350X is unchanged.

### Fixed: installing on Kubernetes from a clone of `main` used the last release's images

- **`up.sh` and `aiinfra up` on a cluster now take the images of the clone's own commit (`sha-…`).** They took the last
  release's, which can lack what `main`'s chart asks for: a site joining a hub ran `fleetops cluster-watcher`, a command
  0.8.1 refuses, so its pod could not start. A checkout of a release tag and the npm
  package install that release as before; a branch or local commits take `main`. `--image-tag`, or `image.tag` in your
  own values file, still wins, and `aiinfra plan` shows the images it will use.

### New: catalog refresh (2026-12-28)

- **Catalog refresh (2026-12-28):** new models Mistral 5 Flash Preview 422B-A24B and Mistral 5 Nano Preview 95B-A7B
  (40 + 12 and 32 + 8 Gated DeltaProduct and sparse MQA layers, from the `params.json` Ollama republishes, counted as
  Nemotron-H's blocks are) and Tencent Hy4.1-flash 220B-A12B (30 sliding-window and 12 sparse MLA layers; its 63.5B
  Engram tables count in total, not active). Prime Intellect's INTELLECT-4 is listed with DeepSeek-V4-Flash, from whose
  base it is post-trained. GLM-5.4 (open weights, but looped), Ling-3.3-flash, Nemotron-Labs Dory2.0 4B and Hygon
  DCU-4G are listed as not in yet, with why; the Mistral 5 row is gone. No new chips. `sizer list` gains the new rows.

### Fixed: scalar partition estimates are not deployable placement

- GPU health reports scalar bin counts as `estimatedGpusNeeded`, sets `gpusNeeded` to null and marks placement unverified without compatible profile evidence. Fractional placement savings and actions are withheld.
- Composite action reports now use an independent temporary directory per invocation. Hosted consumer acceptance is required before release publication; see docs/RELEASE-CAPABILITIES.md.

### New: `fleetops nvsentinel-selfcheck`, whether NVSentinel itself loses GPU faults between detection and action

- **A node NVSentinel watches can still lose its faults inside NVSentinel. `fleetops nvsentinel-selfcheck` reads the
  components' own `/metrics` and says, stage by stage, where events are lost, late or refused.** NVSentinel's
  [metrics reference](https://docs.nvidia.com/nvsentinel/observability/metrics-reference) gives each component counters
  and gauges for its own work. The command reads scrapes of them as Prometheus text: one file per pod, or a federate
  dump. It reports:
  - detect: sends skipped with no platform connector socket, dropped events, DCGM probe hangs, a stalled metadata
    collector or NIC monitor, NIC port flaps inside the hold-down;
  - ingest: dropped Kubernetes writes for unhealthy events, refused senders;
  - follow: change streams out of reopen budget, behind 900 s, lag unknown, never connected;
  - act: the circuit breaker open, drains waiting for their timeout, actions fault-remediation does not support,
    failed janitor actions.

  With `--before` (an earlier scrape), counters are increases over the window, not totals since start. Findings run
  worst first, one action each; `--fail` exits 3 on a critical or high one. It complements `nvsentinel-coverage`, which
  says which nodes are watched. See [fleetops/docs/NVSENTINEL-SELFCHECK.md](fleetops/docs/NVSENTINEL-SELFCHECK.md).

### New: `aiinfra inference ngc-preflight`, the engine each NGC vLLM and SGLang container ships, and its own known issues

- **A fleet on `nvcr.io/nvidia/vllm:26.10-py3` cannot tell from its manifests which vLLM it runs: the tag is NGC's
  monthly release, not the engine version. `ngc-preflight` resolves it from NVIDIA's release notes and gives the
  upstream preflight to run next.** Recorded: vLLM [26.09](https://docs.nvidia.com/deeplearning/frameworks/vllm-release-notes/rel-26-09.html)
  (0.29.0), [26.10](https://docs.nvidia.com/deeplearning/frameworks/vllm-release-notes/rel-26-10.html) (0.31.0),
  [26.12](https://docs.nvidia.com/deeplearning/frameworks/vllm-release-notes/rel-26-12.html) (0.35.0) and SGLang
  [26.12](https://docs.nvidia.com/deeplearning/frameworks/sglang-release-notes/rel-26-12.html) (1.0.0). Any other
  release is reported as unknown. Moving to 26.12 is vLLM 0.35, not 0.36, so the follow-up is
  `vllm-preflight --from 0.31 --target 0.35`.
- **The target release's own notes, checked per container:** 26.12's move to Ubuntu 26.04 and Python 3.14 against
  `pip install` at start, CPython 3.12 wheels and `python3.12` paths in env or mounts; vLLM's default GPU memory use
  on DGX Spark and Jetson with `--gpu-memory-utilization` unset; Nemotron Nano/Super V3 NVFP4 on Spark above
  `--max-num-seqs 4`; NVFP4 MoE on x86 B200/B300 without `--moe-backend flashinfer_cutlass`; SGLang MTP on Nemotron 3
  Super; FlashInfer autotune on by default from 26.09; and unpinned or digest-only tags. `--fail` exits 3 on an error.
  Also an MCP tool (`inference_ngc_preflight`). See [inference-ops/docs/ngc-preflight.md](inference-ops/docs/ngc-preflight.md).

### Changed: `aiinfra inference vllm-preflight` checks vLLM 0.36 (released 25 December 2026)

- **Before an engine moves to [vLLM 0.36](https://newreleases.io/project/pypi/vllm/release/0.36.0), see what stops it
  at startup and what quietly runs on another kernel.** `--target 0.36` now checks, only for engines older than 0.36
  (from `--from` or their vLLM image tag):
  - `eplb-lora` (blocking): `--enable-eplb` with `--enable-lora`, which 0.36 refuses at startup
    ([#72374](https://github.com/vllm-project/vllm/pull/72374));
  - `mamba-prefix-retention` (blocking on Mamba models, a warning on Jamba, Nemotron-H, Falcon-H1 and Granite 4.0
    hybrids): a `--prefix-cache-retention-interval` other than 0 or None
    ([#72081](https://github.com/vllm-project/vllm/pull/72081));
  - `gptq-kernels`: `--quantization gptq` moves from the legacy `gptq_gemm`/Exllama kernels to Humming
    ([#73517](https://github.com/vllm-project/vllm/pull/73517));
  - `nixl-cu12`: a start command or environment that names `nixl-cu12`, dropped from the CUDA 13 images
    ([#71639](https://github.com/vllm-project/vllm/pull/71639));
  - `rocm-image`: the ROCm image moves to ROCm 10.1 on PyTorch 2.14
    ([#62530](https://github.com/vllm-project/vllm/pull/62530));
  - `request-validation`, once per run: out-of-range `top_k` or `stream_interval` now gets HTTP 400, unreachable media
    HTTP 422 ([#71061](https://github.com/vllm-project/vllm/pull/71061),
    [#63916](https://github.com/vllm-project/vllm/pull/63916)).

  `checksThrough` can now be `0.36.0`; the `--json` shape is unchanged. The MCP tool `inference_vllm_preflight`
  describes the new checks. See [inference-ops/docs/vllm-preflight.md](inference-ops/docs/vllm-preflight.md).

### New: `aiinfra inference trtllm-preflight`, TensorRT-LLM 1.3 and 1.4 across a fleet's trtllm-serve servers

- **Before a TensorRT-LLM upgrade, see what each server will hit: what fails at startup, what is silently ignored, and
  what is on its way out.** The command reads Kubernetes workloads that run `trtllm-serve`, the YAML they pass as
  `--config` or `--extra_llm_api_options` (files or ConfigMaps), disaggregated configs, adapter configs, ServiceMonitors
  and command lines. It checks them against the [release notes](https://nvidia.github.io/TensorRT-LLM/latest/release-notes.html)
  for 1.3 and the 1.4 release candidate, only past the version each server runs (its `tensorrt-llm` image tag).
  Checks include the TensorRT backend, `/perf_metrics` probes and scrapes, and the removed options and fields. For 1.4
  they also cover the renamed and removed media variables, `format`/`device` in `--media_io_kwargs`, DoRA adapters,
  KV cache manager V1, the C++ cache transceiver (UCX, MPI and MOONCAKE moving to NIXL), and probes shorter than a
  cold-cache warmup. Context and generation servers must move to 1.4 together because the transfer protocol is now
  version 6. 1.4 findings are marked `candidate`. Also an MCP tool (`inference_trtllm_preflight`).

### New: `aiinfra inference litellm-preflight --target 1.116`, what LiteLLM's v1.116 release candidate bills differently

- **Before moving a gateway to [LiteLLM v1.116.0-rc.1](https://docs.litellm.ai/release_notes/v1.116.0rc1/v1-116-0-rc-1)
  (23 December 2026), see which deployments' spend will move with no error.** Custom-priced deployments now bill the
  total cost the provider returns unless `litellm_settings.custom_pricing_overrides_provider_returned_cost: true`
  (PR 59332). A partial custom price bills its unset token rates at cost-map rates instead of $0 (PR 59503), and
  `base_model` deployments bill the provider's usage block total (PR 59528). The preflight reads the proxy config and
  flags each of these. It also flags `model_info` nested under `litellm_params` (ignored), the removed
  `mode: evaluation`, `public_mcp_hub_strict_whitelist` and `supabase` logging, and a fractional
  `LANGSMITH_SAMPLING_RATE` that now applies.
- **Alert rules are read too.** Given a PrometheusRule or a rule file, it flags thresholds on
  `litellm_overhead_latency_metric` that read as milliseconds: the metric is in seconds, and its help text said
  milliseconds until 1.116 (PR 59340). This is a heuristic.
- Findings from 1.116 carry `candidate: true` and apply only when the upgrade crosses 1.116. The v1.115.0 breaking
  changes are not checked. `--json` adds `candidate` to the report and to each finding; nothing is removed. See
  [inference-ops/docs/litellm-preflight.md](inference-ops/docs/litellm-preflight.md#v1116-what-a-request-is-billed-at-changes-with-no-error).

### New: `aiinfra inference ascend-preflight`, vllm-ascend's own changes across a fleet's Huawei Ascend engines

- **Before a vllm-ascend upgrade on Huawei Ascend NPUs, see what fails at startup, what is deprecated, and which
  prefill/decode pairs no longer agree. vLLM's own preflight does not see any of these.** The command reads
  Kubernetes workloads (containers on `quay.io/ascend/vllm-ascend`, or `vllm serve` with `huawei.com/Ascend*` NPUs),
  profiles and command lines. It checks them against the
  [vllm-ascend release notes](https://docs.vllm.ai/projects/ascend/en/latest/user_guide/release_notes.html), only past
  the version each engine runs (its image tag):
  - v0.30.0.post1 (2026.12.04, "must not be used") and v0.30.0.post2's opt-in KV transfer QoS;
  - v0.32.0rc1's Model Runner V2 default;
  - v0.34.0rc1's removals: Model Runner V1 (`VLLM_USE_V2_MODEL_RUNNER=0`, `enable_block_verify`, `draft_window_size`,
    V1-only speculative methods), `profiling_chunk_config`, DCP above 1, `SimpleCPUOffloadConnector` and
    `disable_padded_drafter_batch`;
  - v0.34.0rc1's renamed AscendStore keys, `MooncakeConnectorV1` with `kv_both`, the Mooncake abort timeout
    replaced by a lease, new defaults, and MiniMax-M2's HCCL variable;
  - v0.35.0rc1's deprecated layerwise and hybrid Mooncake connectors, `mix_placement`,
    `VLLM_ASCEND_LW_DEFER_LAST_SAVE` and token-repeat counting.
- **Across the fleet, it flags Mooncake prefill and decode engines of one model whose `kv_lease_duration` differs.**
  From v0.34.0rc1 the lease must match on both sides, and an unset lease means the default 120. Release-candidate
  findings carry `candidate: true`, and `--fail` exits 3 on a blocking one. The command is also an MCP tool
  (`inference_ascend_preflight`). See [inference-ops/docs/ascend-preflight.md](inference-ops/docs/ascend-preflight.md).

### New: `aiinfra hybrid cache-scope`, LiteLLM's per-key exact response cache replayed before the upgrade

- **See which cache hits LiteLLM's per-caller exact cache turns into provider calls, and what they cost, before you upgrade.** [LiteLLM v1.114.0](https://docs.litellm.ai/release_notes/v1.114.0/v1-114-0) keeps exact-match response cache entries per virtual key (semantic caches do not change), and the [caching docs](https://docs.litellm.ai/docs/proxy/caching_controls) say the change was backported to v1.108.32, v1.112.8 and v1.113.6. `aiinfra hybrid cache-scope` reads StandardLoggingPayload JSON lines, spend logs or plain rows (with the proxy config, optionally) and replays them in time order under the per-key default and `exact_cache_scope: team`: per scope, model group and caller, the hits kept and lost, the extra provider calls, and their spend from `saved_cache_cost` or the request that wrote the entry. Findings name keys with no team (team scope cannot keep their hits) and callers with no identity; a semantic cache is reported, not judged. `--json`, and `--fail --max-lost PCT` exits 3 for CI; MCP reaches it through `run_command`. See `hybrid-tracing/docs/CACHE-SCOPE.md`.

### Changed: `aiinfra inference sglang-preflight --target 1.0.1` checks SGLang 1.0.1 across a fleet

- **SGLang [1.0.1](https://newreleases.io/project/github/sgl-project/sglang/release/v1.0.1) is a patch release that
  still stops some servers and changes what others run. `--target 1.0.1` now checks every server and sgl-router on an
  older or unknown image.** Two findings block the upgrade:
  - `--schedule-policy priority`, a choice that was never implemented and is now dropped
    ([#56827](https://github.com/sgl-project/sglang/pull/56827));
  - any client script in the manifests that imports the removed `sglang.runtime.v1` gRPC bridge
    ([#52996](https://github.com/sgl-project/sglang/pull/52996)).

  It also reports:
  - `--enable-shared-experts-attn-tp`, which is deprecated;
  - ROCm, XPU and CPU tags of `lmsysorg/sglang`, which move to their own repositories (`lmsysorg/sglang-rocm`, and
    so on), and nightlies, which move to `lmsysorg/sglang-nightly`;
  - the renamed KDA DWDP and LoRA capacity flags, and the removed delayed sampling;
  - sgl-router's new defaults: `--chat-routing` `reorg`, and one retry;
  - FlashInfer AllReduce Fusion, which is no longer turned on automatically on Hopper for tensor-parallel servers;
  - the CUDA 13.4 / PyTorch 2.15 requirement.

  Each finding carries `since: "1.0.1"`. Targets 1.0 and 0.5 are unchanged. See
  [inference-ops/docs/sglang-preflight.md](inference-ops/docs/sglang-preflight.md).

### New: SGLang's session radix cache, checked across a fleet

- **`aiinfra inference sglang-preflight --manifest` now notes servers that turn on `--enable-session-radix-cache` (SGLang 0.5.17+) where nothing in their namespace calls `/close_session`, and where the workload runs several replicas with no `sgl-router` in front.** The server keeps a session's cache references until `/close_session` releases them and the notes name no timeout; the cache is per server, so a session spread over replicas without session-affine routing gets none of it. Both are info, on any target, and read only the manifests (application code and gateways outside them are not seen). See `inference-ops/docs/sglang-preflight.md`.

### Changed: `gpu-health metrics-lint` catches the Kubernetes attribute renames in OpenTelemetry semantic conventions v1.46.0, and dcgm-exporter's `Hostname` → `hostname`

- **Dashboards and alerts on model-weight volumes and engine autoscalers go blank when the Collector or instrumentation
  moves to [semantic conventions v1.46.0](https://github.com/open-telemetry/semantic-conventions/releases)
  (14 December 2026); `metrics-lint` now says which.** v1.46.0 renames `k8s.volume.name`/`.type` to
  `k8s.pod.volume.name`/`.type` (breaking, PR #4156) and deprecates `k8s.hpa.scaletargetref.*` for
  `k8s.hpa.scale_target_ref.*` (PR #1755). The five labels are in the rename map with their source. Their messages
  name the emitter moving to v1.46.0 rather than an exporter upgrade, and severity follows the scrape as for any label
  rename: error when it carries only the new name, info while it still carries the old.
- **dcgm-exporter's node label.** [dcgm-exporter 4.6.0-4.8.3](https://docs.nvidia.com/datacenter/dcgm/latest/release-notes/dcgm-exporter.html)
  renamed `Hostname` to `hostname` (PR #655), which empties panels and node variables that group by `Hostname`. A
  scrape relabelled with `Hostname` from the node name still carries it and reads as info. The synthetic
  dcgm-exporter 4.10 test scrape now uses `hostname`, as the exporter does. The `--json` shape is unchanged. See
  [gpu-health/docs/METRICS-LINT.md](gpu-health/docs/METRICS-LINT.md).

### Fixed: `fleetops memtier` reported on another window or threshold, exit 0, for a `--window`, `--from`, `--to`, `--full-at` or `--near-at` it could not read
- **Each of these flags is now checked before the store is read: one it can't use is a usage error, exit 2, `fleetops memtier: --window …` (or the flag given) on stderr, nothing on stdout (`{"error": …}` with `--json`).** Before, `--window 2days` or `--window 90min` (not a duration fleetops reads: 90s, 30m, 6h, 2d) started the window at NaN, so the store returned every record it holds and a tier last seen a week earlier was judged FULL as if now, under a header that read `– → …`; `--from` or `--to` junk fell back to the hour before `--to`, or to now, without a word; `--full-at 5%` read as NaN, so no tier was full on headroom, and `--full-at 5` or a bare `--full-at` called every tier full. The thresholds are the share of capacity free, from 0 to 1, as in [fleetops/docs/MEMORY-TIERS.md](fleetops/docs/MEMORY-TIERS.md); a `--window` of 0 is refused too. Usable values read as before. No `--json` shape changes. Regression tests in `fleetops/tests/memtier-flags.test.mjs`; design in [docs/design/2026-12-24-memtier-flags.md](docs/design/2026-12-24-memtier-flags.md).

### Fixed: fleetops OIDC reads a namespaced groups claim by its exact name

- **People whose groups come in a URL-namespaced claim, such as Auth0's `https://fleetops.example.com/groups`, are no longer refused with a 403.** `groupsClaim` was always split on dots, so a claim name with dots in it was looked up as a nested path and never found. fleetops now tries the exact claim name first and falls back to the dotted path, so `realm_access.roles` still works. [Auth0 recommends namespaced custom claims](https://auth0.com/docs/secure/tokens/json-web-tokens/create-custom-claims) named by "a URL that you control". Regression tests in `fleetops/tests/oidc-namespaced-claim.test.mjs`.

### New: `fleetops dra-pools`, the control plane's own DRA pool counts, and the GPUs no pool publishes

- **Read what Kubernetes itself counts per DRA pool, for every driver at once, and find GPUs that no driver
  publishes.** Since Kubernetes 1.36 a `ResourcePoolStatusRequest`
  ([KEP-5677](https://www.kubernetes.dev/resources/keps/5677/), alpha, gate `DRAResourcePoolStatus`) has
  kube-controller-manager count each pool of a driver: total, allocated, available and unavailable devices,
  incomplete pools, partitions and shareable capacity. `fleetops dra-pools` reads
  `kubectl get resourcepoolstatusrequests -o json` and reports capacity per driver. Findings, worst first, cover
  failed or pending requests, incomplete pools, lists cut by `spec.limit`, tainted devices and stale snapshots.
  With `--store` it compares each node's inventory with what its pools publish. A node with more GPUs than published
  devices has GPUs that DRA cannot allocate, for example one that fell off the bus or one that came back after the
  driver's kubelet plugin started. `--emit` writes one request per driver at the maximum limit, as a file only.
  `--fail` exits 3 on a high finding. Reachable over MCP through `run_command`. See
  [fleetops/docs/DRA-POOLS.md](fleetops/docs/DRA-POOLS.md).

### New: `aiinfra hybrid bedrock-quota`, Amazon Bedrock quota headroom from CloudWatch, burndown and reservations included

- **For the models a hybrid fleet spills to or serves on Amazon Bedrock: how close each comes to its tokens-per-minute
  quota, and why it was throttled.** Bedrock deducts input plus `max_tokens` when a request starts, and settles on input
  plus cache writes plus output times the model's burndown rate
  ([token burndown](https://docs.aws.amazon.com/bedrock/latest/userguide/quotas-token-burndown.html)). Its
  `EstimatedTPMQuotaUsage` metric shows the settled figure, not the reservations that throttle
  ([runtime metrics](https://docs.aws.amazon.com/bedrock/latest/userguide/monitoring-runtime-metrics.html)).
  `aiinfra hybrid bedrock-quota` reads `aws cloudwatch get-metric-data` results, or rows from any export, per `ModelId`
  and minute, with `--quota MODEL=TPM`. Per model it reports:
  - peak and p95 quota use per minute;
  - the implied output burndown, and how much faster the quota runs out than the token count suggests;
  - throttles that came while estimated use sat below the quota, with `TimeToFirstToken`;
  - with `--max-tokens`, the peak minute's reservation and the largest `max_tokens` that keeps it under the quota.

  `--emit-queries --models …` writes the GetMetricData queries, labelled so the results name themselves. `--fail` exits
  3 when a quota is exceeded or reservations throttled requests. Reachable over MCP through `run_command`. See
  [hybrid-tracing/docs/BEDROCK-QUOTA.md](hybrid-tracing/docs/BEDROCK-QUOTA.md).

### New: `aiinfra inference nixl-telemetry`, whether NIXL's KV-transfer telemetry is on, scraped and fenced

- **When a disaggregated model gets slow, NIXL's agents can say whether the KV transfer between prefill and decode is
  the problem, but only if their telemetry is on and something collects it. `aiinfra inference nixl-telemetry` reads
  the fleet's manifests and says, per container, whether it is.** NIXL telemetry is turned on and routed with
  `NIXL_TELEMETRY_*` variables ([NIXL Telemetry Guide](https://docs.nvidia.com/nixl/user-guide/telemetry-guide)), and
  none of it fails loudly. The command reads workloads that move KV over NIXL (vLLM's `NixlConnector`, a transfer
  backend set to `nixl`, `NIXL_*` variables) or set `NIXL_TELEMETRY_*`, with the Services, ServiceMonitors and
  PodMonitors around them. It reports:
  - telemetry left off: a `NIXL_TELEMETRY_ENABLE` value the agent does not accept (`enabled`), exporter settings with
    telemetry off, prefill and decode of one model where only one role reports;
  - the beta Prometheus exporter: its port (9090 by default) clashing with another listener in the pod, undeclared,
    not scraped, bound to 127.0.0.1 while a PodMonitor scrapes it, or open on every interface;
  - allowlists that match no documented event or drop `agent_telemetry_events_dropped`, and bad numbers.

  Values from Secrets, ConfigMaps or `envFrom` are reported as unknown, never as off. `--fail` exits 3 on an error.
  Also an MCP tool (`inference_nixl_telemetry`). See [inference-ops/docs/nixl-telemetry.md](inference-ops/docs/nixl-telemetry.md).

### New: `aiinfra kube-preflight`, what Kubernetes v1.38 breaks or silently changes in a GPU cluster's own files

- **Before moving a GPU cluster to [Kubernetes v1.38](https://kubernetes.io/blog/2026/12/16/kubernetes-v1-38-release/), `aiinfra kube-preflight --target 1.38` reads its control-plane static pod manifests, kubeadm configuration, KubeletConfiguration and serving and batch manifests, offline, and reports per file and field:** the feature gates v1.38 removes (`DynamicResourceAllocation` among them: DRA stays on, but a component that still names the gate will not start) and `PodGroupPreemptionPolicy`, merged into `GenericWorkload`; the removed `metrics.k8s.io/v1alpha1` and `apidiscovery.k8s.io/v2beta1` APIs; IPs and CIDRs that strict validation now rejects (leading zeros, `::ffff:` addresses, host bits set), with the canonical form; Pods that get no swap under `LimitedSwap`; and Jobs whose [gang scheduling](https://kubernetes.io/blog/2026/12/17/kubernetes-v1-38-workload-aware-scheduling/) the API server drops without an error because a gate or the `scheduling.k8s.io/v1beta1` API is off, or whose gang can never form (`minCount` above what the Job runs at once, a topology key no node carries). `--json`, and `--fail` exits 3 for CI; MCP reaches it through `run_command`. See [docs/KUBE-PREFLIGHT.md](docs/KUBE-PREFLIGHT.md).

### New: `fleetops recovery`, serving groups LeaderWorkerSet and Dynamo have stopped recovering

- **Find the multi-node and disaggregated serving groups their controllers have given up on, and the GPUs they leave idle.** [LeaderWorkerSet v1.0.0](https://github.com/kubernetes-sigs/lws/releases/tag/v1.0.0) stops recreating a group that used up `maxGroupRestarts` (`Degraded=True`, `ReplicaRestartBudgetExceeded`) until someone sets `leaderworkerset.sigs.k8s.io/recover=true` on the retained leader pod, and reports `GroupUnschedulable` when it cannot reschedule one; [Dynamo v1.8.0](https://docs.nvidia.com/dynamo/latest/reference/releases/v1-8-0) marks a graph `failed` with `component_crash_looping` and a component `Available=False` with `ContainerCrashLooping`. `fleetops recovery` reads LeaderWorkerSets, their pods and events, and Dynamo's graph and component deployments as kubectl writes them, and reports each stuck group worst first with its idle GPUs (every vendor's device plugin resource) and one action, the annotate command per retained leader pod included. Read-only: it never annotates. `--json` (`fleetops data import findings` reads it); MCP reaches it through `run_command`. See `fleetops/docs/RECOVERY.md`.

### New: `gpu-health metrics-lint` on AMD device-metrics-exporter: v1.4.0's renames and v1.5.4's high-resolution mode

- **Dashboards and alerts on AMD Instinct fleets are checked like the NVIDIA ones: a panel or alert that an exporter
  upgrade or setting blanked is found before anyone notices it is empty.** device-metrics-exporter
  [v1.4.0](https://instinct.docs.amd.com/projects/device-metrics-exporter/en/latest/releasenotes.html) renamed 17
  Prometheus series (XGMI neighbor counters to `gpu_xgmi_nbr_*`, three thermal-violation accumulators, and
  `pcie_nac_received_count` to `pcie_nack_received_count`); all 17 are in the rename map exactly as the release notes'
  table gives them. A new rule, `conditional`, covers series that are not renamed but go blank in some setups: in
  v1.5.4's high-resolution mode `gpu_afid_errors` and the `KFD_PROCESS_ID` label are not exported and the ECC totals
  have a known issue; from driver 6.14.14 `GPU_MMA_ACTIVITY`, `GPU_JPEG_ACTIVITY` and `GPU_VCN_ACTIVITY` are
  deprecated. With a scrape that lacks the series the finding is an error and names the likely reason; without one it
  is info or a warning. Closes the "Metric-rename lint" gap in [docs/AMD-PARITY.md](docs/AMD-PARITY.md). `--json`
  findings can carry `"rule": "conditional"`; nothing else in the output changes. See
  [gpu-health/docs/METRICS-LINT.md](gpu-health/docs/METRICS-LINT.md).

### New: gpu-health reads Huawei Ascend NPUs (NPU-Exporter)

- **`gpu-health` now recognizes MindCluster NPU-Exporter text (`npu_chip_info_*`) and normalizes it: AI Core utilization, HBM use and total (MB), temperature, power and the chip's error code**, which becomes the fault `ascend_err_<code>` (soft, default class, until the config names it). Mixed fleets with Ascend nodes now get health, risk and coverage for them instead of dropping the series. ECC, throttling, PCIe and HCCS/RoCE link counters are not read yet, and 310P cards (DDR memory) have no memory figures. See `gpu-health/docs/VENDORS.md`.

### Fixed: `gpu-health analyze --now` averaged samples from after the window into effective utilization and coverage
- **The report's "Effective utilization" tile and its telemetry-coverage table now count only samples inside the window that ends at `--now`, as health, risk and the per-job stats already did.** Before, they took every sample from the window's start onward, so a replay of an earlier week (`--now` before the last sample) averaged in what the GPUs did afterwards: two GPUs 80% busy up to `--now` and idle after it read 40% in the tile while the job-usage table said 80%, and a vendor whose nodes only started reporting after `--now` got a coverage row. Without `--now` the window ends at the last sample and nothing changes. No `--json` shape changes. Regression tests in `gpu-health/tests/summary-window.test.mjs`; design in [docs/design/2026-12-24-gpu-health-util-window.md](docs/design/2026-12-24-gpu-health-util-window.md).

### Fixed: `gpu-health accept check` no longer passes a node whose InfiniBand error counters were cleared during the runs
- **A port error counter that is lower after the runs than before now counts its after value, never a negative delta.** The kernel's counters only count up ([sysfs-class-infiniband](https://www.kernel.org/doc/Documentation/ABI/stable/sysfs-class-infiniband)), so one that went down was cleared between the snapshots (`perfquery -R`, a driver reload, a reboot); the check subtracted anyway, so `symbol_error` 100 → 40 became −60, the port total came out ≤ 0 and `ib-errors` said "no error counts during the runs" and passed, and a cleared counter could cancel out another counter's real errors. Such a port now lists the cleared counters under `reset` in `measured`, its counts are reported as a lower bound, and the check is at least `warn`. Regression tests in `gpu-health/tests/accept-ib-reset.test.mjs`; design in [docs/design/2026-12-21-ib-counter-reset.md](docs/design/2026-12-21-ib-counter-reset.md).
### Fixed: `gpu-health analyze` hung for good on a `partitions` config entry of 0 or below
- **A `partitions` list in the gpu-health config (`--config F`) with an entry that is not a number above 0 is now refused on every analysis: `error: config partitions must be GPU fractions above 0, such as [0.125, 0.25, 0.5, 1]; entry 1 is 0` (`{"error": …}` with `--json`), exit 1.** Before, the partition plan filled each GPU's free part with `while (left >= size) left -= size`, which never ends for a size of 0 or below, so `gpu-health analyze` (and `watch`, and fleetops `agent` and `optimize` through it) with `"partitions": [0, 0.25, 0.5, 1]` or `[-0.25, …]` printed nothing and never returned as soon as one job was right-sized onto a partition. Valid lists read as before; no `--json` shape change. Regression tests in `gpu-health/tests/partition-sizes.test.mjs`; design in [docs/design/2026-12-24-partition-sizes.md](docs/design/2026-12-24-partition-sizes.md).
### Fixed: `gpu-health analyze` moved a job onto a partition smaller than its need when `partitions` left out 1
- **A job right-sized to one GPU or less now goes onto the smallest configured partition that holds its need, and onto a whole GPU when none does, whatever the order of the config's `partitions` list.** Before, `rightSize` took the first entry that held the need, or the last entry when none did: with `"partitions": [0.125, 0.25, 0.5]` (the partition shapes alone, no 1) the demo's `embed-svc`, 4 GPUs needing 0.67 of one, was told "Fits a 0.5 GPU partition: move it there and free 3.50 GPU(s)" ($2,352/week) and packed into half a GPU in the partition plan; it now gets "1 GPU(s) cover the observed peak" ($2,016/week), as with the default list. A list written largest first (`[1, 0.5, 0.25, 0.125]`) never proposed a partition and now does; an entry above 1 no longer sizes a sub-GPU job to that many GPUs; and a `partitions` value that is not a list gets the config error instead of `sizes.find is not a function`. The default list sizes as before; no `--json` shape change. Regression tests in `gpu-health/tests/partition-fit.test.mjs`; design in [docs/design/2026-12-24-partition-fit.md](docs/design/2026-12-24-partition-fit.md).
### Fixed: `fleetops kernels --top` listed the wrong ops, exit 0, for a count it could not read
- **A `--top` that is not a whole number of 1 or more is now a usage error: exit 2, `fleetops kernels: --top …` on stderr, nothing on stdout (`{"error": …}` with `--json`).** Before, the value went straight into the cut of the ops furthest below roofline: `--top -3` dropped the 3 smallest of them from the end of the list, `--top abc` and `--top 0` dropped every one (with no other finding, the report said "every large op is near its roofline"), `--top 2.5` kept 2 and a bare `--top` kept 1. Usable values read as before. No `--json` shape changes. Regression tests in `fleetops/tests/kernels-top.test.mjs`; design in [docs/design/2026-12-23-kernels-top.md](docs/design/2026-12-23-kernels-top.md).
### Fixed: `aiinfra inference kv-tiers --bw-cpu` was read per replica, though its default and the usage are per GPU
- **`--bw-cpu` is now one GPU's PCIe bandwidth from host DRAM, scaled by `--tp` like the 25 GB/s default, so `--bw-cpu 25` plans what leaving it out plans.** The default was 25 GB/s × tp but a given value was used as the whole replica's, so at `--tp 4` passing the usage's own `--bw-cpu 25` cut DRAM bandwidth to a quarter: on the example trace (Llama 3.3 70B on 4 × H100, 64 GB of DRAM, 1 GB of HBM for KV) a token's DRAM load went from 3.3 µs to 13.1 µs and the mean TTFT saved from 601 ms to 477 ms. Plans at `--tp 1`, without `--bw-cpu`, or with `--bw-nvme`/`--bw-shared` (per replica, as their defaults) are unchanged; `--json` keeps its shape. Regression tests in `inference-ops/tests/kv-tiers-bw-cpu.test.mjs`; design in [docs/design/2026-12-23-kv-tiers-bw-cpu.md](docs/design/2026-12-23-kv-tiers-bw-cpu.md).

### New: `gpu-ledger import focus` reads GPU-hours from any provider's FOCUS export, bare metal included

- **GPU servers rented from Azure, OCI, a neocloud or through a FinOps platform now land in the ledger from their FOCUS
  cost-and-usage export, priced at what the bill says.** gpu-ledger read only AWS's CUR and Google Cloud's billing
  export. `gpu-ledger import focus --bill FILE[,FILE] --out usage.jsonl` keeps `Usage` rows in `Compute`, finds the GPU
  from `SkuPriceDetails.InstanceType` through the shared accelerator registry (or any registry-known instance type in
  `SkuPriceDetails`, Azure's `x_SkuDetails`, `ResourceType`, `SkuMeter`, `x_SkuMeterName`), counts `GpuCount` GPUs
  when the registry doesn't know the name (`--gpu-type INSTANCE=TYPE` types them), reads hour and GPU-hour units,
  prices at `EffectiveCost` (or `--cost billed`), and classes commitments and `Dynamic` pricing. The records feed
  `gpu-ledger report`, `insights`, `showback` and `focus` unchanged. See
  [gpu-ledger/docs/FOCUS-IMPORT.md](gpu-ledger/docs/FOCUS-IMPORT.md).
- **FOCUS 1.5's `Bare Metal` subcategory is counted, and shown apart.** FOCUS 1.5 (ratified 2026-12-03) moves
  bare-metal servers out of `Virtual Machines`, so a GPU-spend query filtered on `Virtual Machines` drops them; the
  import keeps every `Compute` subcategory and prints GPU-hours per subcategory. No `--json` output of an existing
  command changes; `import focus --json` adds a `summary`.

### Added: a check that Forge's risk scores are justified by history

- **`scripts/check-risk-profile.mjs` (`npm run check:risk-profile`) checks each score in Forge's risk profile against
  git history before anyone saves it as `.forge/risk-profile.yaml`.** It recounts every rule's reason at the commit
  the profile was proposed from, the way Forge counts, and names any count that differs. It also flags:
  - rules that match no file, or only generated skill copies;
  - rules whose code history is mostly `.mjs`, which Forge does not read;
  - scores in the wrong order: a rule scored above another of the same kind whose history is at least as risky on
    every count;
  - directories and files no rule covers that are at least as risky as a rule scored above the default.

  It also counts where the bug fixes landed after the proposal.

  On the current proposal, every reason reproduces. But Forge read 50 of 397 code files, and only 3 of the 182 bug-fix
  commits since then touched code it scores above the default. The Forge workflow runs it in a read-only job and adds
  the summary to the run's page; it never blocks. See [docs/FORGE-RISK-CHECK.md](docs/FORGE-RISK-CHECK.md).
- **Bug fixes are counted by evidence, not by the word "fix".** `scripts/commit-kind.mjs` weighs several signals,
  each recorded with its strength:
  - conventional types and leading verbs;
  - `Fixed` entries a commit adds to CHANGELOG.md along with code;
  - pull-request titles, read from merge commits;
  - compounds such as "fixed-length" and the fix-skew tool's name, left out;
  - release and docs-only commits, which are not fixes.

  On this repository it counts 194 fixes in the window where Forge's keyword counts 49. Forge's own counts still use
  the keyword, so its reasons reproduce.
- **An optional second opinion from [Kev](https://github.com/jaredpalmer/kev)**, an open decision model.
  `--kev URL` asks a Kev server, once per commit, what kind of change it is. `--labels F` keeps the answers, so later
  runs work offline with the same result. Kev decides only where no rule signal is strong, and every disagreement is
  listed. Without these flags nothing leaves the machine.

### Changed: `aiinfra inference dynamo-preflight` checks NVIDIA Dynamo v1.8.0 as released (GA 17 December 2026)

- **Dynamo v1.8.0 is GA, so its ledger entries are no longer marked upcoming, and the preflight now checks what the GA [release notes](https://docs.nvidia.com/dynamo/latest/reference/releases/v1-8-0) and [ledger](https://docs.nvidia.com/dynamo/reference/releases/deprecations) added:** SGLang workers that still pass `--enable-dp-attention` (SGLang 1.0.0 removed it; error), `--connector kvbm` and a vLLM `DynamoConnector` in `--kv-transfer-config` (KVBM removed; error), `mistral` tool-call and reasoning parsers that now map to `mistral_4` and reject pre-v11 tokenizers, a frontend's `--default-chat-template-kwargs` that now reaches every backend, a standalone KV indexer without `--idempotent-stores` next to SGLang event sources (repeated stores are refcounted by default), the KV router's new 0.75 host-cache weight, the frontend's request-encoding defaults with the switches that restore them, and graphs whose crash-looping components now report `failed` instead of `pending`. The lowercase-hex `worker_id` labels moved to v1.9.0, where the ledger lists them. `--json` output keeps its shape; `upcoming` is now true only for v1.9.0. See `inference-ops/docs/dynamo-preflight.md`.

### Fixed: gpu-ledger unallocated capacity counts only the work inside each capacity entry's own from–to

- **A capacity file whose entries carry `from`/`to` (a cluster that grew from 8 to 16 H100s on the 16th) now reports each period's own unallocated GPU-hours.** Every allocation in the ledger's window was counted against every entry, whatever its period: with 8 GPUs busy only before the 16th, the 16 GPUs after it showed 50% allocated (2,880 of 5,760 GPU-h free, not 5,760), the insight halved the unallocated cost, and a job that ran all month against capacity listed only for the second half was flagged as 2× "the capacity given". Each entry now takes only the GPU-seconds of each row inside its own period, as commitments already did; entries without `from`/`to` read as before. No `--json` shape changes. Regression tests in `gpu-ledger/tests/capacity-window.test.mjs`; design in [docs/design/2026-12-24-ledger-capacity-window.md](docs/design/2026-12-24-ledger-capacity-window.md).

### New: Huawei Ascend and Hygon DCU nodes recognized across the tools

- **The accelerator registry now knows Huawei Ascend (910, 910B, 910C, 950, 310P) and Hygon DCUs (Z100, BW1100): vendor, kind, Kubernetes resource (`huawei.com/Ascend910`, HAMi's `hygon.com/dcunum`), node labels, telemetry tools and, for Ascend, the vllm-ascend image.** Fleet inventory, power and bills that see these SKUs now name the vendor instead of dropping them. They are recognized, not sized: no complete spec sheet is recorded, so the Inference Sizer and FleetScope don't offer them yet. See `inference-sizer/src/accelerators.js`.

### New: `aiinfra inference litellm-preflight`, LiteLLM v1.114 across a gateway's config, images and keys

- **Before a LiteLLM proxy moves to [v1.114.0](https://docs.litellm.ai/release_notes/v1.114.0/v1-114-0), see what stops
  it at startup, who gets refused, and what now costs more.** The command reads the proxy `config.yaml` (as a file or a
  ConfigMap), the workloads on a LiteLLM image, the Dockerfiles, requirements or install scripts that build an in-house
  image, and key, team, user and customer exports from the admin API. It checks only components older than 1.114, from
  their image tag or `litellm==X` pin. Blocking: a plain `litellm` requirement (the proxy extra now installs
  `meteorjson`), and keys and teams that can reach a `fal_ai` model without `allowed_passthrough_routes`. Also checked:
  `gpt-sol-latest`/`gpt-astra-latest` billing as GPT-6.2, access and limits set on `-latest` aliases, Claude Code's high
  default effort, Claude 5 and Azure deployments without `drop_params`, per-caller exact caching, custom auth
  allowlists, pass-through `auth: "true"`, stdio MCP keys, `model_max_budget` without a license, `/audit` roles, the
  fail-fast database pool, and the `LiteLLM_DailyTeamSpend` migration lock. Also an MCP tool
  (`inference_litellm_preflight`). See [inference-ops/docs/litellm-preflight.md](inference-ops/docs/litellm-preflight.md).

## 0.8.1 (2026-12-21)

Fixes on top of 0.8.0. `aiinfra preflight` and `aiinfra inference cuda-preflight` read empty node affinity terms and
`matchFields` as the Kubernetes scheduler does, and fleetops reads NVSentinel v1.37.0's escalation ladders. The weekly
format check's drift (#262) is refreshed, and the weekly catalog check's new repos (#266) are reviewed. fleetops log
records from NVSentinel can carry `escalationActions`; no other `--json` changes.

### Changed: upstream formats refreshed (#262)

- **NVSentinel v1.37.0: an event that recommends `USE_ESCALATION_LADDER` (28) now reads as the first action in its
  `escalationActions`, and the log record keeps the whole ladder (`escalationActions`).** v1.37.0's health-event proto
  says components that read an event's action read the first entry; before, such an event read as `USE_ESCALATION_LADDER`
  (or `28`), not as the action NVSentinel takes first. The adapter and the weekly format check now follow v1.37.0; every
  other field the adapter reads is unchanged.
- **The pinned vLLM metric names (vLLM main at 245d1fc) add the four CUDA-graph step metrics**
  (`vllm:cudagraph_step_tokens_*`, `vllm:cudagraph_padding_tokens_total`); nothing the queries read changed. **The
  vendored KServe LLMInferenceService v1alpha2 schema is from master at 3638f67**; the shipped manifests and canary
  weights still fit. The format check reports every format ok.

### Changed: this week's catalog check reviewed (#266)

- No catalog model differs from its config.json. The five new repos it listed are reviewed and left out, with why, in
  `scripts/check-catalog.mjs`: NVIDIA Nemotron 3.5 Bolt E2B (Gemma 4 E2B post-trained, so per-layer embeddings the sizer
  has no field for), Google's gmr-v4, gnm-v4 and glr-v4 (3D face and landmark vision models), and Tencent's
  Qwen4-35B-A3B-DSpine2-b8 (a speculative-decoding draft). The five Meta models the check couldn't read are gated: the
  weekly workflow needs an `HF_TOKEN` from an account that accepted their licences.
- **Release notes for a patch release:** the release test no longer requires a `### New` section; any section will do.

### Fixed: `aiinfra preflight` reads empty node affinity terms and `matchFields` as the scheduler does

- **`aiinfra preflight` no longer says the node agent reaches nodes that Kubernetes would not schedule it on.** A required node affinity term with no `matchExpressions` and no `matchFields` was read as matching every node, but the Kubernetes API reference says a null or empty `nodeSelectorTerm` matches no objects; and a term's `matchFields` (`metadata.name In [...]`, the one node field the scheduler reads) were ignored, so a node agent pinned to one node was said to reach them all. Both are now read as the scheduler reads them (`k8s.io/component-helpers` `scheduling/corev1/nodeaffinity`), and the node agent values it prints keep a term's `matchFields`. Regression tests in `tests/preflight-node-terms.test.mjs`.

### Fixed: `aiinfra inference cuda-preflight` reads empty node affinity terms and `matchFields` as the scheduler does
- **An engine whose required node affinity has only empty terms is no longer checked against every GPU node, and one pinned by `matchFields` is checked only on the nodes it names.** A `nodeSelectorTerm` with no `matchExpressions` and no `matchFields` was read as matching every node, but the [Kubernetes API reference](https://kubernetes.io/docs/reference/kubernetes-api/core/pod-v1/#NodeAffinity) says "A null or empty node selector term matches no objects", so such an engine (on the example fleet: `blocker`, 6 nodes) is now scheduled nowhere (`unknown`, 0 nodes) with a note saying why. A term's `matchFields` (`metadata.name` `In` or `NotIn`, one value, as `k8s.io/component-helpers` `scheduling/corev1/nodeaffinity` reads them) made the whole affinity unevaluable, so every GPU node was counted and an engine pinned to the H100 nodes by name was reported blocked by the V100 and A100 it never runs on; they are now evaluated. Regression tests in `inference-ops/tests/cuda-preflight-node-terms.test.mjs`.

## 0.8.0 (2026-12-21)

Ready for a security review and a pilot. fleetops and Studio sign in through your identity provider (OIDC); images and
binaries are signed with cosign; every network call the package can make is listed in docs/DATA-FLOW.md and checked
against the code; and the installer has a scan, a plan and a preflight before anything is installed. ClusterProof turns
a GPU cluster's promises into a checked contract and hash-chained evidence, and `gpu-health accept` checks a node before
it joins. Also new: one read-only query layer for agents (`aiinfra query`, Infrascry, Ask), the Hybrid Inference
Review (`aiinfra review`), a per-tenant SLA report, findings as OpenTelemetry and Datadog metrics, reviewable store
migrations, host CPU sizing, more chips (Gaudi 2 and 3, Trainium2 and 3, Inferentia2, SambaNova SN40L and SN50,
Crescent Island) with one trace replayed on every vendor's chip, and many fixes.

`--json` changes: `sizer plan` and `sizer compare` add `weightCoverage` and the host CPU sizing; `ledger report` adds
`sm` and `busyFromGpuUtil` to its coverage; `fleetops query run` rows can carry `region`. The fleetops store keeps a
format manifest (`fleetops-store.json`); stores from 0.7.0 and earlier read as format 1 and upgrade with
`fleetops data migrate`. The npm package's size cap is 3.5 MB.

### New: sign in to fleetops and Studio with your identity provider (OIDC)

- **`fleetops serve --oidc FILE` lets people sign in through Okta, Google, Entra ID, Keycloak or any OpenID Connect provider** (Authorization Code with PKCE; Node's own crypto, no dependency). Their groups map to the existing roles and tenant scopes, and they get a sealed, HttpOnly, SameSite=Lax session cookie. `/auth/login`, `/auth/logout` and `/auth/me` are new. `fleetops serve` now also serves Studio and Infrascry at `/studio/` and `/infrascry/`, and Studio offers Sign in when the server it runs on asks for one. The ID token checks are signature (RS256 or ES256 from the provider's JWKS, refreshed on an unknown `kid`), issuer, audience, expiry with a bounded clock skew, and nonce; `alg: none` and HS* are refused. A cookie-authenticated request that changes something must come from the server's own origin. Off by default: bearer tokens work exactly as before, with OIDC on or off. Helm: `fleetops.oidc.enabled` and `existingSecret`. CI signs in end to end against a test provider running in the test; a real Okta or Google tenant is not validated yet (the steps are in [fleetops/docs/OIDC.md](fleetops/docs/OIDC.md)). Backlog AIT-06; design in [docs/design/2026-12-21-oidc-login.md](docs/design/2026-12-21-oidc-login.md).

### New: NVIDIA Dynamo 1.8 on the hybrid timeline

- **`aiinfra hybrid dynamo` follows one request across an NVIDIA Dynamo site and a vLLM or llm-d site (AMD, Intel) on one clock.** It reads Dynamo's request trace files (`DYN_REQUEST_TRACE`, `dynamo.request.trace.v1`, `.jsonl.gz` segments too) and OTLP traces from every site, joins them on the caller's `x-request-id` (Dynamo's `x_request_id`; `http.request.header.x-request-id` elsewhere), corrects clock skew with the same estimate as `fix-skew`, and reports each request's queue, prefill, estimated KV transfer and decode by site, with where the time went adding up to wall time. `--metrics` adds Dynamo and vLLM aggregates (OTLP/JSON or Prometheus text). Tested on synthetic data only; not yet run on a real Dynamo deployment. See [hybrid-tracing/docs/DYNAMO.md](hybrid-tracing/docs/DYNAMO.md).
### Fixed: `aiinfra fix-skew` ignored `--flag=value`, misspelt flags, and the first trace file after a flag
- **`aiinfra fix-skew` now reads its arguments with Node's own parser.** `--ref-site=neocloud` was dropped without a word, so the offsets were anchored on `onprem`; a misspelt flag such as `--refsite neocloud` was ignored the same way; and a flag that takes no value, such as `--json` or `--dry-run`, took the next argument as its value, so `fix-skew --json a.jsonl b.jsonl` corrected `b.jsonl` alone and `fix-skew --dry-run a.jsonl` stopped at the usage line. Both spellings of each option now work, an unknown flag or a bad `--min-correction-ns` exits 2 with the usage, `--help` prints it and exits 0, and `--demo N` still sets the request count. No `--json` changes.
### Fixed: `aiinfra hybrid lint` reported a resource attribute that `ignore_keys` names
- **A key listed in the rules file's `ignore_keys` is now skipped on resources as it already was on spans.** A resource's `enduser.id`, `user.id`, `user.email` or other end-user key was still reported as `privacy/user-id` after the rules file listed it, so `aiinfra hybrid lint --fail --strict` exited 3 on a trace whose owner had accepted that attribute, while the same key on a span was skipped. Other user keys on the resource are still reported; no `--json` changes. Regression tests in `hybrid-tracing/tests/lint-resource-ignore-keys.test.mjs`; design in [docs/design/2026-12-24-lint-resource-ignore-keys.md](docs/design/2026-12-24-lint-resource-ignore-keys.md).
### Fixed: `aiinfra hybrid`, `fix-skew` and `skew-corrector` refused JSON files saved with a byte order mark
- **A JSON file that starts with a UTF-8 byte order mark now reads the same as one without, in `aiinfra hybrid` (`--input`, `--sites`, `--rules`, `--known`, a `.json` `--config`), `aiinfra fix-skew --known` and the skew-corrector's `--known`/`SKEW_KNOWN`.** Windows PowerShell 5.1's `-Encoding UTF8` and Notepad's "UTF-8 with BOM" write one; [RFC 8259 section 8.1](https://www.rfc-editor.org/rfc/rfc8259#section-8.1) lets a parser ignore it, but `JSON.parse` does not, so `hybrid doctor` and `dynamo --known` stopped with "Unexpected token", and `hybrid ttft-timeout` took a BOM'd OTLP export for a records file and failed with "expected a list of attempts". A file that still can't be parsed is named in the error, and a bad `--known` file is now a usage error (exit 2) in `fix-skew`, where it was a stack trace with exit 1 (which means "violations remain"), and in the skew-corrector. No `--json` changes. Regression tests in `hybrid-tracing/tests/read-json-bom.test.mjs`; design in [docs/design/2026-12-22-json-bom.md](docs/design/2026-12-22-json-bom.md).
### Fixed: a `--known` clock offset that is not a number became a measured 0, or a crash
- **`aiinfra fix-skew --known`, `aiinfra hybrid dynamo --known` and the skew-corrector's `--known`/`SKEW_KNOWN` now refuse an offset that is not a number of nanoseconds, naming the machine and the value: exit 2 in `fix-skew` and the skew-corrector, `hybrid dynamo: --known FILE: …` (exit 1) in `hybrid`.** Before, `null`, `""` or `false` became a measured offset of 0, so the machine was left as recorded while the report said "measured" (`hybrid dynamo` on the example: `dyn-pf-1 measured 0 ms` instead of `3 ms`, exit 0); `"3ms"` became NaN, so `fix-skew` printed a `RangeError` stack trace with exit 1 (its code for "violations remain"), `hybrid dynamo` stopped with "The number NaN cannot be converted to a BigInt", and the skew-corrector started and then refused every request carrying that machine's spans with a 400. A numeric string (`"3000000"`) reads as the number. No `--json` changes. Regression tests in `hybrid-tracing/tests/skew-known-offsets.test.mjs`; design in [docs/design/2026-12-23-skew-known-offsets.md](docs/design/2026-12-23-skew-known-offsets.md).
### Fixed: `aiinfra preflight` reads Gt and Lt node affinity as the scheduler does

- **`aiinfra preflight` no longer says the node agent reaches a node that Kubernetes would not schedule it on.** A `Gt` or `Lt` term in the node agent's required node affinity was compared with JavaScript `Number()`, so a label value such as `580.95`, `0x244`, `1e3` or an empty string counted as a number. It now parses the label and the one requirement value as base-10 64-bit integers, as Kubernetes does (`labels.Requirement.Matches` in k8s.io/apimachinery); a missing label, a value that does not parse, or other than one requirement value is no match. Regression tests in `tests/preflight-affinity-int.test.mjs`.

### Fixed: an extra GPU when headroom lands on a whole batch (Inference Sizer)

- **Peak load plus headroom no longer rounds up to one more instance when it lands exactly on what the instances hold.** 1,600 sessions with 12% headroom is 1,792 streams, seven B200s at 256 sequences each; the sizer computed `1600 × 1.12` = 1792.0000000000002 and sized eight GPUs, two nodes with the N+1 spare. Headroom is now applied as `× (100 + headroom) / 100`, exact for whole numbers.
### Fixed: `fleetops serving capacity` and `fit` on part of a node kept a spare per serving GPU, not one spare instance (Inference Sizer)
- **With `--gpus` below one node's worth, the production answer now keeps one spare instance of the largest layout, as the Sizer's N+1 does, instead of doubling every serving GPU.** 4 H100s for Llama 3.1 8B carried 2 one-GPU instances (27.8 req/s) and 7 carried 3 (41.8 req/s), while one node of 8 carries 7 and a spare (97.5 req/s); they now carry 3 (41.8 req/s) and 6 (83.5 req/s). One GPU says it needs 2 GPUs with the N+1 spare, not "1 node". The edge answer and `--nodes` are unchanged ([design](docs/design/2026-12-24-fit-part-node-spare.md)).

### Added: Forge in shadow mode

- **Pull requests are scored by [Forge](https://github.com/hardikashah-eng/Forge) in shadow mode** (`.github/workflows/forge-shadow.yml`, `.forge/policy.yaml`): a scorecard comment and an always-green status, nothing blocked. `.forge/risk-profile.proposed.yaml` is Forge's draft risk profile for review; it has no effect until saved as `.forge/risk-profile.yaml`. Forge doesn't score JavaScript yet, so most PRs here show as unscored.

### New: node acceptance (`gpu-health accept`)

- **`gpu-health accept plan` lists the commands that accept one NVIDIA or AMD node, and `accept check DIR` turns their outputs into pass, warn, fail, missing or unchecked per check and a verdict per node.** The plan (a dry run; it never runs anything) covers DCGM level 3 and 4 or the ROCm Validation Suite (GPUP, PEQT, PBQT, GST, IET, MEM), the nccl-tests or rccl-tests all-reduce sweep, `ibstat` and port error counters before and after, the kernel log and, for AMD, PCIe link, boot arguments and host memory, following AMD's MI300X Customer Acceptance Guide. Thresholds carry their source: AMD's published numbers (304 GB/s all-reduce on MI300X), the accelerator catalog, or the config; where no public number exists (NVIDIA all-reduce) the check stays `unchecked` until you set one. The `--json` result has a stable schema with each input's SHA-256, for the signed certificate that comes next. Tested on synthetic H100 and MI300X fixtures only; not run on a real node, and not yet checked against a neocloud's own acceptance checklist. See [gpu-health/docs/ACCEPTANCE.md](gpu-health/docs/ACCEPTANCE.md).

### Fixed: `gpu-health analyze --now` named stragglers from step timings after the window, and missed the window's own
- **Straggler detection from `--steps` now reads only the step records inside the report window that ends at `--now`, as the per-job stats and health already do.** It took each rank's last 50 steps in the whole file, with no time bound, so replaying an earlier week from a longer step export judged the ranks on what they did after `--now`: a rank that slowed down only after `--now` was named a straggler of that week, with a `swap-at-checkpoint` saving and a `deep-diag-next-boundary` action on its GPU, and a rank that was slow all through the window but ran at speed afterwards (swapped, say) was missed. Without `--now` the window ends at the last sample, so a run changes only where the step file reaches outside it: a job whose steps all end before the window (`--days`, default 7) is no longer named, and steps timed after the last sample are left out. A step record with no numeric `t` is still counted. No `--json` shape changes. Regression tests in `gpu-health/tests/straggler-window.test.mjs`; design in [docs/design/2026-12-24-gpu-health-straggler-window.md](docs/design/2026-12-24-gpu-health-straggler-window.md).

### Fixed: trying it from npm

- **`aiinfra up vm` now installs the single-machine hub from the npm package.** It used to stop and ask for a clone of the repository, since it built the images from source; from npm it now pulls the published images (`ghcr.io/hardikashah-eng/aiinfratools-{fleetops,web}:<version>`), and a clone still builds them (`--image-tag TAG` pulls in a clone too). Tokens and settings move out of npm's cache to `~/.aiinfratools/compose` (a clone keeps `fleetops/deploy/compose`); `up`, `down`, `check.sh` and `doctor` all read the same place. When the pull fails, images already on the machine are used (air-gapped hosts that loaded them), and the error names the hosts to allow (ghcr.io, pkg-containers.githubusercontent.com, docker.io). A Grafana that fails only because it can't download its plugin from grafana.com no longer fails the install: fleetops and the pages stay up, and the warning says how to fix it. `scan` no longer tells npm users to clone.
- **The npm package's size cap is 3.5 MB (was 3 MB),** and the build-only page templates (`index.src.html`) are left out of it. The package had reached 2.98 MB, mostly the built pages and the gzipped Philly trace the loop demo ships with.
- **New: `aiinfra down TARGET`** undoes `aiinfra up` without a path into `node_modules`; `aiinfra plan` names it as the undo.
- **`aiinfra assess ~/.claude/projects` on a machine without Claude Code** said only `ENOENT`; every harness-ledger command that reads paths now says which path is missing and what to try (`--demo`, or OpenTelemetry, OpenInference, Langfuse or LiteLLM exports).
### Fixed: `aiinfra doctor` checked the default fleetops when given `--url=URL`, `--token=T` or `--namespace=NS`
- **`aiinfra doctor` now reads `--url=URL`, `--token=T` and `--namespace=NS` as `--url URL`, `--token T` and `--namespace NS`, and refuses a flag it doesn't know, a value flag with no value, a value on `--json`, `--k8s` or `--help`, a flag given twice and a bare argument.** The `=` spellings were never found, so `aiinfra doctor --url=https://hub --token=T` checked `http://127.0.0.1:9400` with the local tokens file instead, and `--k8s --namespace=prod` read the token Secret (and port-forwarded to the Service) in namespace `aiinfratools`: either way a verdict on a fleetops other than the one named. A misspelt flag (`--tokne`), a bare URL and `--url` with nothing after it were dropped the same way. Each now exits 2 naming the flag, with the usage, on doctor's own error line (exit 1 still means something is broken); `--help` and `-h` still print the usage. Commands spelt as before, and the ones `aiinfra up`, `aiinfra scan` and the deploy page write, read as before; no `--json` changes. Regression tests in `tests/doctor-args.test.mjs`; design in [docs/design/2026-12-22-doctor-args.md](docs/design/2026-12-22-doctor-args.md).
### Fixed: spillover plans restarted on-demand replicas at the end of every minimum run

- **`aiinfra inference spill` stopped an on-demand cloud replica as soon as its minimum run ended and started a fresh one in the same interval, even under steady overflow.** Every restart was counted as a new start and served nothing for `startup_min`, so that share went to the API: on the example (`examples/spill-demand.csv`), the cheapest plan's API cost was $1,721 a year instead of $1,275, and four hours of steady overflow showed 8 starts instead of 2. A replica past its minimum run now keeps running while it is still needed.
### Fixed: spillover plans let a cloud replica serve before its startup ended at points shorter than the startup
- **`aiinfra inference spill` now keeps a started on-demand replica idle until `startup_min` has passed, across as many demand intervals as that takes.** Only the interval a replica started in lost its startup; from the next interval on it served in full, so at points shorter than the startup (the 5-minute points `inference-ops/docs/spill.md` suggests for short peaks, with the example's 8-minute startup) the API carried less and the plan looked cheaper the finer the points. On the example week (`examples/spill-demand.csv`) at 1-minute points, the cheapest plan's API cost was $1,221 a year instead of $2,444 (11,090 requests a week sent to the API instead of 22,195); 20 req/s of overflow behind an 8-minute startup now sends 9,600 requests to the API at any point spacing, where 5-minute points sent 6,000 and 1-minute points 1,200. Hourly points and startups shorter than the interval are unchanged, and no `--json` shape changes. Regression tests in `inference-ops/tests/spill-long-startup.test.mjs`; design in [docs/design/2026-12-24-spill-long-startup.md](docs/design/2026-12-24-spill-long-startup.md).
### Fixed: spillover plans read epoch-second times as milliseconds
- **`aiinfra inference spill` now reads a demand series timed in epoch seconds, as a Prometheus export writes it, as seconds.** Every numeric time above 1e6 was taken for epoch milliseconds, so hourly points in epoch seconds became 0.001 h steps: a week of demand read as 0 h, an on-demand replica's one-hour minimum run billed for the whole series and its startup took every interval it started in, and the plan picked the wrong strategy. On the example week (`examples/spill-demand.csv`) with its ISO times written as epoch seconds, the cheapest plan was overflow to the API at $69,082 a year, against on-demand H100s at $19,972 with ISO times, and one more on-prem replica was said to save $59,115 a year instead of $17,348. Times from 1e11 up are still epoch milliseconds (ISO dates parse to them), above 1e6 now epoch seconds (the cut `hybrid-tracing/src/token-limits.mjs` uses), and below that hours, as before; no `--json` shape changes. Regression tests in `inference-ops/tests/spill-epoch-seconds.test.mjs`; design in [docs/design/2026-12-22-spill-epoch-seconds.md](docs/design/2026-12-22-spill-epoch-seconds.md).
### Fixed: `aiinfra inference coldstart` planned on a site field it could not read, exit 0
- **A `--sites` field the plan can't use is now exit 2 naming the site and the field (`error: --sites: site b: kind takes onprem or cloud (got "on-prem")`), not a plan on a wrong value.** The site list went straight into the arithmetic: a quoted number (`node_ready_s: "240"`) was glued onto the stage sum as text, so the cold start read "ready in –" and was never picked; `image_cached: no`, `off` or `"false"` was a non-empty string and so true, which dropped the image pull; `kind: on-prem` was shown as "(on-prem)" but planned as a cloud site, with a node to provision and an image to pull; a blank field (`node_ready_s:`) became null and counted 0 instead of its default; and `gpus: 0` or a 0 bandwidth made a stage take forever. Now a quoted number reads as the number, `yes`/`no`/`on`/`off` read as YAML 1.1 reads them, a blank field takes its default, and `kind` other than `onprem` or `cloud`, `gpus` that isn't a whole number of 1 or more, a bandwidth (other than `peer_gbps`, where 0 means no peer path) that isn't above 0, or a negative time, size or price is refused. Sites whose fields are already numbers, true or false and a known kind plan as before (the example's output is unchanged); no `--json` shape changes. `inference-ops/src/coldstart.mjs`; regression tests in `inference-ops/tests/coldstart-site-fields.test.mjs`; design in [docs/design/2026-12-23-coldstart-site-fields.md](docs/design/2026-12-23-coldstart-site-fields.md).

### New: AMD parity audit, and AMD telemetry kept on fleetops' live and pull paths

- **Every neocloud feature is now checked on MI300X and MI355X fixtures** ([docs/AMD-PARITY.md](docs/AMD-PARITY.md), enforced by `tests/amd-parity.test.mjs`, with a check that fails on any new NVIDIA-only source). The audit found that `fleetops serve` (remote_write, OTLP) and `fleetops pull` dropped most AMD series (socket power, thermal violations, ECC, total VRAM, clocks), so an MI355X with an uncorrectable ECC error looked healthy there; series are now routed by every metric the vendor profiles map, the pull query is built from those profiles (SambaNova, Gaudi and Neuron too), and the straggler diagnosis names amd-smi and rvs on AMD. Fixtures only; no AMD hardware was used.
### Fixed: `fleetops pull` sent a `--header` without a colon under a cut-off name, and kept only the last `--header`
- **A `--header` for `--prom`/`--loki` (`pull`, `backtest`, `gameday`, `agent`, `serve --agent`) with no colon, no name before it, a name that is not an HTTP token ([RFC 9110 §5.6.2](https://www.rfc-editor.org/rfc/rfc9110#section-5.6.2)) or no argument at all is now a usage error (exit 2) before anything is pulled, and `--header` may repeat.** `--header Authorization` became the header `Authorizatio: Authorization`, since the name was cut at `indexOf(':')` = -1; a repeated `--header` (say `Authorization` plus Loki's `X-Scope-OrgID`) kept only the last one. A value still keeps its colons (`Bearer a:b`). No `--json` changes. Regression tests in `fleetops/tests/header-flag.test.mjs`. ([design](docs/design/2026-12-23-fleetops-header-flag.md))

### New: one trace on every vendor's chip

- **`fleetscope vendors` replays the same traffic with NVIDIA, AMD and Intel chips on a graph's pools and compares cost and latency side by side.** Each chip is sized to the same SLO target (default) or keeps the drawn GPU count (`--hold gpus`); it reports SLO attainment, TTFT and TPOT p50/p99, throughput, peak GPUs, $/hour and $ per million output tokens, the first bottleneck and where each chip's figures come from (spec-sheet, estimated, calibrated), and names the cheapest chip that meets the SLO. `--price CHIP=USD` replaces placeholder prices, `-o` writes the pick's graph. Tested on synthetic traces only; uncalibrated. See [fleetscope/docs/VENDORS.md](fleetscope/docs/VENDORS.md).
### Fixed: Langfuse tool calls from the Vercel AI SDK

- **harness-ledger now reads Langfuse tool calls in the Vercel AI SDK shape (`toolCallId`, `toolName`, `args`, or `input` in AI SDK 5).** It read only OpenAI's `id`, `name` and `arguments`, so every such call had no name and hashed as empty arguments: any two calls in a session were reported as a `repeated-tool-call` with a made-up cost, and TOOL observations never attached to the call that asked for them.

### New: store upgrades you can review before they run (`fleetops data migrate --plan`)

- **A fleetops store's manifest (`fleetops-store.json`) now keeps the migrations applied to it beside its format, and `fleetops data migrate --plan` shows, per migration and record kind, how many day files and records an upgrade would change before `--apply` touches anything.** `--apply` rewrites only the day files that change (each written beside the old one and renamed over it; Parquet day folders moved aside first), copies the originals to `.migrate-backup/` (`--backup DIR`, `--no-backup`), and resumes where it stopped after a crash; the store and its `keep/` and `rollup-N/` sub-stores are migrated together. Every other command refuses a store that is half migrated or written by a newer fleetops, and names the pending migrations for an older one. New migration 2 → 3: `metric` records imported with the first OpenRCA importer (d603f6f) carried their series as `name`, which `rca localize` skipped or merged; they now read as `metric`. Agents can run the plan through MCP's `run_command`; `--apply` is refused there. `--json` output has a schema (`schemas/fleetops.data.migrate.schema.json`). Tested on the demo fleet written as formats 1 and 2 (every day file byte-identical after the upgrade), a committed format 2 store, and runs stopped part-way; the Parquet backend's test runs only where DuckDB is installed (CI), and no real fleet's store or Helm upgrade is validated yet (AIT-12). Backlog AIT-11; see [fleetops/docs/UPGRADES.md](fleetops/docs/UPGRADES.md) and [docs/design/2026-12-21-store-migrations.md](docs/design/2026-12-21-store-migrations.md).

### Fixed: `fleetops data rollup` left the day it ran in with only the hours before the run
- **The newest day already rolled up is now rolled up again on the next run, so its minute and hour rollups cover the whole day before `fleetops data compact --apply` drops its raw samples.** The nightly retention CronJob (`fleetops/deploy/fleetops.yaml`, and the Helm chart's default `retention.schedule`) runs `data rollup` at 03:17, which rolled up only that UTC day's samples up to then; every later run skipped the day as already done, and once `compact` dropped the raw day the rest of it (about 20 hours of device samples a day) was in no rollup. Older days are not rolled up again (they had ended when they were rolled up), and a rolled-up day whose raw samples are already gone keeps its rollup. Each run now rolls up one more day than before, the newest. No `--json` shape changes. See [docs/design/2026-12-24-rollup-partial-day.md](docs/design/2026-12-24-rollup-partial-day.md).

### Changed: upstream formats refreshed (#212)

- **The vendored Argo Rollouts v1.11.0 and KServe LLMInferenceService (master at 56c0154) schemas replace the older copies**, and the NVSentinel adapter is now checked against v1.36.0, whose health-event proto and event exporter are unchanged from v1.35.0. The shipped manifests pass the new schemas, and the weekly format check is all `ok` again.
### Fixed: repairs that failed their re-test in `gpu-health flakiness`

- **A repair whose re-test diag failed now counts as not holding in "Do repairs hold?"**, even when the next ladder step fixes the GPU. Before, a GPU-reset that failed its diag and needed a node reboot was reported as held, so the "rarely holds: go straight to the next step" verdict missed the very repairs it is for. A second failed diag in `remediate` is now recorded in the history too.
### Fixed: `gpu-health flakiness` said "no group fails at twice the fleet rate" whatever threshold it flagged at
- **The Markdown report's line for no flagged cluster now names the threshold it used: `No group fails at 2× the fleet rate or more with failures on at least 3 GPUs`, from `flakiness.cohortRatio` and `cohortMinDevices`, as the HTML page already did.** It always read "twice the fleet rate", so a `--config` with `cohortRatio: 3` printed it over a node failing at 2.6× the fleet rate, and the default printed it over a single GPU failing at 4× (one GPU is under the 3-GPU floor the line left out). Flagging itself, the HTML and `--json` are unchanged. See [docs/design/2026-12-24-flakiness-cohort-text.md](docs/design/2026-12-24-flakiness-cohort-text.md).
### Fixed: `gpu-health serve` drew a flakiness window that ends before it starts (`/api/flakiness?days=-5`)
- **`GET /api/flakiness?days=N` on the approval server now takes whole days from 1 to 3650 and answers anything else with a 400 that names `days`.** The value went to the report unchecked: `days=-5` answered 200 with a window ending five days before it began and no exits, `days=0.5` a 400 "Cannot read properties of undefined" once a GPU had left service that day, and `days=abc` or `days=0` the 60-day default as if it had been asked for. No `days` (or an empty one) still means `flakiness.windowDays`; whole days in range answer as before; no `--json` changes. `gpu-health flakiness --days` on the CLI is not changed yet. Regression tests in `gpu-health/tests/flakiness-window-days.test.mjs`; design in [docs/design/2026-12-23-flakiness-window-days.md](docs/design/2026-12-23-flakiness-window-days.md).
### Fixed: gpu-health dropped `--flag=value` and misspelt flags without a word
- **`gpu-health` (`aiinfra gpu-health`) now reads `--state=DIR` as `--state DIR`, refuses a flag it doesn't know and a value flag with no value, and never lets `--json`, `--fail`, `--live` or another flag without a value take the next argument.** `--state=DIR` was stored under the name `state=DIR` and never read, so `actions list --state=DIR` made an empty `./gpu-health-state` and said "no actions" (and `actions approve ID --state=DIR` said "no action ID"), `actions approve ID --by=NAME` stopped with "approver name required (--by)"; `--scrape=F` was skipped by `metrics-lint` and `collectors`; a misspelt flag (`--stat`) or a flag with its value missing was dropped the same way; and `gpu-health --json actions list` lost its command. Each of these now exits 2 naming the flag (one JSON error object under `--json`); a value keeps every `=` after the first; `--scrape` may still repeat. Commands spelt as before read as before; no `--json` changes. Regression tests in `gpu-health/tests/cli-args.test.mjs`; design in [docs/design/2026-12-22-gpu-health-cli-args.md](docs/design/2026-12-22-gpu-health-cli-args.md).
### Fixed: `gpu-health watch` logged "0 samples" when an exporter URL answered 404
- **A scrape that fails now says why, by URL: `scrape http://n1:9400/metric: HTTP 404 Not Found: check the path (exporters serve /metrics)`, `HTTP 503 Service Unavailable`, `connection refused: nothing listens on that port`, `host not found` or `no answer in 10 s`.** The scrape read the body of any answer without checking its status, so a wrong path or port answered with a text page that parsed as zero samples: a first run stopped with a bare "error: no samples", and a running watch logged "0 samples" every interval while its GPUs went stale. A refused connection said only "fetch failed". The status line now counts failed scrapes (`12 samples (1 of 2 scrapes failed) · …`), an exporter that answers with no GPU metrics is called out, and an entry that is not an http(s) URL stops `watch` before the first scrape (exit 2). URLs in these messages are shown without `user:password`, query or fragment; before, the whole URL was printed, and fetch refused a URL with `user:password@` in it, which is now sent as Basic auth. Regression tests in `gpu-health/tests/watch-scrape-http.test.mjs`; design in [docs/design/2026-12-22-gpu-health-watch-http.md](docs/design/2026-12-22-gpu-health-watch-http.md).
### Fixed: gpu-health took a `--now`, `--days`, `--interval` or `--port` it could not read, and ran anyway
- **`gpu-health` now refuses a number flag it can't use with a usage error (exit 2) that names the flag, before it reads a file or writes state.** Each went through `+value` unchecked: `analyze --now abc` analysed at NaN and reported all 32 demo GPUs as serving (5 suspect and 1 quarantined are planted), `analyze --days abc` gave a window from `null` and $0 of savings, `flakiness --days 0.5` crashed, `serve --port abc` stopped with Node.js's own message, and `watch --interval abc` (or `3000000`) scraped and re-analysed back to back, about 540 scrapes in 3 seconds, because Node.js runs a timer whose delay is NaN or above 2^31 - 1 ms after 1 ms ([timers](https://nodejs.org/api/timers.html)). `--now` takes epoch seconds as plain digits; `flakiness --days` whole days from 1 to 3650, as `/api/flakiness?days=` does; `analyze` and `watch --days` more than 0 and at most 3650; `--interval` 1 to 2147483 seconds; `--port` 1 to 65535. No `--json` changes. Regression tests in `gpu-health/tests/number-flags.test.mjs`; design in [docs/design/2026-12-23-gpu-health-number-flags.md](docs/design/2026-12-23-gpu-health-number-flags.md).

### Fixed: residency audits miss LiteLLM's generic `"*"` fallbacks

- **`aiinfra inference residency` now follows a `"*"` key in `fallbacks`, and applies it and `default_fallbacks` only to groups with no fallbacks of their own, as LiteLLM's Router does.** A `"*"` entry was read as a group literally named `*`, so a config whose only fallback was `{"*": [global-us]}` passed the gate (exit 0) while every EU group without its own entry could fail over to the US; it is now a violation (exit 3 with `--fail`). The other half: a group's own `fallbacks` entry, even an empty list, overrides `default_fallbacks` in LiteLLM, so those paths are no longer reported for it. `aiinfra inference retire` walks the same paths when it asks whether a fallback still serves. See [inference-ops/docs/residency.md](inference-ops/docs/residency.md).
### Fixed: `aiinfra inference spec-decode --select` dropped matchers it couldn't read and wrote values unescaped

- **A `--select` that `spec-decode` can't honour is now refused, and every value reaches Prometheus as an escaped PromQL string.** The reader took only `name="value"` pairs and skipped the rest without a word, so `--select model_name=llama-3.1-8b` (the quotes eaten by the shell), `model_name!="qwen"` or `model_name=~"llama.*"` measured every model on the server pooled together and planned draft tokens from that mix; values were written into the query as typed, so a `"`, `\` or newline in one broke the query or added matchers of its own. Bare values and `{ }` now read as the quoted form, `!=`, `=~`, `!~` and anything unreadable exit 2 with the part they couldn't read, and values are escaped as PromQL string literals require ([Prometheus querying basics](https://prometheus.io/docs/prometheus/latest/querying/basics/)). `--json` keeps its shape. Regression tests in `inference-ops/tests/spec-decode-select.test.mjs`; design in [docs/design/2026-12-22-spec-decode-select.md](docs/design/2026-12-22-spec-decode-select.md).
### Fixed: `aiinfra inference spec-decode --kv-prec` planned any precision it didn't know as FP8
- **`--kv-prec` now takes `bf16` or `fp8` in any case and refuses anything else (exit 2, `--kv-prec: one of bf16, fp8`), before any scrape or Prometheus query is read.** The value went to the sizer's KV-bytes lookup (`{ bf16: 2, fp8: 1 }[p] || 1` in `inference-sizer/src/model.js`), which counts an unknown name at 1 byte, so `--kv-prec BF16`, a typo such as `fp9`, an empty value or a bare `--kv-prec` planned with FP8's KV bytes and exited 0: on one H100 at `--ctx 1024 --batch 64`, `--kv-prec BF16` said "Set num_speculative_tokens=2 (now 3): 2.19× vs 2.03×" where `bf16` says "Keep num_speculative_tokens=3: 2.50×". `bf16` and `fp8` plan as before; the flag is now in `--help` and the doc. No `--json` changes. Regression tests in `inference-ops/tests/spec-decode-kv-prec.test.mjs`; design in [docs/design/2026-12-23-spec-decode-kv-prec.md](docs/design/2026-12-23-spec-decode-kv-prec.md).

### New: OpenTelemetry GenAI metric names as fleetops' serving schema

- **`fleetops data import genai` reads OpenTelemetry GenAI metrics (semantic-conventions-genai v0.1.0: `gen_ai.server.*`, `gen_ai.client.inference.*`) from a Prometheus scrape or an OTLP/JSON export, as `serving` records of the same shape `data import vllm` writes (or `gateway` records with `--kind gateway`), so a stack that emits the names needs no adapter: llm-d v1.1.0's opt-in GenAI Collector mapping (router as a client layer), an engine's `gen_ai.server.*`, and Dynamo's `dynamo_frontend_*` names through aliases.** One table in `fleetops/src/genai-metrics.mjs` maps each name to its fields with a source; `source` names the layer and stack (`genai-server:vllm`, `genai-client:llm-d-router`); `fleetops query schema` shows each serving and gateway field's GenAI name; the remote-write stream and bundles accept GenAI names. Tested on synthetic data only (a vLLM scrape and the same numbers under GenAI names give equal records); not validated on a live llm-d or Dynamo. See [fleetops/docs/GENAI-METRICS.md](fleetops/docs/GENAI-METRICS.md).
### Fixed: KV cache above 100% on data-parallel vLLM servers
- **A serving record from a data-parallel vLLM server, streamed by remote_write or read by `fleetops data import vllm`, reports the share of KV cache in use across its engines, not their sum.** Such a server exposes one `vllm:kv_cache_usage_perc` (v0: `vllm:gpu_cache_usage_perc`) series per engine on one scrape target, and both paths added them, so two engines at 70% and 60% read 130%. They now take the engines' mean, as `fleetops pull` already does (`avg by` pool), so `fleetops tune`, `rca` and `evidence` see a real share. FleetScope's own calibration import (`fromVllmMetrics`) still sums; that is a follow-up. ([design](docs/design/2026-12-22-dp-kv-usage-mean.md))
### Fixed: `fleetops data import` stored a cut it could not read for tracelens `--top` and azure-llm/acme `--limit`
- **A `--top` (tracelens) or `--limit` (azure-llm, acme) that is not a whole number of 1 or more is now a usage error: exit 2, `fleetops data import SOURCE: --top …` on stderr (`{"error": …}` on stdout with `--json`), and nothing is written to the store.** Before, the value went straight into the adapter's cut and the import exited 0 with wrong rows stored: tracelens `--top abc` and `--top 0` kept no op, kernel or roofline rows, `--top -3` dropped the last 3 of each, `--top 2.5` kept 2 and a bare `--top` kept 1; azure-llm and acme `--limit abc` stored the whole file, `--limit 0`, `-3` or a bare `--limit` stored 1 row and `--limit 2.5` stored 3. Rows stored past the count stay (a re-import dedupes, it removes nothing). Usable values read as before. No `--json` shape changes on success. Regression tests in `fleetops/tests/data-import-count-flags.test.mjs`; design in [docs/design/2026-12-23-data-import-count-flags.md](docs/design/2026-12-23-data-import-count-flags.md).
### Fixed: `fleetops data import requests` crashed on a gateway log past about 125,000 rows
- **`fleetops data import requests FILE` (and `aiinfra fleetops data import requests`) no longer stops with "Maximum call stack size exceeded" on a LiteLLM, OpenAI-style, OTLP or CSV request log of more than about 125,000 rows (a day of one gateway at 1.5 requests/s) when `--start` is not given.** The parser takes up to 5,000,000 rows, but the import found the log's last time offset with `Math.max(0, ...rows)`, which passes every row as an argument; it now uses fleetops' `maxOf` loop. Where each request lands in time is unchanged: a 2,000-row log stores the same records before and after. New test `fleetops/tests/import-requests-large.test.mjs` (200,000 rows, JSON lines and CSV). No `--json` changes. ([design](docs/design/2026-12-24-import-requests-large.md))

### New: signed images and binaries (cosign, keyless)

- **Every container image the images workflow pushes (main and releases) and every release binary, plus `SHA256SUMS`, is signed with cosign without a key: the workflow's own GitHub Actions identity gets a short-lived Sigstore certificate, and the signature goes to Sigstore's public transparency log.** Images are signed by digest; each binary gets a `<file>.sigstore.json` bundle attached to the release. Each workflow verifies what it signed (`cosign verify`, `cosign verify-blob`, issuer `https://token.actions.githubusercontent.com`, identity scoped to this repository's workflow and ref) and fails if that fails; after a release, a fresh runner downloads the published files and runs the verify block from [docs/BINARIES.md](docs/BINARIES.md#verify-a-download) with the new tag. Only the signing jobs get `id-token: write`, and nothing is signed on a pull request. Copy-paste verify commands are in [docs/BINARIES.md](docs/BINARIES.md#verify-a-download) and [docs/DEPLOY.md](docs/DEPLOY.md#verify-an-image). Checked by `tests/supply-chain.test.mjs` (workflow shape, permissions, identity patterns, and the docs' verify block run with stand-ins); not yet run on a real release, and the macOS and Windows commands are not tested. The binaries are still not Apple- or Authenticode-signed. Backlog AIT-09; design in [docs/design/2026-12-21-cosign-signing.md](docs/design/2026-12-21-cosign-signing.md).

### New: what each model's tokens cost, per provider (FOCUS 1.5)

- **`gpu-ledger focus-tokens` reads FOCUS 1.5's AI model properties (`ModelId`, `ModelFamily`, `ModelDeveloper`, `TokenDirection`, `TokenCacheAction` in `SkuPriceDetails`) from every provider's FOCUS export and the gateway's (LiteLLM).** Per model and provider it reports input, output, cache-read and cache-write tokens and cost, the effective $ per million tokens of each, the cache-read share of input and what cache reads saved against the same provider's uncached rate; for a model at more than one provider, the spread and the cheapest ("$0.72/M output on AWS vs $1.20/M on Google Cloud"); top spenders `--by provider|principal|service`; and findings with counts: unattributed token spend (rows without the 1.5 properties), non-token units, unrecognized values, a combined input row next to split cache rows (the count-once rule), gateway rows a bill already has. `--cost billed|effective`, `--from/--to`, `--format text|md|json`. Never prints `RequesterDetails`. Read-only; MCP: `run_command` with `ledger focus-tokens`. See [gpu-ledger/docs/FOCUS-TOKENS.md](gpu-ledger/docs/FOCUS-TOKENS.md).
### Fixed: `gpu-ledger report` printed `useful NaN% · idle NaN%` for a window with no GPU time
- **A window no usage record overlaps (an empty usage file, or a `--from`/`--to` before or after the records) now reads `no GPU time allocated in this window: no usage record overlaps it`, in text, Markdown and HTML.** Before, every share was 0/0: the text and Markdown report printed `useful NaN% · idle NaN% · lost to failures NaN%` and a coverage line of all 0% under a "without utilization" caveat, and the HTML page showed `NaN%` in its Useful tile. Unallocated capacity, budgets and savings still print, so an idle cluster reads as 100% unallocated. The FOCUS row for unallocated capacity now rounds `ContractedUnitPrice` and `ListUnitPrice` to 3 decimals as the usage rows do (an on-prem H100 at an amortized $1.1703972602739725 was 1.17 on its usage rows and the raw value on its unallocated row, so grouping on the unit price split one rate in two). `--json` is unchanged (it already wrote `efficiency: null`). Regression tests in `gpu-ledger/tests/empty-window.test.mjs`; design in [docs/design/2026-12-24-ledger-empty-window.md](docs/design/2026-12-24-ledger-empty-window.md).
### Fixed: inputs past 125,000 items no longer crash
- **`gpu-health analyze` on a samples file past about 125,000 samples (under 3 days of 8 GPUs at a 15 s scrape), fleetops store summaries (`/api/summary`, Infrascry, Studio), `/api/series` max and min, the ingest queue, `fleetops optimize`, RCAEval cases, `gpu-ledger` and `harness-ledger import` and `mooncake --requests` no longer stop with "Maximum call stack size exceeded".** They spread every value into `Math.max`, `Math.min` or `push`; they loop now, with the same results.
### Fixed: `gpu-ledger insights` and `report` on a group of more than 125,000 rows
- **`gpu-ledger insights` and `gpu-ledger report` no longer stop with "Maximum call stack size exceeded" (exit 1, nothing printed) when one user's job, or one served model, has more than about 125,000 usage records in the window: a job array of 150,000 single-GPU tasks, or a year of hourly rows for a model on 15 replicas.** The GPU-type, GPU-sharing and serving insights took a group's peak memory, largest GPU count, smallest replica and busiest hour with `Math.max(...)` and `Math.min(...)` over every row; they loop now, with the same results. No `--json` changes. Regression tests in `gpu-ledger/tests/insights-large-groups.test.mjs`; see `docs/design/2026-12-24-ledger-insights-large-groups.md`.
### Fixed: `fleetops power` on a long window of samples
- **`fleetops power jobs`, `power plan` and `power report` no longer stop with "Maximum call stack size exceeded" on a job with more than about 125,000 power samples in the window (8 GPUs sampled every 15 s for over 2.7 days) or a node with more than about 125,000 bins.** `jobs` took the job's power limit with `Math.max(...)` over every sample of every GPU in the placement, and `report` spread each node's bins into `push` and the group's bins into `Math.max`; they loop now (the shared `maxOf` in `fleetops/src/stats.mjs`), with the same results. No `--json` changes. See `docs/design/2026-12-22-power-large-series.md`.
### Fixed: `fleetops whatif` and `power plan` cut a name with a colon at the colon
- **`fleetops whatif pool:llama3:70b` now measures the pool `llama3:70b`, and `fleetops power plan` (and the agent's power budgets) now caps the jobs in a rack or PDU named like `sjc1:r12`.** Both split `TYPE:NAME` at every colon and kept the first piece of the name, so `whatif` looked for pool `llama3` and stopped with "no requests … for pool llama3" (or measured a different pool of that name), `whatif verify` looked for a change record for `llama3`, and `power plan` matched no job in an over-budget `rack:sjc1:r1` and planned no caps ("STILL OVER with caps saving 0.0"). A pool is named from `gen_ai.request.model` by default (`fleetops/src/traces.mjs`), and model ids carry colons (Ollama's `llama3:70b`, Bedrock's `meta.llama3-70b-instruct-v1:0`). Both now split at the first colon only, as `fleetops/src/rca.mjs` already did. No `--json` changes. Regression tests in `fleetops/tests/scope-colon.test.mjs`; design in [docs/design/2026-12-24-scope-colon-names.md](docs/design/2026-12-24-scope-colon-names.md).

### Fixed: gpu-ledger counts work still running up to now

- **`gpu-ledger report`, `insights`, `showback` and `focus` count a record still running (no end: a Slurm job in `RUNNING`, a Kubernetes pod in `Running` or `Pending`) up to now, and take `--now T` for usage exported earlier.** The CLI passed no `now` to the ledger, so with no `--to` such a record was cut at the latest end among the other records, and dropped when it started after that: a job started at 02:00 next to one that ended at 01:00 read as 0 GPU-hours. With a `--to` past now, the report's totals no longer count GPU-hours that haven't happened. Usage with nothing running reads as before. Tested on synthetic records (`gpu-ledger/tests/cli-now.test.mjs`).
### Fixed: gpu-ledger dropped `--flag=value` and misspelt flags without a word
- **`gpu-ledger` (`aiinfra ledger`) now reads `--from=T` as `--from T`, and refuses a flag it doesn't know, a value flag with no value, and a value on `--json` or `--help`.** `--from=2026-11-10 --to=2026-11-12` was stored under the name `from=2026-11-10` and never read, so the report billed every record in the file (on `gpu-ledger demo`, those two days, $7,920, read as the whole week, $25,462), and `--usage=FILE` stopped at "--usage usage.jsonl" though it was given; a misspelt flag (`--form`, `--frm`) or a flag with its value missing was dropped the same way; and `--json` took the next argument as its value, so `gpu-ledger --json report …` lost the command and printed nothing. Each of these now exits 1 naming the flag (one JSON error object under `--json`); a value keeps every `=` after the first (`--map=start=Begin`). Commands spelt as before read as before; no `--json` changes. Regression tests in `gpu-ledger/tests/cli-args.test.mjs`; design in [docs/design/2026-12-22-ledger-cli-args.md](docs/design/2026-12-22-ledger-cli-args.md).
### Fixed: gpu-ledger `loadedCost` counted shared services twice
- **A record marked `shared` (a platform service such as a monitoring canary) is now spread over the other groups and taken out of its own, so `report --json` groups' `loadedCost` add up to the bill plus unallocated capacity.** `loaded()` filtered groups on `g.key.shared`, but a group's key holds only its `--by` fields, so a shared record's cost stayed in its own group and was spread over everyone again: on the demo org (`gpu-ledger demo`, `--by org`) the loaded total was $44,173.05 against $25,462.49 billed plus $18,642.23 unallocated ($44,104.73), and the shared `(unattributed)` org showed $118.53 instead of $0. A group that mixes shared and direct records keeps only its direct part, plus its share. No `--json` shape changes; `loadedCost` values change wherever a `shared` rule matched. Regression tests in `gpu-ledger/tests/loaded-shared.test.mjs`; design in [docs/design/2026-12-24-ledger-loaded-shared.md](docs/design/2026-12-24-ledger-loaded-shared.md).

### Fixed: importing StepFun configs (#213)

- **A StepFun `config.json` now imports with its real KV head count and sparse attention.** The importer reads `num_attention_groups` as the KV heads and `sparse_config` (`topk` regions of `region_block_size` tokens, when `enabled`) as the tokens each query attends. Step 5 Preview had read as 64 KV heads with no sparse top-k, which the weekly catalog check reported as drift; the catalog entry (4 KV heads, 4,096 tokens) was right.

### New: ClusterProof contracts, a GPU cluster's promises as a checked file

- **`fleetops contract validate` and `fleetops contract explain` (also `aiinfra contract …`) read a ClusterProof contract (`kind: clusterproof.contract`, `apiVersion: clusterproof.aiinfratools/v0`, YAML or JSON): what a GPU cluster provider promised a tenant.** Uptime per node and per cluster with how it is measured, delivered throughput on a named workload (dense TFLOPS, tokens/s), all-reduce and storage bandwidth on a named test, stragglers (how many nodes may run how much slower than the median, for how long), maintenance windows, exclusions and a credits schedule. Every quantity carries its unit. `validate` gives each error its line and a fix: a missing or wrong unit, a negative value, an unknown term or field, a bad window, a straggler share out of range, a duplicate term or key, a credit for a term that does not exist; it warns when a throughput promise is above the chip's catalog peak. `explain` says each term in plain English (99.5% of a calendar month is 3 h 22 min to 3 h 43 min of downtime). Text and `--json` (with the terms in base units, the seam for the breach checks still to come); exit 1 on an error, `--strict` on a warning. MCP: `run_command`. Schema: `schemas/clusterproof.contract.schema.json`; examples (every number an example): `docs/examples/clusterproof/`. See [fleetops/docs/CLUSTERPROOF.md](fleetops/docs/CLUSTERPROOF.md).
### Fixed: `fleetops contract explain` asked for one node more than the contract when a share of the nodes is a whole number
- **"At least 90% of the 10 nodes" now says 9 nodes, not 10.** The count rounded up after adding a tiny margin meant for rounding down, so every share that comes out to a whole number of nodes gained one (50% of 8 read as 5, 90% of 10 as all 10, which reads as a promise that no node may be down); "at most" was right. A fraction of a node still rounds toward the promise (90% of 16 is 15). Only the explain lines change (text and `--json`); validation, `normalized` and the output schema are unchanged. Regression tests in `fleetops/tests/clusterproof-node-share.test.mjs`; design in [docs/design/2026-12-22-clusterproof-node-share.md](docs/design/2026-12-22-clusterproof-node-share.md).

### New: LMCache upgrade checks

- **LMCache v0.5.7.post1 and v0.5.9 across a fleet (`aiinfra inference lmcache-preflight`).** Reads the LMCache servers, coordinators and engines a fleet already runs (workloads, Services, ServiceMonitors, PodMonitors, operator resources, command lines) and reports what each hits: the server's default transport moving from ZMQ to gRPC and the engines that can then no longer reach it (`tcp://` URLs, 0.5.7 and 0.5.8 clients), server URLs without a scheme, the removed `--rocm-host-event-wait`, engines of one model and world size on one server whose chunk sizes no longer agree, the coordinator's `/metrics` behind the API key (probes and scrapes without credentials get 401), the deprecated operator, fp8 KV caches and L2, and caches mounted under `/root` now that the images run as UID 1000. Each finding cites its release post; `--fail` gates CI. MCP: `inference_lmcache_preflight`.
### Fixed: reading the same calls twice (harness-ledger)

- **Calls read twice no longer change.** When `harness-ledger` reads the same call more than once (a file named twice, a folder and a file in it, an `import` export beside its source), a call without a timestamp keeps none instead of becoming 1970 (which `--since` then dropped), and tool calls without an id are no longer appended again on every read (they doubled each time); they are matched by tool name and argument hash.
### Fixed: harness-ledger read a time with no zone in the machine's local time
- **`harness-ledger` `--since` and the timestamps its importers read (Claude Code, Codex, OpenTelemetry and Langfuse string times, TraceLab timing events, the doctor's request rows), written without a zone (`2026-12-20T10:00`, `2026-12-20 08:00:00`), are read as UTC, as a date alone already was.** They went through `Date.parse`, which reads a zone-less date-time in the time zone of the machine, so `harness-ledger report session.jsonl --since 2026-12-20T10:00` over Claude Code calls at 08:00 and 12:00 UTC kept one call under `TZ=UTC` and none under `TZ=America/Los_Angeles` ("no model calls found", exit 1), and `harness-ledger import` wrote a TraceLab event at `2026-12-20 08:00:00` as 16:00 UTC on a Los Angeles laptop, while the HTML report prints times in UTC. Times with `Z` or an offset, dates alone, relative `--since` (`7d`) and epoch numbers read as before; no `--json` shape change. Regression tests in `harness-ledger/tests/zoneless-utc.test.mjs` (run under UTC, Los Angeles and Kolkata). See [docs/design/2026-12-24-ledger-since-utc.md](docs/design/2026-12-24-ledger-since-utc.md).

### New: host CPUs in the Inference Sizer, and CPU-only serving

- **Every sizer plan now sizes the host CPUs as well as the accelerators.** It gives cores per GPU, hosts per pool, the CPU:accelerator ratio and host memory (with a CPU KV tier, `cpuOffloadGB`), from vLLM's process model (`2 + N` cores; `A + DP + N + 1` with data parallelism). It checks the platform's CPU (DGX B200: 2 × Xeon 8570; GB200 NVL72: Grace) per socket, and warns when the tokenizer, the API server or the scheduler limits the plan, not the accelerator. `--host-cpu ID` picks the CPU, and `--cpu-only XEON` estimates serving a small model on Xeon (AMX) or EPYC sockets alone, with the same roofline. `--json` adds `hostCpu` (schemas `sizer.plan`, `sizer.compare`) and `--list` adds `hostCpus`. The coefficients are cited or marked assumed and can be set with `--set`. This is checked against vLLM's documented process counts, NVIDIA's published systems and one published Xeon run; nothing is measured on a real host yet. See [inference-sizer/docs/HOST-CPU.md](inference-sizer/docs/HOST-CPU.md).

### New: Studio Decide, which chips for one workload across vendors

- **Studio Decide (`studio/decide/`): one page that sizes a workload on NVIDIA, AMD, Intel, AWS, Google and SambaNova chips and picks one.** For a model, traffic and TTFT/TPOT targets it ranks each chip by cost ($/h, $/M output tokens, rented or owned), latency headroom, whether its figures are spec-sheet or estimated, and what this stack can see on that vendor (gpu-health checks; whether the chart's collector keeps its metrics: today it drops Gaudi and Neuron). It recommends the cheapest measured chip, names what cheaper estimated chips would save, and copies a decision memo; the inputs live in the link. Built from the Inference Sizer's engine with no fetches; CI checks the page is current. See [fleetops/docs/DECIDE.md](fleetops/docs/DECIDE.md).
### Fixed: Path Doctor no longer hides a far site behind reused connections
- **`aiinfra hybrid diagnose` network legs: DNS, connect and TLS percentiles count only probes that opened a new connection.** A probe that reuses a connection (curl `num_connects` 0) skips the lookup, connect and handshake, so when most probes reused one, their near-zero times set the median connect and an 80 ms cross-site connect read as `ok` instead of `distance`. Each leg now reports `newConnections`, the `distance` lead says how many new connections its median comes from, and a leg where every probe reused a connection says those phases were not measured (null) instead of reporting ~0 ms. Server and transfer still count every probe.

### New: pilot requests and SUPPORT.md

- **Two issue forms for design-partner pilots, `SUPPORT.md`, and a pilot intake.** The **Pilot request** form asks only what is safe to post publicly (offering, role, vendors, scale, what the pilot may read, constraints, what success means) and offers a private channel for the rest; the **Pilot blocker** form takes a problem that stops a running pilot, with the version, command and data it ran on. [SUPPORT.md](SUPPORT.md) says where to ask, what is supported and what to include; [docs/pilot/INTAKE.md](docs/pilot/INTAKE.md) holds the private intake questions, each data source mapped to the tool that reads it. Blank issues stay allowed, and security reports still go to private reporting. Checked by `tests/support.test.mjs` against GitHub's form-schema rules with gpu-health's YAML subset (PyYAML reads the forms the same); not yet seen rendered on GitHub, and no partner has filled one in. None of it is in the npm package. Backlog AIT-05; design in [docs/design/2026-12-21-pilot-intake.md](docs/design/2026-12-21-pilot-intake.md).

### New: availability per gateway model (SwissAI serving trace)

- **Availability per gateway model, and incident detection that holds up on bursty real traffic (`fleetops availability`, `data import swissai`).** On a month of the SwissAI serving trace (2.6 million requests, 110 model names), `fleetops availability --slo 99.5` reports each model's availability, error budget spent and worst days, and lists never-served names (27, e.g. a misspelled `Qwen/Qwen3-32Bb`) and low-volume models apart. Gateway error detection now takes the median window failure rate over a week as its baseline (so an outage's retry storm doesn't become normal), needs the rate up 5 points, and ends incidents at their last bad window, splitting across quiet gaps: against an independent reference, recall 0.88 → 0.98 and precision 0.70 → 0.74, the longest error incident 121 h → 12 h and latency 201 h → 9 h. MCP: `run_command` with `fleetops availability`.
### Fixed: `rca detect --method threshold` splitting one latency regression into many

- **A serving pool whose TTFT and TPOT p99 regress together is now one incident per metric, not one per window per metric.** The fixed-threshold detector merged a window into the last incident it had opened, which alternated between the two metrics, so neither run ever merged: an hour of both above target on 5-minute windows became 24 incidents (and 24 diagnoses with `--diagnose`) instead of 2. Each metric now keeps its own open incident. The default CUSUM detector was not affected.
### Fixed: `rca detect` and `incidents open` crashed past about 125,000 failed jobs when `--to` was not given
- **`fleetops rca detect` (with or without `--diagnose`) and `fleetops incidents open` without `--to` no longer stop with "Maximum call stack size exceeded" when more than about 125,000 failed jobs fall from the lookback before `--from` to the end of the store (the whole store without `--from`; 200,000 in a week is a cluster failing about 20 jobs a minute).** The CUSUM job-failure detector took the last bin from `Math.max(...)` over every failed job's time, and the first bin from `Math.min(...)` over every bin with a failure; both are loops now (`maxOf`, `minOf` in `fleetops/src/stats.mjs`), as is `seasonalBaseline`'s default first bin. With `--to` it already worked; incidents are the same as with `--to` set to the last failed job. No `--json` changes. Regression tests in `fleetops/tests/detect-large-store.test.mjs` (200,000 failed jobs, through the CLI too); design in [docs/design/2026-12-24-detect-large-store.md](docs/design/2026-12-24-detect-large-store.md).

### Fixed: harness-ledger mixed recorded dollars into relative units

- **With `--prices relative`, or when `assess` falls back to relative units for unlisted models, a call whose harness recorded its cost (Claude Code's `costUSD`, OpenInference, Langfuse) is now priced in units like every other call.** It used to keep its dollars, which were then added to the other calls' units: one call of a million fresh input tokens plus one with `costUSD: 42` came to 43 units instead of 2. With a price file or the default list prices, a recorded cost still wins.

### Fixed: `harness-ledger scan PATH` reported on `~/.claude/projects` instead, with exit 0

- **`harness-ledger scan` given a path now stops with exit 2, names the path, and points to `harness-ledger report PATH…` or `scan --claude DIR` / `--codex DIR`; nothing goes to stdout.** `scan` reads only `~/.claude/projects` and `~/.codex/sessions` (or the folders `--claude` and `--codex` name). A path after it was dropped without a word, and the report, with exit 0, was about the home folder's logs instead of the ones asked for (`harness-ledger/tools/harness-ledger.mjs`).

### New: Intelligence Studio (first step)

- **Intelligence Studio on the Pages site (`studio/`): one place that says what needs a person in the fleet, where it is, and the evidence.** It has three views. **Home** shows tiles (findings that need a person, GPU hard faults, pools over the TTFT target, gateway spend, failed jobs, accelerators seen) and up to eight top actions, the most severe first. **Fleet map** shows sites, nodes and every accelerator of any vendor, coloured by hard faults and temperature; a faulting node missing from inventory is shown, not dropped. **Investigate** lists the query layer's own questions and saved queries. Every number and action links to the saved query, query or question that gives it in Infrascry. The views are computed in the browser by `fleetops/src/studio/model.mjs` from the same `/api/fleet-query` routes that the CLI, `fleetops serve` and agents use, on the bundled sample fleet (marked "Sample data"). It is read-only and offline, with a strict CSP and no `connect-src`. The page is built by `fleetops/build-studio.mjs` (`npm run build` in `fleetops/`), and a test fails when `dist/studio/index.html` is out of date. It is the landing page's first button and the first entry in the tools menu.
- **Intelligence Studio on your own fleet: Live, History or an offline file.** A data-source control in the header connects Studio to your `fleetops serve` (server URL and a read-role token) for a rolling window (last hour, 24 hours or 7 days), or a UTC range over the store's past data, or opens a `fleetops query snapshot` file in the browser, never uploaded. Every tile, action, fleet-map card and question comes from that source through the same read-only query routes, and every "evidence in Infrascry" link opens Infrascry on the same source and window (the token never goes in a URL; it stays in the tab). Errors say what to fix (`--cors-origin`, a refused token, a bad file). Without a source, the bundled fleet is labelled "Sample data". [STUDIO.md](fleetops/docs/STUDIO.md); the README shows Studio's Home.
### Fixed: idle hours in `fleetops availability`

- **An hour or day whose gateway records counted no requests (written as `rate: 0` or `requests: 0`) is no longer listed among a model's worst periods.** Such a period spent no error budget, but its availability was null and `null < target` held, so `fleetops availability` printed lines like `– 0 of 0 failed (burn null×)` under models that met their SLO, crowding out real bad hours. In `--json`, an idle period stays in `periods` with `idle: true`, `availability` and `burnRate` null and `budgetSpent` 0, and is never in `worst`; a model with no requests at all is listed as low volume, even with `--min-requests 0`.

### Fixed: `fleetops availability` rounded a model just under its SLO up to it, and 4 failures in 100,000 up to 100%

- **Availability is now compared with the SLO before rounding, kept to six decimals (0.0001%) in `--json`, and rounded down in the text report.** It was rounded to four decimals, so against a 99.99% SLO a model at 99.986% (14 of 100,000 failed) printed `BREACHED 99.990%` beside a `99.990% SLO`, a day at 99.986% was rounded up to the SLO and left out of the worst days, and a model with 4 failures in 100,000 requests printed `100.000%` (`availability: 1`); against 99.5%, 504 failures in 100,000 printed `BREACHED 99.50%`. Now they read 99.986% (listed among the worst days), 99.996% and 99.49%. In `--json`, `availability` on models, periods, low-volume models, `fleet` and `fleet.withAll` has six decimals instead of four. Regression tests in `fleetops/tests/availability-rounding.test.mjs`.

### New: `aiinfra review`, the Hybrid Inference Review report

- **`aiinfra review FILE` says what should run where (on-prem, neocloud, API), at what cost per million tokens on each site, and what breaks the residency policy, on one page.** From a short review file (sites with their chip and $/GPU-hour or token prices, workloads with model, rate, token lengths and targets, and the `aiinfra inference residency` policy), it sizes every workload on every site with the Inference Sizer, places each on the cheapest site its data may go to (GPUs a site has are used up), and lists the savings against today, the residency violations (where a workload runs today, and with `gateway:` every gateway path, fallbacks included) and the source of every price and count. Text, Markdown, or one self-contained HTML page to print to PDF; `--json` (schema `aiinfra.review`); `--fail` exits 3 on a violation. `--demo` prices NVIDIA H100, AMD MI300X and Intel Gaudi 3 sites against an API; `--example` prints its file to start from. MCP: `run_command` with `review`. Tested on synthetic data only; GPU counts are uncalibrated sizer estimates. See [docs/REVIEW.md](docs/REVIEW.md).
### Fixed: on-prem sites with no price are priced as owned GPUs (`aiinfra review`)
- **An `onprem` site without `price_per_gpu_hour` (or a GPU site with no `kind:`, which is on-prem) is now sized at the Inference Sizer catalog's amortized on-prem placeholder (`onprem` in `inference-sizer/src/accelerators.js`), not its rent placeholder (`price`).** Before, owned GPUs cost the same as rented ones, so a review leaned against on-prem: H100 went in at $2.40/GPU-hour instead of $1.40, B200 at $5.50 instead of $3.20, MI300X at $2.60 instead of $1.50, Gaudi 3 at $2.20 instead of $1.30 (Llama 3.3 70B at 3 requests/s on 16 H100s: $336,384 a year instead of $196,224). Neocloud and cloud sites keep the rent figure; a chip with no on-prem figure in the catalog (SambaNova, TPU, Trainium, Inferentia) keeps its rent figure and the Sources line says so. A price in the review file, or the workload's `sizer: { price }`, still wins. `--demo` gives its own prices and is unchanged; `--json` keeps its shape.

### New: `aiinfra preflight`, can this cluster take the chart

- **`aiinfra preflight` checks a Kubernetes cluster before `aiinfra up k8s` installs into it, for each accelerator vendor on it.** It checks your permissions (including the reads the chart's read-only ClusterRoles grant), the store's StorageClass, the namespace's pod security against the node agent, room for the largest pod, and an earlier release holding the chart's cluster-wide names. For NVIDIA, AMD, Intel Gaudi, AWS Neuron, Intel GPU and Cloud TPU nodes, it checks whether the node agent lands on them and whether their exporter's metrics reach fleetops, judged from the chart's own affinity, tolerations and collector config with your values merged in. When nodes are missed, it prints the `nodeAgent` values that reach them. On today's chart, Gaudi and Trainium nodes get no node agent and no GPU metrics, and preflight says why. It is read-only (`kubectl get` and `auth can-i`, no Secrets) and runs on the MCP server. `--from DIR` reviews exported objects offline.
### Fixed: a CUDA major alone in an image tag (`aiinfra inference cuda-preflight`)
- **`lmsysorg/sglang:dev-cu13` is now CUDA 13, not CUDA 1.3.** Two digits after `cu` from `cu10` up are a major, so `cu12` and `cu13` (SGLang's CUDA 13 nightly, [install guide](https://sgl-project.github.io/_sources/get_started/install.md)) get the CUDA 13 driver floor and architecture checks; before, every NVIDIA node came out `unknown` ("CUDA 1 is not in the compatibility tables") and a driver below 580 or a Volta GPU was not reported as a blocker. `cu92` stays 9.2; three digits (`cu130`) are unchanged.
### Fixed: gpu-ledger days and months for work still running

- **A record still running (`end` null: a running Slurm job or Kubernetes pod) now splits into days and months that add up to its totals.** Each day used to measure the record's span only up to that day's end, so `showback --period day|month`, the FOCUS rows' `x_OutputTokens` and the per-period long-idle GPU-seconds gave the first day all of its tokens so far, the second half, the third a third (3 days of a 3e9-token deployment summed to 5.5e9). GPU-hours, cost and the totals were right; now the per-period tokens and long-idle time are too.
### Fixed: gpu-ledger prices GPUs named the vendor's way in the price file
- **A price file that names a GPU as `NVIDIA H100`, `h100` or `NVIDIA-H100-80GB-HBM3` now prices H100 work.** Usage records are always keyed the short way (`H100`), but the price file's keys were used as written, so every such record came out unpriced: its cost counted as $0 in `gpu-ledger report`, `showback` and `focus` totals, `priced` coverage at 0, unallocated capacity with no cost, and no cheaper-GPU suggestion in `insights`. The rate card now keys each price the way records are keyed. A key already written the short way wins over another spelling of the same GPU; between two other spellings, the first in the file wins. `gpu-ledger rates` lists the short name. harness-ledger's GPU prices read the same card.
### Fixed: gpu-ledger budgets on a label, a model, or a value with a colon spent $0
- **A budget keyed `label:NAME:VALUE`, `model:NAME`, or a value that holds a colon (`project:ns:prod`) now counts that spend; a key it can't read (`research`, `org:`, `label:app`) is exit 1 naming it.** `budgets()` split the key on every `:` and read the record's own field, so `label:app:chat` looked for a field `label` equal to `app`, `model:` read `r.model` where `--by model` reads the serving model, and each reported a run rate of $0.0, exit 0: on `gpu-ledger demo`, `model:llama33-70b` read $0.0 against $4,056 spent in the week (`--by model`), a $17,384 a month run rate. A budget now reads its field through the same accessor as `groupBy` and takes the value as everything after the field (after the label's name for `label:`). Keys that read before read the same; no `--json` shape changes. Regression tests in `gpu-ledger/tests/budget-keys.test.mjs`; design in [docs/design/2026-12-24-ledger-budget-keys.md](docs/design/2026-12-24-ledger-budget-keys.md).

### New: deploy from the browser

- **A deploy page on the Pages site (`deploy/`).** Pick a hub or a site joining one, and where it runs: an existing cluster, GKE, EKS, AKS or one machine with Docker. The page writes the exact `npx aiinfra-tools up` (or `deploy/cloud/up.sh`) command with every option `up.sh` takes for that target, checked the way `up.sh` checks it. It also writes a chart values file to download, the token step for a site (read from `AIINFRATOOLS_HUB_TOKEN`, never typed into the page), `aiinfra doctor` to verify, how the next sites join, and `down.sh` to remove it. Offline, with a strict CSP; it sends and stores nothing. Its catalog (`site/deploy/options.mjs`) is tested against `up.sh`, `down.sh`, `bin/up.mjs`, `bin/doctor.mjs` and the chart's `values.yaml`, and every command it writes goes through `up.sh`'s own option parsing in the tests. See `docs/DEPLOY.md`.
- **Chutes traces replay, and FleetScope calibrates from the command line (`fleetscope calibrate`, `convert-trace --where`).** Evaluated on Chutes' production trace (HarvardMadSys, CC BY 4.0): `convert-trace` reads its columns (`started_at`, `it`, `ot`, `ct`, `ttft`, e2e from `completed_at`), keeps one model with `--where chute_id=…`, names the calls it skips and reports how evenly replicas share the load. `fleetscope run --trace` now prints the recorded-vs-simulated TTFT and TPOT it already computed, and `fleetscope calibrate` fits a pool to them (`-o` writes the graph). Calibration also fits a fixed first-token overhead (gateway, network, TEE) that no prefill speed explains. On DeepSeek-R1's traffic, fitted on 6 minutes and checked on the next 6: TTFT p50 error −91% → −7%, TPOT p50 −85% → −1%; the predicted prefix-cache benefit at 64k tokens 9.6x → 3.4x against the paper's measured 5.8x. A `chutes` step in the public-data validation reads the 91 GB trace by range requests (DuckDB); see `validation/public/chutes.md`.
### Fixed: `Gt` and `Lt` node affinity in `aiinfra inference cuda-preflight`
- **Following cuda-preflight's own `driver-below-floor` advice now clears the blocker.** The action says to keep the engine off old drivers with `nvidia.com/cuda.driver.major Gt 579`, but `Gt` and `Lt` were not evaluated: every GPU node was counted and the same blocker came back. They now match as the Kubernetes scheduler does (label value and the one requirement value parsed as base-10 int64; a missing or unparsable label is no match, [NodeSelectorRequirement](https://kubernetes.io/docs/reference/kubernetes-api/common-definitions/node-selector-requirement/)), so the example fleet's `chat-vllm`, pinned that way on nodes carrying that GFD label, drops `a100-c1` (driver 570.124.06) and its blocker.

### Fixed: harness-ledger filed subagent API errors under the parent session

- **A Claude Code subagent's API error is now a failed call in the subagent's own session (`<sessionId>:<agentId>`, `parent` = the session), as its other calls are.** Before, it landed in the parent session (its `agent` the subagent's), so the parent's session row counted a call it never made and the subagent's row missed its failure; a transcript with no `sessionId` filed its errors under `unknown` instead of the file's session.

### Fixed: `harness-ledger scan --claude DIR` / `--codex DIR` dropped a folder that does not exist

- **A folder named with `--claude` or `--codex` that is not there now stops `scan` with exit 2 and names it (`--claude /path does not exist`); `--claude` or `--codex` with no folder after it says it needs one.** Before, the named folder was filtered out with the missing defaults: where `~/.codex/sessions` existed, `scan --claude TYPO` reported on Codex alone with exit 0, and with both named folders missing it said to "pass --claude DIR or --codex DIR" (exit 1). Exit 2 is what the other commands give for a path that does not exist. Leaving a flag out still reads its default folder only if it is there (`harness-ledger/tools/harness-ledger.mjs`).

### New: prefill on one chip, decode on another (Inference Sizer)

- **`aiinfra sizer --prefill-gpu A --decode-gpu B` and `--pd-search A,B,…`: does splitting prefill and decode across chips pay?** The prefill pool is sized on one chip and the decode pool on another, by the same physics as on each chip alone. The KV cache moves at the slower NIC, each pool gets its own nodes and N+1 spare, and each pool's chips are priced at their own rate. `--pd-search` ranks every chip alone and every ordered pair (up to 8 chips), cheapest first, and says whether splitting pays and by how much. Estimated chips (Gaudi 3, Trainium, SN50) are flagged. On long prompts (16k average) for Llama 3.3 70B, Gaudi 3 prefill with MI355X decode comes in 3.9% below Gaudi 3 alone. With the default prompts, MI355X alone stays cheapest. On MCP: `size_inference` with `prefillGpu`/`decodeGpu` or `pdSearch`; new schema `sizer.mixed`.
### Fixed: an FP4 plan exported to FleetScope was held there at FP8 size (Inference Sizer)
- **`aiinfra sizer --set wprec=fp4 --fleetscope FILE` and the page's FleetScope export now keep FP4 weights as `wPrec: 'fp4'`, which FleetScope holds at 0.5625 bytes per weight, the sizer's own figure.** Before, FP4 was exported as FP8, so FleetScope held 1.78× the weights and left a pool the sizer fits with little or no KV cache: DeepSeek-V3 at FP4 on B300 sizes a 2-GPU prefill pool (377 GB of weights on 576 GB), which FleetScope gave no KV cache at all (671 GB). FleetScope still has no FP4 TFLOPS figure and computes FP4 at the FP8 rate, and the export's note now says so. Design in [docs/design/2026-12-22-sizer-fp4-export.md](docs/design/2026-12-22-sizer-fp4-export.md).
### Fixed: `aiinfra sizer --set tpot=abc` printed a NaN plan and exited 0 (Inference Sizer)
- **A `--set` or `--input` value the model cannot use now stops the sizer with exit 2 and names the input: `--set tpot takes a number, 0 or more (got "abc")`.** Values were made numbers only when they read as one and passed on as they were otherwise, so `--set tpot=abc` printed "TPOT NaN ms (targets 1000 / abc ms)" with a plan and `found: true`, `ttft=1s` printed "NaN GPUs serving", an empty or negative `conc` dropped the concurrency target and sized for DAU traffic alone (16 GPUs instead of 24 for Llama 3.3 70B on B200), and `nPlus1=no` was a truthy string that kept the N+1 spare; all exited 0, and the MCP tool `size_inference` passes its `inputs` the same way. A number input now takes a number of 0 or more (no catalog value and no field on the page is negative), `nPlus1` takes `true` or `false`, and `--set conc` without `=` says `--set takes NAME=VALUE` instead of `Unknown input "con"`. String inputs (`mode`, `wprec`, …) are not checked. No `--json` shape changes; with `--json` the error is `{ "error": … }` as before. Regression tests in `inference-sizer/tests/cli-set-values.test.mjs`; design in [docs/design/2026-12-22-sizer-set-values.md](docs/design/2026-12-22-sizer-set-values.md).
### Fixed: `aiinfra sizer --set wprec=FP4` sized weights at 1 byte and BF16 compute, exit 0 (Inference Sizer)
- **A word input the model does not know (`wprec`, `kvprec`, `mode`, `kvPolicy`, `concSource`, `attn`) now stops the sizer with exit 2 and lists its options: `--set kvprec takes one of bf16, fp8 (got "fp4")`; a valid option in another case is that option.** The model looks these up in fixed tables and read any other word as a fallback, so `wprec=FP4` (or `BF16`, `int4`) sized 1 byte a weight at the BF16 rate (Llama 3.3 70B on B200: 40 GPUs; `fp4` sizes 16), `kvprec=fp4` sized the cache at FP8, `mode=aggregated` ran as `auto`, `kvPolicy=reserved` as `paged` and `concSource=sessions` as `max`, all with exit 0. `hostCpu` now takes a host CPU id as `--host-cpu` does (an unknown id was dropped for the platform's CPU) or nothing. `wprec` and `attn` take the catalog's options, the others the page's, and a test holds the CLI to both. No `--json` shape changes; with `--json` the error is `{ "error": … }` as before. Regression tests in `inference-sizer/tests/cli-set-choices.test.mjs`; design in [docs/design/2026-12-24-sizer-set-choices.md](docs/design/2026-12-24-sizer-set-choices.md).

### New: a per-tenant SLA and goodput report (`fleetops tenant-report`)

- **`fleetops tenant-report` writes one page per tenant that a GPU cluster operator can send as is: GPU-hours, goodput, the GPU-hours lost to failures on the provider's side, the tenant's or of unknown cause, availability against the SLA target, the credit owed, and the fleet incidents that hit the tenant's attempts.** Each page is built from the store seen through the tenant's scope (the read API's filter for a scoped token), and incidents show only their cause category, never a title that names another tenant. Tenants, credit tiers and prices come from a tenants file (a `--tokens` file also reads); with none, one tenant per namespace. On the Philly week (8–15 Nov 2017) it gives one page per virtual cluster, checked against a golden file ([fleetops/docs/TENANT-REPORT.md](fleetops/docs/TENANT-REPORT.md)).
### Fixed: `fleetops tenant-report` printed 100.000% availability beside GPU-hours lost to the provider
- **The page no longer rounds an availability up onto 100% or onto a target it missed, and `--json` no longer rounds one under 1 up to 1.** The page printed availability with `toFixed(3)` at 99.9% and up, so a tenant that lost 0.6 of 144,000 GPU-hours to a device fault (99.99958%) read `Availability 100.000%` beside `Lost to failures on our side | 1`, and 99.89959% against a 99.9% target read `99.90% against a 99.9% target: missed`. Those values are now rounded down (99.999%, 99.89%); every other value rounds as before. A target with more decimals than the page shows (99.9999%) is read at its own decimals. In `--json`, `availability` and `availabilityIfUnknownIsProvider` are at most 0.999999 when any GPU-hours they count were lost (0.02 lost in 144,000 read 1); the SLA check already used the unrounded value. Regression tests in `fleetops/tests/tenant-report-display-rounding.test.mjs`; see `docs/design/2026-12-24-tenant-availability-display.md`.
### Fixed: a tenant just under its SLA target read as meeting it (`fleetops tenant-report`)
- **The SLA target and the credit tiers are now compared with the unrounded availability.** Availability was rounded to four decimals before the comparison, so 99.9451% read as 99.95%, met a 99.95% target and owed no credit (on a 1,000 bill with a 10% tier, 100 was left off the page); a tier such as 99.9% was crossed the same way. Availability is now reported to six decimals (0.0001%), so the page shows 99.945% and says missed. Regression tests in `fleetops/tests/tenant-sla-unrounded.test.mjs`.
### Fixed: `fleetops tenant-report` reported another window, exit 0, for a `--to` or `--from` it could not read
- **A `--days` that is not a number of days above 0, a `--from` or `--to` that is not a time, a `--month` that is not YYYY-MM, a bare window flag, or a `--from` not before the window's end is now a usage error: exit 2, `fleetops tenant-report: --to takes a time …` (the flag and the value given) on stderr, nothing on stdout (`{"error": …}` with `--json`).** Before, `--to junk`, `--from junk` and a bare `--to`, `--from`, `--days` or `--month` were dropped, so the page covered the default 30 days to the newest data with exit 0 (on the demo training week, `--to junk --days 2` reported the two days to now, 12,146.6 GPU-hours for `pretrain`, with nothing saying `--to` was dropped); `--days abc`, `0` or `-3` stopped on "the window is empty: --from must be before --to" (exit 1) without naming `--days`, and a bad `--month` was exit 1. Usable values report the same window as before. No `--json` shape changes. Regression tests in `fleetops/tests/tenant-report-flags.test.mjs`; design in [docs/design/2026-12-24-tenants-window-flags.md](docs/design/2026-12-24-tenants-window-flags.md).

### New: `aiinfra scan`, the installer's first screen

- **`aiinfra scan` says what this machine has and which install fits it, before anything is installed.** Accelerators from each vendor's own list command (`nvidia-smi`, `amd-smi`, `hl-smi` for Intel Gaudi, `neuron-ls` for AWS Trainium and Inferentia, `xpu-smi` for Intel GPUs, `/dev/accel*` for Cloud TPU), each matched to the sizer's chip; whether kubectl's current context answers; Docker; signed-in `gcloud`, `aws` and `az` (local configuration only); and the services on this machine the tools read (GPU exporters, Prometheus, vLLM, SGLang, LiteLLM, Langfuse, Grafana, an existing fleetops), recognised by what they answer. Then installer v1's three installs (an existing cluster, one GPU server, the laptop demo), ranked, each with why and the exact command. Read-only, so agents can run it through the MCP server; `--json` for scripts. `aiinfra up` points to it when it can't pick a target. See `docs/DEPLOY.md`.
- **gpu-ledger on Alibaba MaaS 2026: six months of production LLM inference (`gpu-ledger import maas`).** It reads the trace's daily instance segments (exported from Parquet to CSV) with fractional GPU equivalents, duty-cycle busy share, SM and memory utilization, online or offline and prefill, decode or fused, and matches the trace to the GPU-hour (129,369 GPU-h, idle 18.9%, on a 50,000-row sample). The trace exposed three gaps, now fixed: serving replicas that held GPUs with no work were never flagged (a new `idle-replicas` insight finds 8,164 idle GPU-hours in online replicas busy under 20% of the time, where the trace sums 8,163; before, none), anonymized GPU types could be matched to a real GPU (`gpu_2c76…a10f…` became an A10), and unpriced savings were ranked in no order. The report also says when busy is a duty cycle (idle is then a lower bound) and how much of the fleet had SM measured, and groups by labels (`--by label:pdRole`). A `maas` step in the public-data validation pulls one shard out of the archive with range requests and checks the ledger against the trace itself.
### Fixed: `aiinfra scan` looked at 127.0.0.1 when given `--host=H`
- **`aiinfra scan` now reads `--host=H` and `--timeout-ms=N` as `--host H` and `--timeout-ms N`, and refuses a flag it doesn't know, a value flag with no value, a flag given twice, a value on `--json` or `--help`, and a bare argument.** It found its options with `argv.indexOf`, so `aiinfra scan --host=10.0.0.5` sent every GET to `127.0.0.1` instead and based its install advice on this machine's services, with exit 0; `--timeout-ms=200` waited the default 1500 ms on each service; a misspelt flag (`--hots`), a bare address and `--host` with nothing after it were dropped the same way. Each now exits 2 naming the flag, with the usage, on scan's own error line, before anything is probed; `--help` and `-h` still print the usage, which now describes `--timeout-ms`. Commands spelt as before, and agents reaching it through the MCP server's `run_command`, read as before; no `--json` changes. Regression tests in `tests/scan-args.test.mjs`; design in [docs/design/2026-12-22-scan-args.md](docs/design/2026-12-22-scan-args.md).

### Fixed: the policy gate passed a workload whose second node affinity term lets it run in any region

- **`aiinfra inference policy` now reads `requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms` as the Kubernetes scheduler does: the terms are alternatives and the expressions inside one term all hold.** A workload carrying a data class counted as pinned when any term had a region `In`, so a Deployment labelled `eu-personal` with one term `topology.kubernetes.io/region In [eu-west-1]` and a second term that only asks for an H100 passed with 0 errors and 0 warnings (exit 0 under `--fail --strict`) though the scheduler may place it in any region with H100s. Now a term without a region `In` (a GPU term, `Exists`, `NotIn`, `matchFields`) makes the workload `workload/region-unpinned` (exit 3 under `--fail --strict`), two `In`s on the region in one term pin it to the values both name, and an empty term, which matches no node, is skipped. A nodeSelector region still pins as before. No `--json` shape changes. Regression tests in `inference-ops/tests/policy-affinity-terms.test.mjs`; design in [docs/design/2026-12-24-policy-affinity-terms.md](docs/design/2026-12-24-policy-affinity-terms.md).

### Fixed: the policy gate and the TTFT replay miss LiteLLM's generic `"*"` fallbacks

- **`aiinfra inference policy` and `aiinfra hybrid ttft-timeout` now read a `fallbacks` entry keyed `"*"` as LiteLLM's generic fallback, which applies to every group without an entry of its own, as `default_fallbacks` does.** The policy gate called a group covered only by `"*"` a `gateway/no-fallback` error, let `forbid_default_fallbacks` pass a `"*"` entry, and counted `default_fallbacks` for a group whose own empty entry overrides it; the TTFT replay read `"*"` as a group named `*`, so cut streams on groups covered only by it ended in errors instead of falling back. Checked against LiteLLM v1.60.0 (`router_utils/fallback_event_handlers.py` `get_fallback_model_group`, `router.py`).

### Fixed: `aiinfra hybrid ttft-timeout` and `token-limits` let a share just over `--max-cut` or `--max-reject` pass

- **The `--max-cut` and `--max-reject` bounds are now checked on the counts, not on the rounded percentage the report prints.** `ttft-timeout` rounded the share of successful streams a deadline cuts to one decimal before comparing it, so a 1 s deadline that cut 1 of 96 streams (1.04 %) read as 1.0 %, passed the default 1 % bound, was recommended, and a configured 1 s was a warning ("Use 1 s") instead of an error, so `--fail` exited 0; it now recommends the next value that fits, the configured one is an error, and the message gives the count ("1 of 96 successful streams"). `token-limits` rounded the rejected share to two decimals, so limits that rejected 1 of 199 requests (0.5025 %) passed the default 0.5 % bound with no `rejects-traffic` error and `--fail` exited 0, while its own recommendation, already searched on the counts, said to raise them. A share exactly at the bound still passes. The printed percentages and the `--json` shape are unchanged. Regression tests in `hybrid-tracing/tests/replay-bound-rounding.test.mjs`; design in [docs/design/2026-12-24-replay-bound-rounding.md](docs/design/2026-12-24-replay-bound-rounding.md).

### New: `aiinfra plan`, the installer's review step

- **`aiinfra plan` and `aiinfra up --plan FILE` say what the install would do before it does it; `aiinfra up --from-plan FILE` runs exactly that.** The plan lists each step (changes or only reads), the workloads with their images and requests, the volume, the cluster-wide read-only permissions, the node agent's privileges, egress, what the cloud bills, the undo command and what to read first, plus a fingerprint of the chart and values files. `--from-plan` refuses when the chart, a values file, kubectl's context or the version changed, or the plan is over seven days old. A hub token is never stored in a plan. Read-only, so it is also on the MCP server.
### Fixed: `aiinfra plan --json` before the target

- **`aiinfra plan --json vm` planned for whatever target auto-detect picked, not `vm`.** `--json` took the next word as its value and dropped it, so a target written right after `--json` was lost without a word (with a reachable kubectl, `plan --json vm` printed a plan for `k8s`, and `--out` saved it for `aiinfra up --from-plan`). `--json` now takes no value; `plan vm --json` was never affected.
### Fixed: `aiinfra up --plan=FILE` and `aiinfra up --from-plan=FILE`

- **`aiinfra up k8s --plan=FILE` now writes the plan, and `aiinfra up --from-plan=FILE` checks and runs it.** `up` found both flags only as separate words, so with `=` it handed the flag to `deploy/cloud/up.sh` (after detecting a target when none was given), which refused it as an unknown option (exit 1) instead of writing or checking the plan. `up` now reads every flag it takes, its own and up.sh's, as `--flag VALUE` or `--flag=VALUE` (up.sh's options reach up.sh as two words), and refuses an unknown option, a missing value, a repeated option or a stray word with its own error and the usage (exit 2), before it probes the machine or runs anything. A target after the options is still the target.

### Fixed: `aiinfra plan` showed the chart's defaults, not your `--values` files

- **On a Kubernetes target, the plan now reads your `--values` files merged over the chart, as helm does (later files win), so its volume, storage class, keep-on-uninstall, requests, totals, image tag and billing line are what `aiinfra up` would install.** It hashed the files for `--from-plan` but read every figure from the chart's own `values.yaml`: a values file with `fleetops.persistence.size: 500Gi`, `storageClass: premium-rwo` and a 16Gi request was reviewed as a 50Gi volume of the cluster's default class (gp3 on EKS) with a 2Gi request. Quantities in decimal units now count as the API server reads them (`500G` is 465.66 GiB, not 0), and a values file that is missing exits 2 with one line instead of a Node stack trace (exit 1). Without `--values` the plan is unchanged. Regression tests in `tests/plan-values-overrides.test.mjs`; design in [docs/design/2026-12-24-plan-values-files.md](docs/design/2026-12-24-plan-values-files.md).

### Fixed: PCIe downtraining on Intel Gaudi

- **gpu-health's PCIe check now runs on exporters that report a link width and no max width, such as Intel's Gaudi exporter.** It never fired there, yet the coverage table listed it as running. A device is now compared with the widest width at least two of its same-SKU peers reach under load (`x8 where same-SKU peers train to x16`); coverage lists `pcie` as running only when a width has something to compare with. No `--json` schema changes. See `gpu-health/docs/VENDORS.md`.

### New: residency on Agent Router (Envoy AI Gateway)

- **`aiinfra inference residency` reads Agent Router (Envoy AI Gateway) routes, not only LiteLLM configs.** Give `--config` the `AIGatewayRoute`, `AIServiceBackend`, `BackendSecurityPolicy` and Envoy Gateway `Backend` resources (YAML documents or a `kubectl` List); they are recognised by the API group `aigateway.envoyproxy.io` and checked against the same policy, with the same output and exit codes. Each requested model (`x-ai-eg-model`) is a group, a rule with no model match is a catch-all, and a priority 1 `backendRef` is reported as a `priority 1 fallback`: on the example, an EU route whose priority 0 backends are in Frankfurt fails over to Bedrock in us-east-1. Rows show weight shares, `modelNameOverride` and where each region came from (credentials region, `Backend` host against the policy's host patterns, `regions.pools` for InferencePools). References that resolve to nothing are reported as missing, not crashes. LiteLLM output is unchanged; the CRD fields read are checked weekly in `check:formats`. MCP: `inference_residency` takes the same file. See `inference-ops/docs/residency.md`.
### Fixed: `aiinfra inference shift --schedule-out` split job and site names with a comma
- **The schedule CSV now quotes a job or site name that holds a comma, a double quote or a line break (RFC 4180), so `"evals, nightly"` stays one cell.** The jobs and slots CSVs are read as RFC 4180, so such a name was accepted and planned, but `--schedule-out` wrote it bare: a job named `evals, nightly` came out as `evals, nightly,dc1,0,32`, five cells under a four-column header, and a batch scheduler or `parseCsv` read job `evals`, site `nightly`, hour `dc1`. Plain names are written exactly as before; the printed plan and `--json` are unchanged. Regression tests in `inference-ops/tests/shift-schedule-csv.test.mjs`; design in [docs/design/2026-12-24-shift-schedule-csv.md](docs/design/2026-12-24-shift-schedule-csv.md).

### Fixed: blank cells in `aiinfra inference shift` CSVs

- **A blank cell in an optional column of `inference shift`'s slots or jobs CSV now takes the default, as a left-out column does.** A blank `max_gpus` or `speed` stopped the run with "bad job" or "bad slot row"; a blank `sites` let the job run nowhere, so all its work was reported late ("Not enough free GPUs") with GPUs free; a blank `pue` counted as 0, so that site's emissions read as zero. A blank required cell (`hour`, `site`, `name`) is now an error instead of hour 0 or a site named `undefined`.
### Fixed: `aiinfra inference shift` ran a job with a list of sites nowhere
- **A JSON or YAML jobs file's `sites: ["dc1", "neocloud-west"]` now allows those two sites.** The list was turned into the one pattern `dc1,neocloud-west`, which matches no site, so a job with two or more allowed sites ran nowhere: all its work was reported late ("Not enough free GPUs before the deadlines"), at $0 against a run-now baseline of $0, with GPUs free, exit 0. A one-item list and the CSV's `|`-separated cell were not affected. An empty list, or an item that is not a site name, is now a "bad job" error (exit 1) instead of a job that runs nowhere. No `--json` schema changes. Regression tests in `inference-ops/tests/shift-sites-list.test.mjs`; design in [docs/design/2026-12-24-shift-sites-list.md](docs/design/2026-12-24-shift-sites-list.md).

### Fixed: FleetScope's spill under cache-oblivious and KV-aware routing

- **FleetScope now spills a burst to the next pool when the router models prefix-cache locality.** A request queued with its session's cache hit, but admitted to an instance without that prefix, took its larger prefill work out of the pool's backlog instead of what it had added, so the backlog went far below zero (tens of millions of tokens on the Coding agent fleet template) and the pool looked idle to the router and the autoscaler. With cache-oblivious or KV-aware routing, primary-first routers never spilled and burst pools never scaled: on that template under KV-aware routing, SLO met was 15% with every request on-prem at 6 GPUs, and is now 53% with about half the requests on the neocloud. Runs with ideal prefix caching (the default) are unchanged.
### Fixed: FleetScope's live twin read `--now` in the machine's time zone, and ran on `--hours`, `--utc-offset` or `--days` it could not read
- **`fleetscope/tools/live-twin.mjs --now 2026-11-17T17:00:00` (no zone) now forecasts from 17:00 UTC on every machine, and a value it cannot use is exit 2 naming the flag.** `--now` went through `Date.parse`, which reads a date-time without an offset as local time, so the same backtest forecast from 17:00 UTC on a UTC server and from 01:00 UTC the next day on one in Pacific time, and printed that hour on the `--utc-offset` clock (default 0). A time without a zone is now UTC, as that clock and fleetops' `--from`/`--to` read it; one with a zone or `Z` is unchanged, and epoch seconds are accepted. Before, an unreadable `--now` failed as "Need at least a few points of history", `--hours abc` crashed on an empty forecast ("Cannot read properties of undefined"), `--utc-offset abc` stamped every alert, the ones sent to `--webhook` too, on the UTC clock with exit 0, and `--days abc` asked Prometheus for a NaN start. `--hours` above 12 is still capped at 12. Regression tests in `fleetscope/tests/live-twin-flags.test.mjs`; design in [docs/design/2026-12-23-live-twin-now-utc.md](docs/design/2026-12-23-live-twin-now-utc.md).
### Fixed: FleetScope's optimiser kept growing a pool that no longer changed anything
- **When growing the pool the optimiser picked leaves the simulated outcome exactly unchanged three steps in a row, it now stops with status `stalled`, names the pool and the size past which nothing changes, and keeps the graph from before those steps.** It used to keep growing that pool by 1.25× per step, up to 40 steps: on the Coding agent fleet template, whose SLO levels off at 98.5% from 55 on-prem H100s, a target of 99% (the default of `fleetops optimize candidates --graph`, or the editor's "Find the cheapest setup" set to 99%) was still growing past 18,800 instances after two minutes and 2.5 GB, and the Cross-site P/D split template at 100% ended at 71,718 decode instances with its SLO at 35.1% from the first step. An 80% N-1 floor on the Hybrid chat burst template ran away the same way: once on-prem is the largest pool, the N-1 check takes it down, so growing it leaves that SLO at 24.9%. On the seven built-in templates that have pools, at 90%, 95%, 99% and 100%, with and without GPU swaps and an 80% N-1 floor, every run now ends within 13 simulations and 14 seconds (24 of the 84 ran past 25 seconds before), and every target that was met is met with the same graph as before. The editor now says which pool stopped changing anything and at what size; `optimize candidates` still offers no FleetScope candidate then, as before. Regression tests in `fleetscope/tests/optimize-growth-stall.test.mjs`; design in [docs/design/2026-12-23-optimize-growth-stall.md](docs/design/2026-12-23-optimize-growth-stall.md).

### New: vLLM 0.35 upgrade checks

- **`aiinfra inference vllm-preflight --target 0.35`: vLLM 0.35's changes across a fleet, only where they apply.** It reports the flags 0.35 removes (`--mamba-cache-mode`, `--log-config-file`, `--disable-cascade-attn`: the engine no longer starts), the removed lm-format-enforcer structured-outputs backend wherever it is set, removed models (Mamba1, DBRX, TeleChat2/3, TeleFLM, OpenPangu-VL, Jina embeddings v5), LoRA engines that now need `--lora-enable-vocab-modules`, TorchAO and the legacy entrypoints deprecated for 0.37, and the Python 3.14 / CUDA 13.2.1 images. Each engine is checked only for the releases after the version it runs (`--from`, else its `vllm/vllm-openai` tag), so an engine on 0.34 is no longer warned about 0.34's defaults. Findings carry `since`; profiles carry `version`; the output gains `from` (no existing field changed). Also `from` on the MCP tool `inference_vllm_preflight`. See `inference-ops/docs/vllm-preflight.md`.
- **SGLang 1.0 across a fleet (`aiinfra inference sglang-preflight --manifest FILE`).** Reads Kubernetes manifests (Deployments, Jobs, CronJobs, LeaderWorkerSets, ConfigMaps, a `kubectl` List) and checks every SGLang server for what 1.0 rejects at startup (removed flags and choice values, the `SGL_` prefix and renamed variables, DFLASH/DSpark speculative steps, pipeline parallel with `--scheduler-recv-interval`, EPLB recorder modes) and for the admin key 1.0 now requires: RL trainers, scripts and hooks in the same namespace that push weights, pause generation or load LoRA on a server without `--admin-api-key` get HTTP 403, `--api-key` no longer unlocks them; also literal or shared admin keys, probes on admin routes without `Authorization`, `sgl-model-gateway` (removed, use sgl-router) and `data_parallel_rank`. Also over MCP (`inference_sglang_preflight`, `manifests`).
### Fixed: `aiinfra inference probes` read an NGC container release (`nvcr.io/nvidia/vllm:25.09-py3`) as vLLM 25.9.0
- **An NGC vLLM container tag such as `nvcr.io/nvidia/vllm:25.09-py3` no longer reads as vLLM 25.9.0 in `aiinfra inference probes`.** The tag is the container's year.month release, not the vLLM inside it, but "25.9.0" compares above 0.35, so a `/health` readiness probe got the `health-generate-available` note recommending `/health_generate` (served from vLLM 0.35), and a `/health_generate` probe on an older vLLM was never warned that it gets 404. The version is now unknown (`engine.version` null, no version in the table), `/health_generate` is not judged either way, and a `version-unknown` note says why and points to NGC's support matrix. An NGC release is known by the `nvcr.io` registry, a `tritonserver` name or NGC's `-py3` suffix, the same rule as for `inference bom`; images tagged with vLLM's own version (`vllm/vllm-openai:v0.35.0`) read as before. No `--json` shape changes (a new finding id). Regression tests in `inference-ops/tests/probes-ngc-release.test.mjs`; design in [docs/design/2026-12-24-probes-ngc-release.md](docs/design/2026-12-24-probes-ngc-release.md).
### Fixed: `aiinfra inference drift` and `vllm-preflight` skipped vLLM's `-tp`, `-pp`, `-dp` and `-q`
- **vLLM's single-dash aliases now read as their long flags in engine command lines.** Only `--` words were read, so `vllm serve m -q fp8 -tp 4` had no quantization and no tensor parallelism: `drift` reported a site using `-tp 4` against one using `--tensor-parallel-size 4` as different, missed `-q fp8` against `-q awq` (a behavior difference) and passed `--fail` with exit 0, and `vllm-preflight` missed `-q fp_quant` and `-q torchao`. A boolean flag before one of them (`--enable-prefix-caching -q awq`) also took it as its value. `-O` and other single-dash words are still not read. `--json` keeps its shape. Regression tests in `inference-ops/tests/drift-short-flags.test.mjs`; design in [docs/design/2026-12-22-vllm-short-flags.md](docs/design/2026-12-22-vllm-short-flags.md).
### Fixed: `aiinfra inference drift` read a command line saved as `args.txt` as a `/metrics` scrape and dropped it
- **A `.txt` site file is now a scrape only when its content is one (`# HELP` / `# TYPE` lines or `vllm:` series); otherwise it is read as the command line it is, and a site file nothing is read from is exit 2 naming the site and the file.** Every `.txt` went to the metrics reader, so the layout [inference-ops/docs/drift.md](inference-ops/docs/drift.md) shows (`--site cloud=cloud/args.txt,cloud/metrics.prom`) lost the whole command line: the example cloud site's 131,072-token context and `pythonic` tool parser showed as `(default)`, and two sites whose command lines were both saved as `.txt` printed nothing and passed `--fail` with exit 0 against a 32k vs 128k context and a missing tool parser. `aiinfra inference bom`, which reads site files the same way, left such a site out of the bill of materials and now lists it. In `drift`, a scrape with no `vllm:cache_config_info`, an empty command line or a manifest container with no args or image also dropped out without a word. `.prom`, `.metrics`, `.args`, `.sh` and manifests read as before; `--json` keeps its shape. Regression tests in `inference-ops/tests/drift-site-files.test.mjs`; design in [docs/design/2026-12-24-drift-txt-args.md](docs/design/2026-12-24-drift-txt-args.md).
### Fixed: a blank CSV cell takes the default in `inference lora`, `mig` and `retire`

- **A blank cell is a value left out, as a missing column or a JSON null is.** The CSV reader keeps a blank cell as `""`, which the `??` defaults let through: in `aiinfra inference lora` a blank `rank` became rank 0 and the adapter was silently dropped, and a blank `rps` beside a filled `requests_per_day` became 0 req/s; in `inference mig` a blank `gpu_share` or `replicas` stopped the run with an error; in `inference retire --usage` a blank `model_group` beside a filled `model` stopped the run, and a blank `requests` beside a filled `count` counted 0. Each now takes the default (rank 16, gpu_share 0.1, replicas 1) or the next named column. `inference-ops/src/cells.mjs`; tests in `inference-ops/tests/blank-cells.test.mjs`.
### Fixed: `aiinfra inference lora` planned for fewer adapters than the file listed, exit 0
- **An adapter row it can't use is now exit 2 naming the row and the field, not a row left out of the plan.** A rank or rate that wasn't a number (`sixteen`, `1x`), a negative rate, a rank of 0 or below, or a missing name dropped the row without a word, so `--max-loras`, `--max-cpu-loras`, the slot memory and the routing map covered only the adapters left, and a file whose rows all failed said only "no adapters". A rank above 512 passed through as `--max-lora-rank 1024`, which vLLM doesn't accept (it takes 8, 16, 32, 64, 128, 256, 320 or 512; [inference-ops/docs/lora.md](inference-ops/docs/lora.md)). A rank that isn't a whole number, JSON that isn't a list of rows, and a row that isn't an object are refused too; a duplicate name is now exit 2 as well. Blank cells keep their defaults and empty rows are still skipped; `--json` keeps its shape. `inference-ops/src/lora.mjs`; tests in `inference-ops/tests/lora-adapter-rows.test.mjs`; design in [docs/design/2026-12-23-lora-adapter-rows.md](docs/design/2026-12-23-lora-adapter-rows.md).

### New: where data goes, checked against the code

- **[docs/DATA-FLOW.md](docs/DATA-FLOW.md) lists every network call the package can make: when it runs, where it goes, what it sends and what guards it**, plus the secrets the tools read and a threat model of the data paths. `tests/egress.test.mjs` scans the packed files and fails CI on a call the table doesn't list. Writing it found one gap, now closed: fleetops' Ask model fallback ignored the egress allowlist, so `--on-prem` or `FLEETOPS_EGRESS_ALLOW` now refuses a model endpoint outside the list before anything is sent (and `http://[::1]` counts as this machine).

### New: air-gapped bundle and security review sheet

- **`aiinfra airgap --registry REG --out DIR` gets the chart ready for an air-gapped or sovereign cluster.** It reads the chart and writes five files. `bundle.json` lists every image with its source and mirrored name. `mirror.sh` has a `pull` step for the connected side (pull, save, package the chart, `SHA256SUMS`) and a `push` step for the private side (check, load, push). `values-airgap.yaml` points every image at the private registry and turns off the Grafana plugin download. `Dockerfile.grafana` bakes the Infinity plugin into Grafana outside the volume the chart mounts. `SECURITY-SHEET.md` is one page for a security review: what runs, ports, egress before and after, every ClusterRole rule, privileges and what is stored. Nothing is pulled, pushed or installed. Tests fail when the chart gains an image, a rule, a port or a values key the bundle doesn't carry. Agents can run it through the MCP server. See `docs/DEPLOY.md`.
- **Which service failed (`fleetops rca localize`), measured on RCAEval.** A new `metric` record kind holds per-component series, `fleetops data import rcaeval` reads RCAEval's failure cases (metrics, logs and traces of a microservice system, with the root-cause service), and `rca localize` finds the change point and ranks the services by how far their metrics left their normal range (median and IQR before the change, floored at 1% of the level), the BARO approach. `rca diagnose` lists the components that moved most and `rca eval` scores `"cause": "component"` labels. On RCAEval's Online Boutique cases (167, tuned on RE1-OB, RE2-OB held out), the root-cause service is first in 81% and in the top 3 in 95% given the injection time; on RE2-OB the change point is found in 93% of cases with a false change in 2% of normal periods. The weekly public-data run re-checks RE2-OB ([validation/public/rcaeval.md](validation/public/rcaeval.md)).
### Fixed: `aiinfra airgap` dropped `--flag=value`, misspelt flags and bare arguments without a word
- **`aiinfra airgap` now reads `--tag=T` and `--out=DIR` as `--tag T` and `--out DIR`, and refuses a flag it doesn't know, a value flag with no value, a flag given twice, a value on `--json` or `--help`, and a bare argument.** It found its options with `argv.indexOf`, so `--registry REG --tag=0.9.0 --out=airgap/` planned the chart's own tag (0.8.1) instead of 0.9.0, mirror script and values included, wrote nothing, and exited 0; `--registry=REG` was refused as no registry; a misspelt flag (`--tagg`, `--output`), a bare folder name and `--out` with nothing after it were dropped the same way. Each of these now exits 2 naming the flag, through airgap's own error line and usage; `--help` and `-h` still print the usage. Commands spelt as before, and agents reaching it through the MCP server's `run_command`, read as before; no `--json` changes. Regression tests in `tests/airgap-args.test.mjs`; design in [docs/design/2026-12-22-airgap-args.md](docs/design/2026-12-22-airgap-args.md).
### Fixed: node admission counts new ECC errors per GPU

- **`fleetops admit check` no longer rejects a node for uncorrectable ECC errors its GPUs had before the burn-in.** The burn-in check took the highest `eccDbeTotal` on any GPU minus the lowest on any GPU, so one GPU with 2 lifetime errors among seven with none read as "2 new uncorrectable ECC error(s)" and failed the node every time, and a sample without the field counted as 0. It now adds each GPU's own rises in time order: old counts, missing samples and a counter reset after a reboot are not new errors; a rise during the burn-in still fails the node, with the count. No `--json` changes. See `docs/design/2026-12-21-admission-ecc-per-gpu.md`.
### Fixed: node admission counted GPUs sampled a second apart as a 1 s sampling interval
- **`fleetops admit check` now counts burn-in hours at each GPU's own sampling interval.** The burn-in check multiplied the node's distinct load timestamps by the median gap between them, so when a node's GPUs carry their own timestamps a second apart in each scrape (per-GPU exporter targets, OTLP points, rows each stamped with their own time) the step read as 1 s and 7 h of load on 8 GPUs counted as 0.9 h, leaving the node waiting on a burn-in it had finished (0.0 h with timestamps milliseconds apart). It now takes the median gap between each GPU's own samples and counts the union of the time those samples cover; samples taken together count as before. No `--json` changes. See `docs/design/2026-12-22-burn-in-staggered-samples.md`.
### Fixed: node admission crashed on a few days of burn-in samples, and rejected every node when peers' NCCL results had no value
- **`fleetops admit check` and `admit apply` now evaluate a node with more than about 125,000 loaded device samples instead of failing with "Maximum call stack size exceeded".** The burn-in check spread every loaded sample into `Math.max` for the hottest GPU and HBM temperature; three days (the gate's `lookbackS`) of 8 GPUs scraped every 15 s is 138,240 samples. It now takes the maximum with a loop (`maxOf` in `src/stats.mjs`), the follow-up `docs/design/2026-12-21-large-array-spreads.md` left for after #257. Two more fixes in the same check: an admitted peer's `nccl-allreduce` result without a `value` (the `check` schema allows one) counted towards the three a peer median needs and made the reference NaN, so every node of that SKU failed with "NaN% of NaN"; only numbers count now, so with fewer than three the policy's `ncclRef` applies, or the check waits as missing (the node stays out, incomplete, not rejected). And a burn-in whose samples carry no temperature read "max -Infinity°C"; it now says "no GPU temperature in the samples". No `--json` shape changes. Regression tests in `fleetops/tests/admission-incomplete-data.test.mjs`; design in [docs/design/2026-12-24-admission-incomplete-data.md](docs/design/2026-12-24-admission-incomplete-data.md).
### Fixed: fleetops CSV imports shifted columns on a quoted field, and read nothing from fully quoted files
- **`fleetops data import acme`, `azure-llm`, `gentd26`, `rcaeval`, `philly-machines` and `racks` now read CSV as RFC 4180 does: a field in double quotes keeps its commas, and any field may be quoted.** They split each line on every comma, so `"San Jose, CA"` in a racks file became the site `"San Jose`, a quoted comma in an AcmeTrace row moved every later column, and a file with every field quoted (PowerShell's `Export-Csv`, DuckDB's `FORCE_QUOTE`) imported no jobs from `acme`, or stopped `azure-llm`, `rcaeval` and `racks` with a missing-column error. A UTF-8 byte order mark (Excel's "CSV UTF-8") no longer files every AcmeTrace job as `acme:undefined`. They now read through the streamed reader `data import openrca` already used. No `--json` changes.

### New: findings as OpenTelemetry and Datadog metrics

- **`fleetops data export otel-metrics|datadog --out FILE` writes each diagnostic command's current findings as gauges for the monitoring a team already runs.** `aiinfra.finding.count` (by command, severity and entity type; per entity with `--per-entity`) and `aiinfra.finding.run.age` (seconds since each command's latest run), as an OTLP/JSON request for `/v1/metrics` or Datadog `/api/v2/series` payloads (one per line, each under 512,000 bytes, tags normalized as Datadog stores them). Each command's latest run within `--max-age` (24 h) counts; series seen earlier in the window report 0. Only counts leave: titles and evidence stay in the store. Files only, nothing is sent. Tested on real `fleetops qos` output read back through fleetops' own OTLP reader; not yet posted to a live collector or Datadog. See `docs/FINDINGS-METRICS.md`.
### Fixed: Datadog payloads with non-ASCII tags could be over the 512,000-byte limit (`fleetops data export datadog`)
- **Each `/api/v2/series` payload is now measured in the UTF-8 bytes that are posted, not in JavaScript string length.** Datadog takes at most 500 KB (512,000 bytes) a payload ([submit metrics](https://docs.datadoghq.com/api/latest/metrics/submit-metrics/)). Batches were cut by `JSON.stringify(...).length`, which counts UTF-16 code units, while tags keep letters of any script, so a CJK character in an entity id, command or `--tags` value counted 1 and weighs 3 bytes on the wire: 4,000 per-entity series with Japanese node names came out as a first payload of 671,056 bytes (about 2.6× the limit at worst, when every tag is CJK up to its 200 characters), which Datadog rejects. ASCII-only exports split exactly as before. No `--json` changes. Regression tests in `fleetops/tests/findings-metrics-dd-utf8.test.mjs`; design in [docs/design/2026-12-22-dd-payload-utf8-bytes.md](docs/design/2026-12-22-dd-payload-utf8-bytes.md).

### New: one query layer for agents

- **`aiinfra query` (`fleetops query`): one typed, read-only way to ask the fleet store anything.** `query schema` lists one dataset per record kind with each field's unit and whether it is a window percentile or a cumulative counter, and what this store holds (absent is not zero); `query run NAME --param k=v` runs twelve saved questions (a GPU's blast radius, XID timeline, pools over a TTFT target, shed by priority band, noisy ports…); `query run --query 'FROM log | SINCE 24h | FOLLOW holder AS h | …'` or `--tree JSON` runs any other, with FOLLOW resolving a GPU, pod, node or pool at each row's own time and saying how sure it is. Missing values stay unknown, percentiles are exact, a percentile of a percentile or a sum of a counter is refused, budgets can only be lowered. New record kind `finding` (`fleetops data import findings`) puts every diagnostic command's findings in one shape. MCP tools `fleet_schema`, `fleet_saved_query`, `fleet_query`; skill `fleet-query`; new `--json` schemas `fleetops.query.schema` and `fleetops.query.run`, and the input schema `fleetops.query.tree`. See `fleetops/docs/QUERY.md`.
- **Root-cause accuracy on OpenRCA, and a component localizer for service telemetry (`fleetops data import openrca`, `fleetops rca localize`, rule `component-fault`).** A `metric` record kind carries per-component KPIs, span latency and log errors. The new rule ranks the component whose series changed most unusually for that series, with the onset and the fault class its family names; network says latency or packet loss and gives no reason. `rca eval` scores labels the way OpenRCA does, alongside another tool's answers. On OpenRCA Bank's 136 tasks: mean score 0.367 against the published RCA-agent's 0.222, component 47% against 27%, time 34% against 19% ([validation/public/openrca.md](validation/public/openrca.md)).
- **The query layer in the browser and over HTTP.** `fleetops query ui` (and `/query` on `fleetops serve`) is a page to run queries and read results as a table: datasets with their coverage, saved-query forms, an editor that points at the line and column of an error, units, *unknown* for missing values, certainty badges, sorting, click-to-filter, CSV and JSON export, and shareable links. `POST /api/fleet-query` and `/api/fleet-query/schema|saved` (role read, audited) return what the command line returns; a scoped token queries only its tenant's records, at every scan and FOLLOW hop. `fleetops query run --html FILE` writes one result as a standalone page. See `fleetops/docs/QUERY.md`.
- **Infrascry, on the Pages site.** The query page has a name, Infrascry, and a place among the browser tools (landing page and side menu): the same query engine runs in the page on the synthetic demo fleet, and **Your fleetops** connects it to your own server, which allows it with `--cors-origin ORIGIN` on `fleetops serve` and `fleetops query ui` (also `FLEETOPS_CORS_ORIGINS`; off by default, exact origins only, never `*`, only the query routes). The page on `fleetops serve` carries the side menu; time columns now say UTC, as their cells show. No `--json` changes.
- **Ask the fleet in plain English (`aiinfra query ask`, MCP `fleet_ask`, the Ask box in Infrascry).** "What is the TTFT in EU?" or "When did TTFT degrade, and was it concurrency or context length?" becomes queries in the query language, run on the same engine, with a few sentences built only from their results and the queries shown beside them. No model and no network; names (regions, sites, pools, models) are matched against what the store holds, never guessed, and what it didn't understand is listed. Two new stages do the analysis: `DEGRADATIONS metric BY key` (windows above median + 3 × MAD, as episodes) and `DRIVERS metric FROM f1, f2 BY key` (Spearman rho and lift in degraded windows, with a verdict; correlation, not cause). The demo fleet gains regions (us-west, eu-west), two longer serving series and EU request records. New `--json`: `fleetops query ask` (schemas/fleetops.query.ask.schema.json); `fleetops query run` results may carry `notes`.

- **Infrascry data scope:** rolling live and custom historical UTC windows, infrastructure/serving region, site, pool and service-type selectors apply to Ask, saved queries and FleetQL before aggregation; visible metadata and unknown attribution warnings, plus scope-preserving serving ingest. See FleetOps QUERY.md. Guided source selection, local normalized JSON snapshots (with bounded export), source coverage, and a collapsed advanced editor make investigations accessible without a connected server.
### Fixed: `query ask` answered "since DATE HH:MM:SS" over the last 24 h
- **A question that names its start to the second ("TTFT since 2026-12-01 02:00:30") is now answered from that second to the latest record (`fleetops query ask`, MCP `fleet_ask`, the Ask box in Infrascry).** The time was normalized by appending `:00` to any value ending in two digit pairs, so `02:00:30` became `02:00:30:00`, which does not parse, and the answer silently fell back to the 24 h up to the latest record. Dates alone and `HH:MM` read as before; a date and time that still does not parse now adds a note saying the last 24 h was used. No `--json` shape changes. Regression tests in `fleetops/tests/query-ask-since-seconds.test.mjs`; design in [docs/design/2026-12-24-ask-since-seconds.md](docs/design/2026-12-24-ask-since-seconds.md).
### Fixed: Datadog tags cut through a character, or not starting with a letter (`fleetops data export datadog`)
- **Tags are now cut at 200 without splitting a character, and a `--tags` key that would not start with a letter is refused.** Datadog tags must start with a letter and can be up to 200 characters, with all Unicode letters supported ([Tagging](https://docs.datadoghq.com/getting_started/tagging/)). The cut counted UTF-16 code units while tags keep letters outside the Basic Multilingual Plane, so an entity id or `--tags` value with one such letter (𠮷, U+20BB7, as in Japanese names) at the 200th unit kept half of it, written as the escape `\ud842`, an invalid tag; that half is now dropped. `--tags 9gpu:x` (or `-env:prod`, `__:x`) was written as given and now stops the export before any file is written, naming the entry; `otel-metrics` still takes it. ASCII and other tags are unchanged. No `--json` changes. Regression tests in `fleetops/tests/findings-metrics-dd-tag-letters.test.mjs`; design in [docs/design/2026-12-22-dd-tag-surrogate-letter.md](docs/design/2026-12-22-dd-tag-surrogate-letter.md).
### Fixed: gateway keys with `all-team-models`
- **`aiinfra inference keys` reads `all-team-models` as the team's list.** A LiteLLM key whose models are `["all-team-models"]` can call every model its team can, as an empty list does; the audit read it as one model named `all-team-models`, so it never checked that key's data classes and a key that could send a class to a group its team isn't cleared for passed `--fail`. It is now checked against its team's list, or every model with no team. No `--json` shape change.
### Fixed: `aiinfra inference keys` read export times with no zone in the machine's local time
- **A key's `expires`, `created_at` and `last_active` written without a zone (`2026-12-06 01:00:00`, as an export read straight from LiteLLM's database can be), and a zone-less `--now`, are read as UTC, as a date alone already was.** They were read in the time zone of the machine running the audit, so a key that expired at 01:00 UTC was still active, and passed `--fail`, on a laptop in Los Angeles, and stale-key findings moved by hours from one machine to another. Times with `Z` or an offset read as before. No `--json` shape change.

### Fixed: DCGM's "no value" read as a reading

- **gpu-health no longer quarantines GPUs on DCGM's not-supported sentinels.** When DCGM can't read a field it returns a sentinel (`9223372036854775794` is INT64 NOT_SUPPORTED; [DCGM API enums](https://docs.nvidia.com/datacenter/dcgm/latest/reference/dcgm-api/dcgm-api-enums.html)), and dcgm-exporter prints it as the value; ingest took it as a reading, so a GPU whose row remapping DCGM reports as not supported (before Ampere) showed "row remapping failed" and was quarantined, and a briefly blank ECC counter counted 9.2e18 uncorrectable errors. DCGM's INT64 and FP64 sentinels now leave the field absent (the check reads as blind), in `gpu-health` and in fleetops' live exporter scrape. Not yet in fleetops' Prometheus pull ([design](docs/design/2026-12-21-dcgm-blank-values.md)).

### New: AMD MI300X and MI355X throttling and compute partitions

- **gpu-health on AMD Instinct MI300X, MI325X and MI355X: thermal throttling, socket power and compute partitions.** The share of each interval in a thermal violation (socket, HBM, voltage rail, processor hot) from AMD's device-metrics-exporter becomes `throttle`, so the throttling check, blind on AMD until now, runs on MI300-series and later; package-power (PPT) residency is left out. `gpu_package_power` is read as power. A GPU in DPX, QPX or CPX is one device per partition, with `partition` and `partitionMode` on each sample; the 0 W and missing violations the exporter reports on partitions other than 0 are dropped instead of read as measurements, and partitions sharing one `gpu_id` become `gpu.partition` instead of being merged. Fixtures for MI300X (SPX, CPX, DPX) and MI355X in the exporter's documented shape. The ingest mapping gains a `max` aggregation and a `partition` entry. See `gpu-health/docs/VENDORS.md`.
### Fixed: gpu-ledger read a time with no zone in the machine's local time
- **`gpu-ledger` `--from`, `--to`, `--now` and `import maas --origin`, and a commitment's or a capacity entry's `from`/`to`, written without a zone (`2026-11-10 00:00`, `2026-11-10T00:00:00`) are read as UTC, as a date alone already was.** They went through `Date.parse`, which reads a zone-less date-time in the time zone of the machine running the ledger, so the same `gpu-ledger report --from "2026-11-10 00:00" --to "2026-11-11T00:00:00"` over one day of 8 neocloud H100s, priced with `gpu-ledger/examples/ledger.example.json`, billed $478.08 under `TZ=UTC` and $318.72 under `TZ=America/Los_Angeles`, while the report still printed its window in UTC; the importers already read zone-less record times as UTC. Times with `Z` or an offset, dates alone and epoch seconds read as before; no `--json` shape change. Regression tests in `gpu-ledger/tests/zoneless-utc.test.mjs` (run under UTC, Los Angeles and Kolkata); design in [docs/design/2026-12-24-ledger-zoneless-utc.md](docs/design/2026-12-24-ledger-zoneless-utc.md).
### Fixed: a GPU commitment counts only the work in its own period

- **gpu-ledger's `commitment` insight measures use inside the commitment's `from`–`to`.** Work before a commitment started or after it ended counted towards it, so a commitment that started after the work stopped read as fully used and was never reported (8 H100s idle for 15 days, 2,880 GPU-hours, showed nothing), and two commitments in turn on the same provider and GPU type each counted all the work. A commitment with no period is unchanged. See `docs/design/2026-12-21-commitment-period.md`.
### Fixed: gpu-ledger dropped commitments and capacity dated as ISO dates
- **A commitment's or a capacity entry's `from`/`to` written as an ISO date (`"2026-01-01T00:00:00Z"`, as `gpu-ledger/examples/ledger.example.json` writes them) is now read, as epoch seconds already were.** The ledger compared the string with the window's epoch seconds, so the period became NaN and the entry was skipped without a word: with the example config, 8 neocloud H100s for a week against its 64-GPU neocloud commitment (13% used: 9,408 of 10,752 committed GPU-hours in the week unused) gave no `commitment` insight, and a dated capacity entry added no unallocated capacity. A date that doesn't parse now stops `report`, `insights` and the other ledger commands with an error naming the entry (`prices.commitments[0] from: "next spring" is not a date …`) instead of dropping it. Undated entries and epoch seconds read as before; no `--json` changes. Regression tests in `gpu-ledger/tests/window-dates.test.mjs`; design in [docs/design/2026-12-22-ledger-iso-windows.md](docs/design/2026-12-22-ledger-iso-windows.md).
### Fixed: gpu-ledger `--top`, `--format` and time flags it can't read are refused, naming the flag
- **`gpu-ledger report` and `insights` refuse a `--top` that is not a whole number of 1 or more, and `report` a `--format` other than `text`, `md`, `json` or `html`; `--from`, `--to`, `--now` and `import maas --origin` refuse a time that isn't an ISO date or epoch seconds, or a date that doesn't exist.** Before, `--top abc`, `--top 0` or `--top -3` cut every group row and every saving out of the report, exit 0, so it read as nothing to save (on `gpu-ledger demo`, 13 savings worth $51,382 a month, gone), and `--top 2.5` printed "… 10.5 more"; `--format bogus` printed text; `--from garbage` stopped on "Invalid time value", naming no flag; a date that doesn't exist rolled into the next month (`--to 2026-11-31` read as 1 December, `--to 2026-02-30` as 2 March); `import maas --origin nope` wrote records with no start and printed "NaN GPU-h", exit 0. Each now exits 1, as the CLI's other usage errors do, naming the flag and the value (one JSON error object under `--json`), and prints and writes nothing. Usable values read as before; no `--json` changes. Regression tests in `gpu-ledger/tests/cli-flag-values.test.mjs`; design in [docs/design/2026-12-24-ledger-flag-values.md](docs/design/2026-12-24-ledger-flag-values.md).

### New: ClusterProof evidence bundles (`fleetops proof`)

- **`fleetops proof add` records what was measured on a GPU cluster (burn-in, diag, NCCL/RCCL, fio, throughput, inventory) as hash-chained lines in a bundle a tenant or an auditor can carry away, and `fleetops proof verify` checks it from the bundle alone.** Each record names the cluster, node and device, the chip's vendor (gpu-health's profiles: NVIDIA, AMD, Intel Gaudi, SambaNova, AWS Neuron, TPU) and model, the tool and version, the verdict and measured values with units, and keeps the tool's raw output by SHA-256 in `raw/`. Lines are canonical JSON (RFC 8785 for these values) chained like gpu-health's audit log; verify finds an edited, removed, inserted or reordered record, a changed or missing raw file, a cut line, and with `--head` records cut from the end, each with its line, and exits 1. Format v0 (AIT-35, the part that works without the store); `verify` is `run_command` over MCP, `add` is not. Tested on synthetic NVIDIA, AMD and Gaudi records only; no bundle from a real cluster yet. See [docs/CLUSTERPROOF-EVIDENCE.md](docs/CLUSTERPROOF-EVIDENCE.md).

### New: Intel Gaudi and AWS Trainium health

- **gpu-health reads Intel Gaudi and AWS Neuron (Trainium, Inferentia) devices.** New vendor profiles `gaudi` (Intel's Gaudi Prometheus metric exporter: utilization, memory, on-chip temperature, power, clocks, PCIe width, and pending HBM rows as ECC and remap signals) and `neuron` (neuron-monitor: NeuronCore utilization averaged per device, runtime memory, HBM and SRAM ECC events, hardware execution errors as the instance's fault counter), with fault codes, repair ladders (a person resets a Gaudi device with hl-smi; on Trainium only the instance and AWS) and their blind spots in the coverage table. Mapping keys may now name one label value (`metric{label=value}`), and `mapping.fold` turns a per-core label into a device id. See `gpu-health/docs/VENDORS.md`.


- **Dashboards and alerts on the OpenTelemetry GenAI token metrics, checked against semantic-conventions-genai v0.1.0 (`gpu-health metrics-lint`).** The conventions' first standalone release removes the `gen_ai.client.token.usage` histogram and its `gen_ai.token.type` attribute for per-type counters (`gen_ai_client_inference_usage_input_tokens_total`, `…_output_tokens_total`, cache and reasoning counters) and per-operation histograms. `metrics-lint` now flags queries on `gen_ai_client_token_usage_sum`, `_count` and `_bucket` (and their dotted Prometheus 3 spellings) and on the `gen_ai_token_type` label, picks the replacement from the query's token-type matcher, and with scrapes tells a blank panel (error) from a fleet that runs both conventions, where a panel on either name alone undercounts (info). `aiinfra hybrid lint` reports `gen_ai.usage.cache_creation.input_tokens`, renamed `gen_ai.usage.cache_write.input_tokens`. MCP: `run_command` with `gpu-health metrics-lint`.

- **Single-file binaries, no Node.js needed (`aiinfra-linux-x64`, `-linux-arm64`, `-darwin-arm64`, `-win-x64.exe`).** Each is `aiinfra` with Node.js built in (Node.js single executable applications), built from the files `npm pack` ships, and runs every CLI, the MCP server, `up` and `doctor`. On first run it checks the embedded files' SHA-256 and extracts them once into a versioned cache folder (`AIINFRA_HOME`, else the platform's cache folder). A copy named `fleetops`, `gpu-health` or another of the package's commands runs that command. The Binaries workflow builds and smoke-tests each binary on its own platform and attaches them with `SHA256SUMS` to each release. They are unsigned. `node scripts/build-binary.mjs` builds one locally. See `docs/BINARIES.md`.
- **The cloud bill against the AI gateway (`gpu-ledger focus-reconcile`).** It compares the cloud bills' FOCUS exports with LiteLLM's FOCUS export per provider and day. It reports what a plain union counts twice, model spend that never went through the gateway, gateway prices above the bill, and `ServiceProviderName` vs `ProviderName` drift (LiteLLM v1.112.0 stopped writing `ProviderName`). `--emit` writes the bill's model rows split by caller and model, adding up to the bill exactly. See `gpu-ledger/docs/FOCUS-RECONCILE.md`.
- **Which gateway model groups survive their models' retirement (`aiinfra inference retire`).** LiteLLM v1.110 alerts on a running gateway when a configured model retires within 30 days; this answers what that does to each model group, offline and in CI, across several gateways. From `model_info.deprecation_date`, provider notices (`--retire`, globs; cloud lifecycle pages, on-prem decommissions) and the cost map's `deprecation_date`, each group is `ok`, `degraded` (share of deployments and rpm/tpm lost), `fallback-only` (with the path), `dead` or `retired-now`; fallback targets that retire (the failover of every group pointing there dies), a group fine on one gateway and dead on another, and named replacements already served or not. `--usage` ranks by traffic; a deployment with no date is unknown, never safe; `--fail` exits 3. Typed MCP tool `inference_retire`. See `inference-ops/docs/retire.md`.

### Fixed: `aiinfra inference retire --usage` ranked a group as one nobody calls when it couldn't read its request count
- **A `--usage` request count or spend it can't read is exit 2 naming the file, row, group and column, not a plan on a wrong figure.** A row with no `requests`, `count` or `request_count` (as in a LiteLLM spend-log export, one row per call) counted 0, so every group came out low priority, and a negative count did the same; a `spend` such as `$8,400.50` or `1,200` became unknown and left that row out of the group's spend total. All exited 0. A row now needs a request count (write 0 for a group nobody called) and both figures must be plain numbers, 0 or more; a currency sign or thousands separator is refused rather than guessed, since the comma is the decimal mark in some locales. A blank `spend` is still unknown, and readable files plan exactly as before. `inference-ops/src/retire.mjs`; tests in `inference-ops/tests/retire-usage-cells.test.mjs`.

### New: the inference chips already in service, Gaudi 2, Inferentia2 and SN40L

- **Intel Gaudi 2, AWS Inferentia2 and SambaNova SN40L in the accelerator registry, so the Sizer, FleetScope and fleetops name and size the chips enterprises and neoclouds already serve on.** Gaudi 2 (HL-225H) carries Intel's published figures (96 GB at 2.46 TB/s, 432 BF16 and 865 FP8 TFLOPS, 600 W) and is not estimated, so FleetScope simulates it and picks it as Intel's spec-sheet chip when no representative is set. Inferentia2 (32 GB at 820 GB/s, 190 TFLOPS, `inf2.*` instance types, $1.08 per chip-hour from AWS's on-demand price) and SN40L (64 GB at 1.8 TB/s, 638 BF16 TFLOPS, no FP8) are marked estimated: neither source gives chip-to-chip and network bandwidth per chip. Telemetry names (`HL-225H`, `Intel Gaudi 2`, `AWS Inferentia2`, `SN40L`) now resolve to them. Sources in [ACCELERATORS.md](inference-sizer/docs/ACCELERATORS.md); design in [docs/design/2026-12-21-inference-chips-in-service.md](docs/design/2026-12-21-inference-chips-in-service.md). Not validated on a real Gaudi 2, Inf2 or SN40L run.

### New: more chips to size, marked estimated

- **Intel Gaudi 3, AWS Trainium2 and Trainium3, SambaNova SN50 and Intel Crescent Island in the accelerator registry, each marked estimated.** Their figures come from launch announcements, instance pages and spec sheets, not from a measured run: each entry carries `estimated: { basis, assumed, note }` and a label ending in "(estimated)", so the Sizer page's hint, `aiinfra sizer` text, `--compare` and `--list` all say so, and `--json` adds `gpuEstimated` (absent for measured chips). New vendor adapters `gaudi`, `neuron`, `sambanova` and `intel`: fleetops' Kubernetes inventory counts `habana.ai/gaudi`, `aws.amazon.com/neuron` and `gpu.intel.com/xe` nodes, trn2 instance types name the chip, and serving manifests ask for `--image` (or refuse SambaNova, which has no device plugin resource) instead of guessing. See `inference-sizer/docs/ACCELERATORS.md#estimated-chips`.
- **KV reuse by cache lifetime, and agent traces from FreeInference (`aiinfra inference kv-tiers --ttl/--ttls/--cache-block`, `agentic`).** Evaluated on FreeInference's agent trace (CC BY 4.0), kv-tiers now reads its requests (16-token `block_ids`, detected, no longer read as 512-token blocks, a 32x error in tier sizing that is now a warning), replays a fine trace at an engine's chunk size, and models a provider's or engine's cache lifetime: on the week of 2026-06-07 it matches the release's own cache replay within 0.13 points at every TTL from 1 s (47.5%) to none (97.9%). `agentic stats` and `fit` read the trace with subagents as their own streams, and the hit rate now counts only providers that report cache reads (97.4%, as measured; 92.7% before). A weekly public-data step re-checks both; MCP `inference_kv_tiers` takes the new inputs.
### Fixed: `aiinfra inference kv-tiers` read an empty or unreadable `--ttls` or `--sizes` entry as 0 or NaN, exit 0
- **Every `--ttls` and `--sizes` entry must now be a number of 0 or more (`none`/`inf` in `--ttls`); an empty, unreadable or negative entry, or a bare flag, exits 2 with the usage.** `Number('')` is 0 and `Number('abc')` NaN, so on the example trace `--ttls 60,,300` added a "0 s, 0.0%" TTL row, `--sizes 0,abc,128` swept a NaN size printed as `0`, `--sizes -64,128` a "-64.0 GB" tier, and a bare `--sizes` fell back to the default sweep, all with exit 0. `--json` keeps its shape. Regression tests in `inference-ops/tests/kv-tiers-lists.test.mjs`; design in [docs/design/2026-12-23-kv-tiers-list-flags.md](docs/design/2026-12-23-kv-tiers-list-flags.md).

### Fixed: training goodput per day

- **`fleetops goodput` counts an attempt that runs past midnight on every day it covers.** The per-day goodput (the `days` list in `--json`, the HTML report's chart) put all of an attempt's GPU-hours on the UTC day it started, so a day could show more GPU-hours than the fleet had and the days after it too few (`synthTraining` from 2026-11-16: 12,210 GPU-hours on one day for 352 GPUs, at most 8,448; one day's goodput read 40.4% for 63.7%). Each attempt is now spread over its days in proportion to its time in each, as the window clip already does; the days add up to the total.
### Fixed: `fleetops goodput` on a long-running attempt
- **`fleetops goodput` no longer stops with "Maximum call stack size exceeded" on an attempt that logs more than about 125,000 step records (about 35 hours of one-second steps logged every step), or on a step logged by more than about 125,000 ranks.** The same crash stopped `fleetops tune`, `tenant-report` and `/api/goodput`, and the live view's training goodput tile showed – with no error. The first and last step of an attempt, a restarted attempt's time to its first step and a step's slowest rank were taken with `Math.min(...)` and `Math.max(...)` over every record; they loop now (the shared `maxOf` and `minOf` in `fleetops/src/stats.mjs`), with the same results. No `--json` changes. Regression tests in `fleetops/tests/goodput-long-runs.test.mjs`; see `docs/design/2026-12-22-goodput-long-runs.md`.
### Fixed: `fleetops whatif` on a job known by its attempts reported "GPUs unknown"
- **`fleetops whatif job:NAME` now counts the GPUs of the job's live attempt, so it reports GPU-hours and dollars a month for a job whose placements are named `NAME#n`.** `fleetops goodput`'s demo week (`synthTraining`) and the Philly adapter (for a job scheduled more than once) write a job's placements as attempts (`pretrain-70b#14`) and its steps as `pretrain-70b`; `whatif` matched placements by the exact name, found none, and said "GPUs unknown (no placements for it): add --gpus N for GPU-hours" for every job of the demo week (256, 64 and 32 GPUs). A placement now matches by its base job name too, and an older attempt left without an end is not counted next to the one that replaced it; pods are still counted one by one. No `--json` shape changes: `measured.gpus` and `impact` are filled where they were missing. Regression tests in `fleetops/tests/whatif-attempts.test.mjs`; design in [docs/design/2026-12-22-whatif-attempt-gpus.md](docs/design/2026-12-22-whatif-attempt-gpus.md).
### Fixed: `fleetops whatif` priced, counted and measured on a `--gpu-hour`, `--gpus` or `--window` it could not read
- **A `--gpus` that is not a whole number above 0, a `--gpu-hour` that is not a price above 0, or a `--window` that is not a duration above 0 (seconds, `90s`, `30m`, `6h`, `2d`) is now a usage error in `fleetops whatif` (and `--window` in `fleetops whatif verify`): exit 2, `fleetops whatif: --gpus …` on stderr, nothing on stdout and no prediction recorded with `--record` (`{"error": …}` with `--json`).** Before, each went through with exit 0: `--gpus abc` became NaN, which hid the GPUs the job's placements show and printed "GPUs unknown (no placements for it)"; a bare `--gpu-hour` became 1, so a 64-GPU, 14% saving was priced at $6,541 a month instead of asking for a price; `--gpus -8` freed −817.6 GPU-hours a month, `--gpu-hour -2` saved $-13,082 a month, and `--window abc` (or `6h30m`) measured the default 6 h without a word. Usable values read as before; no `--json` shape changes. Regression tests in `fleetops/tests/whatif-flags.test.mjs`; design in [docs/design/2026-12-23-whatif-flags.md](docs/design/2026-12-23-whatif-flags.md).

### New

- **Catalog refresh (2026-12-21):** new models NVIDIA Nemotron-Labs Cascade-3 30B-A3B (23 Mamba-2 and 6 attention layers, sized with the Mamba-2 state as linear-attention state), Meta Muse Glimmer 1.5 30B (39 sliding-window and 13 global layers), and two August releases that were missing: GLM-5.3 Flash 320B-A18B (34 Kimi Delta Attention and 11 sparse MLA layers) and Qwen3.8-Flash-Next 125B-A6B (36 Gated DeltaNet and 12 Qwen Sparse Attention layers). The Hugging Face importer reads Nemotron-H's `hybrid_override_pattern` and Mamba-2 dims, GLM-5.3 Flash's `linear_attn_config`, and falls back to a computed head dim when a config sets `head_dim` to 0. Mistral 5 Flash and Nano Previews, InfiX-V1, Nex N3, Huawei Ascend 960, OpenAI Jalapeño and AMD MI430X are listed as not in yet, with why; the Trainium3 and Crescent Island rows are gone, as both are in the registry. No new chips. `sizer list` gains the new rows.
- **Catalog refresh (2026-12-14):** new model Aleph Alpha Bienenelfe 1.1 75B-A3.4B (40 sliding-window layers and 10 indexed sparse layers, of which 4 store their own K/V). The Hugging Face importer reads `kv_source_layers` into `kvKeep`. Grafana's O11y-1 Flash is listed with Qwen3.8 27B, whose layout it shares. Bienenelfe-Mini, Soket EKA-1, ZAYA1.5-8B-Diffusion and Qualcomm AI200 are listed as not in yet, with why; Ling-3.2-flash's row now says only its KDA shape is missing. No new chips. `sizer list` gains the new row.
- **Gateway incidents, and Alibaba GenTD26 as a public-data check (`fleetops data import gentd26`, `rca detect`).** `rca detect` watched only vLLM TTFT/TPOT and job failures, so a gateway model's failure rate or end-to-end latency (non-streaming, diffusion, embeddings) never raised an incident. It now watches each `gateway/model`: a CUSUM on latency p99 (windows of 20+ requests) and a Poisson CUSUM on failures against the expected count, as `latency` and `errors` incidents with targets. `load` compares a gateway's traffic with the same hours the day before, and a `gateway-stage` rule names the part of the request that grew. On GenTD26 (a Stable Diffusion serving system, gateway to pod GPUs, plus a three-week app trace): 21 incidents, 15 of them failure bursts, none blamed on the routine model and LoRA loads; the public-data validation runs it weekly.
- **The endpoint picker's move from the Gateway API Inference Extension to llm-d-router v1.0 (`aiinfra inference router-preflight`).** GIE v1.6.0 moved the EPP, InferenceObjective and the EndpointPickerConfig API to llm-d, and llm-d-router v1.0 refuses the old chart's `inferenceExtension` values, crash-loops on an EndpointPickerConfig outside `llm-d.ai`, reads objectives and RBAC under `llm-d.ai`, renamed its images and stops exporting the `inference_extension_*`, `inference_objective_*` and `inference_pool_*` series. It reads Helm values, manifests (ConfigMaps holding a config, InferencePools, objectives, Roles), Grafana dashboards and Prometheus rules and reports each change with its source and the documented replacement metric; `--values-out` writes the old values rewritten under `router.*` as a proposal to diff. MCP: `inference_router_preflight`.
- **NVIDIA Dynamo upgrades against its breaking-change ledger (`aiinfra inference dynamo-preflight`).** It reads DynamoGraphDeployments, DynamoGraphDeploymentRequests, any workload that runs `python -m dynamo.<component>`, operator and platform Helm values, Router policy files and command lines. It then reports the v1.6.0 and v1.7.0 ledger entries each component will hit: what fails at startup (GlobalPlanner's per-setting flags, power-of-two routing, KVBM, `dynamo.kv_dc_relay`, `--default-chat-template-kwargs` on workers, probe overrides without exactly one handler, multinode without roles), what is silently ignored (`DYN_ENABLE_RUST_NVTX`, `DYN_DISABLE_FRONTEND_ADMIN_API`, `NATS_SERVER` alone, `grovePreflight.enabled`) and what is deprecated. It also reports the ledger's Upcoming v1.8.0 and v1.9.0 entries, marked as upcoming. Each component is checked from the version it runs (`--from`, else its `ai-dynamo` image tag). `--fail` exits 3. Typed MCP tool `inference_dynamo_preflight`. See `inference-ops/docs/dynamo-preflight.md`.
- **Which gpu-health checks the dcgm-exporter collector list leaves blind (`gpu-health collectors`).** Reads collector CSVs, ConfigMaps, v1 YAML configs and dcgm-exporter manifests (flags, env, mounted ConfigMaps, `--configmap-data`, presets, the image tag) and reports, from gpu-health's own exporter mapping, each check a trimmed list leaves blind (no XID is an error: no GPU is drained for a hard fault), lines the exporter refuses, the retired PCIe throughput fields dcgm-exporter 4.8.4 removed (it fails to start with them), 4.10.0's renamed fields, exporters without Kubernetes mode, and with `--scrape` fields listed but not exported (profiling without DCP). `--fail` exits 3; over MCP through `run_command`. See `gpu-health/docs/COLLECTORS.md`.
- **DRA device health against the fleet's evidence (`fleetops dra-health`).** Reads the device taints DRA drivers publish, DeviceTaintRules, claims' tolerations and the health the kubelet reports in pod status (Kubernetes 1.36/1.37), and with `--store` compares them with gpu-health, NVSentinel and XID evidence by UUID or PCI address: pods on Unhealthy devices, tolerated NoExecute taints, stuck evictions, faulty GPUs nothing taints (with a dry-run DeviceTaintRule from `--emit`) and GPUs stranded by stale taints. Also over MCP through `run_command`. See `fleetops/docs/DRA-HEALTH.md`.

- **Your own tools in the fleet data layer.** `fleetops data import custom FILE --map MAP` turns JSON, JSON lines, CSV or Prometheus text from any tool into records of any kind, checked against the schema, with `--dry-run` to preview. Examples cover a fabric manager's port export and a RoCE exporter. See `fleetops/docs/CUSTOM-SOURCES.md`.
- **Will each engine image start on its nodes (`aiinfra inference cuda-preflight`).** Reads engine manifests and `kubectl get nodes` (GPU Feature Discovery labels), DRA ResourceSlices or a CSV, and checks each image's CUDA version against the nodes its selectors allow: the driver floor (13.x needs 580+), architectures CUDA 13 removed, drivers below the toolkit's own (runtime PTX JIT fails), ROCm/CUDA mismatches; rollouts that would half-fail and the driver that clears them. Knows vLLM 0.35's move to CUDA 13.2.1. Typed MCP tool `inference_cuda_preflight`.
- **Engine health probes against what the engine serves (`aiinfra inference probes`).** Reads Kubernetes manifests (Deployment, StatefulSet, LeaderWorkerSet, llm-d DisaggregatedSet roles, a `kubectl` List) and checks every vLLM and SGLang container's startup, readiness and liveness probes against the engine's serving port, the paths it is known to serve and its load time (`--load-seconds`, or the `aiinfra.io/load-seconds` annotation): liveness that restarts a pod before the model loads, probes on the wrong port, LeaderWorkerSet and Ray workers carrying HTTP probes they can never pass, liveness on generation paths, `/health_generate` before vLLM 0.35, and a grace period shorter than `--shutdown-timeout` (llm-d's P/D guide leaves the default 30 s under its 45 s). `--fail` exits 3 on errors. Typed MCP tool `inference_probes`. See `inference-ops/docs/probes.md`.
- **Which GPU nodes NVSentinel actually watches (`fleetops nvsentinel-coverage`).** From `kubectl get nodes -o json` (and, optionally, the pods), a status per GPU node and the share of GPUs that are blind. A node is blind when `nvidia.com/gpu.deploy.client` is left at `paused-for-driver-upgrade`, `paused-for-mig-change` or `false`, so NVSentinel's GPU health monitor doesn't run there (NVSentinel v1.28.0), or when its monitor pod is missing or not Ready. It is at risk on DCGM 3.x, whose monitor support was due for removal on 2026-11-30 (v1.31.0). It is partly watched with NVLink on DCGM 4.7+, which dropped the NVLink BER checks (v1.27.0), or with the GPU Operator's DCGM or dcgm-exporter paused. The findings import into the store's findings. Also over MCP through `run_command`. See `fleetops/docs/NVSENTINEL-COVERAGE.md`.
- **Ask anything, with an optional model where the patterns stop (`fleetops query ask --llm-endpoint URL --llm-model NAME`, and on `fleetops serve` / `fleetops query ui`).** Off by default. A question the plain-English Ask does not understand goes to any OpenAI-compatible endpoint (OpenAI, a LiteLLM gateway, a local vLLM), which gets only the question and the caller's catalog (no records) and writes one query; it is checked and run on the same engine and budgets, retried once if invalid, and the answer is labelled model-written with the query shown. The key stays in a named environment variable; endpoints are https or localhost; scoped tokens stay scoped; MCP's `fleet_ask` stays rules-only. `--json` gains `generatedBy` and `model` only when it is on. See `fleetops/docs/QUERY.md`.
- **LiteLLM's new first-token deadline, replayed before it is turned on (`aiinfra hybrid ttft-timeout`).** LiteLLM v1.114 adds `stream_ttft_timeout`; this replays a value or a sweep on recorded gateway attempts (a LiteLLM OTel v2 export or attempt rows) and gives, per deployment, the successful streams each value would cut and re-send, the stalls it would end sooner and the smallest value that cuts at most `--max-cut`; with the proxy config it flags deadlines below p99, fallback targets cut again, deadlines with no fallback and chains past the request timeout, and `--patch-out` writes the values as a `model_list` fragment ([docs](hybrid-tracing/docs/TTFT-TIMEOUT.md)).
- **LiteLLM's input and output token limits, replayed before they are turned on (`aiinfra hybrid token-limits`).** LiteLLM v1.113 adds `itpm`/`otpm` per deployment, enforced by reservation: input against `itpm`, and against `otpm` the request's `max_tokens`, else the deployment's, else a quarter of `otpm` (up to the model's max output). This replays recorded requests or spend logs through that model and gives, per deployment, the 429s a value would cause, how many are reservations only (real usage would fit: callers with no or a large `max_tokens`), the reservation ratio, and the smallest `itpm`/`otpm` that keep rejections under `--max-reject`; with the proxy config it flags `tpm` set alongside (ignored) and a missing `enforce_model_rate_limits`, lists rows it cannot place, and `--patch-out` writes the values as a `model_list` fragment. MCP: `hybrid_token_limits` ([docs](hybrid-tracing/docs/TOKEN-LIMITS.md)).
- **NVLink fabric health of rack-scale (NVL72) domains, per GPU and per domain (`gpu-health fabric`).** Reads `nvidia-smi -q` (each GPU's Fabric State, Status, CliqueId, ClusterUUID and Health) and dcgm-exporter 4.8.4's opt-in `DCGM_FI_DEV_FABRIC_HEALTH_MASK` (decoded per NVML's `healthMask`: degraded bandwidth, route recovery, route unhealthy, access timeout recovery; unknown high bits reported, the health summary and fabric manager status passed through raw) and gives each GPU a verdict (healthy, degraded, not registered, unknown, not applicable), each NVLink domain (ClusterUUID + CliqueId) its healthy count, flags hosts whose GPUs report different domains and clusters split into cliques, and with `--expect 72` domains short of GPUs, with the share of GPUs fully usable on the fabric. Suggests the link ladder's actions as text only; `--fail` exits 3 when a GPU is degraded or not registered. This is the NVLink fabric inside a rack, not fleetops' InfiniBand/RoCE fabric. MCP: `run_command` with `gpu-health fabric`. See `gpu-health/docs/FABRIC.md`.
### Fixed: `fleetops dra-health` judged an eviction against 10 minutes when `--stuck` was a duration it could not read
- **An `--at`, `--lookback` or `--stuck` that `fleetops dra-health` can't read is now a usage error (exit 2) naming the flag, as text or `{"error": …}` with `--json`, not a report on the default.** `--stuck 2hours`, `30min` or a bare `--stuck` fell back to 10 minutes without a word, so a DeviceTaintRule evicting for 30 minutes was `CRITICAL eviction-stuck` where `--stuck 2h` calls it a note; `--lookback 7days`, a bare `--lookback` or `0` compared the store's evidence over 24 h or from `--at` on only; `--at yesterday` or a bare `--at` judged the snapshot at its newest timestamp. `--stuck 0` stays valid (every eviction in progress is stuck); `--json` on success is unchanged. Regression tests in `fleetops/tests/dra-health-flags.test.mjs`; design in [docs/design/2026-12-24-dra-health-flags.md](docs/design/2026-12-24-dra-health-flags.md).
### Fixed: retry-storm savings in `fleetops optimize candidates` come from the attempts' placements
- **A retry-cap candidate now counts each failed attempt's GPU-hours from the GPUs its placement held, as `fleetops goodput` does, not only from the job record.** Job ends with no `start` (gpu-health's `results.jsonl` job-ends, imported by `data import gpu-health`) counted 0 GPU-hours even when the placement had the start and GPUs, so a real retry storm was offered at $0/week; a job with `gpus: 0` (a CPU job from `data import sacct` or `acme`) counted as 1 GPU. An attempt with no start now runs from its placement's start, or from the previous attempt's end when attempts share one placement; its GPUs are the placement's devices or `gpuCount`, then the job record's, else 0. In the regression test, 6 failed one-hour attempts on 4-GPU placements read 24 GPU-hours (was 0) and 6 CPU attempts read 0 (was 6). The rollout `verify` step's count is unchanged. No `--json` shape changes. Regression tests in `fleetops/tests/optimize-retry-placement.test.mjs`; see `docs/design/2026-12-22-retry-storm-placement.md`.
### Fixed: `fleetops optimize advance` waited forever on a Prometheus guard that Prometheus refused
- **A rollout stage's Prometheus guard that cannot be read now says so, with the HTTP status and Prometheus' own error, instead of "no value from Prometheus … waiting for data before going on".** `promGuard` read the answer with `.json()` without checking `ok`: a guard query with a PromQL typo got HTTP 400 `bad_data` from Prometheus, which has no result, so every `fleetops optimize advance` logged "waiting for data" and the rollout never moved or said why; a proxy's HTML 503 page stopped the command with "Unexpected token '<' … is not valid JSON". Both now read `stage N: guard QUERY could not be read: Prometheus answered HTTP 400 (bad_data: …); fix the guard or Prometheus, then advance again` (or `HTTP 503`, or `could not reach Prometheus: ECONNREFUSED`), and the stage is neither verified nor rolled back, as before. The request now times out after 10 s. An empty result is still "waiting for data". `--json`: the stage's `guardResult` gains `error` when the guard could not be read. Regression tests in `fleetops/tests/optimize-prom-guard-http.test.mjs`; see `docs/design/2026-12-22-prom-guard-http.md`.
### Fixed: `fleetops optimize candidates` priced a retry cap it could not read, and searched forever for a `--target` it could not meet
- **A `--max-attempts` that is not a whole number of 1 or more, or a `--target` that is not a fraction above 0 and at most 1, is now a usage error in `fleetops optimize candidates`: exit 2, `fleetops optimize candidates: --max-attempts …` on stderr, nothing on stdout and no candidates file written (`{"error": …}` with `--json`).** Before, `--max-attempts abc` priced the retry cap at $0 and wrote "capping at NaN attempts" and `"maxAttempts": null` into the candidate and any plan made from it; `--max-attempts 0` or `-1` counted every failed attempt, the first included, as savings (3× the default on a 3-attempt storm), though the cap keeps the first attempts; `1.5` capped at 2 but said 1.5, and a bare `--max-attempts` capped at 1. `--target abc` or `--target 99` (a percentage) can never be met, so FleetScope's optimizer kept growing the graph: on the burst template it gave no answer in 60 s and passed 4 GB of memory in 8 minutes. Usable values read as before; `--json` keeps its shape. Regression tests in `fleetops/tests/optimize-candidates-flags.test.mjs`; design in [docs/design/2026-12-23-optimize-candidates-flags.md](docs/design/2026-12-23-optimize-candidates-flags.md).
### Fixed: subagents counted as tasks in harness-ledger

- **With `--outcomes`, a Claude Code or Codex subagent is now part of its parent's task, not one more task.** Each subagent of a resolved task had counted as another success (and of a failed one as another failure), so a session with two subagents read as three successes and cost per successful task came out a third of the real figure. The report, the HTML tile, per-harness successes, `economics` (tasks, success rate, cost per resolved task, each fix's saving per resolved task) and the step caps now count tasks; a task is lost to a cap when any of its sessions needs more calls. Sessions are still listed one by one.
### Fixed: harness-ledger cut a Codex session id short when it came from the file name
- **A Codex rollout with no `session_meta` line now keeps its whole session id from the file name.** The importer read the id from `rollout-<timestamp>-<id>.jsonl` with a pattern of digits, `T`, `:` and `-` for the timestamp, so a UUID whose leading segments are all digits lost them (`rollout-2025-05-07T17-24-21-12345678-1234-4abc-9def-0123456789ab.jsonl` read as session `4abc-9def-0123456789ab`). Two sessions that differed only in those segments then shared an id, and `report` and `import` merged their matching calls into one: two files of one call each counted 1 call and 1 session. The timestamp's shape (`YYYY-MM-DDThh-mm-ss`) is now matched exactly; other names read as before, and files with `session_meta` were never affected. No `--json` shape changes. Regression tests in `harness-ledger/tests/codex-file-session.test.mjs`; design in [docs/design/2026-12-24-codex-rollout-session-id.md](docs/design/2026-12-24-codex-rollout-session-id.md).

### Fixed: gpu-health's Markdown report keeps its tables whole

- **A `|` or a line break in a job name, GPU key or diag detail no longer breaks the report's tables.** The Markdown
  report (`report.md`, `gpu-health report --format md`) wrote those values into table cells as they came, so a diag
  detail such as `Memory | Fail` shifted the row's columns and a multi-line one cut the row short. Every cell now
  escapes `\` and `|` and folds line breaks into a space; the Actions reason, which turned `|` into `/`, keeps it.
### Fixed: gpu-health scaled an inference service in below the peak it had just sized
- **A scale-in now keeps whole replicas: the target rounds up to the next multiple of `gpusPerReplica`, and the GPUs freed and weekly savings count what the `--replicas=N` action really leaves.** `recommend` sized the service in GPUs and then proposed `Math.round(GPUs / gpusPerReplica)` replicas, so 8 GPUs in 4-GPU replicas needing 5 GPUs ("5 GPU(s) cover the observed peak with 20% headroom") got `kubectl scale --replicas=1`, 4 GPUs, under the peak, while the report counted 3 GPUs freed and $2,016/week; and 12 GPUs needing 7 got 2 replicas (8 GPUs) but 5 GPUs and their savings counted as freed. The first now proposes nothing (two replicas are what the peak needs), the second 2 replicas, 4 GPUs freed, and the text names the replicas (`2 replica(s) of 4 GPUs (8 GPUs) cover the observed peak`); one-GPU replicas and other job classes are unchanged, and no `--json` schema changes. Regression tests in `gpu-health/tests/scale-in-replicas.test.mjs`; design in [docs/design/2026-12-24-scale-in-replicas.md](docs/design/2026-12-24-scale-in-replicas.md).
### Fixed: gpu-health sized jobs with no memory reading as using 0 GB
- **A job whose GPUs report total memory but no memory use is no longer right-sized as if it used none.** `analyzeJobs` took the job's peak memory as the largest of its GPUs' peaks with a missing peak read as 0, so samples carrying `memTotalGB` without `memUsedGB` or `frameworkPeakGB` (a collector list without `DCGM_FI_DEV_FB_USED`, for one) gave a peak of 0 GB; savings then sized the job on compute alone and could move an underused 2-GPU job onto a 0.125 GPU partition, with "peak memory 0.0 of 80 GB per GPU (driver-reported; an upper bound)" as the reason. The peak is now `null` when no GPU reported memory use, as for one GPU, so sizing assumes the whole GPU's memory (no shrink on compute alone) and the report shows `– / 80 GB`; a GPU without a reading no longer counts as 0 next to one with. `memPeakGB` in `gpu-health analyze --json` can be `null` in that case (the schema is unchanged). Regression tests in `gpu-health/tests/mem-unknown.test.mjs`; design in [docs/design/2026-12-22-gpu-health-mem-unknown.md](docs/design/2026-12-22-gpu-health-mem-unknown.md).
### Fixed: `fleetops nvsentinel-coverage` counted 0 GPUs on a node paused for a driver upgrade
- **A GPU node whose `nvidia.com/gpu` capacity is 0 now counts its GPUs from GPU Feature Discovery's `nvidia.com/gpu.count` label, so a node left at `paused-for-driver-upgrade` reads as 8 blind GPUs, not 0.** The capacity was read first and the label only when the capacity was missing; a paused device plugin leaves the capacity at `"0"` (as does a node whose GPUs are all MIG slices under the mixed strategy), so the blind count and share left out the very nodes the command looks for: an 8-GPU paused node next to an 8-GPU healthy one read `blind 1 (0 GPU(s), 0%)` and "Its 0 GPU(s) have no NVSentinel fault detection", exit 0; it now reads `blind 1 (8 GPU(s), 50%)`. A positive capacity still wins over the label. No `--json` shape changes. Regression tests in `fleetops/tests/nvsentinel-gpu-count.test.mjs`; see `docs/design/2026-12-24-nvsentinel-gpu-count.md`.

## 0.7.0 (2026-12-08)

The fleet's data joins up. The same GPU is a node and index in DCGM, a UUID in NVSentinel and Kubernetes DRA, a PCI
address in kernel logs, a pod in Kubernetes and a pool and tenants in llm-d. fleetops now reads DRA allocations and
llm-d flow control, and `fleetops impact` follows one GPU, node, pod or pool across all of them to the pools,
replicas, priority bands and tenants it touches, ending in one action a person takes through gpu-health's approvals.
Also new: upgrade preflights for vLLM 0.34 and SGLang 1.0, a lint for dashboards and alerts that exporter renames
broke, governance for hybrid inference (policy, keys, a bill of materials, provider exit readiness and a signed
evidence pack), trace lint, and the Hybrid Path Doctor in the browser.

New record kind `flow` in the fleetops store. No `--json` changes to existing commands.

### New: the fleet data layer joins up (fleetops)

- **fleetops: Kubernetes DRA in the data layer.** `fleetops data import dra` reads ResourceSlices, ResourceClaims,
  DeviceClasses and Pods (resource.k8s.io/v1; the NVIDIA and AMD DRA drivers). From them it writes inventory with
  each GPU's UUID, PCI address and MIG devices, and placements with the exact devices each pod's claims hold. Pods
  that get GPUs through DRA have no `nvidia.com/gpu` limits, so `k8s-pods` never saw them. With DRA, a DCGM sample,
  an NVSentinel event or a kernel log that names a GPU by UUID or PCI address now resolves to the pod and job on it.
  `fleetops dra FILE` (no store; also over MCP through `run_command`) reports free GPUs and partitions per node,
  pending claims with why no node can take them, and claims holding a device that no ResourceSlice publishes any
  more. `tools/collect.sh` collects DRA objects where the API exists.
- **fleetops: multi-tenant QoS from llm-d flow control.** `fleetops data import epp` reads the endpoint picker's
  /metrics (llm-d router `llm_d_epp_flow_control_*`, Gateway API Inference Extension `inference_extension_flow_control_*`)
  into a new `flow` record per pool and priority band. Each record holds arrivals, dispatched, shed (capacity, TTL,
  other), no-endpoint failures, client cancels, per-tenant (fairness ID) counts, the queue wait of dispatched
  requests and pool saturation. `fleetops qos` (also over MCP through `run_command`) turns a window into findings
  with an action each: a pool with no endpoints is an outage, not backpressure; a band shed while a lower band is
  served needs a bigger band limit; shedding below saturation means the limits, not the GPUs; past saturation it is
  capacity; queue-TTL evictions and client cancels; a tenant shed out of proportion. A team's token sees its own
  pools' flow records.
- **fleetops impact: one identity across the sources, and the blast radius.** `fleetops impact TARGET` (a GPU or
  MIG UUID, node/index, node, pod, job or pool; also over MCP through `run_command`) joins what the data layer holds
  under different names. UUIDs and PCI addresses resolve to node and index through inventory. Placements, and the
  pod label on DCGM samples, give what runs there; serving and flow records give the pools, their remaining replicas,
  priority bands and tenants. Logs found by index, PCI or UUID, gpu-health states and device faults are the evidence.
  It ends with one action for a person to take through the tool that gates it: shift-first (`aiinfra inference
  shift`), drain or quarantine (gpu-health's approvals), checkpoint-requeue, watch, or nothing to do. Pods known
  only by node are flagged `deviceUnknown`.
- **fleetops disagg: prefill/decode health from DisaggregatedSets.** `fleetops disagg FILE` (no store; also over MCP
  through `run_command`) reads LeaderWorkerSet's DisaggregatedSet (`disaggregatedset.x-k8s.io/v1`, the shape llm-d's
  P/D guide deploys) as JSON, JSON lines or YAML. It reports each role's desired, ready and available replicas, GPUs
  per replica and engine settings. Findings come worst first, each with one action. A role at 0 available is
  critical: every request needs both roles. GPUs stranded by the prefill:decode ratio or by a missing partner are
  counted. Roles at different updated shares mid-rollout get the share of KV hand-offs that cross engine versions.
  It also reports a stalled rollout, an unsettled canary, and roles that cannot pair: model, `--block-size` (vLLM
  v0.34.0 changed the default to 64 and pairs different P/D block sizes), KV connector, `kv_role` and image. The
  test fixtures are built from llm-d's guide manifest and checked against the LWS v1.1.0 CRD schema. No `--json`
  changes to existing commands.
- **Upstream formats (#139):** the vendored DisaggregatedSet CRD schema is now LeaderWorkerSet v1.1.0's (additions
  only: placement, rollout and scaling policies, canary status); the manifests fleetops emits still pass it with no
  unknown fields. The NVSentinel adapter is checked against v1.35.0: the fields it reads are unchanged, and which
  healthy event clears which fault now follows the rules v1.35.0's proto sets out (same check entry and version, the
  fault's error code or none, and every identity entity of the fault, leaving out `detailEntities` types). Before,
  a healthy event cleared every fault of its check on the node, and a fault on one GPU hid an older one on another.
  An event whose remediation decision is `stopped` no longer makes gpu-health defer. Log records from NVSentinel
  carry the fault identity as `nvsentinel`; records imported earlier keep the old clearing. No `--json` changes.
### Fixed: `fleetops qos` dropped the shed-with-headroom finding, exit 0, for a `--headroom` it could not read
- **A `--headroom` that is not a saturation from 0 to 1, a `--window` that is not a duration above 0, a `--to` that is not a time, or a bare `--before` is now a usage error: exit 2, `fleetops qos: --headroom …` (or the flag given) on stderr, nothing on stdout (`{"error": …}` with `--json`).** Before, `--headroom abc` or `--headroom 80%` read as NaN, no saturation is below NaN, so a pool rejecting requests at its queue limits while its GPUs had room (saturation 0.62 in the test scrapes) got no `shed-with-headroom` finding; `--window abc` was dropped, so the flows carried no window; `--to` junk checked the store's latest window instead of the one at that time. Saturation is 1.0 at the gating point, so `--headroom 1.5` is refused too. `--window 5m` now reads as 300 s, like other fleetops durations. Usable values read as before. No `--json` shape changes. Regression tests in `fleetops/tests/qos-flags.test.mjs`; design in [docs/design/2026-12-24-qos-flags.md](docs/design/2026-12-24-qos-flags.md).
### Fixed: `fleetops logs` showed the wrong events, exit 0, for a window or `--limit` it could not read
- **A `--from`, `--to` or `--around` that is not a time, a `--since` or `--window` that is not a duration, or a `--limit` that is not a count of 1 or more is now a usage error: exit 2, `fleetops logs: --FLAG …` on stderr, nothing on stdout (`{"error": …}` with `--json`).** Before, `--since abc` and `--window abc` widened the window to every event, `--around junk` moved it to 1970 and printed "nothing in the window", a bare `--since` or `--around` was ignored, and `--limit -3` dropped the 3 oldest events, the first hard event of the story with them, instead of keeping the newest; `--limit 0` and `--limit abc` kept everything. Usable values read as before. No `--json` shape changes. Regression tests in `fleetops/tests/logs-flag-values.test.mjs`; design in [docs/design/2026-12-23-logs-window-flags.md](docs/design/2026-12-23-logs-window-flags.md).
### Fixed: fleetops read an impossible date such as `2026-13-45` or `2026-02-30` as another day, exit 0
- **A time with a month, day, hour, minute, second or zone offset that does not exist (`2026-13-45`, `2026-02-30`, `2026-02-29`, `25:00:00`, `+25:00`) or a letter zone it does not know (`CET`) now reads as "not a time" in the one time reader every fleetops command and adapter uses (`fleetops/src/adapters/time.mjs`), so each command's existing handling of a time it can't read applies.** Before, the date rolled over into a real one with no error: `fleetops logs --from 2026-13-45` read 2027-02-14 and printed an empty window with exit 0, and `fleetops query run --at 2026-02-30` ran on a 2026-03-02 clock; an unknown letter zone gave NaN. Now `logs --from/--to/--around` is exit 2 naming the flag and `query run/ask --at` is refused, as for any unreadable time; other commands that read a time flag (`--at`, `--from`, `--to`, `--now`, `--t`) treat it as they treat `--from junk`, and an adapter treats such a timestamp in a data row as one it cannot read. Real dates read as before, leap days and `24:00:00` (end of day, as `Date.parse` takes it) included. No `--json` shape changes. Regression tests in `fleetops/tests/time-impossible-dates.test.mjs`; design in [docs/design/2026-12-24-impossible-dates.md](docs/design/2026-12-24-impossible-dates.md).
### Fixed: `fleetops logs` read an uncorrectable ECC rise from whatever sample came before
- **An uncorrectable ECC event in `fleetops logs` is now a rise over the GPU's last ECC reading, before the window too.** The log view compared each device sample with the GPU's previous sample of any kind and read a missing `eccDbeTotal` as 0, so a GPU with 2 old errors, with a sample that carries no ECC reading between two that do (a source that doesn't export ECC, or a reading ingest left blank for one of DCGM's sentinels), got a hard `uncorrectable ECC +2` line it never had, which could open the story as the first hard event. And the first sample in the window had nothing to compare with, so a rise there (`--from` or `--around` at the alert time) was dropped. The count is a running total per GPU, as `fleetops admit check` already reads it: samples without the field are skipped, the last reading at or before `--from` is the baseline, and a counter reset is not a rise. Faults and pending remaps are unchanged. No `--json` shape changes. Regression tests in `fleetops/tests/logs-ecc-baseline.test.mjs`; design in [docs/design/2026-12-22-logs-ecc-baseline.md](docs/design/2026-12-22-logs-ecc-baseline.md).
### Fixed: `fleetops impact` saw a job written as one placement per node on only one of its nodes
- **`fleetops impact NODE` now counts a job on that node when the job's placements are one record per node with no pod (`node` + `gpuCount`, as `data import custom` writes from a scheduler export with a row per job and node).** Running workloads were kept as the newest record per pod, or per job when there was no pod, so a two-node training job kept only its newer node: `fleetops impact` on the other node said "nothing runs on node-a: quarantine it now through gpu-health's approvals; no workload moves" on a hard fault, where it should say checkpoint and requeue the job, and `impact job:NAME` listed one node of two. A placement without a pod is now the job on its node (or on its devices' nodes), so reports of the same job on the same node still collapse to the newest; a DCGM job label joins the record on its own node, and checkpoint-requeue names a job once. No `--json` shape changes: `workloads` gains the job's other nodes. Regression tests in `fleetops/tests/impact-per-node-jobs.test.mjs`; design in [docs/design/2026-12-22-impact-per-node-jobs.md](docs/design/2026-12-22-impact-per-node-jobs.md).
### Fixed: `fleetops impact` gave a verdict on the default window, exit 0, for an `--at` or `--lookback` it could not read
- **An `--at` that is not a time, or a `--lookback` that is not a duration above 0, is now a usage error: exit 2, `fleetops impact: --lookback takes a duration above 0 such as 90s, 30m, 6h or 2d (got "2days")` on stderr (an `error` object with `--json`), nothing else on stdout.** Before, `--lookback 2days`, `48hours`, `-2d` or a bare `--lookback` fell back to the default 24 h without a word, so a GPU with a hard Xid 40 h back read NO-EVIDENCE where `--lookback 2d` says DRAIN; `--lookback 0` made the evidence window empty; `--at junk` or a bare `--at` answered for the newest record in the store. Good values answer as before; no `--json` shape changes. Regression tests in `fleetops/tests/impact-flags.test.mjs`; design in [docs/design/2026-12-24-impact-flags.md](docs/design/2026-12-24-impact-flags.md).

### New: checks for upgrades that break quietly

- **vLLM 0.34 upgrade preflight across a fleet (`aiinfra inference vllm-preflight`).** Reads the engine configs a
  fleet already has (`vllm serve` command lines, Kubernetes manifests including LeaderWorkerSet and llm-d's
  DisaggregatedSet, a `kubectl get -o yaml` List, or JSON/YAML profiles) and reports the known 0.34 changes per
  engine, each with its upstream pull request: `VLLM_USE_V2_MODEL_RUNNER=0` now fails at startup, `fp_quant` and
  Keye-VL no longer load, `VLLM_MARLIN_INPUT_DTYPE` is removed, the block size default moves from 16 to 64 (ROCm stays
  16), and the extensible KV cache takes all free GPU memory by default. Across engines it groups by model and warns
  when prefill and decode roles, or CUDA and ROCm replicas, that share a block size today will not after the upgrade.
  `--fail` exits 3 on blockers; typed MCP tool `inference_vllm_preflight`. No `--json` changes to existing commands.
- **SGLang 1.0 upgrade preflight (`aiinfra inference sglang-preflight`):** checks an SGLang launch profile (arguments
  and config) for the flags and choice values 1.0 removes, such as `--disable-cuda-graph` and attention backends that
  are gone, and names each replacement. It needs no GPU and is not a startup validator: `--fail` exits 3 on known
  blocking changes. Over MCP as `inference_sglang_preflight`. (#144)
- **Dashboards and alerts that exporter renames broke (`gpu-health metrics-lint`):** reads Grafana dashboards (panels,
  rows, variables, annotations, legends; the API wrapper and the old `rows` schema) and Prometheus rule files or
  PrometheusRule objects, and checks every query against a curated map of verified upstream renames (dcgm-exporter
  4.10.0 PCIe and NVLink `_PER_SECOND` fields, the 4.9.0 driver-version label, NVIDIA Dynamo's deprecated metrics)
  and, with `--scrape`, against the `/metrics` text of the exporters you run. It reports blank panels and alerts that
  can never fire, percent thresholds on 0–1 `_RATIO` fields, MiB-looking thresholds on `_BYTES` fields, and metrics no
  exporter exports, with the fix and the upstream source for each. `--fail` exits 3 on errors; read-only; also over
  MCP through `run_command`. No `--json` changes to existing commands.
- **Trace lint (`aiinfra hybrid lint`):** conformance and privacy checks on an OTLP/JSON export from a hybrid inference
  stack: `service.name` and site attributes, GenAI semantic-convention attributes (required, deprecated, usage,
  `error.type`), mixed `schemaUrl` versions, cross-machine clock order, duplicate and orphan spans, and captured
  prompt or completion content, values that look like personal data or credentials (reported masked). `--fail`
  exits 3. Also as the MCP tool `hybrid_lint`. New `--json` kind `aiinfra.hybrid.lint`; no changes to existing
  commands' `--json`.
### Fixed: `aiinfra inference evidence` packed an at-risk exit report as clean evidence
- **An exit report with an at-risk provider (its adds take longer than its notice, so the fleet runs short for the gap) is now an open finding in the evidence pack, as `aiinfra inference exit --fail` already treats it.** The pack counted only not-ready providers, so the example fleet's aws exit (30-day adds against a 14-day notice), which `exit --provider aws --fail` exits 3 on, read "0 providers not ready to exit" with 0 findings, and ISO/IEC 42001 A.10, SOC 2 CC9.2, NIST AI RMF MANAGE and EU AI Act Art. 15 showed "evidence" instead of "evidence with findings" in the output, `manifest.json` and `SUMMARY.md`. The summary now names both ("0 providers not ready to exit, 1 at risk"); ready and ready-with-adds stay clean. No `--json` shape changes. Regression tests in `inference-ops/tests/evidence-exit-at-risk.test.mjs`; design in [docs/design/2026-12-24-evidence-exit-at-risk.md](docs/design/2026-12-24-evidence-exit-at-risk.md).

### Fixed: `aiinfra inference exit` merged same-named deployments into one add, with the first one's site and lead time
- **Each deployment and alternative of a model is now its own add in the exit plan, even when two share a name.** The plan kept its adds by deployment name, so a deployment and an alternative called `vllm` (at sites `b` and `c`, or two deployments at two sites) became one add that kept the first one's site, provider, alternative flag and lead time: with `vllm`@b capped at 5 replicas with a 5-day lead time and an alternative `vllm`@c at 90 days against a 30-day notice, the report said `add +10 × vllm (5 d)` and `ready-with-adds`, and `--fail` exited 0, though half the replicas take 90 days (`at-risk`, 60 days short, exit 3). The merge could only hide a slower or unknown lead time, never add one, and it misnamed where the replicas go (an alternative's replicas shown as `+` on an existing deployment, or the reverse). Adds now carry their own site, provider and lead time, and the text names repeated names by site (`+5 × vllm@b (5 d), new 5 × vllm@c (90 d)`), as does the unknown-lead-time reason. Fleets whose names are unique within each model read as before; the `--json` shape is unchanged (a model's `adds` can now hold two entries with one `deployment` name). Regression tests in `inference-ops/tests/exit-shared-names.test.mjs`; design in [docs/design/2026-12-24-exit-shared-names.md](docs/design/2026-12-24-exit-shared-names.md).

### New: governance for hybrid inference

- **Governance for hybrid inference (`aiinfra inference policy`, `keys`, `evidence`):** `policy` checks a LiteLLM
  config and Kubernetes serving manifests against one policy file before they deploy (residency leaks through
  fallbacks, approved models, rate limits, required fallbacks, image registries and digests, forbidden engine flags,
  labels, region pinning for a data class) and writes SARIF 2.1.0 for code scanning. `keys` audits LiteLLM virtual
  keys and teams for data-class access, budgets, expiry and stale or unowned keys. `evidence` packs the tools' reports
  into a directory with SHA-256 hashes, a root digest chained to the previous pack and an optional Ed25519 signature,
  mapped to ISO/IEC 42001, SOC 2, NIST AI RMF and EU AI Act control families, and verifies packs. New `--json` kinds:
  `aiinfra.inference.policy`, `aiinfra.inference.keys`, `aiinfra.evidence.manifest`, `aiinfra.evidence.verify`.
  No changes to existing commands' `--json`.
- **AI bill of materials (`aiinfra inference bom`):** what each site serves (model repository and revision, engine
  version, image digest, precision, LoRA adapters) and what the gateway routes to, from the manifests, command lines
  and configs the sites already have. It flags model or engine skew behind one served name, unpinned revisions and
  images, and engine versions matched against OSV advisories, and writes a CycloneDX 1.6 BOM. New `--json` kind
  `aiinfra.inference.bom`; no changes to existing commands' `--json`.
- **Provider exit readiness (`aiinfra inference exit`):** for each neocloud, cloud or API provider in a fleet, its
  share of each model's capacity and of spend (with an HHI), how far each model falls short without it, the cheapest
  additions from existing deployments and allowed alternatives (kept to each model's `allowed_regions`), whether they
  are in place before the provider's notice runs out, and a verdict: ready, ready-with-adds, at-risk or not-ready
  (lock-in). Reads the `survive` fleet with `notice_days`, `lead_time_days` and `alternatives`. New `--json` kind
  `aiinfra.inference.exit`; no changes to existing commands' `--json`.
- **Change control in gpu-health's approval queue:** `policy.approvals` sets how many different people must approve
  an action kind (default 1, so nothing changes unless set). It also covers fleetops rollout and optimize stages and
  the approval page, which then needs per-person tokens. `audit.jsonl` is now hash-chained: each line carries `seq`,
  `prev` and `hash`, and lines written before the chain stay valid. `gpu-health audit verify [--head HASH]` finds
  edited, removed or reordered lines (exit 3). `gpu-health audit export` writes a window of the log for an auditor or
  an evidence pack. Existing audit entries keep their fields.
### Fixed: `gpu-health actions execute ID` also ran every approved action whose id begins with ID
- **An action id now names that action and its re-queued instances (`ID#2`, `ID#3`…), never an id that only shares its first characters.** A shorter id up to a separator (`swap-at-checkpoint:train-llm`, `quarantine:n1`, a kind alone) still names the actions under it when no action has that id. `actions execute reclaim-idle:job-1` also deleted the pods of approved `reclaim-idle:job-10` to `job-19`, `quarantine:n1/1` also took `quarantine:n1/10` and up on a 16-GPU node, and `cordon-node:node:n1` also cordoned `n10`; the approval page's Run button for one action ran the others too and could answer with another action's result, and the fleetops agent's per-action dry-run and hourly-limit checks could be bypassed the same way. `actions approve ID` (and the page's Approve) with an id that matches no action no longer approves another action that begins with it; it says "no action ID". No `--json` shape changes. Regression tests in `gpu-health/tests/action-id-match.test.mjs`; design in [docs/design/2026-12-24-gpu-health-action-id-match.md](docs/design/2026-12-24-gpu-health-action-id-match.md).
### Fixed: `fleetops rollout plan` and `fleetops optimize plan` dropped the bake time for a `--bake` they could not read
- **A `--bake` that is not seconds or a duration (`90s`, `30m`, `6h`, `2d`) is now a usage error in `fleetops rollout plan` and `fleetops optimize plan`, and so is a `--price` that is not a price above 0 in `fleetops optimize candidates`: exit 2, `fleetops rollout plan: --bake …` on stderr, nothing on stdout and no plan written or queued (`{"error": …}` with `--json`).** Before, `--bake abc` (or `-1h`) went into every stage as NaN, which the plan file stores as `null`; `advance` compares `now - appliedAt < null`, which is false, so each wave or stage was judged the moment it was applied, with no bake at all. `rollout plan --bake 6h30m` baked 6 minutes, a bare `optimize plan --bake` baked 1 second, and `--price abc` priced the fleet at $NaN/week. Usable values read as before; `rollout plan` now also takes `s` and `d`, and `optimize plan` `m`, `h` and `d`. No `--json` shape changes. Regression tests in `fleetops/tests/rollout-bake-price-flags.test.mjs`; design in [docs/design/2026-12-23-rollout-bake-flags.md](docs/design/2026-12-23-rollout-bake-flags.md).
### Fixed: `aiinfra inference` refused JSON and YAML files saved with a byte order mark
- **A JSON or YAML file that starts with a UTF-8 byte order mark now reads the same as one without, in every `aiinfra inference` command (`bom`, `residency`, `policy`, `keys`, `evidence`, `exit`, `survive`, `coldstart`, `retire`, `spill` and the preflights).** Windows PowerShell 5.1's `-Encoding UTF8` and Notepad's "UTF-8 with BOM" write one. `JSON.parse` rejects it, so a `.json` input (`--keys`, `--teams`, `--advisories`, `--catalog`, `--fleet`, `--options`, a `.json` `--config` or `--policy`) stopped with "Unexpected token", and a YAML file whose first line is a key (a policy, a fleet, a Kubernetes manifest for `bom --site`) stopped with "YAML line N: unexpected indentation", because the mark counted as one column of indent on that line only (exit 1, or exit 2 in `probes`). The shared reader (`inference-ops/src/cli.mjs`) now drops one leading mark, as `aiinfra hybrid` has since 0.8.0, and so does its YAML parser, which `aiinfra review` and `aiinfra kube-preflight` also use. No `--json` changes. Regression tests in `inference-ops/tests/byte-order-mark.test.mjs`; design in [docs/design/2026-12-24-inference-bom-input.md](docs/design/2026-12-24-inference-bom-input.md).

### Fixed: `aiinfra inference bom` read an NGC container release (`tritonserver:24.05-…`) as the engine version
- **An NGC container tag such as `nvcr.io/nvidia/tritonserver:24.05-trtllm-python-py3`, `…:24.05-vllm-python-py3` or `nvcr.io/nvidia/vllm:25.09-py3` no longer reads as "tensorrt-llm 24.05" or "vllm 24.05".** The tag is the container's year.month release, not the version of the engine inside it, so OSV advisories were matched against a version that does not exist (an advisory fixed in 0.10.0 read as fixed in "24.05", and was missed), engine skew named made-up versions, and no note asked for the real one. The version is now unknown, `engineSource` says which container release it is, and the site gets a `bom/unknown-engine-version` note asking for `--engine-version`. Engine images tagged with the engine's own version (`nvcr.io/nvidia/tensorrt-llm/release:0.17.0`, `vllm/vllm-openai:v0.11.2`) read as before. No `--json` shape changes. Regression tests in `inference-ops/tests/bom-ngc-release.test.mjs`; design in [docs/design/2026-12-24-bom-ngc-release.md](docs/design/2026-12-24-bom-ngc-release.md).

### Hybrid Path Doctor

- **Hybrid Path Doctor in the browser:** `hybrid-tracing/dist/index.html`, published at `pathdoctor/` on the Pages
  site. It runs the CLI's analysis modules (assembled in `hybrid-tracing/src/path-report.mjs`, tested to match the
  CLI's output) on a local evidence file or LiteLLM OTel v2 export; nothing is uploaded, and its Content-Security-Policy blocks network requests.
- **Hybrid Path Doctor over MCP and as a skill:** typed read-only tools `hybrid_diagnose` and `hybrid_doctor`
  (previously reachable only through `run_command`), and a `hybrid-path-doctor` Agent Skill with a synthetic
  LiteLLM OTel v2 export and site map in `hybrid-tracing/examples/`. No `--json` changes.
- **`aiinfra hybrid demo`:** a packaged, offline Hybrid Path Doctor walkthrough on synthetic evidence (text or
  `--json`). It labels the evidence as synthetic and withholds a KV placement recommendation when the sample is too
  small. Excluded from MCP as onboarding, not a diagnostic. A two-site pilot plan is in
  `hybrid-tracing/docs/ENTERPRISE-PILOT.md`. No `--json` changes to existing commands.
- **Provider processing evidence for Bedrock in the Path Doctor:** separates the gateway's observed dispatch from
  where the provider processed a request, using saved and minimized Bedrock Runtime CloudTrail records. When evidence is
  missing or conflicting, it withholds the placement instead of guessing, and duplicate copies of a record do not count
  as extra attempts. Comes with a synthetic example for the CLI and the browser. (#144)
- **A shared side menu across the browser tools:** the Inference Sizer, What fits, FleetScope and Path Doctor link to
  each other from a tab on the left edge of each page on the Pages site. The tools' own `dist/` pages are unchanged.
### Fixed: Path Doctor no longer blames a fast destination on a healthy link
- **`aiinfra hybrid diagnose` network legs: the `server` lead now needs a p95 time to first byte over 100 ms as well as more than twice the network phases.** It had no absolute floor, unlike the `dns` (50 ms), `handshake` (150 ms) and `distance` (60 ms) leads, so a healthy LAN leg with 4 ms to first byte over a 1 ms link was flagged `server` with "look at the destination (queueing, load, cold replicas)" and ranked above every `ok` leg. 100 ms is the floor `pathOptions.thresholdMs` already puts on a large component, and `network.options.serverMs` moves it. Legs over the floor are unchanged, as is the synthetic example. No `--json` shape change. Regression tests in `hybrid-tracing/tests/path-network-server-floor.test.mjs`; design in [docs/design/2026-12-22-path-doctor-server-floor.md](docs/design/2026-12-22-path-doctor-server-floor.md).

### Models and sizing

- **Model catalog (#140):** the Hugging Face importer reads sparse attention where newer configs nest it
  (`dsa_config.index_topk` in Kimi K3.1 Pro, `sparse_attention_config` in MiniMax M3, Qwen4's `indexer_budget`) and
  Gemma 4's `top_k_experts`, so the weekly check no longer reports Kimi K3.1 Pro and MiniMax M3 as drift; their
  catalog values were right. An import that has n-gram embedding tables says their parameters aren't counted. New
  models: Qwen4 35B-A3B (Gated DeltaNet hybrid with sparse attention, 1M context; the 20B n-gram table counts in
  total), Qwen3.5 35B-A3B (also standing for Tencent's WeMM-Ecom-35B-A3B fine-tune) and Gemma 4 26B-A4B (also
  standing for MedGemma 2 26B-A4B). TML d24 varloop and MedGemma 2 E4B are reviewed and left out, with why.
- **Catalog refresh (2026-12-07):** new models Amazon Ergo 1.1T-A55B, Step 5 Preview 600B-A27B (sliding-window and
  region-sparse layers), Reflection Beam 1.0 501B-A23B, Inkling-Small 276B-A12B and MiniCPM5 15B-A2.5B; Beam and
  Inkling-Small move in from "not in the lists yet" now that their configs are citable. New chip: AMD Instinct MI450X
  (Helios, 72-GPU rack; board power approximated from MI455X, which AMD gives the same core compute). The Hugging Face
  importer reads Ergo's `local_attention_window` and `global_attention_every_n_layers`. GLM-5.4, MiniMax M4,
  Ling-3.2-flash, CellGemma and AWS Trainium3SR are listed as not in yet, with why. `sizer list` gains the new rows.
- **Partial weight coverage in the sizer:** when a model's published weights leave out known components, the catalog
  import and export keep them, and the CLI and browser reports say the memory figure covers only part of the weights
  and is unverified. (#144)

## 0.6.0 (2026-12-04)

Inference optimization for hybrid fleets. A new tool, `aiinfra inference`, answers ten questions the serving stack
(vLLM, llm-d, KServe, LiteLLM) leaves to you, from data you already collect. Every command is now reachable over MCP,
or excluded with a stated reason. A hybrid lab checks the planning commands' predictions against a real LiteLLM
gateway on every change. Its first run found that `spill`'s gateway config would never have spilled, which is fixed
before release. Also new: the Hybrid Path Doctor, enterprise FinOps economics with GPU maintenance screening, and a
reproducible Lambda GPU qualification lab.

No `--json` changes to existing commands.

### New: `aiinfra inference` (inference-ops/)

Read-only: each command reads files or queries Prometheus and prints a plan. Method, inputs and limits are in
`inference-ops/docs/<command>.md`, with an example the tests run.

- **`spec-decode`:** the number of draft tokens that is fastest at the batch a replica actually runs, from vLLM's
  per-position acceptance counters (two `/metrics` scrapes, or Prometheus with `--prom-token-env` for auth). It also
  says when to turn speculation off, and the batch above which it stops paying.
- **`kv-tiers`:** how much of the prompt traffic each KV tier (HBM, host DRAM, NVMe, a shared store) serves, from a
  trace of prefix block hashes (Mooncake format), whether loading beats recomputing, and where more stops paying.
  `harness-ledger mooncake` still gives the plain hit-rate curve.
- **`spill`:** where on-prem overflow should go (reserved cloud replicas, on-demand ones, or an API), the cheapest mix
  over a year, whether one more on-prem replica pays, and the LiteLLM model group that routes that way.
- **`residency`:** every gateway path from a model group to a deployment (fallbacks, `default_fallbacks`, aliases,
  wildcards), checked against the regions its data class allows. `--fail` makes it a CI check.
- **`lora`:** LoRA adapter placement and vLLM's `--max-loras`, `--max-lora-rank` and `--max-cpu-loras`, from the
  adapters' ranks and traffic, and the KV cache the adapter slots take.
- **`coldstart`:** time for a new replica to serve at each site (node, image, weights, load, engine start), six ways of
  keeping capacity ready and their standing cost, and the cheapest that meets a target. `--weights-gb` covers models
  the catalog doesn't have.
- **`mig`:** small models (embedders, rerankers, guard and router models) packed onto MIG instances on A100, H100,
  H200 and B200, with an exact placement search, the GPUs saved, and an NVIDIA mig-parted config.
- **`shift`:** deferrable inference scheduled across sites and hours by price, grid carbon, or both, within each job's
  deadline and allowed sites.
- **`survive`:** whether each model's peak survives any site, zone or provider going down, and the cheapest replicas to
  add. `--fail` makes it a CI check.
- **`drift`:** engine settings that differ between sites for the same model, read from vLLM command lines, Kubernetes
  manifests (a `kubectl get -o yaml` list included) and `/metrics`, and classed by what each changes: answers,
  context limits, tool calls, or capacity. `--fail` makes it a CI check.
### Fixed: `aiinfra inference mig` planned on a default for a workload's `ctx`, `concurrency`, `memory_gb` or `kv_prec` it could not read
- **A workload cell the command can't read now stops the run with exit 2, `error: workload "NAME" (row N): ctx must be a whole number of tokens of 1 or more (got "32k")` and the usage on stderr, and nothing on stdout.** `ctx` and `concurrency` went through `Number(x) || 4096` and `|| 8`, `memory_gb` through `Number(x) > 0` before the model estimate, and an unknown `kv_prec` priced the KV cache at 1 byte: for Llama 3.1 8B with 16 sequences, `ctx` `32k` planned 18.6 GB on a `3g.40gb` instance where 32,768 tokens need 78.7 GB and a whole H100, `concurrency` `sixteen` or `0` planned 8 sequences, `memory_gb` `abc` or `-5` beside a model used the model's estimate, and `kv_prec` `fp9` (or `BF16`) halved the bf16 KV cache, all with exit 0. `kv_prec` now reads case-insensitively and takes `bf16` or `fp8`; `gpu_share` and `replicas` errors name their column too, and a `gpu_share` above 1 still means that many whole GPUs. Blank cells and usable values plan as before; `--json` keeps its shape. Regression tests in `inference-ops/tests/mig-row-values.test.mjs`; design in [docs/design/2026-12-23-mig-row-values.md](docs/design/2026-12-23-mig-row-values.md).
### Fixed: `aiinfra inference kv-tiers` added the node's tiers up, though it models them as inclusive
- **HBM, host DRAM and NVMe now hold the largest tier's worth of blocks, not the sum.** vLLM's offloading connector, LMCache and Dynamo's KVBM copy a block down and keep it in the tier above until that tier evicts it ([vLLM](https://vllm.ai/blog/2026-01-08-kv-offloading-connector), [LMCache](https://docs.lmcache.ai/zh_CN/kv_cache/storage_backends/local_storage.html), [KVBM](https://docs.nvidia.com/dynamo/v1.1.1/design-docs/component-design/kvbm-design)), and the docs said so, but the replay served DRAM up to HBM + DRAM and NVMe up to HBM + DRAM + NVMe, as a swap space would. A DRAM or NVMe tier no larger than the one above it now serves nothing, and hit rates, tokens per tier, TTFT saved and the knee move whenever `--cpu-gb` or `--nvme-gb` is set or swept: on the example trace (Qwen3 32B on H100, 31.2 GB of HBM for KV, 2 replicas) 32 GB of DRAM read 87.5% and was the recommended size; it reads 82.0%, as HBM alone, and the knee is 64 GB. The shared tier, HBM alone and the FreeInference TTL validation (unlimited tiers) are unchanged; `--json` keeps its shape. Regression tests in `inference-ops/tests/kv-tiers-inclusive.test.mjs`; design in [docs/design/2026-12-22-kv-tiers-inclusive.md](docs/design/2026-12-22-kv-tiers-inclusive.md).
### Fixed: `aiinfra inference` read a number flag given an empty or blank value as 0, exit 0
- **A number flag given `''`, `' '` or nothing after `=` (`--ttl ''`, `--days=`) is now a usage error wherever an `aiinfra inference` command reads one number from a flag: exit 2, `error: --ttl takes a number (got "")` and the command's usage on stderr, nothing on stdout.** The shared `num()` in `inference-ops/src/cli.mjs` checked `Number.isFinite(Number(value))`, and `Number('')` and `Number(' ')` are 0 ([ECMA-262 StringToNumber](https://tc39.es/ecma262/#sec-stringtonumber)), so a blank value, as an unset shell variable in `--ttl "$TTL"` gives, ran as 0: on the example trace `kv-tiers --cpu-gb 64 --ttl ''` expired every block at once and reported 0.0% of prompt tokens from cache (87.5% without it), and `retire --days ''` judged a 0-day window that dropped the group that stops answering in 21 days, with exit 0. Usable values, `0` included, read as before; no `--json` shape changes. Regression tests in `inference-ops/tests/blank-number-flags.test.mjs`; design in [docs/design/2026-12-23-inference-blank-number.md](docs/design/2026-12-23-inference-blank-number.md).

### Fixed: `aiinfra inference survive` merged the replicas it adds to two same-named deployments of a model into one line at one site
- **A model that lists two deployments with the same name at different sites (a `vllm` pool in dc1 and one in dc2) now gets one add per deployment, each with its own site, replicas and cost.** The repair kept its adds by model and deployment name, so a replica added in dc2 for `site dc1 down` and one added in dc1 for `site dc2 down` came out as `+2 chat at vllm`, site dc2, at the two pools' summed cost: a fix that does not survive `site dc2 down`, and `fleetops` findings told you to add both replicas there. Adds are now kept per deployment, and the text names the site when a model's adds share a name (`+1 chat at vllm (dc2), +1 chat at vllm (dc1)`). `--json` keeps its shape; the monthly total is unchanged. Regression tests in `inference-ops/tests/survive-same-name-adds.test.mjs`; design in [docs/design/2026-12-24-survive-same-name-adds.md](docs/design/2026-12-24-survive-same-name-adds.md).

### New: every command over MCP

- **`inference_*`:** one typed MCP tool per inference command.
- **`run_command`:** the read-only CLI commands with no typed tool, about 80 of them. It takes commands from an
  allowlist, and refuses `--record`, `--kubectl` and the Slack, Lark, webhook and Langfuse senders, on top of the
  existing `--live`, `--apply`, approve and execute refusals.
- **`mcp/catalog.mjs`:** classes every CLI command as a typed tool, `run_command`, or excluded with a reason (acts on
  infrastructure or people, servers, hooks, credentials). A test reads every tool's `--help` and fails on a command
  nobody has classed.
### Fixed: a malformed message no longer stops the MCP server
- **A JSON-RPC line that parses but is not a request now gets an error, and the server keeps serving.** A `null` line, a batch holding one, or an `initialize` with `"params": null` threw outside every handler, so `aiinfra mcp` exited and the client lost every tool until it restarted the server. Following the [JSON-RPC 2.0 specification](https://www.jsonrpc.org/specification), such a message is now answered Invalid Request (-32600, id null), params that are not an object Invalid params (-32602), an empty batch one Invalid Request, an id that is not a string, number or null Invalid Request, and a response sent to the server is not answered; `"params": null` reads as no params, and an unexpected error answers its own message (-32603). Regression tests in `tests/mcp-malformed.test.mjs`.
### Fixed: MCP `inference_spec_decode` planned at BF16 when asked for an FP8 KV cache, and three other inference tools dropped documented inputs
- **`inference_spec_decode` now takes `kv_prec` (`bf16` or `fp8`) and passes it as `--kv-prec`, so it plans what the CLI plans.** The tool had no `kv_prec` in its schema or its flag map, and the server drops arguments a tool doesn't map without a word, so an agent that sent `kv_prec: "fp8"` got the BF16 plan back: for Llama 3.3 70B on one H100 at `ctx` 1024 and batch 200 it said "Set num_speculative_tokens=1 (now 3): 1.16× vs 0.91×" where `--kv-prec fp8` says every k is slower and to turn speculation off (ridge batch ~196 at FP8, ~367 at BF16). The same gap is closed for `inference_kv_tiers` (`bw_cpu`, `bw_nvme`, `bw_shared`), `inference_lora` (`osl`, `tpot`) and `inference_coldstart` (`weights_gb`), whose CLI usage names them. A test now fails when an inference command's usage names a flag its MCP tool can't reach (exit-status gates such as `--fail` and kv-tiers' `--max-reads` memory guard are left out on purpose). No `--json` output changes; the four tools' input schemas gain optional properties. Regression tests in `tests/mcp-inference-inputs.test.mjs`; design in [docs/design/2026-12-23-mcp-inference-inputs.md](docs/design/2026-12-23-mcp-inference-inputs.md).

### New: the hybrid lab (validation/hybrid-lab/)

- **Predictions checked against a running hybrid gateway on one machine, no GPU needed.** Sites are stand-in engines
  with vLLM's capacity, context, tool-call and cold-start behavior. The gateway is a real LiteLLM proxy (pinned at
  1.112.1). An outage is a killed site. Five scenarios compare a command's prediction with what happens: the spill
  share, a residency leak through a fallback, the capacity left with a site down, drift against direct probes, and
  cold-start time. CI runs it on every inference change and weekly.
- **Found before release:**
  - `spill` wrote rpm limits that LiteLLM's default routing ignores, so nothing would have spilled. It now writes
    `usage-based-routing-v2`; measured spill 60.3% against 60.0% planned.
  - `openai/…` deployments without an API key silently send everything to the fallback: use `hosted_vllm/…` for vLLM.
- **Streaming path evidence:** `path-lab.mjs` records real loopback SSE timings for the Path Doctor.
### Fixed: `aiinfra inference survive` dropped the failure of a site, zone or provider with a colon in its name
- **A site, zone or provider named with a colon (`colo:sjc1`, `aws:us-east-1a`) now gets its own down scenario, and a listed scenario can name it (`down: [zone:colo:sjc1/row-a]`).** A `kind:value` term was split at every colon and only the first two parts kept, so `site:colo:sjc1` compared each site with `colo`, took nothing down, was merged into "all up" and dropped: a fleet that loses 22 of 30 req/s when that site goes down was reported as carrying its peak in every scenario, and `--fail` exited 0. The term is now split at its first colon only. No `--json` fields change; such fleets now list the scenarios they were missing. See [docs/design/2026-12-24-survive-colon-names.md](docs/design/2026-12-24-survive-colon-names.md).

### Fixed: `aiinfra inference survive` dropped a failure that takes down deployments named like another's
- **Two models that each name a deployment `primary`, `backup` or `api` now get every site, zone and provider down scenario.** Scenarios that take down the same deployments are merged, and that check compared deployment names across the whole fleet, so `site dc2 down` (chat's `backup`, embed's `primary`) was dropped as a copy of `site dc1 down` (chat's `primary`, embed's `backup`). A model short only in the dropped scenario was never reported or repaired, and `--fail` exited 0. Deployments are now told apart by their place in the fleet. Regression tests in `inference-ops/tests/survive-shared-names.test.mjs`.

### New: Hybrid Path Doctor (`aiinfra hybrid diagnose`)

- **A read-only report for hybrid inference and GPU fabric incidents.** It takes exported observations with opaque
  identifiers (no request or response content) and reports:
  - where a request's time to first content went: engine, queue, delivery, or unknown;
  - colocate vs move vs recompute KV economics over matched pairs;
  - fabric evidence;
  - fallback paths, including disallowed fallbacks and combined gateway rpm overages.
- **Missing evidence is reported as unknown, never as a pass.** See
  [hybrid-tracing/docs/PATH-DOCTOR.md](hybrid-tracing/docs/PATH-DOCTOR.md).
### Fixed: `aiinfra skew-corrector` ignored `--port=N`, unknown flags and bad numbers
- **`aiinfra skew-corrector` (`hybrid-tracing/tools/skew-corrector.mjs`) now reads its arguments with Node's own parser.** `--port=4319` was dropped without a word, so the service listened on 4318 (or failed with the port in use); a misspelt or unknown flag such as `--prot 4319` was ignored and took the next argument with it; and a stray argument was skipped. A number that did not parse, from a flag or its `SKEW_*` variable, reached the server as `NaN`: `listen` threw on a bad port, and a bad `--resolve-ms` (or one over 2^31-1 ms) made `setInterval` re-solve every millisecond, as Node sets such a delay to 1 ms. Both spellings now work, `--header` may repeat, an unknown flag, a missing value or a bad number exits 2 with the usage, `--help` prints it and exits 0, and the startup line prints the port actually bound (so `--port 0` shows the one the OS chose). No `--json` changes. Regression tests in `hybrid-tracing/tests/skew-corrector-cli.test.mjs`.
### Fixed: `aiinfra skew-corrector` broke its `/metrics` on a backslash in a host name, and answered 404 to a scrape with `params`
- **`/metrics` now escapes `\`, `"` and line feed in its `domain`, `site` and `method` labels as the Prometheus text format requires, instead of deleting `"` and nothing else, and `/metrics`, `/offsets` and `/healthz` match on the path, so a query string no longer gets 404.** Label values must escape backslash, double quote and line feed as `\\`, `\"` and `\n` ([exposition formats](https://prometheus.io/docs/instrumenting/exposition_formats/#text-format-details)). A sender whose `host.name` ended in a backslash wrote `domain="trail\"`, a line that does not parse, so the whole scrape failed and every machine's offset left the dashboards; a line feed split a sample in two; `NEO\node-6` was written with a bare backslash; and `gpu"4"` was exported as `gpu4`, a name no trace or `/offsets` row carries. A scrape job with `params:` (`/metrics?module=skew`) or a probe with a query string got 404. Values are now kept as sent; names without these characters export as before. No `--json` changes. Tested on synthetic data only, read back with a strict text-format reader; not scraped by a live Prometheus. Regression tests in `hybrid-tracing/tests/service-metrics-escape.test.mjs`; design in [docs/design/2026-12-22-skew-metrics-labels.md](docs/design/2026-12-22-skew-metrics-labels.md).

### New: enterprise economics and GPU reliability (experimental)

- **`aiinfra enterprise finops`:** GPU and API spend combined per team and workload, over a declared window and
  disjoint scopes, with cost per successful task and optional reconciliation with an invoice.
- **`aiinfra enterprise maintenance`:** explainable GPU maintenance and flakiness screening. Read-only, with no
  automatic quarantine. See [docs/ENTERPRISE-ECONOMICS.md](docs/ENTERPRISE-ECONOMICS.md).
### Fixed: `aiinfra enterprise maintenance --now ' '` gave a 1970 report with exit 0
- **`--now` now takes plain epoch seconds (digits, with an optional fraction) and anything else exits 1 with `--now takes epoch seconds as plain digits` before a file is read.** The value went through `Number()`, which reads a blank string as 0 and also accepts hex, binary, exponent and signed forms ([ECMA-262 StringToNumber](https://tc39.es/ecma262/#sec-stringtonumber)), so `--now ' '` produced a report for -86400 to 0 with every sample outside the window, and `--now 0x10` one for 1970 too. Valid values give the same report as before; no `--json` changes. Regression tests in `tests/enterprise-now.test.mjs`; design in [docs/design/2026-12-23-enterprise-maintenance-now.md](docs/design/2026-12-23-enterprise-maintenance-now.md).

### New: private GPU qualification on Lambda

- **`validation/lambda/run.py`:** smoke, full and saturation-sweep suites on a disposable GPU VM, with explicit
  failure and unknown states and a time bound. Without `--yes` it only plans; it never creates or terminates
  instances. See [validation/lambda/README.md](validation/lambda/README.md).

## 0.5.2 (2026-11-30)

Live serving data, and a GPU-server install that works end to end, checked on a real A100. The collector now streams
vLLM and LiteLLM along with GPU exporters: `serving` records (per pool) and `gateway` records (per model, a new kind),
shown in Grafana. `up.sh vm` on one GPU server brings up fleetops, Grafana, the pages and a collector, and
`deploy/cloud/check.sh vm` says whether every service is up and data is flowing; CI runs both on every deploy change.
Fixes from installing on a Lambda A100: Grafana's plugin pin, the collector's config permissions, Grafana not seeing
serving pools, vLLM v1's metric names. The Sizer flags prefill saturation, measured on the same machine.

One `--json` change: `fleetops serving fit` can give `floors.tpotS` as `null`. One prediction changed: `advise` caps a
self-hosted instance at the Sizer's prefill limit, so loads past it are reported saturated.

### New: live serving and gateway data

- **The collector streams vLLM and LiteLLM too, not only GPU exporters:**
  - **vLLM:** on a VM it scrapes `:8000`; in Kubernetes it finds vLLM, llm-d and KServe pods by their labels. fleetops
    turns the counters into `serving` records, one per pool per minute or longer, with the same parser as a `/metrics`
    file import. Each record includes vLLM's own prefix-cache share (`vllm:prompt_tokens_cached_total`), streamed or
    imported.
  - **LiteLLM:** it scrapes `:4000`, which becomes `gateway` records, a new kind, with the prefix breaks counted by
    AIInfraTools' LiteLLM plugin.
  - **Privacy:** only the series fleetops reads are sent, and LiteLLM's per-user, per-key and per-team labels are
    dropped first.
  - **Dashboard:** Grafana's fleetops dashboard adds TPOT and request rate per pool, and the gateway's TTFT, cached
    share and prefix breaks. Its pool filter now defaults to every pool.
  - **Checks:** `check.sh vm` checks the new records, and CI streams from stand-in vLLM and LiteLLM servers.
- **vLLM v1 metrics:** TPOT is read from `request_time_per_output_token_seconds` (or `inter_token_latency_seconds`) when
  the v0 `time_per_output_token_seconds` histogram is absent, both for imports and for the stream.
- **Grafana could not see serving pools:** infra-scoped tokens, which Grafana reads with, now see every serving pool's
  and gateway's records. Team-scoped tokens still see only their own pools. Before, the "TTFT p99 by pool" panel stayed
  empty with the default tokens.
### Fixed: `fleetops serving deploy --autoscale` kept `--min-replicas 0` and `--max-replicas 0` as the defaults
- **An explicit replica bound is now used as given, and one the autoscaler can't honour is refused.** `--min-replicas 0` and `--max-replicas 0` read as unset, so `--min-replicas 0` (asking for scale-to-zero) silently got the default floor of a quarter of the sized instances (6 to 21 for 60 req/s of Llama 3.3 70B on H100): at least 6 replicas (12 H100s at TP2) stayed up, and nothing said the flag was ignored. Scale-to-zero can't work with this trigger: it reads `vllm:num_requests_waiting`, which only running vLLM pods report, so at zero pods there is no queue to scale back up on. Both bounds must now be whole numbers of 1 or more, `--min-replicas` above `--max-replicas` is refused, and a `--max-replicas` under the default floor caps the floor instead of being raised to it (`--max-replicas 3` gave 6 to 6, now 3 to 3). No `--json` shape changes. Regression tests in `fleetops/tests/serving-replica-bounds.test.mjs`; design in [docs/design/2026-12-22-autoscale-replica-bounds.md](docs/design/2026-12-22-autoscale-replica-bounds.md).

### New: one GPU server, end to end

- **`up.sh vm` on one GPU server works end to end:**
  - **Grafana:** Infinity is pinned at 4.1.8. The 4.1.9 pin that #103 merged isn't in Grafana's plugin catalog:
    Grafana restarted in a loop, and CI's Kubernetes install failed on it. The install now fails when Grafana or the
    pages don't come up, rather than reporting success.
  - **Pages:** the VM install now serves them on `:8080` (`/sizer/`, `/fleetscope/`). The docs said it did; it
    didn't.
  - **Collector:** the hub starts its own collector for the machine's GPUs, and says how to start dcgm-exporter when
    none answers.
  - **Ports:** running `up.sh vm` again keeps the hub's port, rather than refusing it as in use.
- **`deploy/cloud/check.sh vm`:** one command that says whether the install works. It checks:
  - every service is up;
  - Grafana's plugins support the running Grafana, its data source is healthy, and its dashboard is there;
  - the pages load;
  - the collector has no errors;
  - GPU data from the machine reached fleetops in the last 5 minutes.

  A new CI job installs with `up.sh vm` on every deploy change, with stand-in NVIDIA and AMD exporters, and runs it.
  The Kubernetes job now checks Grafana's plugins and data source too: `/api/health` alone missed both plugin bugs.
- **Grafana dashboards failed to load** (`404 Not Found, loading react/jsx-runtime` from the Infinity data source):
  Grafana was pinned at 11.3.0 but the Infinity plugin wasn't, so a fresh install pulled Infinity 4.x, which needs
  Grafana 11.6.11 or later. Grafana is now 11.6.16 and Infinity is pinned at 4.1.8 (the newest in Grafana's plugin catalog), in Docker Compose and in the chart.
  A test keeps the two pinned to versions that work together. Found on a Lambda A100 VM.

- **`up.sh vm --hub` (the collector on a GPU server):** Prometheus couldn't read its config
  (`open /etc/collector/prometheus.yml: permission denied`). The config folder is private to your user (0700), and the
  container ran as the image's own user. It now runs as your user, with its data in that same folder instead of a
  root-owned Docker volume. Found on a Lambda A100 VM.


### Changed

- **Sizer: prefill saturation is flagged.** `operatingPoint` now reports `maxRate` (the most requests/s prefill can
  take) and `saturated`. `advise` caps an instance at that rate, so a self-hosted load past it is reported as saturated
  rather than served. Measured on a Lambda A100 40GB (vLLM, Llama 3.1 8B, 2,000 + 200 tokens offered at 4 req/s): it
  served 3.77 req/s, saturated. The Sizer's prefill capacity was 7,498 tokens/s against 7,540 measured, and its
  prefill-limited rate is 3.56 req/s. Its TPOT under saturation is still optimistic: about 21 ms predicted against about
  100 ms measured. Fixing that changes the solver and needs refitting against InferenceX, so it's tracked in #106.
- **Catalog refresh (2026-11-30):** Kimi K3.1 Pro gets its own entry (`kimi-k31-pro`): its full-attention layers are
  now sparse (DSA, top-2048), so it no longer shares Kimi K3's. New models: Qwen3.8 2.4T-A95B, Tencent Hy4 and Hy3,
  Inkling and Inkling 2 Small, Ripple-65B Preview. The Hugging Face importer reads Inkling's sliding-window fields. AgentX
  validation maps `kimik3.1` to the new entry. No new accelerators: TPU 8i/8t, Intel GPU D-Series and Maia 200 are listed
  in [CATALOG.md](inference-sizer/docs/CATALOG.md) with what is missing.
- **`--json` change:** `fleetops serving fit` can give `floors.tpotS` as `null` when a model's weights fit no layout on
  the hardware (Qwen3.8 2.4T-A95B on two H100 nodes), as there is then no TPOT floor.

## 0.5.1 (2026-11-30)

Stays current on its own, and is easier to start with. Model prices and the Inference Sizer's model catalog are
checked every week. The AWS deploy paths are now tested against AWS Emulator in CI. A getting-started guide covers the
first suggestion and deploying anywhere. Fixes: Gemma 4's KV cache was undercounted, DeepSeek V4's sparse top-k was
wrong, and `up.sh vm` clashed with dcgm-exporter's port. One `--json` change: `harness-ledger.economics` per-resolved
figures can be `null`. One prediction changed: Gemma 4's time per output token is longer (12.5 → 15.6 ms on H100 at the
default load), because its sliding-window layers keep 4× the KV that was counted. GPU counts at the defaults are the
same.

### New: kept current every week

- **Prices** (#92): harness-ledger's default prices come from LiteLLM's model price list, stored in
  `harness-ledger/src/prices.json`. They cover 81 Anthropic, OpenAI and Gemini models, up from 7, including the newer
  Claude and GPT models that were unpriced before. A weekly workflow (`.github/workflows/refresh.yml`) refreshes them:
  when a price changes or a model appears, it runs the tests and opens one pull request (`scripts/refresh-prices.mjs`).
- **Model catalog check** (#92, #97): the same workflow compares the Inference Sizer's models with their Hugging Face
  `config.json`. It compares layers, hidden size, heads, KV heads (and full-attention KV heads), attention kind,
  experts, top-k and sparse top-k. It lists new open-weight models from the organizations the catalog follows, and
  opens one "model catalog" issue when there is something to do (`scripts/check-catalog.mjs`). An entry's
  `alsoRepos` names repos with the same layout (Kimi K3.1 Pro, MiniMax M3.1 Flash). A repo looked at and left out goes
  in `REVIEWED`, with the reason, and the issue lists it as reviewed rather than new. A gated repo says it needs an
  `HF_TOKEN` from an account that accepted the license.
- **AWS paths against AWS Emulator** (#99): `.github/workflows/aws-emulator.yml` installs AWS Emulator on the runner,
  with no AWS account. `tests/aws-emulator/run.sh` then checks:
  - the Capacity Blocks command `fleetops procure aws-blocks` prints (H100, H200, B200);
  - `deploy/cloud/up.sh aws` and `down.sh aws` with an EKS cluster made in the emulator;
  - `deploy/terraform/aws`: plan, and apply of its VPC and EKS modules.

  It runs on pull requests that touch these paths, weekly, and on demand. An operation the emulator doesn't
  implement is reported as an emulator gap.

### New: getting started

- **Getting started guide** (#92, [docs/GETTING-STARTED.md](docs/GETTING-STARTED.md)): ten minutes from nothing to the
  first suggestion on your own agent logs. It has commands for macOS, Linux, Windows Command Prompt and PowerShell, and
  fixes for what can look off.
- **Deploying** (#93): the guide covers:
  - Google Cloud, AWS and Azure, from their browser shells;
  - a neocloud or on-prem Kubernetes cluster;
  - one GPU server;
  - your laptop (Docker, or kind/k3d);
  - a hybrid hub with many sites;
  - how to open it and take it down.
- **Video** (#94, #98): "What's new in 0.5.1", 56 seconds, landscape and LinkedIn 4:5. It opens with the payoff, says
  AIInfraTools builds on the tools you already run, and covers:
  - assess and suggest;
  - where suggestions show up;
  - dry runs and gates;
  - the Sizer and FleetScope cards;
  - the weekly checks;
  - deploying anywhere.

  Render it with `node scripts/render-scenes.mjs --video highlights` in `video/`.

### Fixed

- **Gemma 4 KV cache** (#97): its sliding-window layers have 16 KV heads of 256, and its full-attention layers have 4
  heads of 512 with keys and values in one tensor. The catalog used the full-attention shape for every layer, so
  sliding-window KV was undercounted 4×. Three new model fields describe the full-attention layers: `globalKvHeads`,
  `globalHeadDim` and `kvShared`. The Sizer's KV math and the FleetScope export use them, and `fromHFConfig` reads
  them from a config.
- **DeepSeek V4** (#97): `fromHFConfig` reads its compressed attention. That is one shared KV head plus
  `compress_ratios`, sized like MLA. Before, the importer read it as GQA. The catalog's sparse top-k is now 1024
  (Pro) and 512 (Flash), not 2048.
- **MiniMax** block-sparse attention (`sparse_topk_blocks` × `sparse_block_size`) is read as `sparseTopK` (#97).
- **`up.sh vm` on a GPU server** (#93): fleetops listens on 9400, which is also dcgm-exporter's default port. When
  9400 is taken, fleetops now moves to the next free port (9410, …) and says so. Before, the install failed with a
  port conflict. `--port P` picks the port yourself.
- **NVSentinel v1.34.0** (#97): the format check's baseline. The adapter reads the same fields, and doesn't read
  `HealthEvent.id`, which v1.34.0 documents as not unique.
- **CLI** (#92): `aiinfra sizer --help` prints the usage instead of sizing the default model. Dry runs no longer print
  rows that have no data (TTFT for calls without timings).

### Changed

- **`--json` (`harness-ledger.economics`)** (#92): `fixes.rows[].perResolved` and `costPerResolvedAfter` can now be
  `null`. That happens when calls are priced but have no outcomes to divide by. With more models priced, such rows
  appear where none did before. `harness-ledger.advise` and `harness-ledger.assess` list their `costUnit`: `USD`, or
  `units` with relative prices.

## 0.5.0 (2026-11-29)

Optimize across the stack, and raise what is worth changing where people already work. `aiinfra assess`, `advise`
(with a dry run and a CI gate), `quality`, `suggest` and `prompt-lint` are new commands. The repository is now a
GitHub Action, and there are new integrations for Claude Code and the LiteLLM gateway. The Inference Sizer and
FleetScope pages show suggestions beside the answer. New `--json` output: `harness-ledger.advise`,
`harness-ledger.assess` and `harness-ledger.suggest`. No existing output changed. One prediction did change: the Sizer's
operating point now counts prefix-cache hits, so predicted TTFT is shorter for workloads that reuse prompts.

### New: suggestions where people already look

Suggestions are now raised once each, in the tools people already use, and what people decide about them is
remembered (#89). Two public data formats are new inputs. New `--json` output: `harness-ledger.suggest`. No existing output
changed.

- **`aiinfra suggest`** turns the optimizer's and the doctor's findings into suggestions.
  - Each suggestion carries its effect, its risk, whether the effect is counted from the traces or modelled, the
    sessions most affected, and the dry-run command.
  - A suggestion is raised once, and again only when its effect grows by half.
  - `accept`, `dismiss`, `snooze` and `reopen` record what people decided. `--watch` re-runs on a rolling window.
  - Sinks: a fleetops store, Slack and Lark/Feishu webhooks, and Langfuse comments on the affected sessions. Slack,
    Lark and Langfuse send only with `--live`.
- **Claude Code:** `aiinfra claude-code-hook` works as SessionEnd, SessionStart and Stop hooks. It shows the last
  session's cache misses and tool-output waste, and warns once per problem as it happens. A status line shows the
  live cache hit rate and avoidable spend. Both are local, keep counts only, and never block a session.
- **Prompt lint:** `aiinfra prompt-lint` (`harness-ledger lint`) catches prompt templates and request bodies that will
  miss the prefix cache:
  - a per-call variable before static text;
  - a literal timestamp or id in the prefix;
  - a missing Anthropic cache breakpoint.

  The GitHub Action gets `comment: true`: one pull request comment per step, updated in place.
- **LiteLLM gateway:** a proxy callback that reports, live, each request that breaks its session's prompt prefix and
  why. It uses the same causes as the doctor, and a test checks that both name the same breaks. It writes Prometheus
  counters and one log line per template and cause. It never changes or blocks a request.
- **Grafana:** a `suggestion` record kind, `/api/suggestions` on `fleetops serve`, and an **Optimization suggestions**
  panel on the fleetops dashboard.
- **Inference Sizer and FleetScope pages:**
  - The Sizer shows "What would change this": the same request re-planned with one change at a time (FP8/FP4 weights,
    FP8 KV, speculative decoding, prefix caching, a shorter context), with GPUs and $/month.
  - FleetScope shows "What to try": one-click what-ifs from the first bottleneck that its Ask box runs.
- **Inputs:**
  - Agent trajectories with full message lists (SWE-agent, OpenHands datasets). Their request bodies feed the doctor.
  - Mooncake-format serving traces: hit rate by cache size, and random against prefix-aware routing.
  - `harness-ledger mooncake --requests` writes your own traffic as a Mooncake trace with no text, for AIPerf.
- **MCP:** `list_suggestions` (read-only). The server now has 23 tools.
- **Workload profile:** "fresh tokens per output token" now counts cache writes as prefilled, so some classes'
  prefill/decode bound changes on data with large cache writes.
### Fixed: `aiinfra suggest` marked suggestions raised that a dry run or a failed webhook never sent
- **A suggestion now counts as raised only once the Slack, Lark and Langfuse sinks asked for have delivered it: after a dry run (no `--live`) or a sink that failed, the next run raises the same suggestions again.** The state file marked every new suggestion raised before the sinks ran, so the step the dry run asks for ("would send 7 suggestions to slack (add --live)") then sent nothing: the `--live` run said "no new suggestions" and "0 sent to slack" with exit 0, and a webhook that answered 500 or could not be reached lost those suggestions for good. Such a run now ends with "not marked as raised: the next run raises these again". A run with no remote sink, or one whose sinks all delivered, behaves as before; when one sink delivers and another fails, the next run may send the first one again. `--json` keeps its shape. Regression tests in `harness-ledger/tests/suggest-delivery.test.mjs`; design in [docs/design/2026-12-24-suggest-undelivered.md](docs/design/2026-12-24-suggest-undelivered.md).
### Fixed: an MCP tool's required argument sent as `null` ran the command with the word "null"
- **A required argument given as JSON `null` is now missing, as an absent or empty one already was: the tool answers `missing required argument: NAME` and runs nothing.** The check let `null` through, and the tools build their command lines with `String(...)`, so `what_fits` with `"nodes": null` answered, with no error, that each of the 45 catalog models carries 0 requests per second, and with `"gpu": null` returned a row per model holding a JavaScript error. Optional arguments already dropped `null`. No `--json` changes. See [docs/design/2026-12-22-mcp-required-null.md](docs/design/2026-12-22-mcp-required-null.md).
### Fixed: `harness-ledger lint` named the wrong entry of a JSON list of requests
- **In a `.json` file holding a list, `file#i` is now the entry's index in that list, so it points at the request that holds the issue.** The index was counted after entries that are not requests (a response, a log line, a number) were skipped, so with one such entry first, `aiinfra prompt-lint reqs.json` reported a timestamp found in entry 2 as `reqs.json#1`, an entry with nothing wrong. Which requests are linted and what is found in each are unchanged. No `--json` changes (the `file` value names the right entry). Regression tests in `harness-ledger/tests/lint-list-index.test.mjs`. See [docs/design/2026-12-24-lint-list-index.md](docs/design/2026-12-24-lint-list-index.md).

### New: optimize across the stack

Ask for a metric and get every change across the stack that moves it (#88). You can dry-run any combination of them, gate it
in CI, and check that answers didn't get worse. New `--json` output: `harness-ledger.advise` and `harness-ledger.assess`.
No existing output changed.

- **`aiinfra assess`** gives one report: workload classes (critical, realtime, agentic, reasoning, batch) with
  input:output token ratios and what bounds each; the prefix-cache doctor; and the optimizer for each goal. Text,
  Markdown (`--md`, for a job summary) or JSON.
- **`aiinfra advise --goal ttft|tpot|e2e|cost|gpus|throughput`** covers changes in every layer:
  - prompt layout, cache lifetime, tool-output caps, on-demand tool definitions, cold compaction, step caps and
    reasoning budgets;
  - batch off-peak and priority scheduling;
  - prefix-aware routing, FP8/FP4 weights, FP8 KV and speculative decoding;
  - disaggregation, other GPUs and other models.

  Each change is measured on the recorded calls changed as it would change them, or on the Inference Sizer's operating
  point when self-hosted. The answer gives three combinations (best, at no extra cost, no quality risk). `--apply`
  runs a dry run with how to make and verify each change, `--fail-if 'ttft>+5%'` exits 3 when a bound is crossed, and
  `--out` writes the change set.
- **Prefix-cache doctor** (`harness-ledger doctor`):
  - hit rate now against what is reachable;
  - from request bodies, which part of the prompt breaks the cache (`system-dynamic`, `tools-reordered`,
    `json-key-order`, `whitespace`, `history-edited`, …) and a template lint;
  - priced tool-output caps, cold compaction and the warm-compaction break-even;
  - the engine's own hit rate from vLLM or SGLang metrics (`--engine-metrics FILE|URL`).
- **Quality gate** (`aiinfra quality`, `fleetops shadow quality`) replays real tasks with pass checks on both endpoints.
  The checks are contains, regex, exact, number and json. Results are paired by task, with a non-inferiority bound
  (`--max-drop` points). `shadow compare --quality` rolls back on a drop and extends the test when the result is
  unsettled.
- **GitHub Action**: the repository's `action.yml` runs any of these, writes the Markdown report to the job summary and
  fails the job on a failed gate.
- **MCP**: `workload_assess` and `optimize_metric` (read-only; `simulate` runs the dry run). The server now has 22 tools.
- **Records**: `llm_call` keeps `ttftS` (time to first token) when the source has it.
- **Inference Sizer**: the operating point (used by `fleetops shadow plan` and the validations) now counts prefix-cache
  hits. Only the uncached part of a prompt is prefilled, as the sizing already assumed. Predictions for workloads with a
  cache hit rate give a shorter TTFT than before.
### Fixed: the GitHub Action's `args` with `\` line continuations passed a stray newline argument
- **A backslash before a line break in `args` now joins the two lines, as a shell does, so a command copied from a terminal into a YAML `args: |` block runs as written.** Before, `scripts/shell-words.mjs` kept the backslash-newline as a word of its own (or glued a newline into the next word), and the tool read it as another argument: `command: prompt-lint` with `args: |` `prompts/ \` / `--fail` exited 1 with `ENOENT: … stat '\n'` and an empty job summary instead of reporting the lint and its gate (exit 3). Inside double quotes the line break is dropped too; inside single quotes it is kept, as in bash. Checked against bash in `tests/action-line-continuation.test.mjs`; design in [docs/design/2026-12-24-shell-words-line-continuation.md](docs/design/2026-12-24-shell-words-line-continuation.md).

### Fixed

- **Paths on Windows:** harness-ledger expands a leading `~` to the home folder itself. Command Prompt and PowerShell
  pass `~` through unexpanded, so before this `aiinfra suggest ~/.claude/projects` failed there with ENOENT. (#90)
- **Models without an example price:** when most calls are on a model the example price table doesn't list, such as a
  newer Claude model, costs are now in relative units, with a note saying so. Before, every change on those calls
  saved $0, so `suggest` raised nothing. When nothing clears the bar, `suggest` now says why: the closest changes, the
  `--min-gain` threshold, and missing timings. (#90)
### Fixed: `harness-ledger profile` and `aiinfra assess` crashed on calls with no output tokens
- **A workload class whose calls record no output tokens (a Mooncake trace without `output_length`, a gateway log without usage) is now bound `unknown`, with the reason, instead of failing with `Cannot read properties of null (reading 'toFixed')` and exit 1.** Its fresh-input-per-output ratio is null, which `null <= 1` read as decode-bound before the message crashed on it; no prefill or decode advice is given from a ratio that isn't there. Classes with output tokens keep their bound. `bound` in `--json` (`harness-ledger.assess`) can now be `unknown`; no schema change. See [docs/design/2026-12-24-profile-no-output.md](docs/design/2026-12-24-profile-no-output.md).
### Fixed: Claude on Amazon Bedrock outside the US was reported unpriced
- **harness-ledger prices a Claude call made through a Bedrock inference profile in any geography, and through stacked gateway routes, as the model it names.** Only the `us.` and `global.` profiles and one routing prefix were read, so a Claude Code transcript on Bedrock in Europe (`eu.anthropic.claude-sonnet-4-5-20250929-v1:0`), Asia Pacific (`apac.`), GovCloud (`us-gov.`), Japan or Australia, and a LiteLLM id such as `bedrock/us.anthropic.…` or `gemini/gemini-2.5-pro`, showed every call as unpriced and the cost as $0, where the same call on the `us.` profile cost $0.0105 (1,000 input and 500 output tokens at the $3 and $15 per million in `prices.json`). The id as written is still tried first, so a `--prices` file keyed by the full id keeps its price. No `--json` changes. See [docs/design/2026-12-22-bedrock-region-prices.md](docs/design/2026-12-22-bedrock-region-prices.md).
### Fixed: `harness-ledger --engine-metrics URL` reported an HTTP error as "no prefix-cache metrics"
- **An error answer from the engine's metrics URL now fails with its status and the URL asked, such as `--engine-metrics: HTTP 503 Service Unavailable from http://vllm:8000/metrics`.** The response went straight to `.text()` without checking `ok`, so a 503 or 404 page was read as Prometheus text and the command failed with "no prefix-cache metrics in URL", which hides the status and suggests the engine has no prefix cache. An engine that cannot be reached now names the URL and the cause (`cannot reach … (ECONNREFUSED)`) instead of a bare "fetch failed". The URL in these errors is shown without `user:password` or a query. Regression tests in `harness-ledger/tests/engine-metrics-http.test.mjs`. See [docs/design/2026-12-22-engine-metrics-http-status.md](docs/design/2026-12-22-engine-metrics-http-status.md).
### Fixed: prompt lint and the prefix-cache doctor read words such as `call-center` and `run_command` as request ids
- **An id prefix (`req`, `msg`, `run`, `sess`, `trace`, `span`, `call`, `chatcmpl`) followed by a word is no longer a changing id: the part after the dash or underscore must hold a digit (`call_abc123`, `msg_01…`) or run 16 letters or more.** Any six letters counted, so a system prompt that said "call-center", "trace-driven" or named a tool `run_command` or `call_function` was reported as `dynamic-value` `id` (`aiinfra prompt-lint --fail` exited 3 and failed the Action's gate), and `harness-ledger doctor --requests` advised "Move the id in the tool definitions (0% into the prefix) to the end of the prompt". Hex ids, UUIDs and prefixed ids with a digit are flagged as before. No `--json` changes. Regression tests in `harness-ledger/tests/lint-id-words.test.mjs`. See [docs/design/2026-12-24-prompt-lint-id-words.md](docs/design/2026-12-24-prompt-lint-id-words.md).

## 0.4.0 (2026-11-29)

The services now deploy anywhere with one command, and the catalog is current. `deploy/cloud/up.sh` puts fleetops,
Grafana and the FleetScope and Inference Sizer pages on Google Cloud, AWS, Azure, a neocloud's Kubernetes, on-prem or a
single GPU server, and hybrid fleets send every site's GPU metrics to one hub. The sizer and FleetScope know the 2026
open-weight models and the attention they use, and Vera Rubin, MI455X and RTX PRO 6000. No `--json` output changed.

- **Deploy anywhere:** one Helm chart, `up.sh gcp | aws | azure | k8s | vm` and `down.sh`, Terraform for each cloud and
  for existing clusters, container images for x86 and Arm (#83). See [docs/DEPLOY.md](docs/DEPLOY.md).
- **Hybrid fleets:** a site joins a hub with `--site NAME --hub URL`; fleetops records which site each record came from.
- **Models and hardware:** Kimi K3, DeepSeek V4, GLM-5.x, Qwen3.5 and 3.8, MiniMax M3, Gemma 4 and more; linear,
  compressed and sparse attention in the sizer; a weekly task proposes catalog updates (#80).
- **AgentX validation** reads InferenceX's real model prefixes and GPU names (#81).
- **Not yet run on a real cloud:** CI installs a hub and a second site on a local kind cluster; the first GKE, EKS and AKS
  runs will be recorded in [docs/RESULTS.md](docs/RESULTS.md).

### New: deploy anywhere — clouds, neoclouds, on-prem and hybrid

- **One Helm chart** (`deploy/helm/aiinfratools`) for the service stack: fleetops, Grafana with the dashboard
  provisioned, the FleetScope and Inference Sizer pages, and a collector (Prometheus in agent mode) that finds the GPU
  exporters on the cluster and sends their series to fleetops. Hub mode runs everything; site mode runs only the
  collector.
- **One command per target:** `deploy/cloud/up.sh gcp | aws | azure | k8s | vm` makes a GKE Autopilot, EKS Auto Mode or
  AKS cluster when missing, or uses the cluster kubectl points at (neocloud, on-prem), or Docker on one machine.
  `down.sh` removes it, the store's disk first so no cloud disk keeps billing. Google Cloud Shell has a button and a
  walkthrough.
- **Hybrid fleets:** sites join a hub with `up.sh k8s|vm --site NAME --hub URL`; fleetops ingest takes a per-request
  site from the `X-Fleetops-Site` header, so records say where they came from.
- **Terraform** for Google, AWS, Azure and existing clusters, through one shared module.
- **Images** for linux/amd64 and arm64 on GitHub's container registry, pushed from main and releases.
- **GPU model on any cloud:** fleetops' preflight reads it from GPU Feature Discovery, GKE's label or the instance type,
  and the instance table now has Azure's ND H100/H200/MI300X v5, ND GB200 v6 and ND A100 v4 sizes.
- CI lints and renders the chart for every platform, validates the Terraform, and installs a hub and a second site on
  kind to check that records arrive tagged by site. See [docs/DEPLOY.md](docs/DEPLOY.md).
### Fixed: `fleetops pull k8s --every` and `serve --watch-k8s` read the cluster back to back for a value a timer can't keep
- **A `--every` (or `--watch-k8s`, or `FLEETOPS_WATCH_K8S`) that is not a number of seconds above 0 and at most 2147483 (about 24.8 days) is now a usage error (exit 2) before anything is read or served, instead of a watch that lists every node, pod and event from the API server with no pause.** Node.js runs a timer whose delay is NaN or above 2^31 - 1 ms after 1 ms ([timers](https://nodejs.org/api/timers.html)), so `pull k8s --every 2m` made about 1,800 API requests in half a second on a fake API server, and `--watch-k8s 3000000` did the same; `serve --watch-k8s abc` used to fall back to 120 s without a word. Values under 15 s still read as 15 s, `--watch-k8s` with no value is still 120 s, and `false` or `0` still turns it off; no `--json` changes. Regression tests in `fleetops/tests/k8s-watch-every.test.mjs`; design in [docs/design/2026-12-23-k8s-watch-every.md](docs/design/2026-12-23-k8s-watch-every.md).

### New: models and hardware, current as of November 2026

- **Models:** Kimi K3 / K3.1 Pro, Kimi K2.6, DeepSeek-V4-Pro and V4-Flash, GLM-5.1 and GLM-5.3, Mistral Large 4,
  Qwen3.5-397B and Qwen3.8 27B, MiniMax M3 and M2.7, Muse Spark Open and Gemma 4 31B join the Inference Sizer's catalog.
  FleetScope's model menus now list the whole catalog, not five models.
- **Attention the sizer models:** linear-attention layers with a fixed state per sequence (`linFrac`, `linStateMB`),
  compressed KV (`kvKeep`) and sparse attention (`sparseTopK`). Hugging Face configs with Gated DeltaNet layers or an
  index top-k import with them. A model without these fields sizes exactly as before.
- **Hardware:** NVIDIA Vera Rubin NVL72, AMD Instinct MI455X (Helios) and NVIDIA RTX PRO 6000 Blackwell Server join the
  accelerator registry, so they reach the sizer, FleetScope, fleetops' power model and telemetry matching.
- **AgentX validation reads InferenceX's own model prefixes** (`dsv4`, `kimik3.1`, `glm5.3`, `minimaxm3`, `musespark`,
  `qwen3.5`, `gptoss`…), plus A100, Vera Rubin, MI455X and cloud-suffixed GPU names (`b200-nscale`). Models the sizer
  can't size yet are counted as skipped, not read as a shorter prefix.
- **Kept current weekly:** `inference-sizer/docs/CATALOG.md` says where figures come from and how to add a model or a
  chip, and lists what isn't in yet and why (Trainium3, TPU 8, DeepSeek V4.1 Flash). A weekly scheduled task follows it
  and opens a pull request.
### Fixed: FleetScope read a MoE model's FP4 weights at 1 byte each in the decode step
- **A mixture-of-experts pool with FP4 weights now decodes as fast as its weights are small.** `profile()` held FP4 weights at 0.5625 bytes each (4-bit values plus their block scales, the Inference Sizer's figure) but read a MoE model's active weights at 1 byte each, so each decode step read FP8-sized weights: Kimi K3 at FP4 on 16 B300s had the same weight-read time as at FP8, and a 671B MoE with 37B active read 111 GB per step instead of 62 GB. Dense models were already right (their read is capped at the weights held). The step now reads at the same bytes per weight it holds; FP8 and BF16 are unchanged. Regression tests in `fleetscope/tests/moe-fp4-weight-read.test.mjs`.

### Fixed

- **Live test kit (`fleetops/deploy/shadow-live`):** the engines get 40 minutes to start instead of Kubernetes'
  10-minute default, which a first start on fresh GPU nodes (pulling the vLLM image, fetching the model) can pass. A
  failed run writes `out/diag.txt` (pods, events, GPUs per node, engine logs) before cleaning up (#82).

## 0.3.0 (2026-11-26)

The loop now covers what a change costs, not only whether it works. There is a new tool for agent harnesses
(harness-ledger), shadow tests run inside the rollout tools (Argo Rollouts, llm-d canaries), and `aiinfra report`
puts plan → verify → account on one page. Coverage reaches AMD, AWS and Cloud TPU through one accelerator registry.
Some `--json` output changed; see "Changed (`--json`)" below.

- **New tool: harness-ledger.** It finds where agent harnesses (Claude Code, Codex, OpenTelemetry, Langfuse) waste
  model resources, and works out the cost per successful task and when self-hosting pays.
- **Shadow tests in the rollout path:** `fleetops shadow` measures a change against the baseline at matched load.
  `shadow prom` judges a canary from its own vLLM metrics, `shadow serve` acts as an Argo Rollouts analysis, and
  `shadow canary` steps llm-d route weights, with every step up waiting for a person's approval.
- **Agentic sizing from real traces:** FleetScope profiles agentic workloads from TraceLab, AgentX and Mooncake
  traces. It sizes them by the KV working set, and now by KV offload to host memory and tokens per MW too.
- **Integrations:** OpenCost prices, NVSentinel health events (gpu-health defers to it), and measured calibration
  that feeds back into the sizer and the economics.
- **One accelerator registry** covering NVIDIA, AMD and Cloud TPU, read by every tool, with EKS and EFA on AWS and GKE
  on GCP.
- **For agents and scripts:** 20 MCP tools and 21 JSON Schemas for `--json` output.
- **Quality:** ESLint on every PR, a weekly check that the supported formats are current, and branch-coverage
  floors of 80% (77% for fleetops).

### Plan → verify → account, and what agents can call

- **`aiinfra report`:** one page from what the tools already keep in a fleetops store: the Inference Sizer's GPU count
  before and after the store's calibration, the last shadow verdict with prediction against measurement, the last
  promotion, each canary's share and any step waiting for a person's approval, and agent economics (cost per resolved
  task, self-hosting sized with the calibration, tokens per MW). Text, Markdown or `--json`; `--demo` runs it on demo data.
  It only reads. Shadow verdict records now keep the prediction rows so the report can show them.
- **KV offload in the sizing:** FleetScope's agentic sizing reports what LMCache-style offload to host memory would do:
  the GPU count with the cold part of the KV working set in host memory (375 GB per GPU by default, AgentX's 3 TB per
  8-GPU server), the PCIe reload time for a returning session, and PCIe load at the peak minute. `--kv-offload` (on
  `harness-ledger economics` and `agentic.mjs size`) uses it when a reload fits the TTFT target and PCIe stays under 80%.
- **Tokens per megawatt** next to every agentic GPU count: peak output tokens/s over provisioned power, from published
  node power, or the GPU's board power when none is published.
- **New `--json` contracts:** `fleetops.shadow.compare`, `fleetops.shadow.prom`, `fleetops.shadow.canary`,
  `harness-ledger.economics` and `aiinfra.report`. `harness-ledger.economics` gains `offload`, `kvOffloadUsed` and
  `power` under `selfHost`; `sizer.list` GPUs gain `tdpW`. Both changes add fields only.
- **MCP tools:** `shadow_verdict`, `canary_status`, `agent_economics` and `infra_report` (20 tools). None of them can
  advance or approve a canary.
### Fixed: `aiinfra report` dropped `--flag=value`, misspelt flags and bare arguments without a word
- **`aiinfra report` now reads `--store=DIR` as `--store DIR`, and refuses a flag it doesn't know, a value flag with no value, a value on `--json`, `--demo` or `--help`, a `--format` other than `text` or `md`, and a bare argument.** `--store=DIR --model=llama33-70b --gpu=H100` was stored under the names `store=DIR`, `model=…` and `gpu=…` and never read, so the report read `./fleet-data` with no model or GPU, said "not sized (no model and GPU)" and exited 0 (spelt with spaces, the same line sizes 40 GPUs); `--format=md` printed text; a misspelt flag (`--modle`, `--gpu_rate`) or a bare folder name was dropped the same way; and `--harness` with nothing after it read as no harness. Each of these now exits 1 naming the flag, through the report's own error line; `--help` still prints the usage; a value keeps every `=` after the first (`--set=tpot=50`). Commands spelt as before, and the MCP `infra_report` tool, read as before; no `--json` changes. Regression tests in `tests/report-args.test.mjs`; design in [docs/design/2026-12-22-report-args.md](docs/design/2026-12-22-report-args.md).

### Code quality

- **fleetops CLI split:** `tools/fleetops.mjs` now only parses and dispatches. Each area's commands live in
  `tools/cmd/<area>.mjs`, unchanged.
- **Branch coverage floors** go from 70% to 80% in every package except fleetops, which goes to 77%. New tests cover
  the least-covered branches, mostly the command lines and their errors.
- **Fixed:** gpu-ledger read a time it couldn't parse as NaN instead of no time, so a CSV row with an unreadable start
  was kept. Such a row is now dropped.

- **Lint gate:** ESLint recommended rules on every pull request (`eslint.config.mjs`, `.github/workflows/lint.yml`),
  starting from zero findings.
- **Removed:**
  - four exports nothing used (`STATES`, `slowRequests`, `NUM_FIELDS`, `knownPlatforms`, and the helper behind the last);
  - 20 unused locals and imports;
  - a no-op self-assignment in the sizer UI;
  - nine needless regex escapes;
  - a literal byte-order mark in a regex.
- **One copy of fleetops' statistics:** `fleetops/src/stats.mjs` replaces 11 copies of median, percentile and the seeded
  generator. Each copy's exact behaviour is kept, so no result moved.
- **Weekly format check:** `scripts/check-formats.mjs` and `.github/workflows/formats.yml`.
  - Its first run found that the Argo Rollouts schemas had been vendored from v1.9.3 while v1.10.2 is current. They are
    refreshed; the manifests pass both.

### Integrations, and the loop between the tools

- **OpenCost:** `harness-ledger economics --opencost FILE|URL` (its `/inferenceCost/total`) or `--opencost-prom URL` (its
  `llm_cost_per_million_tokens` and `llm_cache_savings_fraction` gauges) uses OpenCost's measured self-host cost per token.
  - The price per delivered input token is turned into a price per prefilled token.
  - A deployment whose label join failed (zero cost) is explained, not used.
- **NVSentinel:** `fleetops data import nvsentinel` reads its health events: event-exporter CloudEvents, datastore
  documents, HealthEventResource objects and bare events, with XIDs classified through gpu-health's table.
  - Root-cause analysis uses them as evidence.
  - gpu-health defers to NVSentinel on nodes it is remediating: one informational `external-remediation` action instead
    of a second repair ladder (`deferToExternal: false` to turn this off).
- **llm-d canaries:** `fleetops shadow canary start|advance|approve|status` steps two LLMInferenceServices' route weights
  by the judge's verdict.
  - A rollback is written at once with `--live`.
  - A step up is queued for a person and written only after `approve --by NAME`.
  - Manifests and patches are checked against KServe's CRD schema (v1alpha2, vendored).
- **The loop:**
  - `shadow plan` records its configs.
  - `compare` and `prom` with `--plan` refit the candidate's sizer efficiencies when the prediction was off by more than
    15%, into `<store>/calibration/sizer.json`. `shadow plan`, `inference-sizer --calibration` and
    `harness-ledger economics --calibration` read it.
  - Promoted changes are recorded in `<store>/shadow/promoted.jsonl`.
- `shadow prom` takes `--plan` (prediction vs measurement, as `compare` does).
- **Recovered:** the agent unit economics work (`harness-ledger economics`, `validate-economics`) had been merged into a
  feature branch instead of `main`; it is included here.
### Fixed: `gpu-health actions execute ID` exited 0 when the ID ran nothing
- **An ID that names no action, or an action that is not approved, is now named on stderr with why (`no action has that id`, `ID is proposed, not approved`) and the command exits 1, as `actions approve` and `actions reject` already do for an unknown ID.** Before, a typo printed "nothing approved to execute" and exited 0, so `gpu-health actions execute "$ID" && …` in a script read it as a run that worked. Other IDs given with it still run. With no ID, an empty queue still exits 0. `--json` adds `unmatched` (`[{id, reason}]`) only when an ID ran nothing. Regression tests in `gpu-health/tests/execute-unmatched-id.test.mjs`; design in [docs/design/2026-12-24-gpu-health-execute-unmatched-id.md](docs/design/2026-12-24-gpu-health-execute-unmatched-id.md).
### Fixed: `harness-ledger economics --opencost URL` sends `--opencost-window` as one value and reports HTTP errors

- **`--opencost-window` now reaches OpenCost as given, and an HTTP error says its status.** The window went into the `/inferenceCost/total` query string unencoded, so an RFC 3339 range with a `+05:30` offset arrived with a space in place of the `+` and an `&` in it started a new query parameter; it is now percent-encoded. An error answer (a 503 or 404 page) was parsed as JSON and failed with "Unexpected token '<' … is not valid JSON"; it now fails with `opencost: HTTP 503 … from /inferenceCost/total`, as `--opencost-prom` already does for Prometheus. Regression tests in `harness-ledger/tests/opencost-rest-url.test.mjs`.
### Fixed: `harness-ledger economics --opencost` priced a model in several namespaces off the wrong token counts
- **Each OpenCost price is now weighted by the tokens it prices.** With `--opencost-model` matching one model in several namespaces, the input price, the output price and the cache share were all averaged by each namespace's prompt plus generation tokens. OpenCost's input price is per prompt token and its output price per generation token, so a chat namespace that mostly generates and a RAG namespace that mostly reads were pooled at the wrong prices (in the regression test, $2.00 and $15 per million instead of $2.80 and $11, and a 25% cache hit instead of 5%), and the self-hosting cost and its comparison with the API moved with them. Input and cache share are now weighted by prompt tokens and output by generation tokens, so the price per prefilled token is the pooled input cost over the pooled prefilled tokens. `--opencost-prom` (no token counts) still weighs namespaces equally. Regression tests in `harness-ledger/tests/opencost-namespace-weights.test.mjs`.
### Fixed: `fleetops calibrate serving --holdout` outside 0 to 1

- **`--holdout` outside 0 up to (not including) 1 is now refused with a message that says what it takes, instead of a crash or a check of the fit against its own records.** `--holdout 25` (meant as 25%) indexed past each pool's serving records and stopped with "Cannot read properties of undefined (reading 't')"; `--holdout 1` fitted on every record and then reported the same records as held out; a negative or non-numeric share was silently ignored. Regression tests in `fleetops/tests/calibrate-holdout.test.mjs`.
### Fixed: `fleetops calibrate serving --every` that a timer can't keep re-fitted every millisecond

- **`--every` now takes 1 to 2147483 seconds (about 24.8 days) and anything else is a usage error (exit 2) before the first fit, instead of a loop that re-fits and appends calibration records about a thousand times a second until the disk fills.** `--every 0`, `--every abc`, `--every 0.0001` and `--every 3000000` all went to `setInterval` unchecked, and [Node.js runs a delay that is NaN, under 1 ms or over 2^31 − 1 ms every 1 ms](https://nodejs.org/api/timers.html#settimeoutcallback-delay-args); a bare `--every` ran every second as "every true s". Regression tests in `fleetops/tests/calibrate-every.test.mjs`; design in [docs/design/2026-12-23-calibrate-every-range.md](docs/design/2026-12-23-calibrate-every-range.md).
### Fixed: `fleetops calibrate --now` with no value or a date dated the profile 1970 or null

- **`--now` now takes epoch seconds and `--isl` a token count above 0; anything else is a usage error (exit 2) before any fit or write, instead of exit 0 with a wrong date.** A bare `--now` was read as 1, so the profile's `generatedAt` and every calibration and drift record said 1970-01-01T00:00:01Z; `--now 2026-12-01` was NaN, so `generatedAt` was `null` and the store dropped every calibration record without a word; `--isl abc` sized at "NaN tokens" and "Infinity" GPUs. Regression tests in `fleetops/tests/calibrate-now-flag.test.mjs`; design in [docs/design/2026-12-23-calibrate-now-flag.md](docs/design/2026-12-23-calibrate-now-flag.md).

### Shadow upgrades inside the rollout tools

- **`fleetops shadow prom`** judges a canary from its own per-version vLLM metrics in Prometheus (llm-d controlled
  deployments' `llm_isvc_name`, Argo Rollouts' pod-template hash, Flagger's `app` label, or any label matchers).
  - Each canary window is compared with what the baseline shows at the same load per engine, prompt length and cache
    hit (a local fit on the baseline's own history), with an interval and a verdict. Per-version means are shown beside it.
  - On synthetic canaries at half or a quarter of the baseline's load, the effect lands within 1 point of the truth
    where per-version means say 20–33% faster.
  - `--save` keeps the series; `--file` reruns them; `--demo` shows the trap.
- **`fleetops shadow serve`** runs the judge as a service for Argo Rollouts (an AnalysisTemplate web metric) and
  Flagger (`rollout` and `confirm-promotion` webhooks): promote, rollback or wait.
  - Manifests in `fleetops/deploy/shadow-gate/`, checked against the real CRD schemas (Argo Rollouts v1.10.2, Flagger
    v1.45.0, Prometheus Operator v0.95.2).
  - Selectors are checked as label matchers before any query is built.
- **`fleetops/deploy/shadow-live/`**: a kit that runs everything on three 1-GPU L4 nodes against real vLLM engines
  (paired replay, an in-cluster canary, the judge). Not run yet.
- `shadow replay` takes `--max-isl` / `--max-osl` to fit long agent sessions to a small model's context.
- `compare`'s decision logic is shared (`decide`); with no latency data at all the decision is now *extend the test*,
  not *promote*.
### Fixed: `shadow canary start` checks every name before it writes

- **A namespace, baseline or candidate that Kubernetes can't have is refused before anything is written.** Only the
  group was checked, so with `--live` a candidate given as the model's name (`Qwen/Qwen2.5-7B-Instruct`) had the
  baseline's weight and group patched before kubectl refused the candidate, with no canary saved to roll back from.
  The namespace must be an RFC 1123 label and both members RFC 1123 subdomains (Kubernetes' name rules).

### Agent unit economics

- **`harness-ledger economics`** reports what a successful agent task costs and what changing it is worth.
  - **Cost per resolved task** and the share of spend on failed tasks.
  - **Fixes ranked by what they save per resolved task:** each waste cause, plus a step cap computed exactly from each
    session's calls.
  - **Self-hosting vs the API:** the same workload sized with the Inference Sizer for an open model (FleetScope's agentic
    path: real arrivals, cache reuse, the KV working set; busiest day's peak).
    - The result is a break-even GPU-hour price per resolved task, and with `--gpu-rate` the volume from which
      self-hosting wins.
    - `--self-host-price` uses measured prices (OpenCost) instead.
    - `--self-host-success-rate` and `--token-scale` (calls per task) carry the open model's quality and verbosity.
- **`validate-economics`** on TraceLab's workload with SWE-bench success rates (`docs/VALIDATION-ECONOMICS.md`; a CI job
  in `validate.yml`).
  - One team's volume (about $5,600 a month of API spend at Sonnet-class prices) favours the API: self-hosting pays only
    below about $0.25–0.50 a GPU-hour.
  - At $3 a GPU-hour on B200, self-hosting wins from about 8–16× that volume.
  - Half the calls exceed the open models' 128k context.
### Fixed: `harness-ledger economics` named a fraction of the volume it checked for a crossover ("up to 4×" for 256×)
- **With `--tasks-per-day` or `--token-scale`, "never with this workload's own bursts, up to N× today's volume" now names the volume the crossover sweep reached.** The sweep runs from 1/64× to 256× today's volume (the volume those flags already set), but the note divided 256 by the scale, so `economics --demo --self-host-model llama33-70b --gpu H200 --gpu-rate 1000 --tasks-per-day 400` said "up to 4×" after checking up to 256×, and `--json`'s `selfHost.volume.note` and `volumeTypical.note` said the same. Runs without either flag read as before. `aiinfra report`'s break-even line said "cheaper per resolved task below under $0.01 a GPU-hour" for a price under half a cent (its money format says "under $0.01"); it now prints the price's own digits ("below $0.00020 a GPU-hour"), as `harness-ledger economics` does. `--json` keeps its shape. Regression tests in `harness-ledger/tests/economics-volume-bound.test.mjs` and `tests/report-breakeven-rate.test.mjs`; design in [docs/design/2026-12-24-economics-volume-bound.md](docs/design/2026-12-24-economics-volume-bound.md).
### Fixed: `--opencost-prom` escapes label values and checks `--opencost-window`
- **`harness-ledger economics --opencost-prom` now asks Prometheus for the model and namespace it was given.** A quote in `--opencost-model` or `--opencost-namespace` was dropped, so another model was asked for, and a backslash was left as it was, so a value ending in one ended the PromQL string early and the query could not be parsed. Values are now escaped as Prometheus reads a double-quoted string (Go's escaping rules, [querying basics](https://prometheus.io/docs/prometheus/latest/querying/basics/)), and `--opencost-window` must be a Prometheus duration (`24h`, `7d`, `1h30m`) before any query is sent, instead of going into the range selector unchecked. Regression tests in `harness-ledger/tests/opencost-promql.test.mjs`.
### Fixed: `--opencost-model` averaged in another org's model with the same last name part
- **`harness-ledger economics --opencost FILE|URL --opencost-model NAME` prices the model it was given.** A row whose model name only ended in the same last path part (`acme/Llama-3.1-8B-Instruct` for `meta-llama/Llama-3.1-8B-Instruct`) was matched too, and the two different deployments were token-weighted into one price, so the self-hosting cost could be off by any factor without a word. The exact name now wins; the last path part is used only when no row has the exact name, and when it fits two models the run stops and names both. Regression tests in `harness-ledger/tests/opencost-model-match.test.mjs`.
### Fixed: `harness-ledger economics --tasks-per-day` planned for fewer tasks than asked when tasks run subagents
- **`--tasks-per-day N` now scales the trace by its tasks a day, so asking for the volume a trace already has leaves its bill as measured.** It divided N by the trace's sessions a day, and a Claude Code or Codex subagent is a session of its own but part of its parent's task (as cost per resolved task already counts it): a trace of 3 tasks a day, each running two subagents, read as 9 a day, so `--tasks-per-day 3` scaled it ×0.33 and reported $5.13 a month instead of the measured $15.39, and every figure planned from the volume (sessions and calls a day, the self-hosted peak and GPUs, the break-even GPU-hour price, the crossover volume) was sized for a third of the work. The demo, with one subagent among 6 sessions, was scaled ×66.7 instead of ×80 for `--tasks-per-day 400`. `aiinfra report --tasks-per-day` and the `agent_economics` and `infra_report` MCP tools pass the flag through and are fixed too. Traces without subagents read as before; `--json` keeps its shape. Regression tests in `harness-ledger/tests/economics-tasks-per-day.test.mjs`; design in [docs/design/2026-12-24-economics-tasks-per-day.md](docs/design/2026-12-24-economics-tasks-per-day.md).

### Shadow upgrades

- **`fleetops shadow`** measures an infra change before it ships, against the baseline at matched load.
  - **`plan`:** predicts the effect with the Inference Sizer and sizes the test.
  - **`replay`:** the same recorded sessions to two OpenAI-compatible endpoints at the same moments, paired per
    request, with session prefixes kept for the prefix cache. Dry run unless `--live`.
  - **`answers`:** greedy tokens and log-probs compared on a prompt set.
  - **`compare`:** stratified by calls in flight, prompt length and cache hit (or paired), with bootstrap intervals,
    verdicts against gates, the naive number beside each, errors, tokens/s per GPU, $ per M tokens, infra signals, and
    prediction vs measurement.
  - **`baseline` / `watch`:** drift of a service against its own saved history.
- Design and architecture: `fleetops/docs/SHADOW.md`. Tested on synthetic arms and mock endpoints; not yet run against
  live engines.

### Agentic workloads from real traces

- **FleetScope agentic profiles** (`fleetscope/tools/agentic.mjs`, `aiinfra agentic`):
  - fit a profile of how agent sessions behave from a real trace: TraceLab, AgentX "weka", Mooncake, harness-ledger
    records or your own CSV/JSONL;
  - generate sessions from a profile at any load;
  - measure what a workload asks of a fleet: prefill after cache reuse, and the KV working set idle sessions hold;
  - size GPUs for both compute and KV.

  On TraceLab, a profile fitted on 70% of sessions matches the held-out 30% within 1–8% on cache hit, call rate, and
  prefill and output rates. The KV working set comes out 28% low. Flat ISL/OSL sizing of the same calls asks for 440
  GPUs where 40 do. Ingest reads AgentX, Mooncake and TraceLab traces, with prefix reuse computed from block hashes.
- **harness-ledger on real data:**
  - TraceLab importer, streamed;
  - `--prices relative`;
  - a report on 8,058 real sessions: 22% of spend avoidable, mostly caches expiring in pauses.
- **harness-ledger outcomes:** cost per successful task, spend on failures, and what call caps would save. On SWE-bench
  Verified across 11 models, 39% of spend goes to unresolved tasks, and caps save about 1% at no more than one point
  of success lost.
- **Sizer against AgentX** (`inference-sizer/tools/validate-agentx.mjs`): scores and calibrates the sizer on AgentX
  agentic results. It needs the results downloaded from InferenceX.
- Fix: price prefixes match only at a version boundary (`gpt-5` no longer prices `gpt-5.5`).
### Fixed: a trajectory tool result that opens "error: …" or "Error: …" read as a success
- **In agent trajectories (`--format trajectory`), a tool result with `error:` or `Error:` followed by a space now marks that tool call failed, so a run of them shows up as "Retrying a failing tool" (`error-loop`), and the same call again after it failed is a retry, not a "repeated tool call".** The marker pattern ended in a word boundary that cannot hold between a colon and a space, so only `Traceback`, `command not found` and `No such file` counted: four `git checkout` calls in a row answering `error: pathspec … did not match` reported no error loop (now 2 findings, the third and fourth calls) and 0.5% of cost avoidable instead of 44%. `Error:x` with no space still counts; other inputs (Claude Code, Codex, OTel, Langfuse) read errors from their own fields and are unchanged. No `--json` shape changes. Regression tests in `harness-ledger/tests/trajectory-error-colon.test.mjs`; design in [docs/design/2026-12-24-trajectory-error-colon.md](docs/design/2026-12-24-trajectory-error-colon.md).
### Fixed: FleetScope `agentic` sized from numeric flags it could not read, with exit 0
- **`fleetscope/tools/agentic.mjs` (`aiinfra agentic`) now stops with exit 2 naming the flag when `--hours`, `--sessions-per-hour`, `--cache-ttl`, `--seed`, `--seeds`, `--holdout`, `--ttft`, `--tpot`, `--cpu-kv-gb` or `--pcie-gbs` is not a number it can use.** Each was read as `+(value || default)`: `stats --cache-ttl abc` counted a KV working set of 0 tokens (452.5k at the default on the same trace) and `validate` compared held-out and synthetic working sets of 0, `fit --cache-ttl abc` wrote a profile with no long-gap reuse, `synth --sessions-per-hour abc` or `0` used the 600/hour default and `--seed abc` ran seed 1, `--hours -1` wrote an empty trace, `size --tpot -3` printed "null GPUs" and `--cpu-kv-gb abc` "NaN GB", all with exit 0; `validate --seeds 0` or `--holdout 2` crashed without naming the flag. Ranges: more than 0, except `--seed` (a whole number from 1 to 4294967295, the generator's 32-bit state; `--seed 0` ran seed 1 and is now refused), `--seeds` (a whole number, 1 or more) and `--holdout` (between 0 and 1). Flags left out keep their defaults; no `--json` changes. Regression tests in `fleetscope/tests/agentic-flag-values.test.mjs`; design in [docs/design/2026-12-23-agentic-flag-values.md](docs/design/2026-12-23-agentic-flag-values.md).
### Fixed: `harness-ledger outcomes` split a quoted CSV field at its comma, with exit 0
- **A task or outcome CSV whose quoted field holds a comma now reads as one cell, so `harness-ledger outcomes` and `--outcomes` count that task.** Both readers split each line on every `,`: a task named `"refactor, then test"` moved its run, cost, calls and outcome one column right, so the task landed in a run named `then test"` with no cost, that run was dropped as having no successes, and a run with one failed and one successful task reported a 100% success rate, $1.00 per success and 0% of spend on failures (the regression test's run: 50%, $3.00, 67%), exit 0; an `--outcomes` row `"s,1",success` gave session `"s` an unknown outcome. Both now read cells with gpu-ledger's quote-aware CSV reader (`""` inside quotes is one `"`), which the harness-ledger skill now ships beside gpu-ledger's rate card. Unquoted files read as before, except that a blank line inside a task CSV no longer counts as one more failed task; a line break inside a quoted cell is still not supported. No `--json` changes. Regression tests in `harness-ledger/tests/outcomes-csv-quotes.test.mjs`; design in [docs/design/2026-12-24-ledger-csv-quotes.md](docs/design/2026-12-24-ledger-csv-quotes.md).

### New tool: harness-ledger

- **Where agent harnesses waste model resources, across harnesses.** Importers for Claude Code transcripts, Codex
  rollouts, OpenTelemetry GenAI and OpenInference spans, and Langfuse exports write one `llm_call` record per model
  call, with token meanings normalized (cached tokens are part of input). Checks: prompt-cache misses and expiries,
  unread cache writes, oversized tool output carried forward, repeated tool calls, retry loops, failed calls, unused
  tool definitions, and routing calls on a large model (as candidates). Costs come from a price file, the harness's
  recorded cost, or, for self-hosted models, GPU time joined from vLLM's request spans through gpu-ledger's rate card.
  Cost per successful task with `--outcomes`. Records keep counts, names and hashes only.
  `harness-ledger scan | report | import | demo`, HTML report, skill. Token accounting matches ccusage on its Codex
  fixtures.
### Fixed: `harness-ledger --engine` stopped on a replica with more than about 125,000 requests
- **`harness-ledger report`, `scan` and `economics` with `--engine FILE` no longer stop with "Maximum call stack size exceeded" when one replica has more than about 125,000 request spans in the trace (one replica's day at about 1.5 requests a second).** The GPU-time join took each replica's window with `Math.min(...)` and `Math.max(...)` over every request; it loops now, with the same results. No `--json` changes. Regression tests in `harness-ledger/tests/gpu-join-large.test.mjs`; design in [docs/design/2026-12-24-harness-gpu-join-large.md](docs/design/2026-12-24-harness-gpu-join-large.md).

Vendor-neutral: the tools no longer assume NVIDIA.

### New

- **One accelerator registry** (`inference-sizer/src/accelerators.js`), read by the sizer, FleetScope, the power model,
  serving manifests and Kubernetes inventory; vendor adapters replace the NVIDIA-or-AMD branches. MI325X, MI355X and
  GB300 NVL72 added. InferenceX validation covers 198 runs (#66).
- **GCP and Cloud TPU:**
  - TPU v6e, v5p and TPU7x in the sizer.
  - Serving on GKE TPUs: `vllm/vllm-tpu`, `google.com/tpu`, slice selected by accelerator and topology labels.
  - GKE nodes give project, zone and instance, and scheduled host maintenance is a planned event.
  - gpu-health `gke` and `gcp` platforms: GKE's `fault-behavior` label, `report-host-as-faulty` on Compute Engine.
  - Cloud Monitoring accelerator metrics as telemetry.
  - `gpu-ledger import gcp-billing`.
  - `fleetops procure gcp-calendar`.
- **AWS:**
  - EFA `hw_counters` read as fabric counters. Retransmits, timeouts and impaired connections count as congestion; RDMA errors as errors.
  - EKS nodes give their instance, zone and GPU (from the instance type); the node monitoring agent's `AcceleratedHardwareReady` conditions become faults.
  - gpu-health platforms: reboot and replace act on the EC2 instance; reseat is never proposed. `autoRepair` leaves both to EKS.
  - `gpu-ledger import aws-cur`: GPU-hours priced at what the CUR says was billed.
  - Capacity Blocks and spot in FleetScope's buy-vs-rent plan. `fleetops procure aws-blocks` prints the read-only lookup.
- **AMD at parity:**
  - `amd-smi-static` and `amd-smi-topology` importers (inventory, IFWI, PCI → GPU map; XGMI links);
  - `collect.sh` and `admit-node.sh` on AMD nodes (amd-smi, ROCm Validation Suite, rccl-tests);
  - RCCL version and HIP error lines in job logs.
### Fixed: `fleetops procure aws-blocks` said it asked for 189 days, then 182, for a block over 182 days
- **A Capacity Block request over 182 days now gets one note, "at most 182 days: asking for 182 of the 185 days asked; the rest needs another block", instead of a 7-day rounding to a length it never asks for ("asking for 189 days instead of 185") followed by "asking for 182".** The length was rounded to 7-day steps before it was capped; the command it printed always asked for 182 days, so only the notes were wrong. A fractional `--days` is now named as typed (`instead of 14.5`, not `instead of 15`), and one under 14 days that rounds up says so. No `--json` shape changes. Regression tests in `fleetops/tests/procure-block-days.test.mjs`; design in [docs/design/2026-12-24-procure-block-days.md](docs/design/2026-12-24-procure-block-days.md).
### Fixed: `fleetops data import app-log` dropped NCCL lines saved with `kubectl logs --timestamps`
- **Job output with a time in front of each line now keeps the line's `host:pid:tid [rank]` prefix, so each record has the node and rank the line names.** The importer read "time word rest" as journalctl's time, host and message and threw the word away; for NCCL that word is the prefix that names the node. Without `--node` every timestamped NCCL line was dropped; with `--node N` each was filed under N with no rank, whichever host wrote it; a PyTorch `[rankN]:` line lost its rank. Untimestamped lines, dmesg, syslog and kernel logs read as before; no `--json` shape changes. Regression tests in `fleetops/tests/app-log-kubectl-timestamps.test.mjs`; design in [docs/design/2026-12-22-app-log-kubectl-timestamps.md](docs/design/2026-12-22-app-log-kubectl-timestamps.md).
### Fixed: `gpu-ledger import gcp-billing` wrote an empty ledger for a BigQuery result with `UTC` times
- **A billing export saved from BigQuery as JSON, which writes `usage_start_time` as `2026-11-20 10:00:00 UTC`, now gives one record per GPU or TPU line, the same as the ISO form (`2026-11-20T10:00:00Z`).** The reader's time parser made that `2026-11-20T10:00:00 UTCZ`, which is not a time, so every line was skipped as `notUsage` and the import wrote 0 records with exit 0. It now reads times with the FOCUS importer's parser, which already took the `UTC` form; a time it can't read is still skipped. No `--json` output changes.

### Changed (`--json`)

- `sizer list`: `nodeKW` is optional; `kind` and `vendorKey` added.
- `admit check`: the diagnostic check is named `diag` (was `dcgm-diag`). Its evidence names the record (`dcgm-diag` or
  `rvs-diag`). A policy that still lists `dcgm-diag` in `require` keeps working.

## 0.2.0 (2026-11)

From four utilities to one loop: Observe → Diagnose → Simulate → Approve → Optimize → Verify. First release as an npm
package and under a license.

### New

- **fleetops**, the shared data layer under the tools (#29–#42):
  - one store for device telemetry, inventory, jobs, serving metrics and changes;
  - adapters for exporters, Kubernetes, Slurm, change feeds and public traces;
  - a Parquet/DuckDB backend measured at 90M samples;
  - remote_write and OTLP ingest.
- **Root-cause analysis:** rules with evidence, CUSUM detection, a benchmark with fault injection, and logs, topology and versions as signals (#31, #34, #35).
- **Incidents as a workflow:** lifecycle, paging (dry run unless `--live`), timelines and drafted postmortems (#39).
- **Run as a service:** read API, scoped tokens and tenants, audit, redaction, on-prem installers (#40, #41).
- **Live agent** that mitigates within approval guardrails, with a dashboard (#42).
- **Training goodput** and silent-data-corruption detection (#44); **workload profiles** for agents, chat, RAG and others (#45).
- **Tuning from real traces:** recommendations with predicted impact, then measured before/after (#46).
- **Serving:** what fits on given GPUs, what a model carries, one-command vLLM deployment (#47), and disaggregated prefill/decode on llm-d (#52).
- **gpu-ledger**, GPU billing and waste for any cluster:
  - GPU-hours and cost by org, team, person and use case, split into useful, idle and lost;
  - ranked savings with owners;
  - FOCUS 1.4 export (#48).
- **Node admission and staged rollouts** with canary-vs-control checks (#49), **power-aware capacity** with per-job GPU power caps (#50), and **fabric and storage stalls** traced to the port and storage target (#51).
- **Inference Sizer:** a "What fits on my GPUs" view (#53).
- **gpu-health:** early-warning signals, risk triage, multi-vendor support (AMD, SambaNova, Cloud TPU), and a flakiness dashboard (#23, #25–#28).
- **Distribution:**
  - the `aiinfra-tools` npm package and `aiinfra` command (#56);
  - an MCP server (`aiinfra mcp`) for any MCP client (#60);
  - JSON Schemas for the `--json` output (#59);
  - a GitHub Pages site with both browser tools (#57);
  - `aiinfra demo`, the whole loop on a real cluster week (#61);
  - a devcontainer.
### Fixed: two injections of one fault started in the same second shared one id (`fleetops inject`, `gameday`)
- **An injection's id is now `inj-<fault>-<start second>-<8 hex digits>`, with 32 random bits after the start second, so every live injection gets its own.** The id was only `inj-<fault>-<epoch seconds>`, so two runs of one fault in the same second got the same id: a `gameday` plan with `cooldownS: 0` whose steps have no undo (`xid`, `ecc-dbe` return right after the apply), or two `fleetops inject` runs started together. `fleetops data query injection --where id=…` then returned both labels, and `rca bench`/`gameday` scored both under one id, so a detected and a missed injection could not be told apart. Stored records keep their ids; ids are opaque (nothing parses them). Regression tests in `fleetops/tests/inject-ids.test.mjs`; design in [docs/design/2026-12-24-inject-unique-ids.md](docs/design/2026-12-24-inject-unique-ids.md).
### Fixed: the live agent logged a page the provider refused as sent, and never sent it again (`fleetops agent`)
- **A page that PagerDuty, Opsgenie or the webhook answers with a non-2xx status is now `page-failed` with that HTTP status, and the agent tries again.** `incidents.page` reports such an answer as `ok: false` without throwing; the agent read only `dryRun`, so a live page answered 401, 429 or 503 went into the decision log and the dashboard as `paged`, was remembered as sent, and no one was paged or paged again. Now the decision log (`fleetops agent log`, its `--json`, the live dashboard) shows `page to PROVIDER failed (HTTP 503)` with a note, never the URL or the key; the page is retried `intervalS` (30 s) after the refusal, the wait doubling up to `windowS` (1 h), until one lands or a person resolves the incident. A page the escalation after a failed mitigation sends is now logged as `paged` too. `fleetops incidents page --live` already printed `HTTP N (failed)`; it now also exits 1. Regression tests in `fleetops/tests/page-refused.test.mjs`; design in [docs/design/2026-12-22-agent-page-refused.md](docs/design/2026-12-22-agent-page-refused.md).
### Fixed: a reopened incident's postmortem timed a resolution that was undone (`fleetops incidents`)
- **Reopening an incident now clears the times it was acknowledged, mitigated and resolved, as it already cleared the confirmed cause.** The state kept `resolvedAt` across a reopen, so `incidents postmortem` (and `/api/incidents/ID/postmortem`) of an incident resolved, reopened and still open read "Duration to resolution" up to the undone resolution next to "Status open"; mitigated again, it still read the old resolution, not the new mitigation. The postmortem now times the current cycle: to the new mitigation or resolution, or to the end of the detection window while open. The events keep every earlier time. `incidents show --json` and `/api/incidents/ID` of a reopened incident no longer carry the earlier `acknowledgedAt`, `mitigatedAt` and `resolvedAt`; nothing else changes. Regression tests in `fleetops/tests/incidents-reopen-times.test.mjs`; design in [docs/design/2026-12-22-incident-reopen-times.md](docs/design/2026-12-22-incident-reopen-times.md).
### Fixed: `fleetops gameday` ran the next fault with no cooldown, and `inject --for` held a fault for milliseconds, on a wait it could not read
- **A `gameday --cooldown`, `inject --for`, plan `cooldownS` or step `forS` that is not a number of seconds is now a usage error (exit 2) naming the value, before any fault runs, in a dry run too.** Each went straight into `setTimeout`, which waits about 1 ms for NaN or a negative: on a fake cluster, `--cooldown abc` printed "cooling down NaN s" and started the second fault 8 ms after the first was reverted (3.0 s with `--cooldown 3`), the settling time the cooldown is there to give; `--cooldown -5` did the same, a bare `--cooldown` waited 1 s, and a step `"forS": "abc"` reverted its fault 13 ms after applying it. `--cooldown` and `--for` also take a duration (`15m`, `1h`); `--cooldown 0` still means none. No `--json` changes. Regression tests in `fleetops/tests/gameday-waits.test.mjs`. ([design](docs/design/2026-12-24-gameday-waits.md))
### Fixed: `fleetops rollout plan` queued an empty wave and moved a node twice when a wave was smaller than the one before it
- **A wave that would not reach past the last wave kept is now left out.** Waves are running totals of the nodes to move, and each was checked only against the wave before it in the list, not the last one kept: with `--canary 3 --waves 10%,25%,100%` on 8 nodes the cuts came out 3, 2, 8, so wave 1 held no nodes but still waited for a person's approval and a 6 h bake, and wave 2 started at the canary's third node, ran its `--apply` again and would roll it back on a regression. The default `--canary 2` with `--waves 10%,25%,100%` on 6 nodes also queued an empty wave. Every node is now in exactly one stage; plans whose waves grow are unchanged. `--json` keeps its shape. Regression tests in `fleetops/tests/rollout-wave-cuts.test.mjs`; design in [docs/design/2026-12-22-rollout-wave-cuts.md](docs/design/2026-12-22-rollout-wave-cuts.md).
### Fixed: `fleetops power` predicted, planned and queued caps on a `--cap`, `--max-slowdown` or other number it could not read
- **A `--cap` that is not a share of the power limit or watts above 0 (`70%`, `500W`), an `--hours` or `--save-kw` that is not a number above 0, a `--fit-alpha` or `--max-slowdown` that is not a number of 0 or more, a `--gpu-share` outside (0, 1], or a `--now` that is not epoch seconds is now a usage error in every `fleetops power` command: exit 2, `fleetops power CMD: --flag …` on stderr, nothing on stdout, and no plan written or stage queued (`{"error": …}` with `--json`).** Before, each went through `+v` or `parseFloat` with exit 0: `power predict --cap abc` printed "cap NaN W → 0.0% slower, −– kW IT", `--cap -5%` a −35 W cap and `--cap 0W` "Infinity% slower"; `power plan --max-slowdown 1%` read NaN, so no slowdown was too much, and on the demo it queued a 4.7%-slower cap for approval where `--max-slowdown 0.01` keeps one at 0.4%; `--fit-alpha abc` printed "NaN% slower"; `--gpu-share 0` or `abc` left every kW as –; `--hours abc` read an empty window; `--save-kw abc` was dropped; a bare flag fell back to its default without a word, and a bare `--now` was 1 (1970). Usable values read as before; no `--json` shape changes. Regression tests in `fleetops/tests/power-flags.test.mjs`; design in [docs/design/2026-12-23-power-flags.md](docs/design/2026-12-23-power-flags.md).

### Changed

- **Apache-2.0 license**, with NOTICE, SECURITY.md and CONTRIBUTING.md (#55).
- The skills' copies of the tools are regenerated on `main`; pull requests no longer commit them (#56).
- Rollout checks allow for clustered failures: on a real Philly week, false alarms fell from 17 in 100 to 1 (#49 follow-up).
- Power predictions flag caps under 60% of the limit, where measured slowdowns are more than twice the model's (#50 follow-up).

### Fixed

- `fleetops` and `gpu-health` did nothing when run through npm's bin symlinks (#56).
- Fabric: CNP and ECN counters are read from RDMA `hw_counters` (they aren't `ethtool -S` names). Lustre files read from `/proc` get their target from the path. Lustre `punch` and `sync` no longer count as writes (#51 follow-up).
- The collector test no longer depends on the host's network cards (#54).
### Fixed: `fleetops tune` found no flaky nodes where placements name only the node (Kubernetes pods)
- **`fleetops tune` now counts placements written as `{ node, gpuCount }`, the form fleetops writes for Kubernetes pods that request `nvidia.com/gpu` (or another vendor's GPU resource), in its flaky-nodes check.** It counted a node's GPU-hours only from placements that list `devices`, so on a fleet fed from Kubernetes every node had 0 GPU-hours, the expected failure count was 0 and the "Drain and test N node(s)" recommendation never appeared, however often one node failed; `tune holdout` checked nothing either. Both now count a node-level placement's `gpuCount` GPUs on its node, and the holdout also blames a failed job on the nodes its record names (`nodes`), as `tune` already did, so the in-sample and out-of-sample counts match. Device-level placements give the same results as before. No `--json` changes. Regression tests in `fleetops/tests/tune-node-level-placements.test.mjs`; see `docs/design/2026-12-22-tune-node-level-placements.md`.
### Fixed: `fleetops tune` blamed only one node of a job written as one placement per node
- **`fleetops tune`'s flaky-nodes check and `tune holdout` now count a job's GPU-hours and failed attempts on every node it ran on when its placements are one record per node: one Kubernetes pod per node under the job's name, or `{ job, node, gpuCount }` rows from a scheduler export.** Placements were kept as the newest record per job name, so a two-node job counted on only one of its nodes; on a synthetic week of two-node jobs where n07 fails 40% of its jobs, `tune` named n01 and n09 (its partners) and never n07. A placement is now kept per pod, or per job and node(s) when there is no pod, so a record re-read by a later poll still counts once, and a failed attempt is blamed on the nodes of its job's placements that overlap it, not on a retry's that started after it ended. Placements that list `devices` across both nodes give the same results as before. No `--json` shape changes. Regression tests in `fleetops/tests/tune-per-node-records.test.mjs`; see `docs/design/2026-12-22-tune-per-node-records.md`.
### Fixed: `fleetops goodput`, `sdc` and `tune` reported an empty window, exit 0, for a `--days` they could not read
- **A `--days` that is not a number of days above 0, a `--from`, `--to`, `tune holdout --split` or `tune apply --at` that is not a time, a holdout split outside the window, a `--from` not before the window's end, or a `tune verify`/`list` `--before`/`--after` that is not a duration above 0 is now a usage error: exit 2, `fleetops goodput: --days …` (or the command and flag given) on stderr, nothing on stdout (`{"error": …}` with `--json`).** Before, `--days abc` started the window at NaN: on the demo training week `goodput --json` reported 0 jobs and goodput `null` instead of 3 jobs, `sdc` found no evidence, `tune --json` saved an empty recommendation list over the last one (so `tune apply` fell back to a fresh run), and the markdown reports stopped on "Invalid time value" (exit 1). `--days 0` or `-3` gave an empty or backwards window; `--from`/`--to` junk and a bare flag were dropped for the default week; `--split junk` split at the midpoint; `--before abc` measured 7 days; `--at junk` failed on "t must be epoch seconds". Usable values read as before. No `--json` shape changes. Regression tests in `fleetops/tests/training-flags.test.mjs`; design in [docs/design/2026-12-24-training-window-flags.md](docs/design/2026-12-24-training-window-flags.md).

See [docs/RESULTS.md](docs/RESULTS.md) for what is checked against real data.

## 0.1.0 (2026-11-20)

FleetScope, the Inference Sizer, hybrid-tracing and gpu-health, packaged as Agent Skills and a Claude Code plugin.
