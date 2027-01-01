# Root-cause analysis

`fleetops rca` turns a symptom into ranked hypotheses. Each hypothesis carries the records it rests on, what argues against it, and the steps that would confirm it.

```bash
node tools/fleetops.mjs rca detect --from 2026-11-20 --diagnose --format md      # find incidents and diagnose each
node tools/fleetops.mjs rca diagnose --symptom latency --pool chat-h200 --from 2026-11-23T14:00Z --to 2026-11-23T16:00Z
node tools/fleetops.mjs rca eval --labels incidents.jsonl                          # top-1 / top-3 on labeled incidents
```

## How it works

**Detection** (`src/detect.mjs`; details in [BENCHMARK.md](BENCHMARK.md)):
- **Baselines:** every series is compared with a seasonal baseline: the same time of day on previous days, or the trailing day while there is less history.
- **Job failures:** a Poisson CUSUM in 10-minute bins (`--bin`). The incident starts where the change began, not at the alarm.
- **Serving latency:** a CUSUM on robust z-scores of TTFT and TPOT p99, plus any window above a target from `--targets` (`{ "chat": { "ttftP99": 1.0 } }`).
- **Gateway models** (`gateway` records: LiteLLM, GenTD26, SwissAI): per `gateway/model`, a CUSUM on robust z-scores of end-to-end latency p99 (windows with fewer than 20 requests are skipped: their p99 is a maximum), and a Poisson CUSUM on failed requests against the expected count. Symptoms `latency` (metric `latencyP99`) and `errors` (metric `failRate`); targets as `{ "litellm/gpt-4o": { "latencyP99": 20, "failRate": 0.02 } }`. On real gateway traffic (bursty, with hours of silence, retry storms during outages) four things keep it honest:
  - **The baseline is the median window failure rate over the previous 7 days**, every window counted once. An outage, however long, is a minority of windows, so it doesn't become "normal" and end its own incident; weighting by requests would, because clients retry during outages.
  - **An incident needs the rate up by 5 points** (`minRateExcess`), 5 failures and 20 requests: a 0.1% → 0.3% blip on a busy model is statistically real but not an availability incident.
  - **It ends at its last bad window and splits where bad windows are more than an hour (and four windows) apart.** Latency runs end and split the same way, at windows more than two robust deviations above the baseline. Without this, sparse traffic held incidents open for days (SwissAI: 121 h of errors, 201 h of latency; GenTD26: 114 h over 5 failures).
  - **Models with fewer than 200 requests in the range, or none that ever succeeded, are not watched.** A model name that never served a request (a typo, something never deployed) is a configuration problem; `fleetops availability` lists it apart.

  On the SwissAI trace's month (2.6 million requests, 110 model names) against an independent reference (5-minute windows with ≥ 20 requests, ≥ 10 failures and a failure rate ≥ 20%, merged when consecutive): recall 0.98, precision 0.74, 99.9% of the reference's failures inside an incident, alarm a median 0 and at most 5 minutes after the reference's onset. Most of the incidents the reference doesn't contain are failure surges of 6–19% or failures spread over windows of fewer than 20 requests ([validation/public/swissai.md](../../validation/public/swissai.md)).
- **Grouping:** incidents that are one event are folded together; overlapping incidents with different symptoms are linked.
- **The fixed-threshold detector** (an hour at ≥ 50 failures and ≥ 4× the trailing median) is still available as `--method threshold`.

**Rules.** Every rule looks at the same window of the store. Each one that finds support returns a hypothesis with a score from 0 to 1.

| Rule | Looks for | Typical cause |
|---|---|---|
| `workload` | one owner or namespace holds most failures while the rest of the fleet runs normally; checks the telemetry of the nodes those jobs ran on | the application |
| `hardware` | failures piled on a few nodes, plus health events, fault codes or offline minutes on those devices | a device or node |
| `change` | a change in scope up to 6 h before onset; closer and riskier kinds (driver, firmware, deploy) score higher | the change |
| `infrastructure` | many owners and many nodes failing at once while devices look healthy | storage, network, scheduler, registry |
| `kv-pressure` | KV-cache use ≥ 85% during a latency regression, with preemptions and queue growth | capacity per replica |
| `load` | request rate ≥ 1.2× its baseline, or longer prompts (gateway models: against the same hours the day before, so a daily peak is not load) | capacity |
| `silent-corruption` | a data-parallel replica that disagrees with its peers' parameter checksums, a failed canary or replay, the first rank to go non-finite ([SDC.md](SDC.md)) | one GPU computing wrong answers |
| `monitoring-gap` | far fewer devices reporting than the day before | the monitoring |
| `fabric-congestion` | communication slower on most of a training job's nodes at once, and the uplinks of their leaf switches show congestion (xmit wait, pause frames) | the fabric between them ([FABRIC-STORAGE.md](FABRIC-STORAGE.md)) |
| `gateway-stage` | on a gateway model's latency incident, which part of the request grew: queue wait, model or adapter loading, or the run itself (with a flat request rate: heavier requests or slower GPUs) | capacity, adapter churn, the requests |
| `storage-stall` | steps wait longer on data or checkpoint writes, and one storage target the job uses got slower | that OST, export or bucket |
| `component-fault` | per-component service and host series (`metric` records: KPIs, span latency, log errors): the series whose change in the window is most unusual for that series ([below](#service-and-host-telemetry-component-fault)) | the component it is on, and the fault its family names |

| `fabric-manager` | NVIDIA's fabric manager refused to start because its version is not the driver's, or CUDA's error 802 on the failing node | a driver update that left the fabric manager behind |
| `quota-full` | failed jobs that logged "No space left on device" or "Disk quota exceeded", and the quota or file system that is full: space or **number of files** | a limit the owner has to clear or someone has to raise |
| `device-plugin` | Ready, schedulable GPU nodes that offer Kubernetes 0 GPUs; what the device plugin's log says, or a change to its settings in the week before | a plugin setting |
| `health-check-limit` | three or more Slurm nodes drained by one automatic check, a change to that check just before, the same reading on all of them, and no hardware fault on most | the check's limit |

`slow-link` also names the node's switch port, and whether that port's counters show a bad link or congestion.

**Output.** Hypotheses are ranked by score.
- **Confidence:** high when the top score is at least 0.75 and leads the next by at least 0.15; medium from 0.5.
- **Ruled out:** the result lists the rules that found nothing, so "not the hardware" is stated, not implied.
- **Narrative:** written only from the top hypothesis' evidence. An LLM can rephrase it, but it is given only that evidence.
- **Storage:** each diagnosis is stored as an `incident` record.

**Accuracy.** `rca eval` runs the diagnosis on labeled incidents (`{ "incident": { "symptom", "from", "to", "pool"? }, "cause": "<rule>" }`) and reports top-1 and top-3. Start labeling from postmortems now; the tests use one synthetic incident per rule, and each rule ranks first on its own.

## Nothing is broken: versions, limits and settings

Four rules (`src/config-faults.mjs`) cover faults where every GPU passes its diagnostics. Without them the diagnosis
named the node or the tenant.

| Rule | What it needs in the store | Not collected by default |
|---|---|---|
| `fabric-manager` | `kernel-log` of `journalctl -u nvidia-fabricmanager` or `/var/log/fabricmanager.log` (`tools/collect.sh` takes the journal); job output for CUDA's 802 | a fabric manager that runs inside the GPU Operator's driver container: its log is in the pod, not the journal |
| `quota-full` | job output (`app-log --job J`), and `lfs-quota --owner TEAM` or `df` | Lustre quotas need `collect.sh --lfs-quota ID:MOUNT:OWNER`; `df` is taken of local disks only. NFS, GPFS, WEKA or VAST quotas: `data import custom` with `kind: quota` |
| `device-plugin` | `k8s-nodes` (also from `serve --watch-k8s`), a change feed, the plugin's log (`collect.sh --k8s`) | the in-cluster watcher doesn't read pod logs, so there only a recorded change says why |
| `health-check-limit` | `slurm-nodes`, and a change feed that covers the check's file | checks outside Slurm: Kubernetes node conditions are read, but not as drains |

- **Look-alikes are kept apart.** NCCL's "No space left on device" is its shared memory (`/dev/shm`), not a quota. A switch that
  really lowered the rate of every node behind it stays `shared-component`: without a recorded change to the check,
  `health-check-limit` stays at 0.4 or less. A plugin that can't reach the driver is not called a setting.
- **A node with a fault of its own is named.** `health-check-limit` lists the nodes to return and the ones to keep out.
- **Detection.** `rca detect` and `incidents open` also report nodes that left service together (symptom `device`):
  three or more by one check within an hour, or GPU nodes that offer no GPUs (two nodes, or one for ten minutes). Nodes
  a person drained are not an incident. The live agent does not watch for these yet.
- **Checked on** the tools' documented or published output and generated fleets, not on a real cluster.

## Service and host telemetry (`component-fault`)

For systems whose telemetry is per-component KPIs, spans and logs rather than GPUs and jobs (microservices, the hosts
under them), `component-fault` names the component a failure started on, when it started, and the kind of fault. It
reads `metric` records (`{ component, metric, family, value }`; `fleetops data import openrca` writes them from OpenRCA,
`data import custom --map` from anything else). `fleetops rca localize --from T --to T --method calibrated` prints the
ranking on its own (the default when the records carry families).
The method is in `src/localize.mjs`:

- **Change.** Each series in the window gets its best change point. The change must hold (the median of the next five
  points) and start there (the point itself). It is measured in robust units against everything before it, the
  30-minute lead-in included, and in the direction the family's faults push.
- **Calibration.** The same change statistic is computed on the series' other windows of the same length (7 days either
  side). The score is the share of those windows with a smaller change, so a series that jumps every half hour scores
  low. Series that sit at one value get a scale floor from their own history.
- **Many series.** A component's best of m series in one family counts as pct^m, since six disk series give six chances
  to look unusual.
- **Answer.** The top component, its onset, and its family's fault: CPU, memory, disk I/O, disk space, JVM heap, JVM
  CPU. Network, span latency and log errors give a class and no specific reason. In OpenRCA's Bank system, latency and
  packet loss move the same KPIs.

**Scoring.** `rca eval` scores labels that name the failures (`failures: [{ component, reason, time }]`, `asks`) the
way OpenRCA does. Each asked element of each failure is a point: time within 60 s, component and reason exact. When a
label carries another tool's answer (`baseline`), that is scored the same way. On OpenRCA Bank's 136 tasks, fleetops
scores 0.367 against the published RCA-agent's 0.222. It finds the component in 47% of points against 27%, and the
time in 34% against 19%. See [validation/public/openrca.md](../../validation/public/openrca.md) for the full results
and limits.

## On real data: Microsoft Philly, 8–14 November 2017

`rca detect --method threshold --diagnose` on the week loaded by `fetch-public-data.sh` finds six failure spikes, each 15–75× the trailing hourly median. The default CUSUM detection (`--where source=philly`) finds the same six. It splits one into two and adds three smaller bursts across 9–35 nodes and 11–28 owners, which it diagnoses as shared infrastructure; without logs in the dataset, that can't be checked. All six spikes get the same diagnosis, with high confidence:

| Incident (UTC hour) | Failed or retried jobs | Top hypothesis | Nodes | Other namespaces' failure rate (window vs day before) |
|---|---|---|---|---|
| 11-09 02:00 | 473 | namespace 6214e9 owns 92% | 107 | 5% vs 9% |
| 11-10 00:00 | 639 | 6214e9 owns 97% | 97 | 5% vs 10% |
| 11-10 13:00 | 904 | 6214e9 owns 96% | 101 | 16% vs 13% |
| 11-11 05:00 | 1,683 | 6214e9 owns 98% | 117 | 17% vs 14% |
| 11-13 13:00 | 1,627 | 6214e9 owns 98% | 153 | 17% vs 25% |
| 11-14 09:00 | 651 | 6214e9 owns 94% | 106 | 35% vs 28% |

- **The jobs:** short runs (median 10–14 minutes) failing and being retried across 100–150 machines.
- **The rest of the fleet:** failing at about its usual rate.
- **The hardware:** GPU telemetry on the 20–27 of those machines in the loaded subset shows no offline GPUs, and utilization holds steady through the spikes.
- **Ruled out:** hardware, change (the trace has no change feed), infrastructure, monitoring gap.

The trace has no exit codes or logs, so the first verification step (read a few failed jobs' errors) can't be run here. The diagnosis says what the evidence supports: an application-level retry storm from one tenant, not a fleet fault.

## Which service: `rca localize`

The rules above name a kind of cause (a change, the hardware, load). In a microservice system the question is also
which service. `fleetops rca localize` answers it from per-component `metric` records (`{ component, metric, value }`:
a service's CPU, memory, disk I/O, sockets, latency, errors, log and span rollups), the way RCAEval's BARO baseline
does (Pham et al., FSE 2024):

```bash
fleetops data import rcaeval re2ob_checkoutservice_cpu_1/ --labels-out labels.jsonl   # an RCAEval case (CSV)
fleetops rca localize --from 2024-01-15T21:24Z --to 2024-01-15T21:48Z                 # finds the change point itself (--method change)
fleetops rca localize --from … --to … --at 2024-01-15T21:36:06Z                       # or is told when the fault began
fleetops rca eval --labels labels.jsonl                                                # cause "component": top-1 / top-3
```

- **When:** every 10 s, each series' median over the last 30 s is compared with its normal range so far. A change is
  declared where at least 3 series sit 10 or more spreads away for 6 checks in a row (a minute); the onset is the start
  of the first such window. A quiet period returns nothing.
- **Which:** each series' normal range is its median and interquartile range before the change, floored at 1% of the
  median so a near-constant series (a process's resident memory) does not win on a few-percent step. A series scores
  the largest robust z-score it reaches after the change; a component scores its highest series. The answer names
  that series, so it explains itself ("checkoutservice cpu 0.41 → 20, 240× its normal spread; points at cpu").
- **In diagnose:** when the store holds metric records for the window, the diagnosis lists the five components that
  moved most (`components`) and names the first in its narrative. `rca eval` scores labels with
  `"cause": "component", "component": "<service>"` against that list.

On RCAEval's Online Boutique suites (167 cases with metrics; the 1% floor and the onset thresholds were chosen on
RE1-OB and checked on RE2-OB, held out), given the injection time, the root-cause service is first in 81% of cases
and in the top 3 in 95% (RE2-OB: 86% and 96%). Finding the change point itself, it finds 93% of RE2-OB's faults
within a minute before to ten after the injection, and "finds" a change in 2% of their normal periods. Details and
per-fault numbers: [validation/public/rcaeval.md](../../validation/public/rcaeval.md).
