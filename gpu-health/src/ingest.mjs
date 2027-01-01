// Ingest: turns exporter output into normalized per-device samples, so every later step is vendor-neutral.
import { VENDORS } from './vendors.mjs';
//
// A sample (one GPU, one moment):
//   { t, site, node, gpu (the device id on the node: GPU, TPU chip, RDU…), vendor, kind (gpu|tpu|rdu…), sku,
//     tensor, sm, dram,                 // fractions 0..1 of peak: tensor-pipe active, SM/CU active, HBM bandwidth active
//     memUsedGB, memTotalGB, frameworkPeakGB?,   // device memory as the driver sees it; the framework's own peak if exported
//     clockMHz, maxClockMHz, throttle,  // throttle: 0..1 share of the interval spent clock-limited (thermal/power)
//     tempC, memTempC, powerW, powerBrake (0..1 share of the interval in power-brake slowdown), eccSbeTotal, eccDbeTotal, remapPending, remapFailed, remapUsed, remapSpare,
//     pcieWidth, pcieWidthMax, pcieGen, pcieGenMax, linkErrTotal (correctable NVLink/XGMI), linkUeTotal (uncorrectable),
//     faultCountTotal (a vendor's own cumulative fault counter), faults: [codes], cpuWait?,
//     partition?, partitionMode? }  // a logical partition of a GPU (AMD DPX/QPX/CPX): its id, and the GPU's mode
// Fields a vendor doesn't report are simply absent; the checks that need them don't run (see coverage in vendors.mjs).
// Jobs are joined later by (node, gpu); exporters that carry pod labels can set `job` directly.

// NVML clock event (throttle) reason bits, as exported in DCGM_FI_DEV_CLOCKS_EVENT_REASONS
export const CLOCK_REASON = { swPowerCap: 0x4, hwSlowdown: 0x8, swThermal: 0x20, hwThermal: 0x40, hwPowerBrake: 0x80 };

// DCGM's blank values (dcgm_structs.h; "Enums and Macros" in the DCGM API reference,
// https://docs.nvidia.com/datacenter/dcgm/latest/reference/dcgm-api/dcgm-api-enums.html). When DCGM can't read a field
// (no HBM sensor, ECC or row remapping not supported, no permission, nothing sampled yet) it returns a sentinel instead
// of a reading, and dcgm-exporter prints it as the value: NVIDIA's own example output shows
// DCGM_FI_DEV_MEMORY_TEMP{…} 9223372036854775794 (DCGM_INT64_NOT_SUPPORTED). Read as a number that is 9.2e18 °C, a
// row-remap failure, or 9.2e18 new uncorrectable ECC errors. DCGM field values are INT64 or FP64:
//   INT64: BLANK 0x7ffffffffffffff0, then NOT_FOUND, NOT_SUPPORTED, NOT_PERMISSIONED (+1, +2, +3). All four parse to
//          2^63 as a double, and DCGM_INT64_IS_BLANK counts anything at or above BLANK as blank.
//   FP64:  BLANK 2^47 = 140737488355328.0, then +1.0, +2.0, +3.0. Only these four values are taken as blank here (the
//          macro counts anything at or above 2^47), so a real counter that grows past 2^47 is still read.
// The INT32 sentinels (0x7ffffff0…) are not field values and a real counter can reach them, so they are kept.
export const DCGM_BLANK = { int64: Number('9223372036854775792'), fp64: 2 ** 47 };
export const isDcgmBlank = v => typeof v === 'number' && (v >= DCGM_BLANK.int64 || (v >= DCGM_BLANK.fp64 && v <= DCGM_BLANK.fp64 + 3 && Number.isInteger(v)));

// Prometheus exposition text -> [{ name, labels, value }]
export function parsePrometheus(text) {
  const out = [];
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (!line || line[0] === '#') continue;
    const m = line.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{(.*)\})?\s+([^\s]+)(\s+\d+)?$/);
    if (!m) continue;
    const labels = {};
    if (m[3]) for (const lm of m[3].matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g)) labels[lm[1]] = lm[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    const value = Number(m[4]);
    if (!Number.isNaN(value)) out.push({ name: m[1], labels, value });
  }
  return out;
}

// MIG. On a GPU in MIG mode dcgm-exporter "publishes metrics for both the entire GPU as well as individual MIG devices
// (or GPU instances)": the GPU's own series (temperature, power, clocks, memory…) carry no instance label, and the
// instance series (profiling activity, XID) add GPU_I_PROFILE and GPU_I_ID while keeping the physical GPU's `gpu` and
// UUID (NVIDIA's dcgm-exporter guide, example output with GPU_I_PROFILE="1g.5gb",GPU_I_ID="13"). Pods hold instances,
// not GPUs ("reporting must occur at the GPU instance level"), so the pod labels are on the instance series too.
// Read as plain per-GPU series, every instance wrote the same fields of one GPU: the last instance read set the GPU's
// tensor/SM/HBM activity and its pod. Instance series are therefore kept apart, under the physical GPU's sample:
//   sample.mig = [{ id, profile, job?, tensor?, sm?, dram?, …, faults?, computeInstances? }]  (sorted by id)
// An XID on an instance series is a fault of the physical GPU (and stays listed on the instance it was reported on).
// dcgm-exporter 4.8.4 adds GPU_CI_ID on compute-instance-scoped fields: those go to the instance's computeInstances and
// do not overwrite the GPU instance's own readings.
export const MIG_LABELS = { instance: 'GPU_I_ID', profile: 'GPU_I_PROFILE', computeInstance: 'GPU_CI_ID' };

// Metric maps live in the vendor profiles (src/vendors.mjs). MAPPINGS is kept for callers that imported it.
export const MAPPINGS = Object.fromEntries(Object.entries(VENDORS).filter(([, v]) => v.mapping).map(([k, v]) => [k, v.mapping]));

const pick = (labels, keys) => { for (const k of keys || []) if (labels[k] != null && labels[k] !== '') return labels[k]; return undefined; };

// Which vendor wrote this exporter text: the first profile whose `detect` pattern matches. AMD is the fallback, as before.
export function detectVendor(text, vendors = VENDORS) {
  for (const [k, v] of Object.entries(vendors)) if (v && v.detect && new RegExp(v.detect, 'm').test(text)) return k;
  return 'amd';
}

// Exporter text from one scrape -> normalized samples.
//   opts: { vendor?, vendors? (cfg.vendors), mappings? (cfg.ingest.mappings), t?, site?, node? }
export function samplesFromExporter(text, opts = {}) {
  const vendors = opts.vendors || VENDORS;
  const vendor = opts.vendor || detectVendor(text, vendors);
  const profile = vendors[vendor];
  if (!profile || !profile.mapping) throw new Error(`no exporter mapping for vendor "${vendor}"${profile ? ': send its samples as JSONL (--samples)' : ''}`);
  const over = (opts.mappings || {})[vendor] || {};
  const map = Object.assign({}, profile.mapping, over, { fields: Object.assign({}, profile.mapping.fields, over.fields || {}) });
  const t = opts.t != null ? opts.t : Math.floor(Date.now() / 1000);
  const byGpu = new Map(), means = new Map(), nodeVals = new Map();
  // `metric{label=value}` keys: one field per label value of a metric (Neuron's hardware_ecc_events_total{event_type})
  const byLabel = new Map();
  for (const key of Object.keys(map.fields)) {
    const m = key.match(/^([a-zA-Z_:][\w:]*)\{([a-zA-Z_]\w*)=([^}]*)\}$/);
    if (m) { if (!byLabel.has(m[1])) byLabel.set(m[1], []); byLabel.get(m[1]).push([m[2], m[3], map.fields[key]]); }
  }
  const fieldOf = s => map.fields[s.name] || ((byLabel.get(s.name) || []).find(([l, v]) => s.labels[l] === v) || [])[2];
  const fold = map.fold && map.fold.label && Number(map.fold.per) > 0 ? map.fold : null;
  const deviceOf = labels => {
    const key = (map.gpu || []).find(k => labels[k] != null && labels[k] !== '');
    if (key === undefined) return '0';
    const v = labels[key];
    return fold && key === fold.label && /^\d+$/.test(v) ? String(Math.floor(Number(v) / Number(fold.per))) : String(v);
  };
  // compute partitions: which logical partition a series is from, and the mode the GPU is in ("NA" on secondaries)
  const part = map.partition && map.partition.id ? map.partition : null;
  const partOf = labels => { const v = part && labels[part.id]; return v != null && /^\d+$/.test(String(v)) ? String(v) : null; };
  // MIG instances (see MIG_LABELS): NVIDIA's exporter by default; a mapping's `mig` (labels, or null) overrides it
  const mig = map.mig !== undefined ? (map.mig && map.mig.instance ? map.mig : null) : (vendor === 'nvidia' ? MIG_LABELS : null);
  const migOf = labels => { const v = mig && labels[mig.instance]; return v != null && v !== '' ? String(v) : null; };
  const instances = new Map(); // sample → Map(id → instance)
  for (const s of parsePrometheus(text)) {
    const f = fieldOf(s);
    const isFault = map.fault && s.name === map.fault;
    if (!f && !isFault) continue;
    // a DCGM blank is "no reading": the device stays, the field is left absent (see DCGM_BLANK)
    const blank = s.name.startsWith('DCGM_') && isDcgmBlank(s.value);
    const node = String(pick(s.labels, map.node) || opts.node || 'unknown').replace(/:\d+$/, '');
    if (f && f[2] === 'node') { if (blank) continue; if (!nodeVals.has(node)) nodeVals.set(node, {}); nodeVals.get(node)[f[0]] = (nodeVals.get(node)[f[0]] || 0) + s.value * f[1]; continue; }
    const gpu = deviceOf(s.labels), pid = partOf(s.labels);
    // a partition is its own device; when the exporter numbers partitions within a GPU (one gpu_id, several partition
    // ids) they are told apart below, after every series is read
    const k = node + '/' + gpu + (pid != null ? '#' + pid : '');
    if (!byGpu.has(k)) {
      byGpu.set(k, { t, site: opts.site || '', node, gpu, vendor, kind: profile.kind || 'gpu', sku: pick(s.labels, map.sku) || map.defaultSku || '', faults: [] });
      if (pid != null) byGpu.get(k).partition = pid;
    }
    const smp = byGpu.get(k);
    const mode = part && s.labels[part.mode];
    if (mode && !/^(na|n\/a)$/i.test(mode)) smp.partitionMode = String(mode).toUpperCase();
    const job = pick(s.labels, map.job || []);
    const gi = migOf(s.labels);
    if (gi != null) { // a GPU instance's series: its own record under the GPU, never the GPU's fields or pod
      if (!instances.has(smp)) instances.set(smp, new Map());
      const byId = instances.get(smp);
      if (!byId.has(gi)) byId.set(gi, { id: gi });
      let inst = byId.get(gi);
      const profile = s.labels[mig.profile];
      if (profile) inst.profile = String(profile);
      if (job) inst.job = job;
      const ci = mig.computeInstance ? s.labels[mig.computeInstance] : null;
      if (ci != null && ci !== '') {
        inst.computeInstances = inst.computeInstances || [];
        let c = inst.computeInstances.find(x => x.id === String(ci));
        if (!c) inst.computeInstances.push(c = { id: String(ci) });
        inst = c;
      }
      if (blank) continue;
      if (isFault) {
        if (s.value > 0) {
          const code = (map.faultPrefix || '') + String(s.value);
          (inst.faults = inst.faults || []).includes(code) || inst.faults.push(code);
          if (!smp.faults.includes(code)) smp.faults.push(code);
        }
        continue;
      }
      if (f[2] === 'max') inst[f[0]] = Math.max(inst[f[0]] ?? -Infinity, s.value * f[1]);
      else if (map.fields[s.name] || f[2] === 'mean') inst[f[0]] = s.value * f[1];
      else inst[f[0]] = (inst[f[0]] || 0) + s.value * f[1];
      continue;
    }
    if (job) smp.job = job;
    if (blank) continue;
    if (isFault) { if (s.value > 0) smp.faults.push((map.faultPrefix || '') + String(s.value)); continue; }
    if (f[2] === 'mean') { const mk = k + '|' + f[0]; const a = means.get(mk) || { smp, field: f[0], sum: 0, n: 0 }; a.sum += s.value * f[1]; a.n++; means.set(mk, a); continue; }
    if (f[2] === 'max') { smp[f[0]] = Math.max(smp[f[0]] ?? -Infinity, s.value * f[1]); continue; }
    if (map.fields[s.name]) smp[f[0]] = s.value * f[1];
    else smp[f[0]] = (smp[f[0]] || 0) + s.value * f[1]; // label-value keys: mem + SRAM ECC add up
  }
  for (const a of means.values()) a.smp[a.field] = a.sum / a.n;
  const byNum = (a, b) => (/^\d+$/.test(a.id) && /^\d+$/.test(b.id) ? Number(a.id) - Number(b.id) : a.id.localeCompare(b.id));
  for (const [smp, byId] of instances) {
    smp.mig = [...byId.values()].sort(byNum);
    for (const i of smp.mig) if (i.computeInstances) i.computeInstances.sort(byNum);
  }
  if (part) {
    // several partitions under one device id: name each "gpu.partition" so none is merged into another
    const ids = new Map();
    for (const smp of byGpu.values()) if (smp.partition != null) { const d = smp.node + '/' + smp.gpu; ids.set(d, (ids.get(d) || new Set()).add(smp.partition)); }
    for (const smp of byGpu.values()) if (smp.partition != null && ids.get(smp.node + '/' + smp.gpu).size > 1) smp.gpu = smp.gpu + '.' + smp.partition;
    // a secondary partition (id > 0) has no sensor of its own for what the GPU reports as a whole: its 0 is not a
    // reading, so the field is left absent (fail-closed checks then ask the primary partition, not a fake zero)
    for (const smp of byGpu.values()) if (smp.partition != null && smp.partition !== '0') for (const f of part.deviceWide || []) delete smp[f];
  }
  for (const smp of byGpu.values()) {
    Object.assign(smp, nodeVals.get(smp.node) || {});
    if (smp.tensor == null && map.tensorFrom && smp[map.tensorFrom] != null) smp.tensor = smp[map.tensorFrom];
    if (smp.clockReasons != null) { // one scrape is a point in time: the share over an interval comes from averaging samples
      const b = smp.clockReasons;
      smp.powerBrake = b & CLOCK_REASON.hwPowerBrake ? 1 : 0;
      if (smp.throttle == null) smp.throttle = b & (CLOCK_REASON.hwSlowdown | CLOCK_REASON.swThermal | CLOCK_REASON.hwThermal) ? 1 : 0;
      delete smp.clockReasons;
    }
  }
  return [...byGpu.values()];
}

// JSON lines of samples (already normalized) -> array; validates the essentials.
// Google Cloud Monitoring timeSeries.list JSON (projects.timeSeries.list, or `gcloud monitoring time-series list
// --format=json`) → samples, for GKE node accelerators (kubernetes.io/node/accelerator/*, resource k8s_node) and TPU
// VMs (…/accelerator/* on tpu_worker or gce_instance). Duty cycle stands in for SM activity, TensorCore utilization for
// tensor activity, memory bandwidth utilization for HBM activity; values in % become fractions, bytes become GB.
// make = nvidia → vendor nvidia, kind gpu; otherwise (a TPU model or a TPU resource) vendor tpu, kind tpu.
const CM_FIELDS = { duty_cycle: ['sm', 100], tensorcore_utilization: ['tensor', 100], memory_bandwidth_utilization: ['dram', 100], memory_used: ['memUsedGB', 1e9], memory_total: ['memTotalGB', 1e9] }; // [field, divisor]
export function samplesFromCloudMonitoring(json, { site } = {}) {
  const j = typeof json === 'string' ? JSON.parse(json) : json, list = Array.isArray(j) ? j : (j.timeSeries || []), by = new Map();
  for (const ts of list) {
    const type = (ts.metric || {}).type || '', f = CM_FIELDS[(type.match(/accelerator\/(\w+)$/) || [])[1]];
    if (!f) continue;
    const ml = (ts.metric || {}).labels || {}, rl = (ts.resource || {}).labels || {}, rtype = (ts.resource || {}).type || '';
    const node = rl.node_name || ml.instance_name || rl.instance_name || (rl.node_id ? `${rl.node_id}${rl.worker_id != null ? '-w' + rl.worker_id : ''}` : rl.instance_id);
    if (!node) continue;
    const make = String(ml.make || '').toLowerCase(), model = ml.model || '', tpu = make ? make !== 'nvidia' : /tpu/i.test(rtype + ' ' + model);
    for (const pt of ts.points || []) {
      const t = Math.floor(Date.parse((pt.interval || {}).endTime) / 1000), v = pt.value || {};
      const x = v.doubleValue != null ? +v.doubleValue : v.int64Value != null ? +v.int64Value : null;
      if (!Number.isFinite(t) || x == null || !Number.isFinite(x)) continue;
      const k = `${node}|${ml.accelerator_id ?? 0}|${t}`;
      if (!by.has(k)) by.set(k, { t, ...(site ? { site } : {}), node, gpu: String(ml.accelerator_id ?? 0), vendor: tpu ? 'tpu' : 'nvidia', kind: tpu ? 'tpu' : 'gpu', sku: model || (tpu ? 'TPU' : ''), ...(ml.tpu_topology ? { topology: ml.tpu_topology } : {}) });
      by.get(k)[f[0]] = x / f[1];
    }
  }
  return [...by.values()].sort((a, b) => a.t - b.t || a.node.localeCompare(b.node));
}

export function readSamples(text) {
  const out = [];
  String(text).split(/\r?\n/).forEach((l, i) => {
    if (!l.trim()) return;
    let s;
    try { s = JSON.parse(l); } catch (e) { throw new Error(`samples line ${i + 1}: not JSON (${e.message})`); }
    if (s.t == null || !s.node || s.gpu == null) throw new Error(`samples line ${i + 1}: needs t, node and gpu`);
    s.gpu = String(s.gpu);
    s.faults = s.faults || [];
    out.push(s);
  });
  return out;
}

export const gpuKey = s => s.node + '/' + s.gpu;
