# Data layer reference

## Store layout

```
<store>/
  device/2017-11-08.jsonl
  device/2017-11-09.jsonl
  job/2017-11-08.jsonl
  change/2026-11-20.jsonl
  …
```

- One JSON object per line.
- Every record has `t` (epoch seconds, UTC) and `source`.
- A record is filed under the UTC day of its `t`.
- `fleetops data query KIND --from T --to T` returns records with `from < t <= to`.
- `fleetops-store.json` records the store's format version and backend; [UPGRADES.md](UPGRADES.md) says how a store
  from an older release is migrated.

Imports pass `dedupe`: a line identical to one already in that day's file is not written again.

## Record kinds

### `device`

The sample gpu-health reads. See `gpu-health/src/ingest.mjs` for every field.

| Field | Meaning |
|---|---|
| `node`, `gpu` | node name; device index on the node |
| `vendor`, `kind`, `sku` | `nvidia` / `amd` / `sambanova` / `tpu`; `gpu` / `rdu` / `tpu`; model name |
| `tensor`, `sm`, `dram` | tensor-pipe, SM and HBM-bandwidth activity, 0–1 |
| `memUsedGB`, `memTotalGB`, `tempC`, `memTempC`, `powerW`, `throttle`, `powerBrake` | as gpu-health |
| `eccSbeTotal`, `eccDbeTotal`, `remap*`, `pcie*`, `linkErrTotal`, `linkUeTotal`, `faultCountTotal` | counters |
| `faults` | fault codes seen in the interval (`xid79`, …) |
| `utilSource` | `nvidia-smi` when `tensor` is really nvidia-smi utilization (Philly): an upper bound |
| `offlineMinutes` | minutes in the step with no reading (Philly `NA`) |

### `inventory`

`{ node, vendor, kind, sku, devices, deviceMemGB?, site?, state?, gpus? }`. One record per node per import.
`gpus` lists each device's index, UUID and PCI address (`nvidia-smi -q`, `amd-smi static`, Kubernetes DRA). It is how a
log that names a GPU by PCI address or UUID resolves to a node and an index. DRA adds each GPU's MIG devices (`mig`)
and a node's partition count (`partitions`).

### `placement`

`{ job, class?, owner?, namespace?, start, end?, devices: [{ node, gpu }] }`.
- Kubernetes pods give `node` and `gpuCount` instead of `devices`, because the device index isn't in the pod spec. When dcgm-exporter's pod labels are scraped, the device samples carry the job.
- A pod's start and its end are two records with the same `t`; every read returns the one that holds
  (`src/lifecycle.mjs`). `end` absent still means running. `endApprox: true` marks an end that was worked out later
  because nobody saw it.
- MIG slices (`nvidia.com/mig-<profile>`) give `gpuCount: 0`, `partitions` and `profile`, as DRA's partitions do.
- `queue` records say which accelerator pods no node could take, since when and why, until they were scheduled or deleted.
- Kubernetes Dynamic Resource Allocation (`data import dra`) gives the devices themselves. A pod's ResourceClaim
  names the driver, pool and device it was allocated, and the ResourceSlice for that device carries its UUID and PCI
  address. So DRA records have `devices: [{ node, gpu, uuid, device, driver, request, partition?, parentUUID?, profile? }]`,
  plus `pod`, `namespace`, `claim` and `partitions` (MIG devices held). Pods that get GPUs through DRA have no
  `nvidia.com/gpu` limits, so `k8s-pods` does not see them; `dra` does. Import the List from
  `kubectl get resourceslices,resourceclaims,deviceclasses,pods -A -o json`, so jobs are named from the pods' labels,
  as `k8s-pods` names them. `fleetops dra FILE` reports, without a store, what is free per node, which claims wait and
  whether any node could take them, and which claims hold a device that no ResourceSlice publishes any more.
- Philly gives one record per scheduling attempt (`job#2`, …).

### `job`

`{ job, status, cause, start?, end?, devices?, nodes?, gpus?, lostGpuHours? }`.

| Field | Values |
|---|---|
| `status` | `ok`, `failed`, `killed`, `cancelled`, `timeout`, `retried` (an attempt that was rescheduled) |
| `cause` | `device`, `app`, `infra`, `unknown` |

Slurm maps the cause from `State`: `NODE_FAIL` → infra, `OUT_OF_MEMORY` → app, and so on. Philly and AcmeTrace don't record a cause, so it is `unknown`, except AcmeTrace `NODE_FAIL`, which is `infra`.

### `serving`

`{ pool, model?, gpu?, windowS, rate, islMean, oslMean, ttftP50, ttftP99, tpotP50, tpotP99, kvUsage?, running?, queued?, preemptions? }`.

Seconds throughout. There are three ways to get these records:
- From vLLM `/metrics`: two snapshots, or one plus `--window`.
- From OpenTelemetry GenAI metrics (`data import genai FILE [--before EARLIER]`): a Prometheus scrape or an OTLP/JSON
  export from any stack that emits the GenAI names (llm-d's GenAI Collector mapping, an engine's `gen_ai.server.*`).
  The records have the same shape as vLLM's; `source` is `genai-server:STACK` or `genai-client:STACK`. `--kind gateway`
  writes `gateway` records instead. See [GENAI-METRICS.md](GENAI-METRICS.md).
- From Prometheus `query_range`: one field per import, for example:
  - `--field ttftP99` with `histogram_quantile(0.99, sum by (le, model_name) (rate(vllm:time_to_first_token_seconds_bucket[5m])))`;
  - `--field kvUsage` with `vllm:gpu_cache_usage_perc`.

Each field's OpenTelemetry GenAI name (semantic-conventions-genai v0.1.0; `fleetops query schema --dataset serving`
prints them too):

| Field | GenAI metric (server layer; client layer) |
|---|---|
| `rate` | count of `gen_ai.server.request.duration`; `gen_ai.client.inference.duration` |
| `ttftP50`, `ttftP99` | `gen_ai.server.time_to_first_token`; `gen_ai.client.inference.time_to_first_chunk` |
| `tpotP50`, `tpotP99` | `gen_ai.server.time_per_output_token`; `gen_ai.client.inference.time_per_output_chunk` (per chunk) |
| `islMean`, `oslMean` | `gen_ai.client.inference.usage.{input,output}_tokens` ÷ requests, else `gen_ai.client.inference.operation.{input,output}_tokens` |
| `cachedShare` | `gen_ai.client.inference.usage.cache_read.input_tokens` ÷ `gen_ai.client.inference.usage.input_tokens` |
| `kvUsage`, `running`, `queued` | none in the conventions: the engine's own gauges when the scrape has them |

For `gateway` records, `latencyP50`/`latencyP99` are the quantiles of the same duration histograms.

### `gateway`

One model behind a gateway or proxy over a window: `{ gateway, model, windowS, rate, failRate?, requests?, failed?, unfinished?, latencyP50?, latencyP99?, ttftP50?, ttftP99?, islMean?, oslMean?, cachedShare?, spend? }`.
`latency*` is end to end, so it also covers non-streaming requests and non-LLM work (diffusion, embeddings). Sources:
- LiteLLM's Prometheus metrics over remote write (`fleetops serve`), one record per window;
- `data import gentd26`: Alibaba GenTD26, a Stable Diffusion serving system. Per minute, `gentd26/sd-pipeline` adds
  `requestsTimed`, `predictP50` (the run itself), `queueWaitP50`, `queueWaitP99`, `queued`, `pipelineUpdateP50` (time
  swapping models before the run) and `baseModelLoads`, `loraLoads`, `controlnetLoads` with their median load times
  (`…LoadP50`); `gentd26/api` is the API request rate; `gentd26-app/<checkpoint>` and `gentd26-app/all` are the
  application trace per hour. The pods' GPUs become `device` records (`sm` from the GPU duty cycle,
  `utilSource: "gpu-duty-cycle"`, `memUsedGB`).
- `data import swissai FILE`: the SwissAI serving trace (ETH EASL, [Hugging Face](https://huggingface.co/datasets/eth-easl/swissai-serving-trace)):
  `trace.jsonl` (2025: `status`, `created_at`, `finished_at`, `reported_token_*`) or `data.jsonl` (2024: `level`,
  `start_time`, `end_time`, `input_tokens`, `output_tokens`), as published or as a CSV with the same columns. Per model and
  `--window` (300 s): `requests` and `failed` (exact, so availability is exact), `failRate`, `latencyP50`/`latencyP99` of
  the requests that succeeded (failures are mostly instant rejections or long timeouts; their own median is
  `failedLatencyP50`), `unfinished` (no end time; not counted as failed), `islMean`/`oslMean` where the backend reported
  tokens (−1 means it didn't). `--gateway NAME` names the gateway (default `swissai`). From a Parquet copy:
  `duckdb -c "COPY (SELECT * FROM 'trace.parquet') TO 'trace.jsonl' (FORMAT JSON)"`.
- `data import genai FILE --kind gateway [--gateway NAME]`: OpenTelemetry GenAI metrics as a gateway sees them (llm-d's
  router through its GenAI Collector mapping): `rate`, `requests`, `latencyP50`/`latencyP99`, `ttftP50`/`ttftP99`,
  `islMean`/`oslMean`, `cachedShare` per model ([GENAI-METRICS.md](GENAI-METRICS.md)).

`rca detect` watches each gateway model for latency and failure-rate incidents ([RCA.md](RCA.md)); `fleetops availability`
holds each model to an SLO from `requests` and `failed` (estimated from `rate` and `failRate` when a source has no counts).

### `flow`

One flow-control priority band of an llm-d or Gateway API Inference Extension pool over a window, from the endpoint
picker's /metrics (`data import epp FILE --before EARLIER --window S`; llm-d router names `llm_d_epp_flow_control_*`
and the Inference Extension's `inference_extension_flow_control_*` are both read).

| Field | Meaning |
|---|---|
| `pool`, `priority` | the InferencePool and the band (higher is served first) |
| `arrivals`, `dispatched` | requests that reached flow control in the window, and those let through |
| `shed`, `capacityRejected`, `ttlEvicted` | dropped by flow control: all of it, rejected at a capacity limit, evicted at the queue TTL |
| `noEndpoints`, `cancelled` | failed because the pool had no ready endpoints (503); cancelled by the client while queued |
| `byOutcome` | the counts per outcome as the EPP names them (`Dispatched`, `RejectedCapacity`, `EvictedTTL`, …) |
| `tenants` | per fairness ID: `arrivals`, `dispatched`, `shed` |
| `waitP50`, `waitP99`, `queued`, `saturation` | queue wait of dispatched requests (s); requests held at the scrape; the pool's saturation (1.0 is the gating point) |

`fleetops qos` checks a window, from a scrape or the store's latest. It reports, worst first:
- no endpoints: an outage, not backpressure;
- a band shed while a lower band is served: the band's own limit is too small;
- shedding below saturation: limits or TTLs, not GPUs;
- shedding past saturation: capacity;
- queue-TTL evictions and client cancels above 5% of a band;
- a tenant whose share of the drops is twice its share of the requests.

A team's token sees the flow records of its own pools; an infra token sees every one.

### `quota`

`{ fs, scope, id?, owner?, node?, bytesUsed?, bytesLimit?, filesUsed?, filesLimit? }`. How full a file system is, or one
project's, user's or group's share of it (`scope`: `project`, `user`, `group` or `filesystem`). Space and number of files
are separate limits with one error message, so both are kept. `owner` is the team as in `placement.owner`: Lustre knows
only a number. A team's token sees the records with its owner; an infra token sees every one.

### `memtier`

`{ server, tier, segment?, node?, pool?, pools?, model?, capacityBytes?, usedBytes?, keys?, clients?, healthy?, latencyMs?, lookups?, misses?, requestedTokens?, hitTokens?, evictions?, evictedBytes?, allocFailures?, slowReads?, pingErrors?, readBytes?, writeBytes? }`.

A memory tier that holds KV cache outside the GPU. `tier` is one of `dram`, `cxl`, `ssd`, `dfs` or `remote`. Gauges are as of `t`; the counters are totals, and `fleetops memtier` takes how much they grew in a window. A `segment` is one part of a server: a Mooncake client's mounted memory (its `node` is the client host) or an LMCache worker. Sources:
- `data import mooncake`: a Mooncake Store master's `/metrics`;
- `data import lmcache`: a vLLM worker's `/metrics` with LMCache;
- `data import memtier`: JSON lines;
- `data import custom --map` with `kind: memtier`.

See [MEMORY-TIERS.md](MEMORY-TIERS.md).

### `request`

`{ pool?, isl, osl, cached?, ttft?, e2e? }`. The rows FleetScope's Trace replay node reads.

### `kernel`

`{ profile, level, name, job?, node?, gpu?, rank?, timeMs?, pct?, count?, category?, op?, sheet?, args?, spec?, tflops?, tbps?, rooflinePct?, flopsPerByte?, group?, groupSize?, msgMB?, meanUs? }`.

One TraceLens report (`data import tracelens`) is one `profile`. `level` says which part of it a record comes from:
- `timeline`: computation, exposed communication and memcpy, idle and total time;
- `category`: GEMM, SDPA, elementwise and other op categories;
- `op` and `kernel`: the top operators and kernels;
- `roofline`: each op shape's achieved TFLOPS/s, TB/s and % of roofline;
- `collective`: per collective and process group.

See [KERNELS.md](KERNELS.md).

### `change`

`{ kind, target, summary, from?, to?, by?, id?, files? }`.
- `kind` is one of `deploy`, `driver`, `firmware`, `config`, `scale`, `model`, `policy`, `hardware` or `other`.
- `target` is what changed: a pool, a node, a path in a GitOps repo.
- From `git log`, the kind is guessed from the commit subject and file names, and the target is the deepest folder the commit touched. Send JSON lines to set them exactly.

### `health`

gpu-health state changes: `{ key, node, gpu, from, to, why, faultClass }`.

### `metric`

One series of one component at `t`, usually per minute: `{ component, metric, family?, value }`. For service and host
telemetry that has no device, job or pool: a KPI, a service's CPU or latency, a span count or p95 latency, a log error
count.

| Field | Meaning |
|---|---|
| `component` | the service, pod, container or host |
| `metric` | the series as its source names it: a KPI name, `cpu`, `latency-90`, `span.p95Ms`, `log.errorLines`, `app.successRate`, … |
| `family` | optional: the fault a change shows, when the importer knows it: `cpu`, `memory`, `disk-io`, `disk-space`, `jvm-heap`, `jvm-cpu`, `network`, `latency` and `errors` rank in `component-fault` ([RCA.md](RCA.md)); `traffic` and `other` are context |
| `value` | in the series' own unit |

Stores written by d603f6f's OpenRCA importer (format 2) have `name` instead of `metric`; `fleetops data migrate`
renames it ([UPGRADES.md](UPGRADES.md)).

Sources:
- `data import openrca`: OpenRCA's raw telemetry or its per-minute rollups, with families.
- `data import rcaeval`: an RCAEval case's per-service metrics as they are (cpu, mem, diskio, socket, workload,
  latency-50, latency-90, error), and its logs and spans as per-minute `log-lines`, `log-errors`, `trace-spans`,
  `trace-errors` and `trace-p95`.
- `data import custom --map` with `kind: metric`.

`fleetops rca localize` ranks the components by how far these series moved ([RCA.md](RCA.md#which-service-rca-localize)).

### `benchmark`

A measured run at a known load: `{ system, gpu, gpus, model, scenario, qps, samplesPerS, tokPerS, oslMean, islMean?, ttftP50, ttftP99, tpotP50, tpotP99, ttftLimit?, tpotLimit?, valid }`.

## One identity across the sources

The sources name the same GPU differently: DCGM by node and index (and the pod on it), NVSentinel and DRA by UUID,
kernel logs by PCI address, Kubernetes by pod and node, serving and flow control by pool and tenant.
`fleetops impact TARGET` (src/impact.mjs) joins them at a moment in time:

| From | To | Through |
|---|---|---|
| UUID (GPU or MIG), PCI address | node and index | the latest `inventory.gpus` per node (`nvidia-smi -q`, `amd-smi static`, DRA) |
| GPU | pods and jobs | `placement.devices` (by index or UUID); the `job` (pod) label on DCGM device samples |
| node | pods whose devices aren't known | `placement.node` with `gpuCount` (Kubernetes pod limits): flagged `deviceUnknown` |
| job | serving pool | `placement.pool`, or a `serving` / `flow` pool of the job's name |
| pool | priority bands and tenants | the latest `flow` records |
| GPU, node | evidence | `log` (by index, PCI address or UUID), `health` (gpu-health states), device fault codes |

TARGET is a GPU or MIG UUID, `node/index`, a node, `pod:NAME`, `job:NAME` or `pool:NAME`. A bare name is tried as a
pool, then a pod, then a job, then a node. The answer lists:
- what runs on the target;
- each pool's replicas and how many remain off the target;
- the bands and tenants behind those pools;
- the evidence in the window (default 24 h);
- one action, which a person takes through the tool that gates it.

| Action | When |
|---|---|
| `shift-first` | a pool has no replica left: plan the move with `aiinfra inference shift`, then drain |
| `drain` | serving pools keep replicas: cordon and drain through gpu-health's approvals |
| `checkpoint-requeue` | only batch or training jobs run there |
| `quarantine` | a hard fault and nothing runs there |
| `watch` | soft signals only |
| `no-evidence` | nothing points at it |

## Exports

| Command | Writes | For |
|---|---|---|
| `data export gpu-health --out DIR` | `samples.jsonl`, `jobs.json`, `results.jsonl` | `gpu-health analyze --samples … --jobs … --results …` |
| `data export fleetscope-trace --out FILE [--pool P]` | CSV `timestamp,input_tokens,output_tokens` | FleetScope's Trace replay node, `fleetscope.mjs` |

Some data is dropped on export:
- **Jobs:** when two placements overlap on one GPU, the later one wins, because gpu-health joins one job per GPU.
- **Retries:** `retried` attempts are not exported as job ends.
