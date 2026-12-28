# DRA pool status: the control plane's own count, per pool and driver

`fleetops dra-pools` reads what Kubernetes itself counts for each Dynamic Resource Allocation (DRA) resource pool and
checks it against the GPUs the fleet's inventory sees on each node.

## Why

With DRA, a GPU can be claimed only if its driver publishes it in a ResourceSlice, and a pool is usable only when all
of its slices are published. Since Kubernetes 1.36, a `ResourcePoolStatusRequest`
([KEP-5677](https://www.kubernetes.dev/resources/keps/5677/), alpha, feature gate `DRAResourcePoolStatus`) asks
kube-controller-manager to count every pool of one driver. For each pool it reports `totalDevices`,
`allocatedDevices`, `availableDevices` and `unavailableDevices` (from device taints since 1.37). It also reports a
`validationError` when the pool is incomplete, and the `partitionSummary` and `shareableSummary`. The status is
written once: to refresh it, delete the request and create it again. Completed requests are deleted after an hour.

That count only covers what the drivers published. A GPU the driver never published is not in it: one that fell off
the bus, one that failed to initialise, or one that came back after the kubelet plugin started. Such a GPU is
idle capacity that no DRA tool shows. The fleet's inventory does see it (nvidia-smi, amd-smi, and the device
exporters fleetops imports).

`fleetops dra` and `dra-health` compute their views from ResourceSlices and claims. `dra-pools` reads the control
plane's own answer, for every driver at once (NVIDIA, AMD, Intel, Google TPU and others), and adds the GPUs nobody
published.

## Use

```bash
# once per cluster: write one request per driver, apply it, wait, read it back
fleetops dra-pools --emit pools-requests.yaml --driver gpu.nvidia.com,gpu.amd.com
# (or: kubectl get resourceslices -o json > slices.json; fleetops dra-pools slices.json --emit pools-requests.yaml)
kubectl apply -f pools-requests.yaml
kubectl wait --for=condition=Complete resourcepoolstatusrequest/aiinfra-pools-gpu-nvidia-com --timeout=30s
kubectl get resourcepoolstatusrequests -o json > pools.json

fleetops dra-pools pools.json                          # the control plane's view, findings worst first
fleetops dra-pools pools.json --store fleet-data       # and each node's inventory against what its pools publish
fleetops dra-pools pools.json --store fleet-data --fail --json
```

`--emit FILE` writes one `ResourcePoolStatusRequest` (`resource.k8s.io/v1alpha3`) per driver, with `spec.limit`
1000 (the maximum). The drivers come from `--driver`, from ResourceSlices in the input, and from the requests given.
It writes a file and applies nothing. Creating a request needs RBAC on `resourcepoolstatusrequests`, and no default
ClusterRole grants it.

## Findings

Worst first, each with one action. `--fail` exits 3 on a high (or critical) finding.

| id | severity | when |
|---|---|---|
| `devices-missing` | high | with `--store`: a node's latest inventory has more GPUs of the driver's vendor than its pools publish (a pool that is already incomplete is not counted twice) |
| `pool-incomplete` | high | a pool has a `validationError` (for example `PoolIncomplete: …`): the scheduler sees only some of its slices |
| `request-failed` | high | the request's condition is `Failed` (`CalculationFailed`): nothing covers that driver |
| `devices-unavailable` | high / warning | a pool has unavailable (tainted) devices; high when all of them are. `fleetops dra-health` says which taint and why |
| `truncated` | warning | `poolCount` is more than the pools listed: `spec.limit` cut the list, so totals undercount. Past 1000 pools, split by `spec.poolName` |
| `request-invalid` | warning | a request with no `spec.driver` |
| `request-pending` | note | no `Complete` or `Failed` condition yet (for example `WaitingForPools`) |
| `stale-snapshot` | note | the request was created more than `--max-age` (default 1h) before the report time (`--at`, default the newest request) |
| `node-without-pool` | note | with `--store`: inventory nodes with GPUs in no pool of their vendor's driver. Listed only when that driver's request covers all pools and is not truncated. Fine for device-plugin nodes or nodes outside the cluster |

When several requests cover the same driver (and `poolName`), the newest one is used and the others are listed as
`superseded`.

## Output

`--json` gives `{"draPools": {...}}`, kind `fleetops.dra-pools`, with:

- `verdict`: `action-needed`, `warnings` or `ok`;
- `counts`, `at`, `scope` and `superseded`;
- `requests`: name, driver, poolName, limit, created, state, reason, poolCount and the number of pools listed;
- `drivers`: per driver, pools, nodes, total, allocated, available, unavailable, incomplete, partitions summed by
  attribute and type, and shareable fully or partly available devices;
- `pools`: per pool as the controller wrote it;
- `findings`;
- `checks`: `inventory` (`checked` or `not checked`), `nodesInInventory`, `missing` and `unpooled`.

Exit codes: 0, or 3 with `--fail` and a high finding. A flag it can't use is exit 2. An unreadable file, no request
in the input, or a missing store is exit 1.

## Limits

- The API is alpha (since 1.36) and may change before beta. The field names follow the KEP, and the KEP and the
  Kubernetes docs disagree on whether events are emitted. Events are not read here.
- The counts are a snapshot taken when the controller answered. They are never updated, and the controller writes no
  status while a pool is incomplete until its retries run out.
- Inventory GPUs are matched to a driver by vendor, through the driver's domain (`nvidia.com`, `amd.com`,
  `intel.com`, `google.com`). Other drivers are reported but not compared. Partitions (MIG) can make a pool publish
  more devices than the node has GPUs, so only fewer devices than GPUs is flagged.
- Pools are matched to nodes by `nodeName`. Network-attached pools with no node are counted, not compared.

See also [DRA-HEALTH.md](DRA-HEALTH.md) (taints and device health against the fleet's evidence).
