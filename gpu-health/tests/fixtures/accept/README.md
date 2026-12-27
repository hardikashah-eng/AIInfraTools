# Node acceptance fixtures (synthetic)

Made-up outputs of the commands `gpu-health accept plan` lists, one directory per node, for `gpu-health accept check`
(see [ACCEPTANCE.md](../../../docs/ACCEPTANCE.md)). **Every file is synthetic**: no real host, serial number, GUID or
measurement is in them. They are written in the output formats the vendors document where they document one (the RVS
user guide's result-line templates, DCGM's JSON example keys, NVIDIA's `ibstat` example); where no document shows the
format (the nccl-tests table, RVS MEM and IET result lines, the DCGM JSON wrapper), they follow the layout the tools print
as we understand it, which ACCEPTANCE.md says.

| Node | What it is | Verdict (with `thresholds.json`) |
|---|---|---|
| `h100-node-pass` | 8 × H100 80GB HBM3; DCGM level 3 and 4 all Pass; nccl-tests peak busbw 397.6 GB/s; 8 NDR (400 Gb/s) InfiniBand ports up plus one 200 Gb/s Ethernet port; no XIDs | pass (without the config: incomplete, no NVIDIA busbw number) |
| `h100-node-fail` | the same node with DCGM's memory test failing on GPU 3 (row remap failed), XID 48 and 63 on that GPU, and `mlx5_5` Down / Polling with one `link_downed` during the runs | fail: diag, burn-in, ib-ports, kernel-log |
| `mi300x-node-pass` | 8 × MI300X; RVS GPUP, PEQT, PBQT, GST, IET, MEM met; rccl-tests peak busbw 337.7 GB/s; 8 × 400 Gb/s RoCE ports; 2 TiB host memory; the boot arguments AMD's guide asks for | pass |
| `mi300x-node-fail` | the same node with rccl-tests at 251.8 GB/s (below AMD's 304 GB/s) and 1,843 symbol errors on `mlx5_2` during the runs | fail: collective (ib-errors warns) |

`thresholds.json` sets example values for what no vendor publishes: an H100 / H200 busbw floor of 360 GB/s (80% of the
catalog's 450 GB/s per-direction NVLink figure), 400 Gb/s ports, and `mlx5_0` to `mlx5_7` as the compute HCAs. They are
an operator's choice for the demo, not vendor numbers.
