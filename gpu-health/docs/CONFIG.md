# Configuration

Pass `--config my.json`. The file is deep-merged over the defaults in `src/config.mjs`, so list only what you change. [examples/config.example.json](../examples/config.example.json) is a starting point.

## Prices and partitions

```json
{ "pricePerGpuHour": { "B200": 6.0, "H200": 4.5, "default": 4.0 },
  "partitions": [0.125, 0.25, 0.5, 1] }
```

- **Prices** are keyed by the `sku` in your samples and drive every $/week figure. Use your blended cost: amortized capex plus power for on-prem, the contract rate for neocloud.
- **Partitions** are the GPU fractions a small workload can be given. Use the shapes your partitioning actually offers. Scalar fractions are estimates only, not MIG profiles. A100 3g.20gb and 4g.20gb both have half of memory but different SM capacity; do not infer deployable placement from these estimates. Fractional savings and resize/repartition actions are withheld until compatible profile/placement evidence is available. Each entry must be a number above 0: `analyze` refuses a list with a 0 or negative entry and names it. The list can be in any order and need not include 1: a job goes onto the smallest listed partition that holds its need, and onto a whole GPU when none does.

## Thresholds

| Key | Default | Meaning |
|---|---|---|
| `efficiency.warmupMin` | 15 | Ignore a job's first minutes (loading, compiling) |
| `efficiency.idleTensor` / `idleDram` / `idleAlertMin` | 0.05 / 0.10 / 10 | Idle: both below these for this long |
| `efficiency.underused` | 0.20 | Effective utilization p50 below this is underused |
| `efficiency.computeBound` / `memoryBound` | 0.30 / 0.50 | Tensor or HBM-bandwidth share that counts as bound |
| `efficiency.starvedCpuWait` | 0.30 | CPU/I-O wait share that makes low use "starved" |
| `efficiency.headroom` | 1.2 | Margin over the observed peak when right-sizing |
| `savings.minObservedHours` / `highConfidenceHours` | 24 / 72 | Data needed for medium / high confidence |
| `savings.minWeeklySavings` | 50 | Don't propose right-sizing worth less than this |
| `health.staleSec` | 300 | No sample for this long: not schedulable |
| `health.staleCircuitBreaker` | 0.2 | Above this share stale at once: suspect monitoring, hold states |
| `health.sbeRatePerHour` | 10 | Corrected ECC errors per hour that make a GPU suspect |
| `health.throttleBusy` | 0.2 | Share of busy time clock-limited |
| `health.tempOverPeersC` | 10 | Hotter than same-SKU peers at similar power |
| `health.speedIndexMin` | 0.92 | Micro-benchmark vs cohort median |
| `health.strikeWindowDays` | 30 | A second failure within this window after a fix sends the GPU to RMA |
| `health.memTempOverPeersC` / `memTempRiseC` | 8 / 6 | HBM hotter than peers / than its own earlier days at the same power |
| `health.powerBrakeBusy` | 0.05 | Share of busy time in power-brake slowdown |
| `health.telemetryGapFrac` | 0.3 | Share of expected samples missing in the last hour (one GPU; node-mates fine) |
| `health.persistN` / `persistK` / `persistWindowMin` | 3 / 4 / 60 | Windowed signals must fire in N of the last K windows |
| `health.signalCooldownMin` | 120 | A soft signal that cleared stays quiet this long |
| `health.sdcSoft` / `sdcHard` / `sdcWindowDays` | 1 / 2 / 7 | SDC events per GPU that make it suspect / quarantine it |

## Faults and the repair ladder

`faults` maps a fault code to `{ class, severity }`. Severity is `hard` (quarantine now), `soft` (suspect), or `ignore` (application errors such as XID 13/31/43). Vendor-specific codes (XIDs, AMD RAS events, SambaNova and TPU fault types) are in the vendor profiles; a code listed under `faults` overrides every vendor. See [VENDORS.md](VENDORS.md).

`ladder` lists the repair steps for each class, cheapest first. A failed diag moves the GPU one step up its ladder. A vendor profile can replace the ladder, and steps its platform can't do (a device reset on Cloud TPU, say) are skipped.

```json
{ "faults": { "xid63": { "class": "ecc", "severity": "hard" } },
  "ladder": { "ecc": ["gpu-reset", "node-reboot", "rma"] } }
```

## Policy

```json
{ "policy": {
    "dryRun": true,
    "actions": { "gpu-reset": "auto" },
    "classes": { "training": { "reclaim-idle": "never" }, "interactive": { "reclaim-idle": "auto" } },
    "limits": { "maxQuarantineShare": 0.1, "minQuarantinePerRun": 2, "maxNodeRebootsPerRun": 1, "maxActionAgeSec": 3600 },
    "cooldownSec": { "rejected": 604800, "executed": 86400 },
    "approvals": { "node-reboot": 2, "rollout-stage": 2, "default": 1 } } }
```

- **`actions`** sets the mode per action kind: `auto`, `approve` or `never`. Kinds that aren't listed need approval.
- **`classes`** overrides the mode per workload class. The class comes from `class` in your jobs file.
- **`dryRun: false`** is the second lock for real execution. Commands also need `--live` on the CLI, or `--allow-live` on the approval server.
- **`limits`** caps the blast radius of one run and refuses disruptive actions whose analysis is older than `maxActionAgeSec`.
- **`approvals`** sets how many *different* people must approve an action kind before it can run (default 1). This is
  change control: two-person approval for reboots, fleetops rollout stages or anything else that changes production.
  - Until the count is reached, the action stays `proposed`, and each approval is recorded with its name and time.
    The same person can't approve twice, and nobody can approve as `policy`. Any one person can reject.
  - A class can set its own with `classes.<class>.approvals`.
  - The count is stored on an action when it is queued. Approving with a config that asks for more raises it, which
    covers actions that fleetops queues.
  - On the approval page, an action that needs several people can only be approved with per-person tokens
    (`GPU_HEALTH_TOKENS`). With one shared token, anyone could type two names.

Action kinds:

| Kind | From | Default command |
|---|---|---|
| `quarantine` / `release` | health | label + taint the node for that GPU / remove the taint |
| `run-diag` | quarantine, burn-in | create a diag Job (`{level}` = 1–4) |
| `deep-diag-next-boundary` | suspect, high risk, straggler | label the node so the scheduler runs a diag before the next job |
| `gpu-reset` / `config-reset` | ladder, pending remap | `ssh node nvidia-smi -r -i N` / `-rgc`; on AMD `amd-smi reset --gpureset --gpu N`; on SambaNova a webhook asking for an SNFM reset; not offered on Cloud TPU |
| `node-reboot` | ladder | `kubectl drain`, then reboot |
| `avoid-large-jobs` | high risk | label so large synchronous jobs avoid the GPU |
| `scale-in` | oversized inference | `kubectl scale deployment --replicas={replicas}` |
| `reclaim-idle` | idle allocation | delete the pod |
| `swap-at-checkpoint` | training job on a suspect, quarantined or high-risk GPU; stragglers | label the node so the launcher checkpoints and restarts without it |
| `drain-inference` | inference replica on a suspect, quarantined or high-risk GPU | flip the replica pods' `gpu-health.aiinfra/serving` label so the Service stops routing to them (`app={job}` label assumed) |
| `cordon-node`, `uncordon-node`, `drain-replica`, `scale-out`, `rollback-change`, `restart-without-node`, `link-check`, `hold-rollout` | proposed by the fleetops live agent from its diagnoses | see [fleetops/docs/AGENT.md](../../fleetops/docs/AGENT.md#the-playbook) |
| `resize`, `repartition`, `rma`, `reseat`, `firmware-align`, `fabric-restart`, `facilities-check`, `exporter-check`, `notify-owner` | various | webhook message to the owner or ops channel |

## Executors

Each action kind maps to a list of argv arrays, run in order without a shell, or to `"webhook"`, or to `{ "webhook": "what a person should do" }`. A vendor profile's `executors` win over these for its devices (`vendors.<v>.executors`), and a cloud platform's win over both for its nodes (see Platforms). Placeholders: `{node} {gpu} {job} {namespace} {replicas} {level} {fraction} {reason} {vendor}`, plus `{instance} {zone} {project}` on a cloud. Each value filled in must match `^[A-Za-z0-9][A-Za-z0-9._:/=-]{0,252}$`. Anything else, including values starting with `-`, stops the action.

Slurm example. Draining in Slurm is per node, so quarantining one GPU drains the whole node:

```json
{ "executors": {
    "quarantine": [["scontrol", "update", "nodename={node}", "state=drain", "reason=gpu-health-gpu{gpu}"]],
    "release":    [["scontrol", "update", "nodename={node}", "state=resume"]] } }
```

`notify.webhook` takes a Lark/Feishu or Slack incoming-webhook URL; the message format is picked from the host. When it is empty, messages are printed only.

## Platforms (clouds)

The vendor says how to read and reset a device; the platform says who owns the hardware. On a cloud instance:
- reseating, firmware alignment and facilities checks are never proposed;
- rebooting and replacing act on the cloud's instance, not the node name.

| Platform | `node-reboot` | `rma` (replace) |
| --- | --- | --- |
| `aws` | `aws ec2 reboot-instances --instance-ids {instance}` | `aws autoscaling set-instance-health --instance-id {instance} --health-status Unhealthy --no-should-respect-grace-period`: the instance's Auto Scaling group (EKS managed node groups use one) replaces it |
| `gke` | `gcloud compute instances reset {instance}` | `kubectl label node {node} cloud.google.com/fault-behavior={behavior}`: GKE drains the node, reports the host as faulty and brings the node back repaired. `{behavior}` is `XID`, `SDC` or `PERFORMANCE` from the fault class. TPU slices keep the TPU profile's steps |
| `gcp` (Compute Engine VMs, Slurm) | `gcloud compute instances reset {instance}` | `gcloud compute instances report-host-as-faulty {instance} --disruption-schedule=IMMEDIATE --fault-reasons=behavior={behavior}`, with `UNRECOVERABLE_GPU_ERROR`, `SILENT_DATA_CORRUPTION`, `PERFORMANCE`, or `CHIP_ERROR` for TPUs |

Tell gpu-health where each node runs:

```json
{ "platform": "aws",
  "nodesFrom": "nodes.json",
  "platforms": { "aws": { "autoRepair": true } } }
```

- `nodesFrom`: a `kubectl get nodes -o json` file. Each node's `spec.providerID` (`aws:///us-east-1a/i-0abc…`, `gce://project/zone/name`) gives its platform, instance, zone and project. GKE nodes (with `cloud.google.com/gke-*` labels) get `gke`.
- `nodes.<name>`: `{ platform, instance, zone, project }` set by hand. These entries win over `nodesFrom`.
- `platformByNode`: `{ "regex": "aws" }`, for mixed fleets.
- `platform`: the default for every node.
- `autoRepair: true`: use this when the cloud repairs nodes itself (EKS node auto repair with the node monitoring agent, or GKE node auto-repair). Reboot and replace then become notes that say what the cloud will do, so gpu-health and the cloud don't both act on one node.

Executors can use `{instance}`, `{zone}` and `{project}`. A platform's executors win over the vendor's. Device actions (`gpu-reset`, power caps) stay the vendor's.

## Flakiness

```json
{ "flakiness": { "windowDays": 60, "bounceDays": 7, "holdDays": [7, 30], "rmaHardFailures": 3, "warnHours": 72,
                 "cohortRatio": 2, "cohortMinDevices": 3, "minRepairs": 3, "lostHoursPerFailure": 1 } }
```

What each one means is in [FLAKINESS.md](FLAKINESS.md#what-it-measures).

## Node acceptance

```json
{ "accept": { "busbwGBs": { "H100": 360 }, "pcie": { "H100": { "speedGTs": 32, "width": 16 } }, "gpusPerNode": {},
              "ib": { "devices": ["/^mlx5_[0-7]$/"], "rateGbps": 400, "maxErrors": null }, "require": null } }
```

Thresholds for `gpu-health accept check` where no vendor publishes one, by catalog id. Nothing here has a default: an
unset threshold leaves its check `unchecked`, never passed. The values above are examples, not vendor numbers. What each
key does and which numbers are built in, with their sources: [ACCEPTANCE.md](ACCEPTANCE.md#thresholds-and-their-sources).

## Metric names

`ingest.mappings.<vendor>` overrides the exporter names in the vendor profiles (`src/vendors.mjs`). `fields` entries merge with the defaults; each value is `[sampleField, scale, agg?]`. Pass `--vendor` to force the vendor when detection from metric names isn't enough. To change a whole profile, or add a vendor, see [VENDORS.md](VENDORS.md).

```json
{ "ingest": { "mappings": { "amd": { "fields": { "gpu_mma_activity": ["tensor", 0.01] } } } } }
```
