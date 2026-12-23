# NVSentinel coverage: which GPU nodes are actually watched

[NVSentinel](https://github.com/NVIDIA/NVSentinel) finds GPU faults through its GPU health monitor, a DaemonSet that
reads DCGM on every GPU node. When the monitor isn't watching a node, NVSentinel raises nothing for it. Nothing else
reports that either: no event, no alert, and the node stays Ready. The faults on it simply never arrive.
`fleetops nvsentinel-coverage` reads what Kubernetes already knows and says, per GPU node, whether it is watched.

```bash
kubectl get nodes -o json > nodes.json
kubectl get pods -A -o json > pods.json          # optional: checks the monitor pods themselves
fleetops nvsentinel-coverage nodes.json pods.json
```

The example in [examples/nvsentinel](../examples/nvsentinel) has six GPU nodes. Three are blind (16 of 36 GPUs,
44%), one is at risk, one is partly watched and one is fully watched.

## What it checks

| id | severity | when | source |
|---|---|---|---|
| `monitor-paused` | critical | `nvidia.com/gpu.deploy.client` is anything but `true` (or absent). The GPU health monitor and metadata collector run only where it is `true` or absent. A driver upgrade sets it to `paused-for-driver-upgrade`, a MIG change to `paused-for-mig-change`, and NVSentinel's janitor sets it to `false` during a GPU reset. A value left behind after the work finished leaves the node unwatched | [v1.28.0](https://github.com/NVIDIA/NVSentinel/releases/tag/v1.28.0), [v1.31.0](https://github.com/NVIDIA/NVSentinel/releases/tag/v1.31.0) |
| `monitor-missing` | high | with pods: no GPU health monitor pod is scheduled on the node (its nodeSelector, tolerations or the node's taints keep it off) | |
| `monitor-not-ready` | high | with pods: the node's monitor pod is not Running and Ready (restarts are counted) | |
| `dcgm3` | high after 30 Nov 2026, warning before | DCGM 3.x, from `nvsentinel.dgxc.nvidia.com/dcgm.version=3.x` or a DCGM or dcgm-exporter image on the node. NVSentinel v1.31.0 deprecated the GPU health monitor's DCGM 3.x support for removal on 30 November 2026. A release without that support detects no faults on the node. Upgrade DCGM to 4.x first (`global.dcgm.mode` in the chart) | [v1.31.0](https://github.com/NVIDIA/NVSentinel/releases/tag/v1.31.0) |
| `nvlink-ber-unwatched` | warning | an NVLink GPU on DCGM 4.7.0 or later, from the DCGM or dcgm-exporter image. DCGM 4.7.0 removed the NVLink BER health and diagnostic checks, and NVSentinel v1.27.0 suppresses their codes by default, so NVLink bit-error degradation is not raised. Watch the NVLink error counters dcgm-exporter exports instead | [v1.27.0](https://github.com/NVIDIA/NVSentinel/releases/tag/v1.27.0) |
| `operand-paused` | warning | the GPU Operator's `nvidia.com/gpu.deploy.dcgm` or `nvidia.com/gpu.deploy.dcgm-exporter` label is anything but `true`: no DCGM host engine, or no DCGM metrics, on that node | [GPU Operator](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/index.html) |
| `no-dcgm-label` | note | other GPU nodes carry `nvsentinel.dgxc.nvidia.com/dcgm.version` and this one does not: the metadata collector hasn't labelled it, so a DCGM 3.x there is not visible | |
| `no-monitor-pods` | note | pods were given but none matches the monitor (`gpu-health-monitor` in a pod or container name; `--monitor REGEX` to change it). The per-node pod checks are skipped rather than reporting every node as missing | |

**Status per node:** `blind` if the monitor is paused, missing or not ready; `at-risk` if the node runs DCGM 3.x;
`partial` for NVLink without BER checks, or a GPU Operator DCGM operand that is paused; `watched` when the pods confirm
the monitor runs; and `unverified` when nothing is wrong but no pods were given. A GPU node has
`nvidia.com/gpu.present=true`, an `nvidia.com/gpu` capacity, or the `nvidia.com/gpu.count` label. Its GPU count comes
from the capacity, or from that label when the capacity is missing or 0: a device plugin paused for a driver upgrade
leaves `nvidia.com/gpu` at 0, and MIG's mixed strategy advertises `nvidia.com/mig-*` instead, so a paused node's GPUs
are still counted as blind.

## Output

`--json` writes `nvsentinelCoverage`:
- `at`, and `checks` (`pods`: `checked`, `no-monitor-pods` or `not-given`; `dcgmLabels`; the removal date and
  whether it has passed);
- `totals`: GPU nodes, GPUs, nodes per status, blind GPUs and `blindShare`;
- `nodes[]` (`node`, `gpus`, `product`, `status`, the client label, DCGM, the monitor pods, `cordoned`);
- `findings[]` worst first, each with `severity`, `id`, `node`, `gpus`, `message`, `action` and `source`.

The findings import into the store's findings like the other commands' (`fleetops data import findings`), so
`aiinfra query` can ask which nodes are blind alongside everything else.

`--at T` sets the date compared with the DCGM 3.x removal (default: now).

## Limits

- **NVLink products.** NVLink is inferred from the GPU Feature Discovery product name: SXM, NVL, HGX and Grace parts,
  plus the SXM-only names GFD gives without "SXM" (H100 80GB HBM3, H200, H800, B200, B300). PCIe parts are excluded.
- **DCGM version.** The DCGM version for the NVLink check comes from a DCGM or dcgm-exporter image on the node
  (dcgm-exporter tags lead with DCGM's version). NVSentinel's own label carries only the major version.
- **Which release drops DCGM 3.x.** The release that removes DCGM 3.x support isn't named in the notes read here, only
  the date. The finding says the date has passed and doesn't claim the running NVSentinel has already dropped it.
- **Embedded monitors.** A monitor embedded in another pod is found only if its pod or container name matches
  `--monitor`.
