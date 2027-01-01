// Vendors: what each accelerator family reports, what its fault codes mean, and what can be done about a bad device.
//
// Everything after ingest works on normalized samples and vendor-neutral fault classes, so adding a vendor means
// adding a profile here (or under `vendors` in the config file), not changing the health or risk logic.
//
// A profile has:
//   name, kind         display name; device kind: gpu | tpu | rdu | …
//   detect             regex (as a string) that recognizes the vendor's exporter text; null = no exporter (JSONL only)
//   mapping            exporter metric → normalized sample field (see ingest.mjs). Each field entry is
//                      [field, scale, agg?] where agg is 'mean' (several series per device, e.g. per tile, averaged),
//                      'max' (several series per device, the largest kept: one throttle share from several causes)
//                      or 'node' (one series per node, copied to every device on it). A key may name one label value,
//                      `metric{label=value}`, for exporters that put the kind of event in a label (Neuron's ECC events).
//                      fold: { label, per } turns a per-core label into a device id (core ÷ per), when `per` is set
//                      partition: { id, mode, deviceWide } for GPUs split into logical partitions (AMD's DPX, QPX,
//                      CPX): the labels naming the partition and the mode, and the fields only the primary partition
//                      (id 0) reports. A secondary partition's value for them is a placeholder (0, or nothing), so it
//                      is dropped: absent, never zero
//   faults             native fault code → { class, severity: hard | soft | ignore }
//   executors          action kind → argv templates, 'webhook', or { webhook: 'what a person should do' }
//   unsupported        action kinds that don't exist on this platform (never proposed; skipped on the repair ladder)
//   ladder             repair steps by fault class, overriding the global ladder (`default` applies to every class)
//
// Metric names follow each vendor's published exporter. Check them against the versions you run and override any of
// them in the config file.

import { platformProfile } from './platforms.mjs';
import { withCanonical } from './dcgm-canonical.mjs';

export const VENDORS = {
  nvidia: {
    name: 'NVIDIA', kind: 'gpu',
    detect: 'DCGM_FI_',
    mapping: {
      node: ['Hostname', 'hostname', 'instance'], gpu: ['gpu', 'device'], sku: ['modelName'], job: ['pod', 'exported_pod'],
      // each legacy DCGM name and its DCGM 4.6/4.7 canonical name (DCGM_FI_DEV_GPU_TEMP and DCGM_FI_DEV_GPU_TEMP_CELSIUS…)
      // read the same, so a collector list that moved to the canonical names keeps every check (src/dcgm-canonical.mjs)
      fields: withCanonical({
        DCGM_FI_PROF_PIPE_TENSOR_ACTIVE: ['tensor', 1], DCGM_FI_PROF_SM_ACTIVE: ['sm', 1], DCGM_FI_PROF_DRAM_ACTIVE: ['dram', 1],
        DCGM_FI_DEV_FB_USED: ['memUsedGB', 1 / 1024], DCGM_FI_DEV_FB_TOTAL: ['memTotalGB', 1 / 1024],
        DCGM_FI_DEV_SM_CLOCK: ['clockMHz', 1], DCGM_FI_DEV_MAX_SM_CLOCK: ['maxClockMHz', 1], DCGM_FI_DEV_GPU_TEMP: ['tempC', 1], DCGM_FI_DEV_POWER_USAGE: ['powerW', 1], DCGM_FI_DEV_POWER_MGMT_LIMIT: ['powerLimitW', 1], DCGM_FI_DEV_ENFORCED_POWER_LIMIT: ['powerLimitW', 1],
        DCGM_FI_DEV_MEMORY_TEMP: ['memTempC', 1],
        DCGM_FI_DEV_CLOCKS_EVENT_REASONS: ['clockReasons', 1], DCGM_FI_DEV_CLOCK_THROTTLE_REASONS: ['clockReasons', 1], // bitmask, decoded in ingest
        DCGM_FI_DEV_ECC_SBE_AGG_TOTAL: ['eccSbeTotal', 1], DCGM_FI_DEV_ECC_DBE_AGG_TOTAL: ['eccDbeTotal', 1],
        DCGM_FI_DEV_ROW_REMAP_PENDING: ['remapPending', 1], DCGM_FI_DEV_ROW_REMAP_FAILURE: ['remapFailed', 1],
        DCGM_FI_DEV_CORRECTABLE_REMAPPED_ROWS: ['remapUsed', 1],
        DCGM_FI_DEV_PCIE_LINK_WIDTH: ['pcieWidth', 1], DCGM_FI_DEV_PCIE_MAX_LINK_WIDTH: ['pcieWidthMax', 1],
        DCGM_FI_DEV_PCIE_LINK_GEN: ['pcieGen', 1], DCGM_FI_DEV_PCIE_MAX_LINK_GEN: ['pcieGenMax', 1],
        DCGM_FI_DEV_NVLINK_CRC_FLIT_ERROR_COUNT_TOTAL: ['linkErrTotal', 1],
      }),
      fault: 'DCGM_FI_DEV_XID_ERRORS', faultPrefix: 'xid', // value = last XID seen in the interval (0 = none)
    },
    faults: {
      xid48: { class: 'ecc', severity: 'hard' }, xid64: { class: 'ecc', severity: 'hard' }, xid95: { class: 'ecc', severity: 'hard' },
      xid94: { class: 'ecc', severity: 'hard' }, xid63: { class: 'ecc', severity: 'soft' }, xid92: { class: 'ecc', severity: 'soft' },
      xid79: { class: 'bus', severity: 'hard' }, xid74: { class: 'link', severity: 'hard' }, xid145: { class: 'link', severity: 'hard' },
      xid119: { class: 'firmware', severity: 'hard' }, xid120: { class: 'firmware', severity: 'hard' },
      xid13: { class: 'app', severity: 'ignore' }, xid31: { class: 'app', severity: 'ignore' }, xid43: { class: 'app', severity: 'ignore' },
      xid109: { class: 'app', severity: 'soft' }, // can be a driver issue: confirm with a diag
    },
    executors: {}, // the global defaults are written for NVIDIA
    unsupported: [],
  },

  amd: {
    name: 'AMD', kind: 'gpu',
    detect: '^gpu_(gfx_activity|used_vram|junction_temperature|umc_activity)',
    mapping: {
      node: ['hostname', 'Hostname', 'instance'], gpu: ['gpu_id', 'gpu'], sku: ['card_model', 'card_series'], job: ['pod'],
      fields: {
        gpu_gfx_activity: ['sm', 0.01], gpu_umc_activity: ['dram', 0.01],
        gpu_used_vram: ['memUsedGB', 1 / 1024], gpu_total_vram: ['memTotalGB', 1 / 1024],
        gpu_clock: ['clockMHz', 1], gpu_junction_temperature: ['tempC', 1], gpu_memory_temperature: ['memTempC', 1], gpu_power_usage: ['powerW', 1],
        // MI3xx: socket power (the same sensor; guest VMs have neither)
        gpu_package_power: ['powerW', 1],
        gpu_ecc_correct_total: ['eccSbeTotal', 1], gpu_ecc_uncorrect_total: ['eccDbeTotal', 1],
        // MI3xx, bare metal: the share of time in each thermal violation (0-100), as the throttle share; the largest
        // cause wins. Package-power (PPT) residency is a power cap doing its job, not a thermal limit, so it is left out.
        gpu_violation_socket_thermal_residency_percentage: ['throttle', 0.01, 'max'],
        gpu_violation_hbm_thermal_residency_percentage: ['throttle', 0.01, 'max'],
        gpu_violation_vr_thermal_residency_percentage: ['throttle', 0.01, 'max'],
        gpu_violation_processor_hot_residency_percentage: ['throttle', 0.01, 'max'],
        // On MI300-series and later the XGMI health field isn't evaluated; link faults show up as RAS errors on the XGMI_WAFL block.
        gpu_ecc_correct_xgmi_wafl: ['linkErrTotal', 1], gpu_ecc_uncorrect_xgmi_wafl: ['linkUeTotal', 1],
        pcie_speed: ['pcieGen', 1], pcie_max_speed: ['pcieGenMax', 1],
      },
      // No separate matrix-core counter in the default set: GFX activity stands in for tensor activity.
      tensorFrom: 'sm',
      // MI300X/MI355X compute partitions (SPX, DPX, QPX, CPX): socket power and the thermal violations are reported on
      // partition 0 only; the others report 0 or nothing (device-metrics-exporter's metric list)
      partition: { id: 'gpu_partition_id', mode: 'gpu_compute_partition_type', deviceWide: ['powerW', 'throttle'] },
      fault: null,
    },
    faults: { ras_uncorrectable: { class: 'ecc', severity: 'hard' }, ras_correctable: { class: 'ecc', severity: 'soft' } },
    executors: {
      'gpu-reset': [['ssh', '{node}', 'sudo', 'amd-smi', 'reset', '--gpureset', '--gpu', '{gpu}']],
      'config-reset': { webhook: 'Reset clocks and power limits to defaults with amd-smi on the node.' },
      // power cap in watts (amd-smi set --power-cap; older ROCm: rocm-smi --setpoweroverdrive)
      'power-cap': [['ssh', '{node}', 'sudo', 'amd-smi', 'set', '--gpu', '{gpu}', '--power-cap', '{watts}']],
      'power-cap-node': [['ssh', '{node}', 'sudo', 'amd-smi', 'set', '--gpu', 'all', '--power-cap', '{watts}']],
    },
    unsupported: [],
  },

  sambanova: {
    name: 'SambaNova', kind: 'rdu',
    detect: '^sambanova_',
    // SambaNova's hardware-monitoring exporter reports per tile; tiles are averaged per RDU. The platform fault count is
    // per node, so an increase marks every RDU on the node suspect until a deep diag or SNFM says which one it was.
    mapping: {
      node: ['instance'], gpu: ['rdu'], sku: ['model'], defaultSku: 'RDU', job: ['pod'],
      fields: {
        sambanova_tile_aload_percent: ['tensor', 0.01, 'mean'], sambanova_tile_exec_percent: ['sm', 0.01, 'mean'],
        sambanova_tile_frequency_mhz: ['clockMHz', 1, 'mean'],
        sambanova_platform_fault_count: ['faultCountTotal', 1, 'node'],
      },
      fault: null,
    },
    // Fault types from the SambaNova runtime / SNFM, fed in as results: { t, kind: "fault", node, gpu, code }.
    faults: {
      FTYPE_RDU_REMOVED: { class: 'bus', severity: 'hard' }, FTYPE_RDU_INIT: { class: 'firmware', severity: 'hard' },
      FTYPE_RDU_RESET: { class: 'firmware', severity: 'soft' },
    },
    executors: {
      'gpu-reset': { webhook: 'Reset the RDU with the SambaNova Fault Management (SNFM) utility on the host, or ask SambaNova support.' },
      'rma': { webhook: 'Open a SambaNova support case with the SNFM diagnostic bundle.' },
    },
    unsupported: ['config-reset', 'repartition'],
  },

  // Intel Gaudi 2 and Gaudi 3: Intel's Gaudi Prometheus metric exporter (port 41611; the Gaudi base operator runs it as a
  // DaemonSet). docs.habana.ai/en/latest/Orchestration/Prometheus_Metric_Exporter.html lists the metrics; the label
  // names below are the ones its series are known to carry, with fallbacks: check them against your exporter version.
  // The pending-row counters are HBM rows waiting to be replaced at the next device reset, the Gaudi counterpart of
  // NVIDIA's row remapping: single-bit rows are correctable errors, double-bit rows uncorrectable ones.
  gaudi: {
    name: 'Intel Gaudi', kind: 'hpu',
    detect: '^habanalabs_',
    mapping: {
      node: ['Hostname', 'hostname', 'node', 'instance'], gpu: ['device', 'module_id', 'minor', 'bus_id', 'UUID'], sku: ['ModelName', 'model', 'device_type'], defaultSku: 'Gaudi',
      job: ['pod', 'exported_pod'],
      fields: {
        habanalabs_utilization: ['sm', 0.01],
        habanalabs_memory_used_bytes: ['memUsedGB', 1 / 2 ** 30], habanalabs_memory_total_bytes: ['memTotalGB', 1 / 2 ** 30],
        habanalabs_clock_soc_mhz: ['clockMHz', 1], habanalabs_clock_soc_max_mhz: ['maxClockMHz', 1],
        habanalabs_temperature_onchip: ['tempC', 1], habanalabs_power_mW: ['powerW', 0.001],
        habanalabs_pending_rows_with_single_bit_ecc_errors: ['eccSbeTotal', 1], habanalabs_pending_rows_with_double_bit_ecc_errors: ['eccDbeTotal', 1],
        habanalabs_pending_rows_state: ['remapPending', 1],
        habanalabs_pci_link_width: ['pcieWidth', 1],
      },
      // one utilization figure: the MME (matrix engine) and TPC split isn't exported, so device activity stands in for both
      tensorFrom: 'sm',
      fault: null,
    },
    // Events from hl-smi, the habanalabs driver log or the Gaudi base operator, sent as fault results.
    faults: {
      gaudi_device_unavailable: { class: 'bus', severity: 'hard' }, gaudi_hbm_uncorrectable: { class: 'ecc', severity: 'hard' },
      gaudi_hbm_correctable: { class: 'ecc', severity: 'soft' }, gaudi_nic_port_down: { class: 'link', severity: 'soft' },
      gaudi_firmware_error: { class: 'firmware', severity: 'hard' }, gaudi_heartbeat_lost: { class: 'firmware', severity: 'hard' },
    },
    executors: {
      'gpu-reset': { webhook: 'Reset the Gaudi device with hl-smi on the node once no process holds it (pending HBM rows are replaced at reset), or reload the habanalabs driver.' },
      'config-reset': { webhook: 'Return the device to its default clocks and power limit with hl-smi on the node.' },
      'power-cap': { webhook: 'Lower the device power limit with hl-smi on the node to {watts} W.' },
      'power-cap-node': { webhook: 'Lower every Gaudi power limit on {node} with hl-smi to {watts} W.' },
    },
    unsupported: ['repartition'],
  },

  // Huawei Ascend NPUs (910, 910B, 910C; 310P inference cards): MindCluster's NPU-Exporter (container port 8082 by
  // default), one series per chip with the chip in `id`, its name in `model_name`, the pod in `pod_name` and a unique
  // `vdie_id`. Memory is in MB; the HBM pair is reported on 910-class chips only (310P cards report DDR, not read here).
  // npu_chip_info_error_code carries the chip's current error code (0 = none); no code is classified here, so each one
  // is a soft fault of the default class until the config's `faults` names it. Sources: hiascend.com MindCluster
  // "Prometheus Metrics API" (dlug_api_004, dlug_guide_03_000112) and Huawei Cloud CCE "NPU Metrics" (cce_10_0970).
  ascend: {
    name: 'Huawei Ascend', kind: 'npu',
    detect: '^npu_chip_info_',
    mapping: {
      node: ['node', 'Hostname', 'hostname', 'instance'], gpu: ['id', 'vdie_id'], sku: ['model_name'], defaultSku: 'Ascend',
      job: ['pod_name', 'pod'],
      fields: {
        npu_chip_info_utilization: ['sm', 0.01],
        npu_chip_info_hbm_used_memory: ['memUsedGB', 1 / 1024], npu_chip_info_hbm_total_memory: ['memTotalGB', 1 / 1024],
        npu_chip_info_temperature: ['tempC', 1], npu_chip_info_power: ['powerW', 1],
      },
      // AI Core utilization is the one compute figure; it stands in for the matrix units too
      tensorFrom: 'sm',
      fault: 'npu_chip_info_error_code', faultPrefix: 'ascend_err_',
    },
    faults: {},
    executors: {
      'gpu-reset': { webhook: 'Reset the NPU with npu-smi on the node once no process holds it.' },
      'node-reboot': { webhook: 'Drain the node and reboot it so the Ascend driver reinitializes every chip.' },
    },
    unsupported: ['repartition'],
  },

  // AWS Trainium and Inferentia (Neuron devices): neuron-monitor piped into neuron-monitor-prometheus.py, or the Neuron
  // Monitor container on EKS. Utilization is per NeuronCore and averaged per device; with only a `neuroncore` label set
  // fold.per to the cores per device (Trainium2: 8, Trainium1: 2) so cores become devices. ECC events arrive as one
  // counter with the kind in event_type (mem_ecc_*, sram_ecc_*), execution errors with the kind in error_type.
  // AWS owns the hardware: no device reset, reseat or firmware work; repair is "off the instance, then AWS".
  neuron: {
    name: 'AWS Neuron (Trainium, Inferentia)', kind: 'neuron',
    detect: '^(neuroncore_utilization_ratio|neuron_runtime_memory_used_bytes|neuron_hardware_info)\\b',
    mapping: {
      node: ['instance_id', 'instance_name', 'node', 'instance'], gpu: ['neuron_device_index', 'neuron_device', 'neuroncore'], sku: ['instance_type'], defaultSku: 'Trainium',
      job: ['pod', 'runtime_tag'],
      fold: { label: 'neuroncore', per: null },
      fields: {
        neuroncore_utilization_ratio: ['sm', 1, 'mean'],
        neuron_runtime_memory_used_bytes: ['memUsedGB', 1 / 2 ** 30],
        'hardware_ecc_events_total{event_type=mem_ecc_corrected}': ['eccSbeTotal', 1], 'hardware_ecc_events_total{event_type=mem_ecc_uncorrected}': ['eccDbeTotal', 1],
        'hardware_ecc_events_total{event_type=sram_ecc_corrected}': ['eccSbeTotal', 1], 'hardware_ecc_events_total{event_type=sram_ecc_uncorrected}': ['eccDbeTotal', 1],
        'execution_errors_total{error_type=hardware}': ['faultCountTotal', 1, 'node'],
      },
      tensorFrom: 'sm',
      fault: null,
    },
    faults: {
      neuron_device_unhealthy: { class: 'hardware', severity: 'hard' }, neuron_hardware_error: { class: 'hardware', severity: 'hard' },
      neuron_runtime_error: { class: 'firmware', severity: 'soft' }, neuron_numerical_error: { class: 'app', severity: 'soft' },
      neuron_model_error: { class: 'app', severity: 'ignore' }, ec2_scheduled_event: { class: 'app', severity: 'ignore' },
    },
    executors: {
      'node-reboot': { webhook: 'Stop and start the EC2 instance (or let EKS node auto repair replace it) so the workload lands on healthy Neuron devices.' },
      'rma': { webhook: 'Mark the instance unhealthy so its Auto Scaling group replaces it, and open an AWS support case with the device, instance and fault times.' },
      'run-diag': { webhook: 'Run the Neuron health check on the instance (neuron-ls, then a short NCCOM collectives test across its devices).' },
    },
    unsupported: ['gpu-reset', 'config-reset', 'reseat', 'firmware-align', 'fabric-restart', 'facilities-check', 'repartition', 'power-cap', 'power-cap-node'],
    ladder: { default: ['node-reboot', 'rma'] },
  },

  tpu: {
    name: 'Google Cloud TPU', kind: 'tpu',
    detect: null, // no Prometheus exporter by default: tools/tpu-collect.py writes JSONL samples from libtpu's monitoring API
    mapping: null,
    // Cloud TPU hardware belongs to the provider: no device reset, reseat or firmware work. Repair is "get it off the
    // slice and tell the provider". Fault events come in as results ({ kind: "fault", code }).
    faults: {
      tpu_chip_unhealthy: { class: 'hardware', severity: 'hard' }, tpu_runtime_error: { class: 'firmware', severity: 'soft' },
      tpu_maintenance: { class: 'app', severity: 'ignore' }, // planned host maintenance is not a device fault
    },
    executors: {
      'node-reboot': { webhook: 'Restart or recreate the TPU VM (or the slice) so the workload lands on healthy chips.' },
      'rma': { webhook: 'Open a Google Cloud support case for the TPU, with the chip, slice and fault times.' },
      'run-diag': { webhook: 'Run the TPU health check workload on the slice (deterministic JAX matmul + collectives).' },
    },
    unsupported: ['gpu-reset', 'config-reset', 'reseat', 'firmware-align', 'fabric-restart', 'facilities-check', 'repartition'],
    ladder: { default: ['node-reboot', 'rma'] },
  },
};

// Checks the health logic can run, and the sample fields each one needs. Coverage shows which a vendor can't see.
export const CHECKS = {
  utilization: ['tensor', 'sm', 'dram'], memory: ['memUsedGB'], ecc: ['eccSbeTotal', 'eccDbeTotal'], rowRemap: ['remapUsed', 'remapPending', 'remapFailed'],
  temperature: ['tempC'], hbmTemperature: ['memTempC'], power: ['powerW'], throttle: ['throttle', 'powerBrake'], pcie: ['pcieWidth', 'pcieGen'],
  interconnect: ['linkErrTotal', 'linkUeTotal'],
};

// The PCIe link width a SKU trains to, read from its own devices, for samples with a width but no max width (Intel's
// Gaudi exporter has habanalabs_pci_link_width and no max). Each device counts its widest width under load (sm > 0.2,
// as the PCIe check); the SKU's width is the `min`-th widest of those, so one odd reading can't raise the bar and a
// lone device has none. Map 'vendor|sku' → lanes.
export const skuKey = s => `${s.vendor || ''}|${s.sku || ''}`;
export function peerPcieWidths(samples, min = 2) {
  const by = new Map();
  for (const s of samples) {
    if (!(s.pcieWidth > 0) || s.pcieWidthMax != null || !(s.sm > 0.2)) continue;
    const k = skuKey(s), d = s.node + '/' + s.gpu;
    if (!by.has(k)) by.set(k, new Map());
    by.get(k).set(d, Math.max(by.get(k).get(d) || 0, s.pcieWidth));
  }
  const out = new Map();
  for (const [k, d] of by) { const w = [...d.values()].sort((a, b) => b - a); if (w.length >= min) out.set(k, w[min - 1]); }
  return out;
}

// A check runs on a device when it has these fields; the rest need any one field of CHECKS. PCIe needs a pair: the
// width or generation and the max it should train to (from the exporter, or for width from same-SKU peers).
const RUNS = { pcie: f => (f.has('pcieWidth') && (f.has('pcieWidthMax') || f.has('peerWidth'))) || (f.has('pcieGen') && f.has('pcieGenMax')) };

const vendorOf = (cfg, vendor) => ((cfg && cfg.vendors) || VENDORS)[vendor] || null;

// Fault code → { class, severity }. Global `faults` in the config win, then the device's vendor, then any vendor
// (normalized JSONL may not say which vendor a sample came from).
export function faultDef(cfg, vendor, code) {
  if (cfg.faults && cfg.faults[code]) return cfg.faults[code];
  const v = vendorOf(cfg, vendor);
  if (v && v.faults && v.faults[code]) return v.faults[code];
  for (const p of Object.values((cfg && cfg.vendors) || VENDORS)) if (p && p.faults && p.faults[code]) return p.faults[code];
  return { class: 'default', severity: 'soft' };
}

// What to call one device in messages.
export const noun = kind => ({ tpu: 'TPU chip', rdu: 'RDU', hpu: 'Gaudi device', neuron: 'Neuron device', npu: 'NPU' }[kind] || 'GPU');

// node (optional): the node's platform can rule out more (no reseat on a cloud instance)
export const supports = (cfg, vendor, kind, node) => !((vendorOf(cfg, vendor) || {}).unsupported || []).includes(kind)
  && !((platformProfile(cfg, node) || {}).unsupported || []).includes(kind);

// Repair ladder for a fault class on a vendor, with steps the platform can't do left out.
export function ladderFor(cfg, vendor, cls, node) {
  const v = vendorOf(cfg, vendor) || {}, vl = v.ladder || {};
  const l = (vl[cls] || vl.default || cfg.ladder[cls] || cfg.ladder.default).filter(k => supports(cfg, vendor, k, node));
  return l.length ? l : ['rma'];
}

// Executor for an action: the node's platform's (reboot or replace a cloud instance), else the vendor's own, else the
// global one.
export function executorFor(cfg, vendor, kind, node) {
  const p = platformProfile(cfg, node), v0 = vendorOf(cfg, vendor);
  if (p && p.executors && p.executors[kind] != null && !(p.skipKinds || []).includes((v0 || {}).kind)) return p.executors[kind];
  const v = vendorOf(cfg, vendor);
  if (v && v.executors && v.executors[kind] != null) return v.executors[kind];
  return cfg.executors[kind];
}

// Which checks each vendor's telemetry supports, from the fields actually present in the samples.
export function coverage(samples, cfg) {
  const by = new Map(), peers = peerPcieWidths(samples);
  for (const s of samples) {
    const v = s.vendor || 'unknown';
    if (!by.has(v)) by.set(v, { devices: new Map(), kind: s.kind || (vendorOf(cfg, v) || {}).kind || 'gpu' });
    const d = by.get(v).devices, k = s.node + '/' + s.gpu;
    if (!d.has(k)) d.set(k, new Set());
    for (const [f, val] of Object.entries(s)) if (typeof val === 'number' && !Number.isNaN(val)) d.get(k).add(f);
    if (peers.has(skuKey(s))) d.get(k).add('peerWidth');
  }
  return [...by.entries()].map(([vendor, { devices, kind }]) => {
    const seen = c => [...devices.values()].filter(fs => (RUNS[c] ? RUNS[c](fs) : CHECKS[c].some(f => fs.has(f)))).length / Math.max(1, devices.size) >= 0.5;
    const checks = Object.keys(CHECKS).filter(seen), blind = Object.keys(CHECKS).filter(c => !seen(c));
    return { vendor, name: (vendorOf(cfg, vendor) || {}).name || vendor, kind, devices: devices.size, checks, blind };
  }).sort((a, b) => b.devices - a.devices);
}
