# coldstart: how fast each site can add a replica, and what it costs to be faster

Scale-up time decides how much of a burst you drop, queue or send to an API, and in a hybrid fleet it differs by
site by an order of magnitude. On-prem, nodes are up and the weights can sit on local NVMe; at a neocloud, the node
has to be provisioned, the image pulled and 70–700 GB of weights fetched before the engine even starts profiling and
capturing CUDA graphs. Teams find their real numbers during an incident. This command breaks the time to serve into
its stages at each site, for each way of keeping capacity ready, and picks the cheapest way that meets a target.

```bash
aiinfra inference coldstart --sites sites.yaml --model llama33-70b --ready-within 120
```

## Ways of being ready

| Option | What is kept | Time to serve |
|---|---|---|
| `cold` | nothing | node + image + weights from the object store (streamed into HBM, or downloaded then loaded) + engine start |
| `peer` | a replica running at the site | node + image + weights from the peer over the fabric + engine start |
| `prestaged` | weights on the node's local NVMe | NVMe → HBM + engine start (the node must persist: on-prem, or a cloud node kept up) |
| `warm-node` | a node up, image pulled, weights in host memory | host → HBM over PCIe + engine start |
| `sleeping` | an engine asleep (vLLM sleep mode, level 1: weights in host memory, GPUs held) | host → HBM + wake-up |
| `hot` | a standby replica | none |

Standing cost per month, for `--standby` replicas' worth: prestaged weights at `storage_per_gb_month` (plus the node
in the cloud); a warm node's hours in the cloud (on-prem, the node is paid for and its GPUs stay free for other
work); a sleeping or hot replica's GPU-hours at `gpu_hour`. Give on-prem sites an amortized `gpu_hour`, or GPUs held
idle look free.

## Site fields and defaults

| Field | Default | Meaning |
|---|---|---|
| `kind` | cloud | `onprem` sites have nodes up and images cached |
| `gpus` | 1 | GPUs per replica (PCIe bandwidth adds up across them) |
| `gpu_hour` | 0 | price or amortized cost per GPU-hour |
| `node_ready_s` | 180 | provision, boot and join (cloud) |
| `image_gb`, `registry_gbps`, `image_cached` | 12, 1, false | the serving image and how fast it pulls |
| `object_store_gbps` | 2 | weights from S3, GCS or an on-prem store, per node |
| `streaming` | true | the loader streams from the object store into HBM (Run:ai Model Streamer, fastsafetensors); false: download, then load |
| `peer_gbps` | 0 | weights from a running replica at the site (0: no peer path) |
| `nvme_gbps`, `pcie_gbps` | 6, 25 | local NVMe read; host-to-device per GPU |
| `init_s`, `wake_s` | 60, 3 | engine start (profiling, CUDA graphs, compilation) and sleep-mode wake-up |
| `storage_per_gb_month` | 0.08 | prestaged weights |

Bandwidths are GB/s. A field left out or blank takes its default. A value the plan can't use stops the command with
exit 2 naming the site and the field: `kind` other than `onprem` or `cloud`, `gpus` that isn't a whole number of 1 or
more, a bandwidth other than `peer_gbps` that isn't more than 0, a negative time, size or price, or `image_cached` /
`streaming` other than true or false (`yes`, `no`, `on` and `off` are read as YAML 1.1 reads them). A quoted number
(`"240"`) is read as the number. Weight bytes come from the Inference Sizer's catalog at the model's precision (`--wprec` to
change it), or from `--weights-gb` for a model the catalog doesn't have.

## Reading the result

Per site, every option's time and where it goes, the standing cost, and the pick: the cheapest option within the
target (ties to the faster). The line under it names the stage that dominates a cold start, which is where to spend:
node provisioning dominates in most clouds (a warm pool, or capacity reservations, fix it), weights dominate on-prem
(NVMe staging or a peer path fix it), and engine start is left when both are solved (a compile cache, fewer CUDA graph
sizes, or sleep mode).

## Limits

Stages are added, not overlapped, except a streaming loader overlapping fetch and load. Bandwidths are what one node
gets; when many nodes start at once from the same store, divide. Engine start depends on the engine version, the
model and flags: measure it once per site (the time from container start to the first `/health` 200 minus the
weight load) and put it in `init_s`.
