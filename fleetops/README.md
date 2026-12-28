# fleetops

The shared layer under the AIInfraTools utilities. It is one store of everything the fleet emits, which the other tools read and later steps build on. See [ROADMAP.md](../ROADMAP.md) for the plan: calibration, root-cause analysis and optimization are built on top of it.

Plain JSON lines, no database, no dependencies beyond Node 22+.

## The data layer

```bash
cd fleetops
node tools/fleetops.mjs data import exporter dcgm-scrape.prom --store /var/lib/fleet-data      # DCGM / AMD / SambaNova exporters
node tools/fleetops.mjs data import vllm metrics.prom --before metrics-1h-ago.prom --pool chat-h200
node tools/fleetops.mjs data import genai genai-metrics.jsonl                                  # OpenTelemetry GenAI metrics (llm-d, any stack): docs/GENAI-METRICS.md
node tools/fleetops.mjs data import k8s-nodes nodes.json; node tools/fleetops.mjs data import k8s-pods pods.json
node tools/fleetops.mjs data import nvsentinel events.jsonl                                      # NVSentinel health events (gpu-health defers to it)
node tools/fleetops.mjs data import sacct sacct.txt                                              # Slurm job outcomes
node tools/fleetops.mjs data import git-log infra-git.log --repo infra                          # change feed from a GitOps repo
node tools/fleetops.mjs data summary
node tools/fleetops.mjs data export gpu-health --out gh-input/ --from 2026-11-20                 # then: gpu-health analyze --samples gh-input/samples.jsonl …
```

The store is a directory with one folder per record kind and one file per UTC day (`device/2026-11-23.jsonl`). It can be read by any tool, compressed, shipped between sites, or queried with `jq` or DuckDB. Imports skip records that are already stored, so re-running one is safe.

| Kind | What one record is | From |
|---|---|---|
| `device` | one accelerator at one moment (gpu-health's sample format) | exporters, Philly |
| `inventory` | a node and the accelerators it holds | Kubernetes, Slurm, Philly |
| `placement` | a job on devices | Kubernetes pods, Philly |
| `job` | how a job ended, and why (`device`, `app`, `infra`, `unknown`) | Slurm `sacct`, gpu-health results, Philly, AcmeTrace |
| `serving` | a serving pool over a window: rate, token sizes, TTFT and TPOT quantiles, KV usage | vLLM `/metrics` (imported, or streamed by the collector), OpenTelemetry GenAI metrics (llm-d's GenAI mapping, any stack that emits the names; [docs/GENAI-METRICS.md](docs/GENAI-METRICS.md)), Prometheus range queries |
| `gateway` | an LLM gateway's model over a window: rate, failures, token sizes, cached share, spend, TTFT, latency, prefix breaks | LiteLLM's `/metrics`, streamed by the collector |
| `request` | one inference request (arrival, input and output tokens) | Azure LLM traces |
| `change` | something that changed: deploy, driver, firmware, config, scale, model, policy | change-feed JSON, `git log` |
| `health` | a device state change | gpu-health's `events.jsonl` |
| `benchmark` | a measured run at a known load | MLPerf Inference summaries |

The full field list is in [docs/DATA-LAYER.md](docs/DATA-LAYER.md).

**Asking the store a question.** `fleetops query schema` says what the store holds (one dataset per kind, units, and
how complete each field is); `fleetops query run NAME` runs one of twelve saved questions (hottest GPUs, a GPU's blast
radius, XID timeline, pools over a TTFT target…); `fleetops query run --query 'FROM log | SINCE 24h | FOLLOW holder AS
h | …'` runs any other, read-only, with FOLLOW resolving a GPU to the pod that held it at that moment;
`fleetops query ask "When did TTFT degrade, and was it concurrency or context length?"` answers a plain-English question
with the queries it ran (no model: DEGRADATIONS finds the episodes, DRIVERS what moved with them); optionally, where
its patterns stop, a model on any OpenAI-compatible endpoint (OpenAI, LiteLLM, vLLM) writes the query from the catalog,
with no records sent, and the answer is labelled model-written ([docs](docs/QUERY.md#model-written-queries-optional)). Over MCP it is
`fleet_schema`, `fleet_saved_query`, `fleet_ask` and `fleet_query`. See [docs/QUERY.md](docs/QUERY.md); `fleetops query demo` tries it.
In a browser, Infrascry, the query page (`aiinfra query ui`, or `/query` on `fleetops serve`), runs queries and shows
the results as a table, with CSV and JSON export; `POST /api/fleet-query` is the same over HTTP, scoped to the token's
tenant. [Infrascry on the Pages site](https://hardikashah-eng.github.io/AIInfraTools/infrascry/) runs the same engine
on a demo fleet in the browser, or connects to your fleetops (`--cors-origin`).

## Signals for diagnosis

Beyond metrics and job outcomes, the store holds:
- **logs:** XIDs, PCIe AER, NVLink, AMD RAS, IB link state, NFS/Lustre, OOM; NCCL and PyTorch errors;
- **topology:** NVLink, host → leaf → spine, racks and PDUs;
- **versions:** driver, firmware, kernel, image, NCCL; a version change becomes a change record automatically;
- **more change feeds:** Kubernetes events, Helm history.

Root-cause analysis uses them to point at a GPU seen failing only in dmesg, a bad leaf switch, a driver cohort or a storage outage. `fleetops data node NODE` shows one node's versions, what it shares, its log faults and its changes. See [docs/SIGNALS.md](docs/SIGNALS.md).

## Calibration

`fleetops calibrate` fits FleetScope pools and the Inference Sizer to the measurements in the store, keeps each fit as a profile the tools read (`calibrate apply` for FleetScope graphs, `--calibration` for the sizer), checks each fit against held-out measurements, and raises drift records when new data leaves the acceptance bar. See [docs/CALIBRATION.md](docs/CALIBRATION.md), including results on MLPerf Inference v5.0: the sizer's spec-sheet defaults asked for 16 GPUs where the measured H100 and H200 systems used 8, and the calibrated profiles predict 8.

## One log view, every line tied to its GPU

`fleetops logs gpu-a17/2` (or a GPU UUID, a node, `pod:`, `job:` or `pool:`) merges every source into one time-ordered view: kernel XIDs, NVSentinel events, DCGM faults and ECC, gpu-health states, NCCL and PyTorch errors, Kubernetes events, NIC link errors, failed diagnostics, job failures and changes. Each source names the GPU its own way: by PCI address, UUID, index, rank or pod. Every line is resolved to the same node, GPU and UUID, and to the pod that held the GPU at that moment. It opens with the story: the first hard event and the workloads it hit.

`--html` writes the same view as one page, with a lane per GPU. `--files` reads raw files directly (a kernel log, `kubectl get events -o json`, NVSentinel, `nvidia-smi -q`, …) without a store, so it works on a laptop during an incident. See [docs/LOGS.md](docs/LOGS.md).

## Root-cause analysis

`fleetops rca` finds incidents (job-failure spikes, serving latency regressions) and ranks their likely causes with rules over the store: workload, hardware, change, infrastructure, KV-cache pressure, load and monitoring gaps. Every hypothesis cites its evidence and says how to confirm it; `rca eval` measures top-1/top-3 accuracy on labeled incidents. On the Philly week it finds six failure spikes and traces each to one tenant's retry storm across 100+ machines, with the GPUs ruled out. See [docs/RCA.md](docs/RCA.md).

## Availability per gateway model

`fleetops availability --slo 99.5` holds every model behind a gateway to an SLO: requests, failures, the error budget spent and the days (or hours, `--by hour`) that spent it. Models whose every request failed (a misspelled name, nothing deployed) and models below `--min-requests` are listed apart, not averaged in. On the SwissAI serving trace's month (2.6 million requests, 110 model names), 9 of 25 judged models met 99.5%; the busiest, Qwen3-32B, ran at 91.6% with one day at 27%, and 27 model names never served a request. See [docs/AVAILABILITY.md](docs/AVAILABILITY.md).

## ClusterProof contracts

`fleetops contract validate contract.yaml` reads what a GPU cluster provider promised a tenant, as a versioned file: uptime per node and per cluster, delivered throughput, interconnect and storage bandwidth, stragglers, maintenance windows, exclusions and credits, every quantity with its unit. Each error comes with its line and what to write instead. `fleetops contract explain` says each term in plain English, such as the downtime a target allows per month and the share of the chip's peak a throughput promise is. Checking the terms against the fleet's evidence comes next (not built yet). See [docs/CLUSTERPROOF.md](docs/CLUSTERPROOF.md).

## Measured root-cause accuracy

`fleetops rca bench` scores root-cause analysis on labeled incidents: synthetic scenarios with distractors, faults injected on a test cluster (`fleetops inject`, dry-run unless `--live`, targets limited to an allowlist), and postmortems. It reports top-1/top-3 per cause and whether the right component was named, fits rule weights on real labels (`--fit`), and gates CI. Detection now uses seasonal baselines and CUSUM change-point detection, with grouping. The benchmark's first run found and fixed eight weaknesses in the rules (73% → 99% top-1 on scenarios not used for tuning). See [docs/BENCHMARK.md](docs/BENCHMARK.md), including three ways to test against production traces.

## Production volume

A Parquet backend queried with DuckDB (`--backend parquet`; optional dependency) sits behind the same store interface. `fleetops serve` ingests Prometheus remote_write (GPU exporters, NCCL, vLLM, LiteLLM) and OTLP/HTTP JSON (metrics, logs, traces), with backpressure, idempotent dedupe and its own metrics. `data rollup` and `data compact` keep minute and hour rollups and incident windows at full resolution while old raw days are dropped. `data migrate` handles schema versions. Measured at 10,000 GPUs every 10 s (90M samples): ingest at 9× the rate needed on one thread, and a 24-hour root-cause query in 1.2 s (0.6 s with the hourly rollup). See [docs/SCALE.md](docs/SCALE.md).

## Request and rank tracing

Spans (OTLP, or forwarded clock-corrected by hybrid-tracing) become per-request records with router/queue/prefill/decode stages, tokens and replica. PyTorch profiler traces and step logs become per-rank steps with NCCL, data and compute time. Detection adds training slowdowns and hangs. Four rules point at the straggler rank and its GPU, the rank that never joined a hung collective, the replica holding the slow requests, and the stage that grew. See [docs/TRACING.md](docs/TRACING.md).

## Kernels to the fleet (TraceLens)

[TraceLens](https://github.com/AMD-AGI/TraceLens) reports turn PyTorch, JAX and rocprofv3 traces into GPU-time splits, op and kernel summaries, roofline efficiency and collective analysis. `fleetops data import tracelens` reads them, from the workbook or the `--output_csvs_dir` CSVs, and `fleetops kernels` puts them next to the fleet. It shows which op is furthest below roofline and how much time it could give back, and which node and GPUs the profile ran on against same-model peers (clocks, throttling, faults). It compares two profiles, from two nodes or from before and after an upgrade. Then it names the cause: slower GPU clocks, one kind of kernel together with the version changes between the two, exposed communication, or the host. See [docs/KERNELS.md](docs/KERNELS.md).

## Incidents as a workflow

`fleetops incidents` opens incidents from detection, moves them through open → acknowledged → mitigated → resolved (with owner, severity, notes and who did what), and pages PagerDuty, Opsgenie or a webhook (dry run unless `--live`). It draws a timeline page per incident and drafts the postmortem from the store. Resolving with `--cause` stores the confirmed cause as a label for `rca bench --from-incidents`. See [docs/INCIDENTS.md](docs/INCIDENTS.md).

## Performance evidence graph

`fleetops evidence TRACE_ID` (or `--slowest`) follows one agent request from its spans to the hardware. It builds the span tree with self times and the critical path. Each LLM call is joined to the pool, replica, node and GPUs it ran on, then to:
- the pool's load at the time;
- the GPUs' utilization and clocks against the fleet;
- hard and soft events and NIC port errors;
- kernel profiles near the call;
- the changes in the day before.

Findings are ranked by the time they explain: queueing on a saturated pool, throttled GPUs, a fault during the call, a deploy just before. `--dot` draws the graph for Graphviz. See [docs/EVIDENCE.md](docs/EVIDENCE.md).

## Service and security

`fleetops serve` also answers a read API (`/api/query`, `/api/series` for Grafana, `/api/incidents`, `/api/diagnose`). Tokens have roles (ingest, read, admin) and tenant scopes (namespaces, pools, clusters, infra); only their hashes are stored. People can instead sign in with Okta, Google, Entra ID or Keycloak (OIDC), with their groups mapped to the same roles and scopes ([docs/OIDC.md](docs/OIDC.md)). Every read is audited. Prompts, completions and secrets are redacted at ingest. `--on-prem` refuses outbound calls to unlisted hosts. Optimizer guards can query Prometheus at check time. Exporter formats are pinned by contract tests. A Dockerfile, a Kubernetes manifest and a Grafana dashboard are in `Dockerfile` and `deploy/`. See [docs/SERVICE.md](docs/SERVICE.md).

## Send your traces, get tuning advice, check it worked

- **Collect:** `tools/collect.sh` gathers what a node or cluster has into one bundle: nvidia-smi, the kernel log, DCGM, vLLM metrics, kubectl or Slurm, Helm history, and the step and request logs you name.
- **Send:** `fleetops data import bundle FILE` imports it, `fleetops send FILE --to URL` uploads it to a running fleetops, and `data import auto` recognizes loose files by their content.
- **Tune:** `fleetops tune` ranks what to change, with evidence, knobs and the expected effect, and says whether that effect is measured, modelled or an upper bound:
  - training: checkpoint interval, input pipeline, slow nodes, restarts, communication;
  - inference: KV cache, pool size and autoscaling through the Inference Sizer;
  - fleet: flaky nodes, idle GPUs.
- **Check it worked:**
  - `fleetops tune apply ID --by NAME` records a change, and `fleetops tune verify` measures it before and after, with a 95% interval;
  - `tune holdout` checks a recommendation's premise out of sample before anything changes.

On Philly's real job traces, the 10 flaky nodes found in the first half of a week kept failing at 3.5× their expected rate in the second half. See [docs/TUNE.md](docs/TUNE.md).

## Power-aware capacity

`fleetops power report` gives IT kW per rack, PDU, row and site against budgets, and how many more nodes fit. `power predict --cap 70%` gives which jobs a cap slows and by how much: memory-bound serving barely notices, compute-bound training does. `power fit` measures that response on your GPUs. `power plan` picks the caps that bring each group under budget at the least slowdown and queues them for approval. NVIDIA and AMD are both handled, and the live agent proposes caps when a group goes over budget. FleetScope models caps per pool and site budgets too (`fleetscope power`). See [docs/POWER.md](docs/POWER.md).

## Node admission and safe rollouts

- **Admission:** `tools/admit-node.sh` runs on a new or repaired node: versions, topology, DCGM diagnostic, NCCL all-reduce, burn-in and the SDC canary. `fleetops admit check NODE` compares the results with the same SKU's admitted nodes and says admit, reject (with the evidence) or incomplete (with what to run). Admitting removes the node's admission taint once a person approves; rejecting keeps it out on its own.
- **GPU performance qualification:** `tools/gpu-qualify.py` measures each GPU's GEMM, HBM and host↔device throughput. `fleetops qualify` flags GPUs that are slow against the same model's GPUs on other nodes, or slower than their own last run, with a robust z-score. These GPUs pass a diagnostic and still slow every job they join: degraded HBM, a narrow PCIe link, held-down clocks. It is the `gpu-perf` admission check, which gates when the policy requires it.
- **Rollouts:** `fleetops rollout plan` moves a driver, firmware, CUDA, NCCL or kernel version to a canary spread over racks, then waves, each approved. After each bake it compares the new version's nodes with the old ones on failures, hard faults, NCCL bandwidth, per-rank step compute in the same jobs and TTFT. A regression rolls the wave back and halts the rollout.

See [docs/ADMISSION.md](docs/ADMISSION.md).

## What an optimization is worth

`fleetops whatif job:NAME|pool:NAME --speedup gemm=1.3,comm=1.5` estimates a change before anyone builds it, applying Amdahl's law to measured time. A training step splits into compute, exposed communication and data; a request's service time splits into prefill and decode. Compute is divided by kind of kernel from the newest TraceLens profile. The estimate gives:
- time per step or request, before and after;
- capacity;
- GPU-hours and dollars a month at today's load.

`--record` keeps the prediction. `whatif verify` measures it before and after the change ships. Later estimates then say how much of their predicted saving past changes actually delivered, and adjust for it. See [docs/WHATIF.md](docs/WHATIF.md).

## Shadow upgrades: measure an infra change before it ships

`fleetops shadow` checks a change of GPUs, engine, config, networking, topology or serving layout against the baseline.
1. `plan` predicts the effect with the Inference Sizer and sizes the test.
2. `replay` sends the same recorded sessions to both endpoints at the same moments, and `answers` checks greedy outputs
   match.
3. `compare` judges TTFT, TPOT, end-to-end time, errors, cost per token and infra signals **at matched load**, each with
   a confidence interval. The result is promote, roll back, extend the test, or recalibrate.

`baseline` and `watch` catch a service drifting from its own history. In the demo, a candidate 8% slower got lighter
traffic and looks 7.5% faster on a dashboard; the matched-load comparison finds +7.8% and rolls it back. See
[docs/SHADOW.md](docs/SHADOW.md).

It also works from a canary's own metrics and inside the rollout tools people already run:
- **`shadow prom`** reads vLLM's per-version metrics from Prometheus (llm-d controlled deployments, Argo Rollouts,
  Flagger) and compares each canary window with the baseline at the same load per engine.
- **`shadow serve`** is that judge as a service: an Argo Rollouts analysis step (`POST /verdict`) or Flagger webhooks.
  The manifests are in [deploy/shadow-gate/](deploy/shadow-gate/).
- [deploy/shadow-live/](deploy/shadow-live/) runs it all on three L4 nodes against real vLLM engines (not run yet).
- **`shadow canary`** steps an llm-d canary (two LLMInferenceServices in one routing group) by the judge's verdict:
  - roll back at once;
  - queue each step up for a person's approval.
- **With `--plan`**, a verdict whose prediction was off by more than 15% recalibrates the sizer. Planning, the Inference
  Sizer and `harness-ledger economics` all read the result.

## Serving: what fits, what it carries, deploy it

- **What fits:** `fleetops serving fit --gpu H100 --nodes 2 [--rate 5]` lists every catalog model with the load it carries on that hardware within the TTFT and TPOT targets (production and flat out), output tokens/s, $ per million tokens and the layout. With `--rate`, the models that carry it come first, largest first.
- **What one model carries:** `fleetops serving capacity --model llama33-70b --gpu H100 --nodes 2` gives the max request rate, concurrency, the longest prompt that still meets TTFT, and the layout.
- **Deploy:** `install/install-serving.sh --model … --gpu … --nodes 2 --hf-secret hf-token` (or `fleetops serving deploy … --apply`) renders vLLM as a Deployment, or a LeaderWorkerSet when an instance spans nodes, plus a Service and optional KEDA autoscaling; checks the cluster; applies; waits; sends a test completion; and registers the pool so `fleetops tune` and the agent know it. A dry run unless told to apply. `--mode disagg` (or `auto`) deploys disaggregated prefill and decode pools on llm-d instead.

The numbers are the Inference Sizer's, from spec sheets unless `fleetops calibrate` has fitted them to your benchmarks. See [docs/SERVING.md](docs/SERVING.md).

## Device health in Kubernetes (DRA)

`fleetops dra-health FILE [--store DIR]` compares what Kubernetes says about each GPU with what the fleet knows. It reads
the taints DRA drivers publish on devices, DeviceTaintRules, claims' tolerations and the health the kubelet reports in
each pod's status (Kubernetes 1.36 and later), and, with a store, gpu-health's states, open NVSentinel faults and fatal
XIDs by UUID or PCI address. It finds pods still running on a device Kubernetes calls Unhealthy, NoExecute taints a pod
tolerates, evictions that do not finish, faulty GPUs with no taint to keep new claims off them, and GPUs left idle by a
taint nobody cleared. `--emit` writes a DeviceTaintRule for each faulty untainted GPU, as a dry run. It applies nothing.
See [docs/DRA-HEALTH.md](docs/DRA-HEALTH.md).

`fleetops dra-pools FILE [--store DIR]` reads the control plane's own count per DRA pool (`ResourcePoolStatusRequest`,
Kubernetes 1.36 and later) for every driver at once: total, allocated, available and unavailable devices, incomplete
pools, partitions and shareable capacity. With a store, it names the nodes whose inventory has more GPUs than their
pools publish, which is capacity no scheduler can see. `--emit` writes the requests, one per driver. See
[docs/DRA-POOLS.md](docs/DRA-POOLS.md).

## Serving groups that stopped recovering

`fleetops recovery lws.json dynamo.json` finds the serving groups their controllers have given up on: LeaderWorkerSet
v1.0 groups that used up `maxGroupRestarts` (Degraded, `ReplicaRestartBudgetExceeded`), which stay down until someone
sets `leaderworkerset.sigs.k8s.io/recover=true` on the retained leader pod, groups LWS cannot reschedule
(`GroupUnschedulable`), and Dynamo 1.8 graphs failed with `component_crash_looping`. You get the GPUs each one leaves
idle and one action, with the annotate command per leader pod. See [docs/RECOVERY.md](docs/RECOVERY.md).

## NVSentinel coverage

`fleetops nvsentinel-coverage nodes.json [pods.json]` says which GPU nodes NVSentinel's GPU health monitor actually
watches. A node goes blind quietly: the `nvidia.com/gpu.deploy.client` label is left at `paused-for-driver-upgrade`,
or the monitor pod is missing or never Ready. It is at risk when it still runs DCGM 3.x, whose support was due for
removal on 30 November 2026. It is partly watched when it has NVLink on DCGM 4.7 or later, which dropped the NVLink
BER checks, or when the GPU Operator's DCGM operands are paused. You get a status per node, the share of the fleet's
GPUs that are blind, and one action per finding. See [docs/NVSENTINEL-COVERAGE.md](docs/NVSENTINEL-COVERAGE.md).

## NVSentinel self-check

`fleetops nvsentinel-selfcheck scrapes/*.prom --before earlier.prom,…` says whether NVSentinel itself is working, from
the metrics its components expose about their own work. A watched node can still lose its faults between detection and
action. A monitor can skip sends because the platform connector socket is missing. The connector can drop the
Kubernetes writes for unhealthy events at a deadline. A change stream can use up its reopen budget, or fall behind the
reference's 900 s. A fault can recommend an action fault-remediation does not support. The tool says, for detect,
ingest, follow and act, whether events are lost, late or refused, and gives one action per finding. With an earlier
scrape, counters become increases over the window. See [docs/NVSENTINEL-SELFCHECK.md](docs/NVSENTINEL-SELFCHECK.md).

## KV-cache memory tiers

`fleetops memtier` checks the memory that holds KV cache outside the GPU: DRAM memory servers, CXL pools, local or NVMe-oF SSD, and remote stores. For each server and tier it shows headroom, hit rate, how much was evicted against capacity, failed allocations and slow reads. It names the serving pools that depend on the tier, with their TTFT, and gives one verdict: unhealthy, full, thrashing, slow, near-full or ok. Mooncake Store and LMCache metrics import directly; any other tier imports as JSON lines or through a mapping file. See [docs/MEMORY-TIERS.md](docs/MEMORY-TIERS.md).

## Fabric and storage stalls

A slow-link diagnosis names the switch port behind the slow node (`leaf-03/17`) and whether its counters show a bad cable or congestion. Counters come from perfquery, ibqueryerrors, the NIC's `ethtool -S`, or UFM, SONiC or SNMP through Prometheus. `fabric-congestion` names a leaf whose uplinks congested when a whole job's communication slowed. `storage-stall` traces data-loader and checkpoint waits to the Lustre OST, NFS export or bucket whose latency rose (Lustre job_stats, NFS mountstats). See [docs/FABRIC-STORAGE.md](docs/FABRIC-STORAGE.md).

## Your own tools

An in-house collector, a vendor fabric manager or a memory appliance doesn't need an adapter. A short mapping file turns its JSON, CSV or Prometheus output into records of any kind: `fleetops data import custom FILE --map MAP [--dry-run]`. Each record is checked against the schema, and RCA, `fleetops impact` and the reports use it like the built-in sources. See [docs/CUSTOM-SOURCES.md](docs/CUSTOM-SOURCES.md).

## Training goodput

`fleetops goodput` splits every training allocation, per job, team and day:
- **productive:** kept steps at the job's own best pace;
- **badput:** slow steps, waiting on data, checkpoint saves, lost work (steps after the last checkpoint of an attempt that failed, and the hang before it), restarts, startup and idle.

It measures the fleet's interruption rate and gives each job its best checkpoint interval (Young/Daly), with the GPU-hours a week the change would save. Serving pools get the share of requests that met their latency targets. On Philly's week of job traces, 21% of 318K training GPU-hours were in attempts that failed. That figure is an upper bound: the traces have no checkpoint data. See [docs/GOODPUT.md](docs/GOODPUT.md).

## Silent data corruption

`fleetops sdc` finds GPUs that compute wrong answers without an error. Its evidence:
- data-parallel replicas whose parameter checksums disagree with their peers;
- failed canaries (`tools/sdc-canary.py`: the same deterministic work on every GPU, compared) and replays;
- the first rank to go non-finite;
- gradient-norm outliers.

For each affected job it names the last checkpoint saved before the first sign, which is where to resume. A `silent-corruption` rule, a benchmark scenario, gpu-health quarantine (fault class `sdc`) and a live-agent playbook come with it. See [docs/SDC.md](docs/SDC.md).

## Live agent and dashboard

`fleetops serve --agent` checks the fleet every 30 seconds as data streams in. It finds job failures, latency regressions, slow training steps and hangs, diagnoses each one, and mitigates it within the gpu-health policy:
- **training:** cordon a slow-link or hung node, reset a straggler's clocks, swap a node out at the next checkpoint;
- **inference:** drain a slow replica, scale a pool out;
- **changes:** roll back a bad Helm revision.

Ten minutes later it checks whether the symptom cleared and pages a person when it didn't.

Guardrails:
- confidence decides how far it goes (medium only contains, low only pages);
- a monitoring gap freezes it;
- cordons and autonomous changes are capped, and a Pause button stops it;
- nothing runs unless both locks are open.

The same process serves `/live`: GPU states and flakiness, incidents and what the agent did, training step times, serving latency, and approve and reject buttons for what it proposed. Without `--live` it is a shadow: it decides and logs everything, runs nothing, and reports whether each incident cleared on its own. See [docs/AGENT.md](docs/AGENT.md).

## Try it without a fleet

`fleetops demo --store demo [--scenario slow-link]` writes a fleet with one planted cause (any of the 18 benchmark scenarios; `--list` names them) and prints the detect, diagnose and incident commands to run, and the answer to check against. Add `--now` to move it so the incident is happening now, then `fleetops serve --agent --store demo` and open http://127.0.0.1:9400/live.

fleetops is also an [Agent Skill](../skills/fleetops/SKILL.md), so a model can run it for you.

## Install

One command each: `install/install.sh` (one machine, as a user service), `install/install-docker.sh` (Docker Compose with Grafana provisioned) or `install/install-k8s.sh --image …` (Kubernetes). `install/install-serving.sh` deploys a model for inference (above). Each makes hashed tokens and prints the Prometheus, OpenTelemetry and Grafana settings to paste. `fleetops backtest` and `fleetops gameday` then turn your postmortems and test-cluster faults into labels. See [docs/INSTALL.md](docs/INSTALL.md).

## Optimization with safe execution

`fleetops optimize` collects candidate changes from gpu-health (right-sizing, scale-in, reclaiming idle GPUs), rca (retry storms) and FleetScope (the cheapest pool sizes that still meet the SLO). It picks a set that meets a savings goal without double-counting or touching protected classes, and stages it in gpu-health's approval queue. Each stage needs its own approval, runs dry unless both locks are open, and is followed by an SLO guard. A regression rolls back to the last verified state automatically. Applying a change never is automatic. See [docs/OPTIMIZE.md](docs/OPTIMIZE.md).

## Public data

`tools/fetch-public-data.sh DATA_DIR STORE_DIR` downloads the public traces used to validate this work and loads them into a store:
- Microsoft Philly: one week of per-minute GPU utilization, plus the job log;
- Azure LLM inference traces 2023 (code and conversation);
- MLPerf Inference v5.0 Llama 2 70B server results on H100, H200, B200 and MI325X;
- AcmeTrace (Kalos).

Licenses and what each is used for are in the roadmap. The data itself is not stored in this repo.

Results on a week of real data from the Philly cluster:
- 60 of its 8-GPU machines (56 of them reported GPU utilization);
- 118,060 ten-minute GPU samples, 29,774 job placements and 23,558 job outcomes, loaded in about 40 seconds;
- exported to gpu-health and analyzed without changes: 122 GPUs, 39% effective utilization (nvidia-smi utilization, an upper bound), 1,495 idle allocated GPU-hours in three days.

## Files

```
src/store.mjs            the store: append by day, dedupe, windowed scans, summary
src/schema.mjs           record kinds and validation
src/adapters/live.mjs    exporters, vLLM, Prometheus, Kubernetes, Slurm, change feeds, gpu-health history
src/adapters/philly.mjs  Microsoft Philly traces
src/adapters/public.mjs  Azure LLM traces, MLPerf summaries, AcmeTrace
src/adapters/logs.mjs    kernel and NCCL/PyTorch logs → log records (XID classes from gpu-health)
src/adapters/topology.mjs nvidia-smi -q / topo -m, ibnetdiscover, racks, shared-component groups, version changes
src/adapters/time.mjs    timestamps with zones and US Pacific daylight saving
src/adapters/disagg.mjs  DisaggregatedSet (LeaderWorkerSet P/D) → per-role health, stranded GPUs, pairing checks
src/dra-health.mjs       DRA device taints, DeviceTaintRules and pod-reported health against the store's fault evidence
src/dra-pools.mjs        ResourcePoolStatusRequest counts per DRA pool and driver against the store's inventory
src/nvsentinel-coverage.mjs  which GPU nodes NVSentinel's GPU health monitor watches (labels, monitor pods, DCGM)
src/recovery.mjs         LeaderWorkerSet restart budgets and unschedulable groups, Dynamo crash-looping graphs → GPUs idle
src/clusterproof/        ClusterProof contracts: load, validate with line numbers (locate.mjs), normalize, explain
src/export.mjs           store → gpu-health inputs, FleetScope trace CSV
src/nvsentinel-selfcheck.mjs  NVSentinel's own /metrics → per-stage event loss (detect, ingest, follow, act)
src/calibrate.mjs        FleetScope pool and Inference Sizer fits, held-out checks, drift, profiles
src/rca.mjs              incident detection, causal rules, ranked hypotheses with evidence, evaluation
src/detect.mjs           seasonal baselines, Poisson and z-score CUSUM, incident grouping
src/bench.mjs            labeled scenarios, accuracy per cause, injected/postmortem scoring, fitted weights
src/bundle.mjs           trace bundles: tar reading, content sniffing, import plans (tools/collect.sh makes them)
src/tune.mjs             tuning recommendations, apply / verify (before-after with a bootstrap interval), holdout
tools/collect.sh         one-command, read-only collection of a node's or cluster's traces into a bundle
src/goodput.mjs          training goodput: allocations split into goodput and badput, interruption rate, checkpoint advice
src/goodput-report.mjs   the goodput report (Markdown, HTML)
src/sdc.mjs              silent-data-corruption evidence → suspect GPUs, first sign and checkpoint to resume from per job
tools/sdc-canary.py      deterministic work on every GPU of a node, compared (PyTorch)
src/agent.mjs            the live agent: detect → diagnose → playbook → guardrails → act → verify → page
src/live.mjs             the /live dashboard and its API (state, approvals, pause)
src/inject.mjs           fault injection for a test cluster: allowlist, dry-run, undo, labels
src/memstore.mjs         the store interface in memory (benchmark, tests)
src/parquet-store.mjs    the store interface on Parquet + DuckDB (worker thread, synchronous facade)
src/ingest.mjs           remote_write and OTLP receivers, bounded dedupe pipeline, fleetops serve
src/proto.mjs            Snappy and the remote_write protobuf, no dependencies
src/retention.mjs        rollups, retention with incident windows kept
src/migrate.mjs          schema versions and migrations
src/pull.mjs             pull windows from Prometheus (query_range) and Loki for backtests and game days
src/api.mjs              read API (query, series, incidents, diagnose), tenant-scoped
src/security.mjs         tokens, roles, tenant scopes, redaction, egress allowlist, audit
src/oidc.mjs             sign-in with an OpenID Connect provider: PKCE, ID token checks, sessions, group mapping
src/incidents.mjs        lifecycle, paging, timeline page, postmortem draft, labels from confirmed causes
src/traces.mjs           spans → requests with stages; Kineto traces and step logs → per-rank steps
tools/bench-scale.mjs    ingest and 24 h root-cause benchmark
src/shadow.mjs           shadow upgrades: plan, matched-load compare, verdicts, baselines and drift
src/shadow-replay.mjs    paired replay to two OpenAI-compatible endpoints; greedy same-answers check
src/shadow-prom.mjs      a canary's per-version vLLM metrics from Prometheus, judged at matched load
src/shadow-gate.mjs      the judge for Argo Rollouts (web metric) and Flagger (webhooks)
src/shadow-canary.mjs    an llm-d canary (LLMInferenceService route weights) stepped by the judge, steps up approved by a person
src/adapters/nvsentinel.mjs  NVSentinel health events → log records; the nodes it is remediating
src/optimize.mjs         candidates, selection, staged rollout through gpu-health's queue, guards, rollback, verify
tools/fleetops.mjs       CLI
tools/fetch-public-data.sh
```
