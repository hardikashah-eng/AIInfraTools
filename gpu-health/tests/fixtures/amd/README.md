# AMD Instinct exporter fixtures

Scrapes in the shape AMD's [device-metrics-exporter](https://instinct.docs.amd.com/projects/device-metrics-exporter/en/main/configuration/metricslist.html)
documents: its metric names and its labels (`card_model`, `gpu_compute_partition_type`, `gpu_id`, `gpu_partition_id`,
`hostname`, `serial_number`). The values are made up; no real host or serial number is in them.

| File | What it is |
|---|---|
| `mi300x-spx.prom` | 8 × MI300X in SPX (mode written lower-case, as the exporter's own example does). GPU 5 runs hot and spends 37% of the interval in socket-thermal violation (12% HBM-thermal); GPU 2 is held by its package power limit (PPT 40%) but not thermally; GPU 7 is idle; GPUs 0-3 carry a pod. |
| `mi300x-cpx.prom` | One MI300X in CPX: eight logical GPUs, `gpu_id` 8-15, partitions 0-7. Partition 0 carries the mode, socket power and the violations; partitions 1-7 report mode and serial `NA`, power 0 and no violations. |
| `mi300x-dpx-shared-id.prom` | One MI300X in DPX from an exporter that keeps the physical `gpu_id` (3) for both partitions. |
| `mi355x-spx.prom` | 8 × MI355X in SPX (288 GB). GPU 1 has 4 corrected and 1 uncorrectable ECC errors. |
