# MIG-enabled GPUs

On a GPU in MIG mode, pods hold GPU instances, not the GPU. dcgm-exporter "publishes metrics for both the entire GPU as
well as individual MIG devices (or GPU instances)" and, in Kubernetes, "reporting must occur at the GPU instance level"
([NVIDIA's dcgm-exporter guide](https://docs.nvidia.com/datacenter/cloud-native/gpu-telemetry/latest/dcgm-exporter.html)).
In its example output the GPU's own series (temperature, power, clocks, framebuffer) have no instance label, and the
instance series (profiling activity, XID) add `GPU_I_PROFILE` and `GPU_I_ID` while keeping the physical GPU's `gpu` and
`UUID`:

```
DCGM_FI_PROF_GR_ENGINE_ACTIVE{gpu="0",UUID="GPU-…",device="nvidia0",modelName="A100-SXM4-40GB",GPU_I_PROFILE="1g.5gb",GPU_I_ID="13",…} 0.000000
```

## What changed in how gpu-health reads it

Before, every instance series wrote the same fields of one GPU: the last instance in the scrape set the GPU's tensor,
SM and HBM activity and its pod. A 7-way split A100 read as whatever instance came last, so the idle, oversized and
right-size findings, and job attribution, were about one slice presented as the whole GPU.

Now `gpu-health` reads a MIG GPU as one device (so GPU counts, health and risk are unchanged) and keeps each instance
apart under it:

```json
{ "node": "mig-node-1", "gpu": "0", "tempC": 41, "powerW": 92.5, "memUsedGB": 20, "faults": [],
  "mig": [ { "id": "2", "profile": "3g.20gb", "job": "chat-5f2", "tensor": 0.42, "sm": 0.77, "dram": 0.55 },
           { "id": "5", "profile": "2g.10gb", "tensor": 0 },
           { "id": "13", "profile": "1g.5gb", "job": "embed-7d9", "tensor": 0.01, "sm": 0.01, "dram": 0.02 } ] }
```

- The GPU's own readings (temperature, power, memory, ECC, row remapping, PCIe, NVLink) stay on the GPU.
- Instance readings and the pod stay on the instance. The GPU gets no activity or pod from any instance, so whole-GPU
  efficiency checks don't run on it rather than run on one slice's numbers.
- An XID on an instance series is a fault of the GPU (listed once) and stays listed on the instance it came from.
- `GPU_CI_ID` series (compute-instance-scoped fields, added in dcgm-exporter 4.8.4) go under their GPU instance's
  `computeInstances` and don't overwrite the instance's own readings.
- A DCGM blank on an instance series is no reading, as on a GPU.

Only NVIDIA's profile reads these labels. To read other labels, or to turn it off for a collector that already splits
instances into devices, set `ingest.mappings.nvidia.mig` in the config:
`{ "instance": "GPU_I_ID", "profile": "GPU_I_PROFILE", "computeInstance": "GPU_CI_ID" }`, or `null`.

## The MIG section of the report

When the samples in the window carry instances (from `--prom` exporter text, a `watch` scrape, or JSON lines that
carry `mig`), `gpu-health analyze` prints a MIG line, adds `mig` to its `--json` output and to `analysis.json`, and a "MIG instances"
section to the Markdown and HTML reports: one row per instance (profile, pods, mean tensor, SM and HBM bandwidth
activity) and these findings.

| Rule | Severity | When |
|---|---|---|
| `idle-instance` | warning | An instance held a pod for at least `efficiency.idleAlertMin` minutes with mean tensor activity below `efficiency.idleTensor` and mean HBM bandwidth below `efficiency.idleDram`: the idle-allocated test gpu-health applies to whole GPUs, on the slice the pod holds. |
| `unused-instance` | info | An instance that no sample in the window shows a pod on: carved out and holding nothing. |
| `layout-changed` | warning | The set of instances (id → profile) on a GPU differs between two samples. From [dcgm-exporter 4.8.4](https://github.com/NVIDIA/dcgm-exporter/releases) the exporter needs a restart after MIG instances are created or removed on a live GPU, so check that the exporter pod restarted after the change. |
| `no-instance-data` | warning | A GPU showed instances earlier in the window and its later samples carry none: the exporter stopped publishing instance series (restart, MIG turned off, a changed collector list). |

```
$ gpu-health analyze --samples mig.jsonl
…
MIG: 3 GPU instances on 1 GPU · 2 held a pod · 1 idle · 1 unused
  idle-instance     MIG instance 13 (1g.5gb) on mig-node-1/0 is held by embed-7d9 and idle: tensor 1.0%, HBM bandwidth 2.0% on average over 19 min.

$ gpu-health analyze --samples mig.jsonl --json | jq '.mig.findings[] | {rule, key, message}'
{ "rule": "idle-instance", "key": "mig-node-1/0/13",
  "message": "MIG instance 13 (1g.5gb) on mig-node-1/0 is held by embed-7d9 and idle: tensor 1.0%, HBM bandwidth 2.0% on average over 19 min." }
```

## Capacity now

The summary's `capacity` counts the instances on each GPU's **last sample** of the window: how many are free (no pod
holds them) and how many are held, by profile. It is a snapshot, not an average, so a slice that was busy an hour ago
and is free now counts as free. A GPU whose last sample has no instance series is left out; its `no-instance-data`
finding says why. The CLI prints it on the MIG line:

```
MIG capacity now: 2 free of 4 instances on 2 GPUs (2 with a free one) · free by profile: 2g.10gb 1, 3g.20gb 1
```

This does not say how many more instances of a profile would fit: that depends on the GPU's MIG placement rules,
which the exporter does not report. It counts the slices that exist and are free.

## Limits

- Instance activity is the instance's own profiling readings as the exporter reports them; nothing is scaled to the
  whole GPU, and no GPU-level utilization is derived from the instances.
- Which fields the exporter publishes per instance depends on the exporter, the driver and the collector list; a field
  that only comes per GPU stays on the GPU.
- fleetops' own ingest
  and `aiinfra enterprise maintenance` (which refuses MIG snapshots) are unchanged.
- `layout-changed` says when the layout changed in the samples; it can't see the exporter pod's restart time. Compare it
  with `kubectl get pod -o wide` on the node.
