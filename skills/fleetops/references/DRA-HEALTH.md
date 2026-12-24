# DRA device health: what Kubernetes says against what the fleet knows

With Dynamic Resource Allocation, Kubernetes has its own opinion of each GPU:

- **Device taints.** A DRA driver can taint a device it publishes in a ResourceSlice (`spec.devices[].taints`). The
  NVIDIA DRA driver taints a GPU on a fatal XID (`gpu.nvidia.com/xid=<code>:NoSchedule`) and when it is lost
  (`gpu.nvidia.com/gpu-lost:NoSchedule`), marks non-fatal XIDs and unmonitored GPUs with effect `None`, never uses
  `NoExecute`, and never clears a taint until its kubelet plugin restarts.
- **DeviceTaintRules** (`resource.k8s.io/v1`, stable in Kubernetes 1.37). People and controllers taint devices by
  driver, pool and device name. `NoSchedule` keeps new claims off; `NoExecute` also evicts the pods using the device;
  `None` is a dry run, and the rule's `EvictionInProgress` condition says what `NoExecute` would evict.
- **Tolerations** on a claim's requests let it use, and stay on, a tainted device.
- **Health in pod status.** Since 1.36 the kubelet reports device health in
  `status.containerStatuses[].allocatedResourcesStatus` by default: `Healthy`, `Unhealthy` or `Unknown` (no update
  for 30 seconds), per resource ID.

The fleet has its own view: gpu-health's states (quarantined, remediate, diagnose, RMA), NVSentinel's open faults,
fatal XIDs and GPUs off the bus in the kernel log, DCGM's fault codes. The two drift. Pods keep running on a device
Kubernetes calls Unhealthy, because nothing evicts them. A GPU gpu-health quarantined has no taint, so the scheduler
keeps placing claims on it. A GPU fixed last week still carries the driver's taint, so it sits idle.

`fleetops dra-health` reads both and says where they disagree.

```bash
kubectl get resourceslices,resourceclaims,devicetaintrules,pods -A -o json > dra.json
fleetops dra-health dra.json                                  # what Kubernetes says, on its own
fleetops dra-health dra.json --store fleet-data --emit rules.yaml   # against the fleet's evidence
fleetops dra-health dra.json --store fleet-data --json
```

`deviceclasses` can be in the same file; `fleetops dra` reads the same export. Without `--store`, the evidence check
is reported as `not checked`, never as a pass.

## Findings

Worst first, each with one action. Every action goes through the tool that already gates it: gpu-health's approvals
for a drain, `fleetops qualify` before a GPU goes back into service.

| Finding | Severity | What it means |
| --- | --- | --- |
| `unhealthy-in-use` | critical | A running pod holds a device the kubelet reports `Unhealthy` (with the driver's message, such as "fatal XID 79 reported by NVML"). A status entry whose resource ID matches no published device is reported too, never dropped. Action: drain through gpu-health's approvals, or checkpoint and requeue a Job first. |
| `noexecute-tolerated` | critical | A `NoExecute` taint (the driver's or a rule's) on a device a running pod's claim tolerates: the eviction controller leaves it alone. |
| `eviction-stuck` | critical | A DeviceTaintRule has had `EvictionInProgress=True` for longer than `--stuck` (default 10 minutes), or a driver's `NoExecute` taint is older than that and an intolerant pod still runs. Names the pods it waits on. Inside `--stuck` it is a note, `eviction-in-progress`. |
| `evidence-untainted` | high | With `--store`: the fleet's evidence says the GPU is faulty, but it has no `NoSchedule` or `NoExecute` taint, so new claims can land on it. Its MIG partitions are checked too. |
| `stranded` | warning | A `NoSchedule` or `NoExecute` taint on a device nothing holds and (with `--store`) no evidence points at: idle capacity. For the NVIDIA driver's taints the action is to verify the GPU and restart the kubelet plugin, since the driver never clears its own taints. |
| `health-unknown` | warning | Health `Unknown`, or the driver's `gpu.nvidia.com/unmonitored` taint: nothing is watching those devices. |
| `device-condition` | warning | A claim's `status.devices[].conditions` reports a device not ready or failed. |
| `advisory-taint`, `dry-run-rule`, `tolerates-all` | note | `None`-effect taints (non-fatal XIDs), DeviceTaintRules still in dry run with what they would evict, and claims with an empty toleration that tolerate every taint. |

The totals count GPUs and partitions, tainted devices by effect, devices reported Unhealthy and Unknown, pods
affected, GPUs stranded and faulty GPUs without a taint.

## Evidence from the store

With `--store`, a DRA device resolves to the store's GPU by UUID (through inventory), by PCI address, or by node and
index, so a kernel log that names only a PCI address and an NVSentinel event that names only a UUID both count. The
evidence, over `--lookback` (default 24 h):

- gpu-health's latest state of the GPU, when it is quarantined, remediate, diagnose or RMA;
- NVSentinel faults still open: not cleared by a later healthy event (by the same rules as `fleetops impact`) and not
  marked remediated;
- hard device-class logs (fatal XIDs, a GPU off the bus, ECC);
- the fault codes on the latest DCGM sample.

A log or fault older than gpu-health's latest return to service on that GPU no longer counts.

## The DeviceTaintRules it writes

For each faulty GPU without a taint (and each of its untainted partitions), `--emit FILE` writes a DeviceTaintRule
(`--json` carries them in `rules`):

```yaml
# node-a/gpu-2 (GPU-…): gpu-health quarantined; no NoSchedule or NoExecute taint, so new claims can land on it
# Effect None is a dry run: the rule's status (EvictionInProgress) says which pods NoExecute would evict.
# Then set effect: NoSchedule to keep new claims off the device, or NoExecute to also evict what runs there.
apiVersion: resource.k8s.io/v1
kind: DeviceTaintRule
metadata:
  name: aiinfra-unhealthy-node-a-gpu-2
  labels:
    app.kubernetes.io/managed-by: aiinfra
  annotations:
    aiinfra.dev/evidence: gpu-health quarantined
spec:
  deviceSelector:
    driver: gpu.nvidia.com
    pool: node-a
    device: gpu-2
  taint:
    key: aiinfra.dev/unhealthy
    value: gpu-health
    effect: None
```

Effect `None` follows the upstream dry-run pattern: apply it, read its status, then change the effect. fleetops
applies nothing. Over MCP, `fleetops dra-health` runs through `run_command` and only reads.

## Limits

- It reads a snapshot. `--at` sets the moment for the stuck-eviction checks; by default it is the newest timestamp in
  the input.
- `--at` takes a time (ISO, a date or epoch seconds), `--lookback` a duration above 0 and `--stuck` a duration
  (`90s`, `10m`, `6h`, `2d`; `--stuck 0` calls every eviction in progress stuck). Any other value, or the flag with no
  value, is a usage error (exit 2) naming the flag, not a report on the default.
- Health comes from the kubelet's pod status, which needs the `ResourceHealthStatus` gate (on by default from 1.36)
  and a driver that reports health. The NVIDIA driver reports it with its `NVMLDeviceHealthCheck` gate.
- Partitions inherit their GPU's evidence; the GPU's own taint does not cover its partitions in DRA, so they are
  checked one by one.
- Claims whose pods are not in the export are listed as holders, but cannot be checked for running.

Upstream: [device taints and tolerations](https://kubernetes.io/docs/concepts/resource-management/dynamic-resource-allocation/device-taints/),
[DeviceTaintRule v1](https://kubernetes.io/docs/reference/kubernetes-api/resource/device-taint-rule-v1/),
[DRA observability](https://kubernetes.io/docs/concepts/resource-management/dynamic-resource-allocation/dra-observability/),
[NVIDIA DRA driver GPU health checking](https://dra-driver-nvidia-gpu.sigs.k8s.io/docs/guides/gpu-health-checking/).
