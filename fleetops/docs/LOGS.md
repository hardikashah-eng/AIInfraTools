# One log view, every line tied to its GPU

When a GPU fails, each source that saw it names it differently:

| Source | Names the GPU by | Example |
|---|---|---|
| kernel log | PCI address | `NVRM: Xid (PCI:0000:38:00): 79, GPU has fallen off the bus` |
| NVSentinel, DRA | UUID | `GPU-a172… quarantined` |
| DCGM exporter, gpu-health | node and index | `gpu-a17 GPU 2: xid79, ECC DBE +1, row remap pending` |
| NCCL and PyTorch output | node and rank | `NCCL WARN … unhandled cuda error`, a watchdog timeout |
| Kubernetes events | pod and node | `Back-off restarting failed container`, `NodeNotReady` |
| NIC counters, changes | node and port | `mlx5_2/1 link down`, `driver 550 → 560` |

Joining these by hand, during an incident, is what turns a 5-minute diagnosis into an hour. `fleetops logs` merges them into one time-ordered view. Every line carries the same identity: node, GPU index, UUID, and the pods and jobs that held that GPU **at that moment**.

```bash
fleetops logs gpu-a17/2 --around 2026-12-09T03:00Z --window 1h    # or GPU-UUID, gpu-a17, pod:NAME, job:NAME, pool:NAME
fleetops logs pod:llama-train-3 --html incident.html               # the same, as one page with a lane per GPU
fleetops logs --files dmesg.log events.json nvsentinel.jsonl gpu-a17.nvidia-smi-q.txt train.log   # no store needed
aiinfra logs …                                                      # the same from the umbrella CLI
```

```
10 hard event(s) from kernel, nvsentinel, exporter:nvidia, port, app-log, scheduler, gpu-health, check. First: 2026-12-09T03:00:00Z xid79 on gpu-a17 GPU 2 GPU-a1720000… (held by train/llama-train-3).
Workloads on the affected GPUs from then: train/llama-train-3, serving/chat-1.

2026-12-09T03:00:00Z  hard  kernel             gpu-a17 GPU 2 GPU-a1720000…        xid79  NVRM: Xid (PCI:0000:38:00): 79, …  [train/llama-train-3]  (GPU from PCI address)
2026-12-09T03:00:05Z  hard  nvsentinel         gpu-a17 GPU 2 GPU-a1720000…        xid79  GPU has fallen off the bus  [train/llama-train-3]  (GPU from UUID)
2026-12-09T03:00:10Z  hard  exporter:nvidia    gpu-a17 GPU 2 GPU-a1720000…        ecc_dbe  uncorrectable ECC +1  [train/llama-train-3]
2026-12-09T03:00:30Z  hard  port               gpu-a17                            mlx5_2/1: linkDowned  linkDowned +1  [train/llama-train-3, serving/chat-1]
2026-12-09T03:00:40Z  hard  app-log            gpu-a17                            cuda_error  CUDA error: unspecified launch failure  […]
2026-12-09T03:00:45Z  hard  scheduler          gpu-a17                            job failed  cause device  […]
2026-12-09T03:01:00Z  hard  gpu-health         gpu-a17 GPU 2 GPU-a1720000…        healthy→quarantined  xid79  [train/llama-train-3]
```

## How a line gets its GPU

| Evidence | Resolved through |
|---|---|
| PCI address (kernel, AER, NVSentinel `PCI`) | the node's inventory (`nvidia-smi -q`, `amd-smi static`, DRA ResourceSlices) |
| UUID (NVSentinel, DRA, Kubernetes device plugin) | inventory UUIDs, MIG devices included |
| index (DCGM, gpu-health, checks) | as given |
| pod (Kubernetes events, DCGM pod labels) | placements: pods, DRA claims (devices by UUID), Slurm |

The **held by** column comes from placements live at the line's time. A GPU line lists who held that GPU. A node line (a NIC, a kernel OOM, a NotReady) lists everyone with GPUs on that node then. DCGM's pod label stands in for ±10 minutes when no placement names the GPU.

Device samples become events only when something appears: a fault code the first time it shows, uncorrectable ECC as it grows, a pending row remap as it starts. Port records become events when an error counter grows between two records. Changes and failed jobs are always shown. Informational lines (NCCL versions, for example) show with `--severity all`.

## Raw files, no store

`--files` recognizes each file by its content: kernel logs (`journalctl -k`, syslog), NCCL, RCCL and PyTorch output, NVSentinel events, `kubectl get events|pods|nodes -o json`, DRA lists, `nvidia-smi -q`, DCGM `/metrics`, `ethtool -S`, and any other source `fleetops data import auto` knows. Inventory is read first, so PCI addresses and UUIDs in the logs resolve. A file that doesn't name its host (`nvidia-smi -q`, a job log without host prefixes) takes the node from its file name when the name contains a node the other files mention, or the only node they mention. Otherwise pass `--node`. Nothing is written: the files go into a throwaway store.

`tools/collect.sh` gathers exactly these files from a node, and `fleetops data import bundle` loads a bundle into a store, for a view that keeps growing.

## Output

- Text, colored by severity on a terminal (`NO_COLOR` turns it off).
- `--json`: `{ target, story, events: [{ t, source, kind, node, gpu, uuid, pci, severity, code, msg, who, resolvedBy }] }`.
- `--html FILE`: one self-contained page (no network access, events rendered as text). It has a lane per GPU on a shared time axis; clicking a mark jumps to its line. Filters cover severity, source, node and free text.
- `--source kernel,nvsentinel` keeps some sources. `--severity hard` keeps only hard events. `--limit N` keeps the last N (N a whole number, 1 or more).
- A `--from`, `--to` or `--around` that is not a time, a `--since` or `--window` that is not a duration (`90s`, `30m`, `6h`, `2d`), or a `--limit` that is not a count is a usage error: exit 2 with the flag named, nothing on stdout.
- In the MCP catalog as read-only (`fleetops logs`).
