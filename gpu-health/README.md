# gpu-health

Finds unhealthy and wasted GPUs, suggests what to do about each one, and runs the fix once it's approved.

It reads the accelerator telemetry you already collect (NVIDIA dcgm-exporter, AMD device-metrics-exporter, Intel's Gaudi metric exporter, SambaNova's hardware-monitoring exporter, AWS neuron-monitor (Trainium, Inferentia), Huawei Ascend's NPU-Exporter, Cloud TPU metrics from libtpu, or normalized JSON lines) and answers four questions. Fleets can mix vendors: see [VENDORS.md](docs/VENDORS.md).

1. **Is this GPU healthy enough for the next job?** Each GPU has a lifecycle state, and only `serving` GPUs take new work. Missing data counts as unhealthy (fail-closed).
2. **Is the allocation used?** It compares what each job was given with what it used (compute, memory bandwidth, and peak memory) and works out the savings in $/week.
3. **Which GPU fails next?** It ranks GPUs by risk, so the riskiest get a deep diag first and are kept off large synchronous jobs.
4. **Is free capacity usable?** It finds free GPUs that waiting jobs can't use, and the smallest partition layout for small workloads.

Over time it also answers a fifth: **which GPUs keep coming back broken?** The [flakiness view](docs/FLAKINESS.md) looks back over each GPU's history for repeat failures, repairs that don't hold, and groups of GPUs that fail together.

And one about the monitoring itself: **which dashboards and alerts did an exporter upgrade break?** [`metrics-lint`](docs/METRICS-LINT.md) checks Grafana dashboards and Prometheus rules against verified upstream renames (dcgm-exporter 4.9 and 4.10, NVIDIA Dynamo, and the OpenTelemetry GenAI token metrics of semantic-conventions-genai v0.1.0) and against the `/metrics` text of the exporters you run. It finds blank panels, alerts that can never fire, and percent thresholds on 0–1 ratios. And **which of gpu-health's own checks can't see anything?** [`collectors`](docs/COLLECTORS.md) reads the dcgm-exporter collector lists, ConfigMaps and exporter manifests you run and reports the checks a trimmed list leaves blind (no XID, no ECC: no finding means no data, not healthy), lines the exporter refuses, the PCIe fields 4.8.4 removed, and exporters without Kubernetes mode.

And one for rack-scale NVLink: **can every GPU in the NVL72 domain use the fabric?** [`fabric`](docs/FABRIC.md) reads `nvidia-smi -q` and dcgm-exporter's fabric health mask and gives each GPU a verdict (healthy, degraded, not registered, unknown, not applicable), each NVLink domain its healthy count, and flags split cliques and, with `--expect 72`, short domains. This is the NVLink fabric inside a rack, not the InfiniBand/RoCE/EFA fabric fleetops diagnoses.

And one for AMD fleets on the AMD GPU Operator: **will the operator take this DeviceConfig, and can remediation see the faults?** [`amd-operator`](docs/AMD-OPERATOR.md) reads DeviceConfigs, the Device Metrics Exporter config each loads and the nodes each selects, and reports what operator v1.5.x and exporter v1.5.x refuse or leave blind: the DRA driver with the device plugin, a DRA driver older than v1.0.1 on amdgpu 31.40+ (nodes that publish no GPUs), a ROCm version where the amdgpu version is due, Auto Node Remediation on MI350P and Radeon AI or with high-resolution mode hiding the RAS faults it acts on, and exporter settings that no longer do anything.

And one for GPUs split with MIG: **which slice is each pod on, and which slices sit idle?** dcgm-exporter publishes each GPU instance's activity and pod on its own series (`GPU_I_ID`, `GPU_I_PROFILE`). gpu-health reads a MIG GPU as one device with its instances kept apart, so no instance's numbers or pod are taken for the whole GPU, and `analyze` reports each instance, instances a pod holds but doesn't use, instances no pod holds, and layout changes the exporter may not have picked up. See [MIG.md](docs/MIG.md).

And one before a node goes to a tenant: **does this node pass acceptance?** [`accept`](docs/ACCEPTANCE.md) prints the commands that accept one NVIDIA or AMD node (DCGM or ROCm Validation Suite diagnostics and burn-in, the NCCL or RCCL all-reduce sweep, `ibstat` and port error counters, the kernel log; never run by this tool), then reads their outputs and gives each check pass, warn, fail, missing or unchecked with its threshold and that threshold's source, and each node a verdict. Where no public pass number exists, the check stays unchecked until you set one.

Every finding becomes an **action** in a queue. Your policy decides whether an action runs automatically, waits for a person to approve it, or is shown only as a suggestion. Approved actions run as fixed commands (no shell). They are dry-run by default, and every step is written to an audit log.

No dependencies: Node 22+.

## Try it

```bash
cd gpu-health
node tools/gpu-health.mjs demo            # 32-GPU demo fleet with planted problems → gpu-health-demo/report.html and flakiness.html
node tools/gpu-health.mjs demo --mixed --out mixed-demo   # AMD + SambaNova + Cloud TPU fleet, one planted fault each
node tools/gpu-health.mjs actions list --state gpu-health-demo/state
node tools/gpu-health.mjs actions approve scale-in:embed-svc --by you --state gpu-health-demo/state
node tools/gpu-health.mjs actions execute --state gpu-health-demo/state     # dry-run: prints the kubectl it would run
```

The demo finds the following problems:

- An XID 79 GPU, which it quarantines, and a GPU behind two silent-data-corruption events in the training job.
- Five suspect GPUs:
  - corrected ECC errors rising;
  - PCIe running at x8 of x16;
  - HBM running 14°C hotter than its node-mates, with power-brake slowdowns;
  - a GPU whose telemetry is thinning while the rest of its node reports normally;
  - a thermally throttled GPU that is also the straggler slowing a 16-GPU training job by 26%.

  For the training job it proposes swapping those nodes at the next checkpoint; for inference, draining the replica.
- An embedding service on 4 GPUs that fits on 1.
- A notebook that has been idle for hours.
- An ETL job starved on CPU/I-O. More GPUs won't help it.
- Two small services that fit together on one partitioned GPU.
- 4 free GPUs that a waiting 4-GPU job can't use because they are spread across two nodes.

It does **not** flag the memory-bound chat decode job: low tensor activity with high HBM bandwidth is normal there.

## How it judges

**Effective utilization = max(tensor-active, HBM-bandwidth-active)**

Every workload is limited by compute or by memory bandwidth, so the larger of the two shows how much of the binding resource is used. A ratio of the two misleads: healthy decode has a low tensor:HBM ratio, and when both are near zero the ratio is noise. The ratio is still useful to explain *why* use is low:

| Pattern | Verdict | Lever |
|---|---|---|
| tensor and HBM < 5–10% for 10+ min | idle | reclaim (never automatic for training) |
| low use, high CPU/I-O wait | starved | fix the input pipeline. Fewer GPUs is the wrong fix |
| tensor ≥ 30% | compute-bound | none |
| HBM bandwidth ≥ 50% | memory-bound | none. Not moved to partitions, because a slice gets a slice of the bandwidth too |
| SM busy, tensor < 10% | busy on non-tensor work | check precision and kernels |
| effective < 20% | underused | right-size: fewer GPUs, a partition, or a larger batch for training |

The **memory delta** uses the framework's own peak when you export it (`torch.cuda.max_memory_allocated`, vLLM KV-cache usage). Otherwise it uses driver-reported memory, which is only an upper bound because frameworks reserve memory up front. The report marks which one it used, and confidence drops when only the driver figure is available.

**Stragglers** are detected from per-rank step timings (`steps.jsonl`) by comparing each rank against its job median using MAD. Without timings, a fallback uses the utilization signature of synchronous jobs: most ranks show low SM while they wait, and one rank shows high SM.

**Health lifecycle:**

```
serving ─soft signal─▶ suspect ─diag fail─▶ quarantined ─▶ remediate (ladder) ─diag pass─▶ burnin ─pass─▶ ready ─release approved─▶ serving
   └────────── hard fault / no data ────────▶ quarantined          second failure within 30 days of a fix ─▶ rma
```

- **Hard faults** quarantine a GPU at once. These are uncorrectable ECC, failed row remap, uncorrectable NVLink/XGMI errors, XID 48/64/74/79/94/95/119/120/145, GPU lost, and repeated or replay-confirmed silent data corruption.
- **Soft signals** make a GPU suspect. See [Early warning](#early-warning) below.
- A suspect GPU finishes its current job, then gets a deep diag before anything else.
- If more than 20% of the fleet goes silent at once, the tool blames monitoring rather than the GPUs: states are held and one exporter check is raised (circuit breaker).

### Early warning

Many GPU failures leave a trend you can catch hours ahead. Others (firmware crashes, a GPU dropping off the bus, silent wrong results) give little or no warning, so they are detected fast instead. Each signal below makes a GPU suspect: it finishes its current job, and its work is moved off before it fails.

| Signal | Usually comes before | Source |
|---|---|---|
| HBM temperature above peers, or rising against its own earlier days at the same power | HBM faults, cooling problems | `memTempC` |
| Power-brake slowdowns, thermal throttling, GPU temperature above peers | power-delivery and cooling faults | `powerBrake`, `throttle`, `tempC` |
| Corrected-ECC rate, pending row remaps (failed remap is a hard fault) | uncorrectable memory errors | ECC and remap counters |
| PCIe below max width/speed under load; NVLink/XGMI correctable-error rate | link failures, fall-off-bus | PCIe and link counters |
| Telemetry thinning on one GPU while its node-mates report normally | detachment (XID 79), which often has no numeric warning | sample gaps, metrics that stop reporting |
| Silent-data-corruption events from the training loop | a GPU that computes wrong results | `results` with `kind: "sdc"` |
| Micro-benchmark below 92% of its cohort | slow silicon, stragglers | probes |

Three rules keep false alarms down:

- **Peers:** a GPU is compared with the other GPUs on the same node running the same job (same load, same cooling). When there are fewer than two of those, it is compared with same-SKU GPUs at similar power.
- **Persistence:** windowed signals must fire in 3 of the last 4 hourly windows.
- **Cooldown:** a signal that cleared stays quiet for 2 hours, so a GPU doesn't flap between serving and suspect.

When a whole node's telemetry thins, the GPUs aren't blamed: one exporter check is raised for the node.

**SDC events:**
- **Reporting:** the training loop reports them, either from a non-finite gradient check, or from a loss or gradient-norm spike that disappears when the step is recomputed. Send `{ t, kind: "sdc", job, rank, type: nan|loss-spike|grad-spike|replay-mismatch }`, or use `node` and `gpu` instead of `job` and `rank`.
- **Thresholds:** one event in 7 days makes the GPU suspect. Two events, or one `replay-mismatch` (the step gave a different result on another GPU), quarantine it.

**Moving work off a GPU:**
- **Training:** `swap-at-checkpoint` labels the node so your launcher or elastic agent checkpoints and restarts without it. The job never crashes on the GPU.
- **Inference:** `drain-inference` flips the replica's `gpu-health.aiinfra/serving` label so the Service stops sending it new requests while in-flight ones finish. Select on that label in your Service, and set it to `"true"` in the pod template. The reason text warns when the replica is the only one.

**Risk** is a rules-first score that combines the signals above with spare rows used and past quarantines. Exact failure times are hard to predict, but a ranking is useful. Once quarantine outcomes accumulate, swap in a learned ranker with the same interface (`src/risk.mjs`). The plan for calibrated failure probabilities, risk tiers that keep critical jobs on low-risk GPUs, and a test suite that finds weak GPUs is in [RISK-PREDICTION.md](docs/RISK-PREDICTION.md).

## Actions and approval

| Mode | Meaning | Defaults |
|---|---|---|
| `auto` | approved by policy at once | quarantine, notify owner, run diag, deep diag at next job boundary, exporter check |
| `approve` | waits for a person | GPU reset, node reboot, RMA, release to service, reclaim idle, scale in, resize, swap at checkpoint, drain inference replica, repartition |
| `never` | suggestion only | reclaim idle *training* jobs |

Overrides are per action and per workload class (`training`, `inference`, `interactive`, `batch`). See [docs/CONFIG.md](docs/CONFIG.md).

Safety rails:

- **Two locks for real execution.** Commands run only with `--live` *and* `policy.dryRun: false` in the config. Otherwise you see the exact commands that would run.
- **No shell.** Executors are argv templates. Every value filled in (node, GPU, job, namespace…) must match a strict pattern, so `n1; rm -rf /` or `--kubeconfig=…` is refused.
- **Blast radius.** At most max(2, 10% of the fleet) quarantines and 1 node reboot per run.
- **Freshness.** Disruptive actions (reset, reboot, scale-in, reclaim…) refuse to run if the analysis behind them is more than 1 hour old. Re-run `analyze`.
- **Idempotent queue.**
  - Re-running the analysis updates actions instead of duplicating them.
  - Fixes already applied for the current fault are not proposed again.
  - Rejected actions stay quiet for 7 days.
  - Proposals that the latest analysis no longer supports become `superseded`.
- **Audit log.** `STATE/audit.jsonl` records who proposed, approved, rejected and ran what, with the commands and their output. Each line is hash-chained to the ones before it:
  - `gpu-health audit verify` says where a line was edited, removed or reordered, and exits 3.
  - `--head HASH` checks a head you recorded earlier, which also catches a truncated log.
  - `gpu-health audit export --from … --to … --out F` gives an auditor a window of the log.
  - Lines written by an older version stay readable and are covered by the first chained line.
- **Two-person approval.** `policy.approvals` sets how many different people approve an action kind (for example two for `node-reboot` or fleetops `rollout-stage`); see [CONFIG.md](docs/CONFIG.md#policy).

### Approval page

```bash
export GPU_HEALTH_TOKENS="alice:$(openssl rand -hex 16),bob:$(openssl rand -hex 16)"
node tools/gpu-health.mjs serve --state /var/lib/gpu-health          # http://127.0.0.1:8787/
```

The page lists open actions with Approve, Reject and Dry-run/Execute buttons.

- With per-person tokens, the approver recorded is the token's owner, not a name typed into a form.
- `GPU_HEALTH_TOKEN` (one shared token) also works; the approver then types a name.
- The page binds to localhost by default. Put it behind your SSO proxy before exposing it.
- Real execution from the page also needs `--allow-live`.

## Alongside NVSentinel

If NVSentinel already runs on the cluster, it detects GPU faults and cordons, drains and remediates nodes itself.
gpu-health doesn't queue a second repair ladder for a node NVSentinel is handling.
- **How events arrive:** fleetops imports NVSentinel's events (`fleetops data import nvsentinel`), and
  `fleetops data export gpu-health` passes on the faults and the nodes being remediated.
- **What changes:** for those nodes, quarantine, drain, diagnostics and repairs become one `external-remediation` action
  that names what NVSentinel is doing. Its mode is `never`: shown, never run.
- **Turning it off:** `"deferToExternal": false` in the config keeps gpu-health's own actions. A remediation older than a
  day isn't deferred to.

## Running it on a real fleet

```bash
# one-off, from files
node tools/gpu-health.mjs analyze --samples samples.jsonl --jobs jobs.json --steps steps.jsonl \
     --probes probes.jsonl --results results.jsonl --cluster cluster.json --config my.json --state /var/lib/gpu-health

# continuously, scraping exporters every minute and running auto-approved actions
node tools/gpu-health.mjs watch --scrape http://n1:9400/metrics,http://n2:9400/metrics --jobs jobs.json \
     --config my.json --state /var/lib/gpu-health --execute --live

# GPUs that keep failing, whether repairs hold, where failures cluster (see docs/FLAKINESS.md)
node tools/gpu-health.mjs flakiness --format html --out flakiness.html --state /var/lib/gpu-health

# dashboards and alert rules that exporter renames broke, against what the exporters export (see docs/METRICS-LINT.md)
node tools/gpu-health.mjs metrics-lint dashboards/*.json rules/*.yaml --scrape dcgm.prom,dynamo.prom --fail

# which checks the dcgm-exporter collector list leaves blind, and what the exporter refuses (see docs/COLLECTORS.md)
node tools/gpu-health.mjs collectors exporters.yaml --scrape dcgm.prom --fail

# NVLink fabric health of NVL72 domains, per GPU and per domain; --fail exits 3 when a GPU is degraded or not registered (see docs/FABRIC.md)
node tools/gpu-health.mjs fabric nvidia-smi-q/ dcgm.prom --expect 72 --fail

# AMD GPU Operator DeviceConfigs, their exporter configs and nodes: what operator and exporter v1.5.x refuse or leave blind (see docs/AMD-OPERATOR.md)
node tools/gpu-health.mjs amd-operator deviceconfigs.yaml exporter-configs.yaml nodes.json --fail

# node acceptance: the commands for one node (a dry run), then the verdict from their outputs (see docs/ACCEPTANCE.md)
node tools/gpu-health.mjs accept plan --sku MI300X --format sh > accept.sh
node tools/gpu-health.mjs accept check accept-out/ --sku MI300X --fail

# weekly report (cron), and receipts for owners
node tools/gpu-health.mjs report --format html --out weekly.html --state /var/lib/gpu-health
node tools/gpu-health.mjs receipt embed-svc --state /var/lib/gpu-health
```

Every command takes `--json` and prints one JSON object, for scripts and LLM agents. The [gpu-health skill](../skills/gpu-health/SKILL.md) packages it for models, including the rule that a model never approves or runs an action live on its own.

### Inputs

| File | Contents | Needed for |
|---|---|---|
| `--samples` JSONL / `--prom` exporter text / `--cloud-monitoring` Google Cloud Monitoring `timeSeries` JSON (GKE node or TPU VM accelerator metrics) | per-device telemetry, see `src/ingest.mjs` for the fields | everything |
| `--jobs` JSON | `[{ id, class, owner, namespace, start, end?, gpusPerReplica?, gpus: [{node, gpu}] }]`, from your scheduler | efficiency, savings, owner notices |
| `--steps` JSONL | `{ job, rank, step, t, computeMs }`, from a training-loop hook | straggler detection (best) |
| `--probes` JSONL | `{ t, node, gpu, sku, firmware, site, gemmTflops, hbmGBs, linkGBs? }`, from a short benchmark between jobs | speed index |
| `--results` JSONL | `{ t, node, gpu, kind: diag\|burnin\|release, pass, level?, detail? }`, written by your diag jobs; `{ t, kind: sdc, job, rank, type }` from the training loop; `{ t, kind: fault, node, gpu, code }` for faults from logs or a vendor's fault manager; `{ t, kind: job-end, job, rank \| node+gpu, status, cause: device\|app\|infra, lostGpuHours? }` from the scheduler | moving GPUs through repair; SDC; faults outside metrics; the cost of device failures |
| `--cluster` JSON | `{ nodes: [{ node, gpus: [{ gpu, alloc }] }], pending: [{ job, gpus? , fraction? }] }` | fragmentation |

Metric names for each vendor's exporter are in its profile in `src/vendors.mjs`. Check them against the exporter versions you run, and override any of them under `ingest.mappings` (or the whole profile under `vendors`; see [VENDORS.md](docs/VENDORS.md)). AMD's default metrics expose no separate matrix-core counter, so GFX activity stands in for tensor activity. On MI300-series and later, ROCm's XGMI health field isn't evaluated, so link faults are read from the XGMI_WAFL RAS counters instead. On NVIDIA, power brake and throttling are decoded from the clock-event-reason bitmask.

### Commands the executors run

The defaults target Kubernetes (`kubectl label/taint/drain/scale`), `ssh` for device resets (`nvidia-smi -r` on NVIDIA, `amd-smi reset --gpureset` on AMD) and reboots, a diag Job image you supply, and a webhook (Lark/Feishu or Slack) for owner notices, RMA tickets and other steps that need a person. On Intel Gaudi, SambaNova, AWS Neuron and Cloud TPU, steps that only the vendor's tools or the provider can do are posted as a webhook saying what to do. Replace any of them for Slurm (`scontrol update nodename=… state=drain reason=…`), AGFHC or your own tooling in the config. The process needs RBAC to label, taint and drain nodes and to scale deployments; [deploy/rbac.yaml](deploy/rbac.yaml) is a starting point.

## Files

```
src/vendors.mjs        vendor profiles: metric maps, fault codes, executors, unsupported actions, coverage
src/ingest.mjs         exporter text and JSONL → normalized samples
src/health.mjs         lifecycle state machine, signals, circuit breaker, strike rule
src/efficiency.mjs     effective utilization, verdicts, stragglers, speed index
src/savings.mjs        memory delta, right-sizing, levers, $/week, confidence
src/risk.mjs           failure-risk ranking
src/fragmentation.mjs  stranded capacity, partition packing
src/actions.mjs        suggestions, policy modes, queue, audit, guarded execution
src/executors.mjs      argv templates, validation, dry-run, webhook
src/report.mjs         Markdown / HTML report, job receipts
src/flakiness.mjs      flakiness view: repeat failures, repair hold rates, cohorts, cost; history files
src/metrics-lint.mjs   metrics-lint: dashboards and rules vs upstream renames and exporter scrapes
src/metric-renames.mjs the curated rename map, one source link per entry
src/collectors.mjs     collectors: dcgm-exporter collector lists vs the fields gpu-health's checks read
src/fabric.mjs         fabric: NVLink fabric registration and health per GPU and per NVLink domain; the health-mask decoder
src/amd-operator.mjs   amd-operator: AMD GPU Operator DeviceConfigs, exporter configs and nodes vs operator and exporter v1.5.x
src/accept.mjs         accept: node acceptance plan (commands per vendor) and check (DCGM, RVS, nccl/rccl-tests, ibstat, counters)
src/promql.mjs         metric and label names a PromQL expression reads; comparisons against literals
src/yaml.mjs           YAML subset for rule files and PrometheusRule objects
src/server.mjs         approval page and API
src/synth.mjs          demo fleet
tools/gpu-health.mjs   CLI
tools/tpu-collect.py   Cloud TPU collector: libtpu metrics → JSONL samples
```
