# gpu-health on AMD Instinct MI300X and MI355X: throttling, socket power, compute partitions

Date: 2026-12-13 · Area: gpu-health (vendor kit) · Status: draft PR

## Problem

AIInfraTools' pitch is one honest view across every accelerator vendor. On AMD, the newest and most common
non-NVIDIA inference GPUs (MI300X, MI325X, MI355X), gpu-health had three gaps:

1. **Throttling was blind.** The coverage table said "AMD: no throttle reasons". AMD's device-metrics-exporter has
   reported the share of time in each thermal violation on MI300-series since its MI3xx metric set, so a thermally
   limited MI300X looked healthy while serving slower.
2. **Socket power was missing.** MI3xx exporters report `gpu_package_power`; only `gpu_power_usage` was mapped.
3. **Compute partitions were misread.** An MI300X in CPX mode is eight logical GPUs. The exporter reports socket power
   and the violations on partition 0 only; partitions 1-7 report **0 W** ("no per-XCD power sensor") and no
   violations. gpu-health took the 0 W as a reading: seven "GPUs" at 0 W under load, peers grouped by power with them,
   and power-normalized comparisons skewed. An exporter that keeps the physical `gpu_id` for every partition would
   also have had all partitions merged into one device.

## Goal and competitive gap

- [NVIDIA Fleet Intelligence](https://developer.nvidia.com/blog/introducing-nvidia-fleet-intelligence-for-real-time-gpu-fleet-visibility-and-optimization/)
  is free and good, but NVIDIA-only (Vera Rubin, Blackwell, Hopper) with a cloud backend.
- [AMD Enterprise AI Suite](https://rocm.blogs.amd.com/artificial-intelligence/enterprise-ai-suite/README.html) is
  AMD-only.
- [Datadog GPU Monitoring](https://docs.datadoghq.com/gpu_monitoring/) builds on NVIDIA's DCGM.

None of them gives one health model in which an MI300X in CPX and an H200 are judged by the same checks. The
roadmap's vendor kit asks for exactly that: each chip's telemetry, faults and blind spots, with contract tests.

Sources for the metric and label names: AMD's
[device-metrics-exporter metric list](https://instinct.docs.amd.com/projects/device-metrics-exporter/en/main/configuration/metricslist.html)
and the [amd-smi partitioning guide](https://rocm.docs.amd.com/projects/amdsmi/en/docs-10.2.0/conceptual/partition.html).

## Goals

- Run the throttling check on AMD MI3xx, from thermal violation residency.
- Read socket power on MI3xx.
- Treat each compute partition as a device (as the ROCm runtime does), and never read a secondary partition's
  placeholder 0 W as a measurement.
- Fixtures in the exporter's documented shape, as contract tests.

## Non-goals

- Rolling partitions up into a physical GPU. The exporter's numbering of `gpu_id` across partitions is not documented
  well enough to do it without guessing; the partition id and mode are carried so it can be done later.
- A PCIe replay or PPT (power cap) signal: both are reported, neither has a calibrated threshold yet.
- MI200 and older, and guest VMs: their exporters lack the violation percentages; throttling stays blind there, and
  the docs say so.

## Design

```mermaid
flowchart LR
  E[device-metrics-exporter scrape] --> P[parsePrometheus]
  P --> M{mapping}
  M -->|gpu_violation_*_thermal_*_percentage| T[throttle = max / 100]
  M -->|gpu_package_power, gpu_power_usage| W[powerW]
  M -->|gpu_partition_id, gpu_compute_partition_type| K[device key node/gpu#partition]
  K --> C{same gpu_id, several partitions?}
  C -->|yes| R[gpu = gpu.partition]
  K --> S{partition != 0?}
  S -->|yes| D[drop deviceWide fields: powerW, throttle]
  T & W & R & D --> H[assessHealth, coverage]
```

- `mapping.fields` entries gain a `max` aggregation: several series per device, the largest kept. Four thermal
  violation series map to `throttle` with `max`, so the share is the worst cause, not their sum (they overlap in time).
- PPT residency is deliberately unmapped: being held at a power cap is configuration, not a thermal fault.
- `mapping.partition = { id, mode, deviceWide }` (AMD only). Ingest keys devices by `node/gpu#partition`, records
  `partition` and `partitionMode` (upper-cased; `NA` is not a mode), renames to `gpu.partition` when one `gpu_id`
  has several partitions, and deletes `deviceWide` fields on partitions other than 0.
- Checks are unchanged. The throttle check (`throttleBusy` over busy samples) now gets AMD data; coverage reports
  power and throttle as blind on secondary partitions, which is what they are.

## Alternatives

- **Keep the 0 W and filter later in each check.** Every consumer (peers, efficiency, maintenance) would need to know
  about partitions. Absent-not-zero at ingest is the rule the rest of gpu-health already follows.
- **Sum the violation percentages.** Causes overlap; a sum can exceed 100%.
- **Map PPT to `powerBrake`.** NVIDIA's power brake is an external emergency signal; PPT is the normal power cap.
  Conflating them would raise power-brake signals on every capped fleet.

## Testing

`gpu-health/tests/amd-mi3xx.test.mjs` on four fixtures (`tests/fixtures/amd/`):

- MI300X SPX: eight devices, socket power, throttle 0.37 from the worse of socket (37%) and HBM (12%) thermal; the
  PPT-capped GPU has throttle 0; mode label lower-case in the source, upper-cased in the sample.
- MI300X CPX: eight devices `8`-`15`; partition 0 has 610 W and the mode; partitions 1-7 have no power, no throttle,
  no mode, 24 GB each.
- MI300X DPX with a shared `gpu_id`: devices `3.0` and `3.1`, never merged.
- MI355X: 288 GB; an uncorrectable ECC count quarantines GPU 1 and no other (end to end through `assessHealth`).
- A thermally limited MI300X raises the `throttle` signal; the PPT-capped one does not.
- Coverage: AMD now covers throttling; row remap still blind.
- Older AMD exporters and NVIDIA text are unchanged; a non-numeric partition id is ignored.
- The vendor-kit contract test accepts the new aggregation.

## Risks

- Fixture values are illustrative; names and labels are from AMD's documentation, not a captured scrape. A real
  MI300X/MI355X scrape should be added to `validation/` when one is available.
- If an exporter version reports violations on every partition, they are still dropped on secondaries: conservative,
  partition 0 carries the GPU's value.
- Label names can be overridden per site under `ingest.mappings.amd`, as for every vendor.
