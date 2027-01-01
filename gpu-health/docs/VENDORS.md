# Vendors

gpu-health works on NVIDIA and AMD GPUs, Intel Gaudi devices, SambaNova RDUs, AWS Trainium and Inferentia (Neuron devices), Huawei Ascend NPUs and Google Cloud TPUs, and in a mixed fleet of them. Everything after ingest runs on normalized samples and vendor-neutral fault classes. A vendor is a profile in `src/vendors.mjs`, and you can add or change one in the config file without touching the code.

Try it: `node tools/gpu-health.mjs demo --mixed` builds an AMD, SambaNova and Cloud TPU fleet with one planted fault on each.

## What each vendor gives you

| | NVIDIA | AMD | Intel Gaudi | SambaNova | AWS Neuron (Trainium, Inferentia) | Cloud TPU |
|---|---|---|---|---|---|---|
| Vendor key | `nvidia` | `amd` | `gaudi` | `sambanova` | `neuron` | `tpu` |
| Device kind | `gpu` | `gpu` | `hpu` | `rdu` | `neuron` | `tpu` |
| Telemetry | dcgm-exporter (`--prom`, `watch`) | device-metrics-exporter (`--prom`, `watch`) | Gaudi Prometheus metric exporter, port 41611 (`--prom`, `watch`) | hardware-monitoring exporter (`--prom`, `watch`) | `neuron-monitor \| neuron-monitor-prometheus.py`, or the Neuron Monitor container on EKS (`--prom`, `watch`) | `tools/tpu-collect.py` → JSONL (`--samples`) |
| Fault codes | XIDs, read from the exporter | RAS events, as fault results | pending HBM rows from the exporter; driver and hl-smi events as fault results | Runtime / SNFM fault types, as fault results | hardware execution errors from the exporter; device and EC2 events as fault results | Chip and runtime events, as fault results |
| Device reset | `nvidia-smi -r` | `amd-smi reset --gpureset` | a person, with hl-smi (pending rows are replaced at reset) | a person, with SNFM or SambaNova support | none: AWS owns the hardware | none: the provider owns the hardware |
| Repair ladder | per fault class | per fault class | per fault class, no `repartition` | per fault class, no `config-reset` | stop and start the instance, then replace it and open a support case | restart or recreate the TPU VM, then a support case |

### Blind spots

The health checks that need a field a vendor doesn't report don't run for its devices. The report's **Telemetry coverage** table, and `coverage` in `--json` output, list for each vendor the checks that run and the ones that are blind. With the default metric sets:

- **AMD:** no row-remap counters. Throttling is seen on MI300-series and later on bare metal, from the exporter's thermal violation residency; on a guest VM, and on MI200 and older, throttling is blind too. In a partitioned GPU (DPX, QPX, CPX), power and throttling are the GPU's and are read on partition 0 only, so the other partitions count as blind for them.
- **SambaNova:** per-tile activity and clocks only, plus a node-level fault count. No per-RDU temperature, power, ECC or memory use.
- **Intel Gaudi:** one utilization figure (no matrix-engine and TPC split), so `tensor` is device activity. No throttle reasons. PCIe link width but no max width, so a device is compared with its same-SKU peers (below). NIC ports report up or down, not error counters, so `interconnect` is blind; send port-down events as `gaudi_nic_port_down` fault results.
- **AWS Neuron:** NeuronCore utilization, runtime memory, ECC events (HBM and SRAM, corrected and uncorrected) and hardware execution errors. No temperature, power, clocks, PCIe or NeuronLink counters.
- **Huawei Ascend:** AI Core utilization (so `tensor` is that figure), HBM use and total on 910-class chips, temperature, power and the chip's error code. No ECC counters, throttle reasons, PCIe width or HCCS/RoCE link counters are read yet, and 310P cards (DDR, not HBM) have no memory figures. Error codes are not classified: each one is a soft fault of the default class until your config's `faults` names it.
- **Cloud TPU:** libtpu reports TensorCore utilization, duty cycle and HBM use. No temperature, power, ECC or link counters.

Cover the blind spots with what does work everywhere: fault events, silent-data-corruption checks from the training loop, benchmark probes (`--probes`) and regular diags. Missing telemetry is still fail-closed for every vendor: a device that stops reporting is quarantined, and a field that used to report and stops is a `telemetry` signal.

## Setup by vendor

**NVIDIA and AMD.** Point `--prom` or `watch --scrape` at the exporters. The vendor is detected from the metric names; `--vendor` forces it.

**NVIDIA, legacy or canonical DCGM names.** DCGM 4.6.0 and 4.7.0 gave most fields a canonical name and kept the old ones as deprecated aliases ([release notes](https://docs.nvidia.com/datacenter/dcgm/latest/release-notes/changelog.html)). The NVIDIA profile reads both names of each field it maps, with the same unit and scale (`DCGM_FI_DEV_POWER_USAGE` or `DCGM_FI_DEV_BOARD_POWER_WATTS` → `powerW`, `DCGM_FI_PROF_PIPE_TENSOR_ACTIVE` or `DCGM_FI_PROF_TENSOR_UTIL_RATIO` → `tensor` …; the table is `src/dcgm-canonical.mjs`). XIDs are read from `DCGM_FI_DEV_XID_ERRORS` only, and `DCGM_FI_DEV_GPU_UTIL_RATIO` (a different field from `DCGM_FI_DEV_GPU_UTIL`, 0.0–1.0) is not treated as an alias. [`gpu-health collectors`](COLLECTORS.md) shows which names a collector list uses.

**AMD Instinct MI300X, MI325X, MI355X.** AMD's device-metrics-exporter reports, on MI300-series and later, socket power (`gpu_package_power`) and the share of each interval spent in a violation. The thermal ones (`gpu_violation_socket_thermal_residency_percentage`, `…_hbm_thermal_…`, `…_vr_thermal_…`, `…_processor_hot_…`, 0-100) become `throttle`, the largest of them, so the throttling check runs on AMD as on NVIDIA. Package-power residency (`…_ppt_…`) is left out: a power cap doing its job is not a thermal limit. The percentage series are bare-metal only; under a hypervisor the throttle check stays blind.

A GPU split into compute partitions (SPX, DPX, QPX, CPX; `gpu_partition_id`, `gpu_compute_partition_type`) shows up as one device per partition, as the ROCm runtime sees it: an MI300X in CPX is eight devices with 24 GB each. Each sample carries `partition` and `partitionMode`. Socket power and the violations belong to the whole GPU and the exporter reports them on partition 0 only; the other partitions report 0 W, which is a placeholder, not a reading, so gpu-health drops it and leaves the field absent. When an exporter keeps the physical `gpu_id` for every partition, each partition becomes `gpu.partition` (`3.0`, `3.1`) rather than being merged. A GPU reset or a repartition acts on every partition of the GPU at once; check the workloads on all of them first. Fixtures in the exporter's shape are in `tests/fixtures/amd/`.

**SambaNova.** Scrape the SambaNova exporter from the hardware-monitoring stack. Per-tile activity (`sambanova_tile_aload_percent`, `sambanova_tile_exec_percent`) is averaged per RDU into `tensor` and `sm`. `sambanova_platform_fault_count` is per node. When it rises, every RDU on that node becomes suspect until a deep diag or SNFM shows which one failed. Send the fault types from SNFM or the runtime logs as fault results:

```json
{ "t": 1763550000, "kind": "fault", "node": "sn-01", "gpu": "2", "code": "FTYPE_RDU_REMOVED", "detail": "SNFM: RDU removed" }
```

`FTYPE_RDU_REMOVED` and `FTYPE_RDU_INIT` quarantine the RDU; `FTYPE_RDU_RESET` makes it suspect.

**Intel Gaudi.** Scrape Intel's Gaudi Prometheus metric exporter (the Gaudi base operator runs it as a DaemonSet on port 41611). The `habanalabs_*` series are detected by name. Utilization (%) becomes `sm` and `tensor`; memory bytes, on-chip temperature, power (mW), SoC clocks and PCIe link width map to the usual fields. `habanalabs_pending_rows_with_single_bit_ecc_errors` and `…_double_bit_…` count HBM rows waiting to be replaced at the next reset, and become `eccSbeTotal` and `eccDbeTotal`; `habanalabs_pending_rows_state` becomes `remapPending`. A new double-bit row quarantines the device and the first repair offered is a device reset, which a person does with hl-smi. The exporter reports the current PCIe link width and no max width ([metric list, 1.24.3](https://docs.habana.ai/en/latest/Orchestration/Prometheus_Metric_Exporter.html)), so the PCIe check compares each device with its peers: the widest width at least two devices of the same vendor and SKU reached under load (utilization over 20%). A device below it for most of its busy samples is suspect (`x8 where same-SKU peers train to x16`). With fewer than two devices reporting, nothing is compared and coverage lists `pcie` as blind; a SKU whose devices all trained down looks normal. The same rule applies to any exporter that sends a width without a max. Tested on exporter-shaped text, not yet on a Gaudi node. Send driver and hl-smi events as fault results: `gaudi_device_unavailable`, `gaudi_hbm_uncorrectable`, `gaudi_firmware_error` and `gaudi_heartbeat_lost` quarantine; `gaudi_hbm_correctable` and `gaudi_nic_port_down` make the device suspect. The label names (`Hostname`, `device`, `ModelName`) are the ones the exporter is known to use, each with fallbacks; if yours differ, override them under `ingest.mappings.gaudi` in the config.

**AWS Neuron (Trainium, Inferentia).** Run `neuron-monitor | neuron-monitor-prometheus.py --port 8000` on each instance, or the Neuron Monitor container on EKS, and scrape it. `neuroncore_utilization_ratio` is per NeuronCore and averaged per device. When the series carry only a `neuroncore` label, set how many cores make a device and gpu-health folds them (Trainium2: 8, Trainium1: 2):

```json
{ "ingest": { "mappings": { "neuron": { "fold": { "label": "neuroncore", "per": 8 } } } } }
```

`hardware_ecc_events_total` carries the kind in `event_type`: `mem_ecc_*` and `sram_ecc_*` corrected events add up to `eccSbeTotal`, uncorrected ones to `eccDbeTotal`. `execution_errors_total{error_type="hardware"}` is the instance's own fault counter (`faultCountTotal`): when it rises, every Neuron device on the instance is suspect until a check shows which one. Model and numerical errors are left out of it. AWS owns the hardware, so there is no device reset: the ladder is to stop and start the instance (the `aws` platform's `aws ec2 reboot-instances`, or EKS node auto repair), then to mark it unhealthy so its Auto Scaling group replaces it. Fault results: `neuron_device_unhealthy` and `neuron_hardware_error` quarantine, `neuron_runtime_error` and `neuron_numerical_error` make the device suspect, and `ec2_scheduled_event` is ignored (planned maintenance is not a device fault).

A mapping key can name one label value, `metric{label=value}`, which is how the Neuron ECC kinds are told apart; use the same form in your own `ingest.mappings` for any exporter that puts the kind of event in a label.

**Cloud TPU.** Run the collector on each TPU VM. It reads libtpu's monitoring API, the same source as `tpu-info`:

```bash
pip install libtpu
python3 tools/tpu-collect.py --sku v5p --out /var/lib/gpu-health/tpu-samples.jsonl     # every 60 s
node tools/gpu-health.mjs analyze --samples /var/lib/gpu-health/tpu-samples.jsonl --jobs jobs.json
```

Send chip and runtime events as fault results with the codes `tpu_chip_unhealthy` (quarantine), `tpu_runtime_error` (suspect) or `tpu_maintenance` (ignored: planned host maintenance is not a device fault).

## Fault events

Any vendor's faults can come in as results, in the `--results` file:

```json
{ "t": EPOCH, "kind": "fault", "node": "n1", "gpu": "3", "code": "xid79" }
{ "t": EPOCH, "kind": "fault", "job": "train-llm", "rank": 13, "code": "ras_uncorrectable" }
```

Use this for faults that live in logs rather than metrics: XIDs from `dmesg`, AMD RAS events, SNFM output, TPU events. A fault code resolves in this order:

1. `faults` in your config, which overrides every vendor;
2. the device's vendor profile;
3. any vendor profile, for JSONL samples without a `vendor`.

An unknown code makes the device suspect.

## Changing or adding a vendor

Everything in a profile can be overridden under `vendors` in the config file, which is deep-merged over the defaults:

```json
{ "vendors": {
    "amd": { "executors": { "gpu-reset": [["ssh", "{node}", "sudo", "/opt/site/amd-reset.sh", "{gpu}"]] } },
    "sambanova": { "faults": { "FTYPE_RDU_RESET": { "class": "firmware", "severity": "hard" } } } } }
```

A new vendor needs a `mapping` from its exporter to the sample fields, or a collector that writes JSONL samples, plus its fault codes and the actions it can't do. Here `acme` and its metric names are placeholders:

```json
{ "vendors": { "acme": {
    "name": "Acme", "kind": "npu", "detect": "^acme_",
    "mapping": { "node": ["instance"], "gpu": ["device"], "sku": ["model"], "defaultSku": "ACME-1",
                 "fields": { "acme_core_busy_percent": ["sm", 0.01], "acme_matrix_busy_percent": ["tensor", 0.01],
                             "acme_hbm_used_bytes": ["memUsedGB", 1e-9], "acme_temp_celsius": ["tempC", 1] } },
    "faults": { "ACME_DEVICE_LOST": { "class": "bus", "severity": "hard" } },
    "executors": { "gpu-reset": { "webhook": "Reset the device with acme-cli on the host." } },
    "unsupported": ["config-reset", "repartition"] } } }
```

Profile fields:

| Field | Meaning |
|---|---|
| `name`, `kind` | Display name; device kind (`gpu`, `tpu`, `rdu`, …) used in messages and the coverage table |
| `detect` | Regex (string) that recognizes the exporter text; `null` when the vendor's samples come as JSONL |
| `mapping` | `node`, `gpu`, `sku`, `job`: label names to try, in order. `defaultSku`: used when no label has one. `fields`: metric → `[sampleField, scale, agg?]`, where `agg` is `"mean"` (several series per device, averaged) or `"node"` (one series per node, copied to every device on it). `fault` / `faultPrefix`: a metric whose value is a fault code. `tensorFrom`: a field that stands in for tensor activity |
| `faults` | Fault code → `{ class, severity }`, with severity `hard`, `soft` or `ignore` |
| `executors` | Action kind → argv templates, `"webhook"`, or `{ "webhook": "what a person should do" }`. Kinds not listed use the global `executors` |
| `unsupported` | Action kinds this platform can't do. They are never proposed and are skipped on the repair ladder |
| `ladder` | Repair steps by fault class, overriding the global `ladder`; `default` applies to every class |

**Huawei Ascend (910, 910B, 910C; 310P).** Deploy MindCluster's NPU-Exporter (a DaemonSet on Kubernetes, container port 8082 by default) and scrape it; on Huawei Cloud CCE, turn it on in the CCE AI Suite (Ascend NPU) add-on. Series starting `npu_chip_info_` mark the text as Ascend. The chip is the `id` label, the SKU is `model_name` (e.g. `910B3`) and the pod is `pod_name`. Memory comes in MB. `npu_chip_info_error_code` above 0 becomes the fault `ascend_err_<code>`; name the codes you see in `faults` to give them a class and severity:

```json
{ "faults": { "ascend_err_2149842945": { "class": "ecc", "severity": "hard" } } }
```

Sources: [MindCluster Prometheus Metrics API](https://www.hiascend.com/document/detail/en/mindcluster/730/clustersched/schedulingug/dlug_api_004.html), [Huawei Cloud CCE NPU Metrics](https://support.huaweicloud.com/intl/en-us/usermanual-cce/cce_10_0970.html). Check the names against the NPU-Exporter version you run.

## Not covered yet

- **Failure domains.** A TPU slice, an NVSwitch tray or a SambaNova XRDU can take several devices down together. Health and risk are per device today; rolling them up to the unit that fails or gets scheduled is the next step.
- **Label names.** Kubernetes labels and taints still use the `gpu-health.aiinfra/gpu-{n}` names on every vendor, so existing scheduler rules keep working.
- **Vendor diag suites.** `run-diag` creates one diag Job for every vendor. Point its image at a wrapper that runs DCGM diag, RVS/AGFHC or the vendor's own checks.
