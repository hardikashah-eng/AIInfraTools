# NVLink fabric

In a rack-scale NVLink domain (GB200 / GB300 NVL72-class, and the `gb200`, `b300_sxm` and `vr_nvl72` SKUs NVIDIA
Dynamo v1.6 serves), every GPU's usable bandwidth depends on the NVLink fabric. A GPU registers with the fabric
before it can join the domain:

- a GPU whose fabric registration is not **Completed / Success** cannot join the NVLink domain (IMEX, Kubernetes
  ComputeDomains), so a job that needs the whole domain cannot use it;
- a GPU with **degraded bandwidth** or an **unhealthy route** is still in the domain, and every tensor-parallel group it
  is in runs at its pace.

Nothing in gpu-health's other checks sees this: the NVLink CRC counters (`interconnect`) count link errors, not
fabric registration or route health. `fabric` reads what the GPUs report and answers, per GPU and per NVLink domain,
whether the fabric is usable.

This is the **NVLink** fabric inside a rack. It is unrelated to the InfiniBand / RoCE / EFA "fabric" that fleetops
diagnoses between nodes (switch ports, congestion: [fleetops FABRIC-STORAGE.md](../../fleetops/docs/FABRIC-STORAGE.md)).

```bash
node tools/gpu-health.mjs fabric examples/fabric/healthy --fail          # a healthy two-host domain: exit 0
node tools/gpu-health.mjs fabric examples/fabric --expect 72 --fail      # the example rack: exit 3
node tools/gpu-health.mjs fabric dump.txt --host gb-a07 --json           # one host's nvidia-smi -q
# collect: one file per host, named after it
for h in $(cat hosts); do ssh "$h" nvidia-smi -q > "smi/$h.txt"; done
node tools/gpu-health.mjs fabric smi/ dcgm.prom --expect 72 --fail
```

It is read-only: it never runs anything, writes no state and does not talk to the hosts or the exporter. Over MCP it
is reachable through `run_command`.

## Inputs

Files or directories (read recursively; files in a directory that are neither format are skipped and named in an info
finding). Any mix of:

| Input | What is read |
|---|---|
| `nvidia-smi -q` text | Each `GPU <pci>` block's `Product Name`, `GPU UUID` and its `Fabric` section: `State`, `Status`, `CliqueId`, `ClusterUUID` and `Health` (`Bandwidth`, `Route Recovery in progress`, `Route Unhealthy`, `Access Timeout Recovery`). Fields it does not know (for example `Incorrect Configuration` on newer drivers) are kept under `unrecognized` and reported as info; they do not change the verdict. A GPU without a Fabric section is not applicable. |
| dcgm-exporter `/metrics` text | `DCGM_FI_DEV_FABRIC_HEALTH_MASK` (decoded, below); when exported, `DCGM_FI_DEV_FABRIC_CLIQUE_ID`, the cluster UUID (a `DCGM_FI_DEV_FABRIC_CLUSTER_UUID` or `cluster_uuid` label on any of the GPU's series, or the `value` label of a `DCGM_FI_DEV_FABRIC_CLUSTER_UUID` series), `DCGM_FI_DEV_FABRIC_MANAGER_STATUS` and `DCGM_FI_DEV_FABRIC_HEALTH_SUMMARY` (both raw), and any other `DCGM_FI_DEV_FABRIC_*` field (raw). GPUs are keyed by the `gpu`, `UUID`, `Hostname` and `modelName` labels. |
| `--expect N` | GPUs per NVLink domain (72 for an NVL72 rack): domains with fewer are errors, more a warning |
| `--host H` | The host of an nvidia-smi file that has no other name (one file only) |
| `--config F` | gpu-health's config: the link ladder (`ladder.link`) and policy modes the suggestions name |

**Host names.** gpu-health had no nvidia-smi reader before this; the naming follows fleetops' inventory import, which
takes the host from the file name. In order: a `==> NAME <==` header (the output of `tail -n +1` or `head` over several
files, so one concatenated file can hold a rack), then `--host`, then the file name without `.txt`, `.log`, `.out` and
a trailing `.nvidia-smi-q`. For scrapes: the `Hostname` label, then `--host`, then the file name.

**Joining the two.** A GPU in both an nvidia-smi dump and a scrape is joined on its UUID (else host and index). The
registration state comes from nvidia-smi; for each health field the worse reading is kept, and a disagreement (or a
different clique ID) is a `source-conflict` warning. The GPU index is the order of the GPU blocks in `nvidia-smi -q`
(PCI bus order, nvidia-smi's own index), or the exporter's `gpu` label.

dcgm-exporter 4.8.4 added `DCGM_FI_DEV_FABRIC_HEALTH_SUMMARY` and `DCGM_FI_DEV_FABRIC_HEALTH_MASK` as **opt-in** fields
([release notes](https://docs.nvidia.com/datacenter/dcgm/latest/release-notes/dcgm-exporter.html)): add them to the
collector list, or the scrape has no fabric health at all.

## The health mask

`DCGM_FI_DEV_FABRIC_HEALTH_MASK` carries NVML's `healthMask` from `nvmlGpuFabricInfo_v2_t` / `nvmlGpuFabricInfo_v3_t`
(`nvmlDeviceGetGpuFabricInfoV`; the `NVML_GPU_FABRIC_HEALTH_MASK_*` defines in `nvml.h`, [NVML API
reference](https://docs.nvidia.com/deploy/nvml-api/)). Four 2-bit fields:

| Bits | Shift | Field | 0 | 1 | 2 |
|---|---|---|---|---|---|
| 1–0 | 0 | degraded bandwidth | not supported | TRUE | FALSE |
| 3–2 | 2 | route recovery in progress | not supported | TRUE | FALSE |
| 5–4 | 4 | route unhealthy | not supported | TRUE | FALSE |
| 7–6 | 6 | access timeout recovery | not supported | TRUE | FALSE |

So `170` (`0b10101010`) is all FALSE: healthy. `169` (`0b10101001`) is degraded bandwidth. `0` is every field not
supported. A field value of 3 is not defined and is reported as a problem. **Any bit above bit 7 is reported as
"unknown bits set (value)"** and makes the verdict unknown (unless a known field already says degraded): newer drivers
define further fields there (nvidia-smi shows one as `Incorrect Configuration`), and this does not guess their layout.
The decoder is `decodeHealthMask` in `src/fabric.mjs`, with its own tests.

**Reported raw, not decoded:** `DCGM_FI_DEV_FABRIC_HEALTH_SUMMARY` and `DCGM_FI_DEV_FABRIC_MANAGER_STATUS`. The
dcgm-exporter release notes name the summary field without its values, and we could not verify the enum values of
either from a document; they are passed through as `healthSummaryRaw` and `fabricManagerStatusRaw` and never change a
verdict. NVSwitch fatal errors (`DCGM_FI_DEV_SXID_FATAL_ERROR`, named `DCGM_FI_DEV_NVSWITCH_FATAL_ERRORS` before DCGM
4.7) are per switch, not per GPU, and are not read here.

## Verdicts

| Verdict | When | Severity |
|---|---|---|
| `healthy` | State `Completed`, Status `Success`, no health field TRUE. From a scrape alone: the mask decodes with no field TRUE (registration is not known from the mask) | none |
| `degraded` | Bandwidth `Degraded` or Route Unhealthy TRUE | **error** |
| | Route Recovery in progress or Access Timeout Recovery TRUE only: the fabric is recovering | warning |
| `not-registered` | State `Not Started` or `In Progress`, or `Completed` with a Status other than `Success` | **error** |
| `unknown` | A state this does not know, unknown mask bits, an undefined field value, mask `0` on a GPU that has a clique, or a scrape with only raw fields | warning |
| `not-applicable` | State `Not Supported` / `N/A`, no Fabric section, or mask `0` with no clique or cluster: not an NVLink-fabric GPU. Not a failure, and left out of the usable share | none |

Unknown is not healthy: it says the fabric health of that GPU could not be read.

## NVLink domains

A domain is a **ClusterUUID + CliqueId**. A registered GPU belongs to the domain it reports. A GPU that is not
registered reports no usable IDs (often a zero UUID and clique 0), so it is counted in the one domain its host's other
GPUs report (`domainFrom: "host"`); otherwise it is in no domain (`summary.unassigned`). For each domain: GPUs, how many
are healthy, its hosts, and which GPUs are not healthy and why.

| Rule | Severity | When |
|---|---|---|
| `host-split` | **error** | A host's GPUs report more than one domain: a partition inside the host |
| `cluster-split` | warning | One ClusterUUID with GPUs in several CliqueIds: the rack is split into partitions, and a job cannot use NVLink across them. Deliberate NVLink partitions look the same, hence a warning; with `--expect 72` each part is also short |
| `domain-short` | **error** | With `--expect N`: a domain with fewer than N GPUs (hosts not given, trays out, GPUs the driver no longer sees) |
| `domain-over` | warning | With `--expect N`: more than N GPUs (two racks with the same IDs, or the wrong N) |
| `source-conflict` | warning | nvidia-smi and the mask disagree on a GPU |
| `unrecognized-field` | info | Fabric fields this does not read |
| `skipped-file` | info | Files in a directory that are neither format |

## Suggested actions

Each failing finding names gpu-health's own action kinds, with their mode from the config's policy (`auto`, `approve`,
`never`). They are **text only**: `fabric` never queues, approves or runs anything. To act, a person goes through the
usual queue (`gpu-health actions …`) and its approvals.

| Finding | Suggested |
|---|---|
| `bandwidth-degraded`, `route-unhealthy` | `avoid-large-jobs` (keep large synchronous jobs off it), then the link ladder `ladder.link` (default `fabric-restart` → `node-reboot` → `rma`) |
| `not-registered` | the link ladder; for `In Progress`, re-check first |
| `route-recovery`, `access-timeout-recovery` | re-check; the link ladder if it persists |
| `host-split`, `cluster-split` | the first step of the link ladder, after checking the partition configuration |

## Output

Text: a table with one row per GPU (host, index, UUID, state, status, clique, cluster, the four health fields, the
verdict and the mask), each domain, the findings worst first, and the fleet line:

```
fleet: 26 of 32 NVLink-fabric GPUs (81.3%) fully usable on the fabric; 3 degraded, 1 not registered, 2 unknown; 2 not applicable (no NVLink fabric)
```

`--json` prints one object:

```json
{
 "kind": "gpu-health.fabric",
 "summary": { "hosts": 9, "gpus": 34, "applicable": 32, "healthy": 26, "degraded": 3, "notRegistered": 1, "unknown": 2, "notApplicable": 2,
              "usableShare": 0.8125, "domains": 3, "unassigned": 0, "splitClusters": 1, "splitHosts": 1, "shortDomains": 3, "expect": 72,
              "errors": 8, "warnings": 3, "infos": 1, "ok": false },
 "inputs": [{ "file": "…", "kind": "nvidia-smi", "host": "gb-a03", "hostFrom": "file name", "gpus": 4 }],
 "gpus": [{ "host": "gb-a04", "index": 2, "uuid": "GPU-…", "pci": "00000018:01:00.0", "sku": "NVIDIA GB200", "sources": ["nvidia-smi"],
            "state": "Completed", "status": "Success", "cliqueId": "32766", "clusterUuid": "1f2e3d4c-…",
            "health": { "degradedBandwidth": true, "routeRecoveryInProgress": false, "routeUnhealthy": false, "accessTimeoutRecovery": false },
            "healthMask": null, "healthSummaryRaw": null, "fabricManagerStatusRaw": null, "unrecognized": {},
            "verdict": "degraded", "severity": "error", "reasons": ["degraded bandwidth"], "notes": [], "domain": "1f2e3d4c-…/32766", "domainFrom": "reported" }],
 "domains": [{ "id": "1f2e3d4c-…/32766", "clusterUuid": "…", "cliqueId": "32766", "gpus": 24, "healthy": 18, "hosts": ["…"],
               "notHealthy": [{ "host": "gb-a04", "gpu": 2, "uuid": "…", "verdict": "degraded", "why": "degraded bandwidth" }],
               "split": false, "expect": 72, "short": true, "missing": 48 }],
 "findings": [{ "severity": "error", "rule": "bandwidth-degraded", "host": "gb-a04", "gpu": 2, "uuid": "…", "domain": "…", "message": "…", "fix": "…",
                "actions": [{ "kind": "avoid-large-jobs", "mode": "approve" }, { "kind": "fabric-restart", "mode": "approve" }], "url": "…" }]
}
```

In the health fields `true` is TRUE (the problem is present), `false` is FALSE, `null` is not supported or not
reported.

**Exit codes:** as with `metrics-lint` and `collectors`, the findings are reported and the exit is 0 by default.
`--fail` exits 3 when any GPU is degraded or not registered, or any finding is an error (a host split, a short
domain under `--expect`): `summary.ok` is false exactly then. Unknown and not-applicable GPUs and warnings alone (a
cluster split) never fail. Usage errors exit 2.

## Limits

- **Tested on hand-written fixtures only** (`examples/fabric/`), written from the `nvidia-smi -q` Fabric section
  and the NVML mask layout above; not yet on a real GB200 / GB300 rack's output. Field spellings differ between driver
  releases; unknown ones are reported, not dropped silently.
- **A snapshot.** Registration `In Progress` right after boot is normal for a while; re-run before acting.
- **The ClusterUUID + CliqueId pair is taken as the domain.** Deliberate NVLink partitions are reported as a split
  (a warning); compare with the partition plan.
- **Registration from a scrape alone is unknown:** the fabric manager status is raw, so a scrape-only GPU is judged on
  its health mask. Give `nvidia-smi -q` for the registration state.
- The text table shortens UUIDs; `--json` has them in full.
