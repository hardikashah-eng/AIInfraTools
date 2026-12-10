// Kubernetes Dynamic Resource Allocation (resource.k8s.io/v1): ResourceSlices, ResourceClaims and DeviceClasses →
// the data layer, and a report on what is free, what waits and what holds a device the driver no longer publishes.
//
// Why: with DRA a pod asks for GPUs through a ResourceClaim, not through `nvidia.com/gpu` limits, so `kubectl get pods`
// no longer says which pods hold GPUs, and never said which GPUs. The claim's allocation does: driver, pool and device,
// and the ResourceSlice for that device carries its UUID and PCI address. That is the join between Kubernetes and DCGM,
// NVSentinel and kernel logs (which name GPUs by UUID or PCI address), which fleetops could not make before.
//
// Shapes as in Kubernetes resource.k8s.io/v1 and the DRA driver for NVIDIA GPUs (v25.12.0): full GPUs are named
// gpu-<minor> with attributes type "gpu", uuid, productName, brand, architecture, driverVersion, cudaDriverVersion and
// resource.kubernetes.io/pciBusID, and capacity memory; MIG devices are gpu-<minor>-mig-<profile>-… with type "mig",
// uuid, parentUUID and profile. Other drivers (AMD's gpu.amd.com, Google's TPU driver, …) are read the same way: a
// device with a parentUUID is a partition, the rest are whole devices.
import { toEpoch } from './time.mjs';

const STD = 'resource.kubernetes.io/';
const VENDOR = [[/nvidia\.com$/, 'nvidia', 'gpu'], [/amd\.com$/, 'amd', 'gpu'], [/(^|\.)tpu\.google\.com$|google\.com\/tpu/, 'google', 'tpu'], [/intel\.com$/, 'intel', 'gpu']];
const vendorOf = driver => { const v = VENDOR.find(([re]) => re.test(driver)); return v ? { vendor: v[1], kind: v[2] } : { vendor: driver.split('.').slice(-2, -1)[0] || driver, kind: 'gpu' }; };

// The classes the NVIDIA and AMD drivers install, for when the DeviceClass objects are not in the input.
const KNOWN_CLASSES = {
  'gpu.nvidia.com': { driver: 'gpu.nvidia.com', type: 'gpu' },
  'mig.nvidia.com': { driver: 'gpu.nvidia.com', type: 'mig' },
  'vfio.gpu.nvidia.com': { driver: 'gpu.nvidia.com', type: 'vfio' },
  'gpu.amd.com': { driver: 'gpu.amd.com' },
};

// "80Gi", "196592Mi", "1.5Ti", "8000000000" → bytes
export function quantity(q) {
  if (q == null) return undefined;
  if (typeof q === 'number') return q;
  const m = String(q).trim().match(/^([0-9.]+)\s*([KMGTPE]i?|[kmun])?$/);
  if (!m) return undefined;
  const f = { Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, Pi: 2 ** 50, Ei: 2 ** 60, k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18, m: 1e-3, u: 1e-6, n: 1e-9 }[m[2]] || 1;
  return +m[1] * f;
}

// A DeviceAttribute is one of { string, int, bool, version }; keys may be qualified with the driver's domain.
const attrValue = a => (a == null || typeof a !== 'object' ? a : a.string ?? a.int ?? a.bool ?? a.version);
function attrs(device, driver) {
  const out = {};
  // v1beta1 nests them under `basic` (Kubernetes 1.32 and 1.33); v1beta2 and v1 do not
  for (const [k, v] of Object.entries(device.attributes || (device.basic && device.basic.attributes) || {})) {
    out[k.startsWith(driver + '/') ? k.slice(driver.length + 1) : k] = attrValue(v);
  }
  return out;
}

// One JSON document (a List, an array, a single object) or JSON lines, as `kubectl get … -o json` writes them.
export function draObjects(input) {
  const docs = [];
  const add = o => { if (Array.isArray(o)) o.forEach(add); else if (o && Array.isArray(o.items) && !o.spec) o.items.forEach(add); else if (o && typeof o === 'object') docs.push(o); };
  if (typeof input !== 'string') add(input);
  else {
    const t = input.trim();
    try { add(JSON.parse(t)); } catch { for (const l of t.split(/\r?\n/)) if (l.trim()) add(JSON.parse(l)); }
  }
  const of = kind => docs.filter(d => d.kind === kind);
  return { slices: of('ResourceSlice'), claims: of('ResourceClaim'), classes: of('DeviceClass'), pods: of('Pod'), rules: of('DeviceTaintRule') };
}

// The devices the drivers publish: a ResourceSlice from an older generation of its pool is stale and ignored, as the
// scheduler does.
export function devicesOf({ slices }) {
  const gen = new Map();
  for (const s of slices) { const sp = s.spec || {}, k = `${sp.driver}/${(sp.pool || {}).name}`; gen.set(k, Math.max(gen.get(k) ?? -Infinity, +((sp.pool || {}).generation || 0))); }
  const out = new Map();
  for (const s of slices) {
    const sp = s.spec || {}, pool = (sp.pool || {}).name, driver = sp.driver;
    if (+((sp.pool || {}).generation || 0) < gen.get(`${driver}/${pool}`)) continue;
    const { vendor, kind } = vendorOf(driver || '');
    for (const d of sp.devices || []) {
      const a = attrs(d, driver), cap = d.capacity || (d.basic && d.basic.capacity) || {}, memB = quantity(cap.memory && (cap.memory.value ?? cap.memory));
      const minor = (String(d.name).match(/^gpu-(\d+)$/) || String(d.name).match(/^gpu-(\d+)-/) || [])[1];
      const type = a.type || (a.parentUUID ? 'partition' : kind);
      const dev = {
        key: `${driver}/${pool}/${d.name}`, driver, pool, name: d.name, node: sp.nodeName || undefined, vendor, kind, type,
        partition: type === 'mig' || type === 'partition' || a.parentUUID != null,
        gpu: a.index != null ? String(a.index) : a.minor != null ? String(a.minor) : a.cardIndex != null ? String(a.cardIndex) : minor,
        uuid: a.uuid || undefined, parentUUID: a.parentUUID || undefined, profile: a.profile || undefined,
        pci: a[STD + 'pciBusID'] || a.pciBusID || a.pcieBusID || undefined,
        sku: a.productName || undefined, driverVersion: a.driverVersion || undefined, cudaDriverVersion: a.cudaDriverVersion || undefined,
        memGB: memB != null ? +(memB / 2 ** 30).toFixed(1) : undefined,
      };
      for (const k of Object.keys(dev)) if (dev[k] === undefined) delete dev[k];
      out.set(dev.key, dev);
    }
  }
  return out;
}

const resultsOf = c => (((c.status || {}).allocation || {}).devices || {}).results || [];
const isAllocated = c => resultsOf(c).length > 0;

// Which devices are taken: those in an allocation, and, through the parent UUID, a whole GPU when one of its
// partitions is taken and its partitions when the whole GPU is.
function takenSet(devices, claims) {
  const taken = new Set(), byUuid = new Map([...devices.values()].filter(d => d.uuid).map(d => [d.uuid, d]));
  const parentsTaken = new Set(), wholeTaken = new Set();
  for (const c of claims) for (const r of resultsOf(c)) {
    const d = devices.get(`${r.driver}/${r.pool}/${r.device}`);
    taken.add(`${r.driver}/${r.pool}/${r.device}`);
    if (d && d.partition && d.parentUUID) parentsTaken.add(d.parentUUID);
    if (d && !d.partition && d.uuid) wholeTaken.add(d.uuid);
  }
  for (const d of devices.values()) {
    if (!d.partition && d.uuid && parentsTaken.has(d.uuid)) taken.add(d.key);
    if (d.partition && d.parentUUID && wholeTaken.has(d.parentUUID) && byUuid.has(d.parentUUID)) taken.add(d.key);
  }
  return taken;
}

// The job a pod belongs to, as fleetops names it for `kubectl get pods` (labels, then owner, then the pod name).
function jobOfPod(p, fallback) {
  if (!p) return fallback;
  const labels = (p.metadata || {}).labels || {}, owner = (((p.metadata || {}).ownerReferences) || [])[0] || {};
  return labels.app || labels['app.kubernetes.io/name'] || owner.name || p.metadata.name;
}

// inventory: one record per node with the devices the DRA drivers publish there. `gpus` has the same shape as
// nvidia-smi -q's (gpu, uuid, pci) so a PCI address or UUID in a log resolves to node and GPU, plus each GPU's MIG
// devices when they are published.
export function draInventory(objs, { t = Math.floor(Date.now() / 1000) } = {}) {
  const devices = devicesOf(objs), byNode = new Map();
  for (const d of devices.values()) if (d.node) { if (!byNode.has(d.node)) byNode.set(d.node, []); byNode.get(d.node).push(d); }
  const out = [];
  for (const [node, ds] of [...byNode].sort((a, b) => a[0].localeCompare(b[0]))) {
    const whole = ds.filter(d => !d.partition), parts = ds.filter(d => d.partition);
    if (!whole.length && !parts.length) continue;
    const first = whole[0] || parts[0], common = k => { const v = [...new Set(whole.map(d => d[k]).filter(Boolean))]; return v.length === 1 ? v[0] : v.length ? v.sort().join(',') : undefined; };
    const gpus = whole.map(d => {
      const g = { gpu: d.gpu, uuid: d.uuid, pci: d.pci, device: d.name, driver: d.driver };
      const mig = parts.filter(p => p.parentUUID && p.parentUUID === d.uuid).map(p => ({ uuid: p.uuid, profile: p.profile, device: p.name }));
      if (mig.length) g.mig = mig;
      if (d.type === 'vfio') g.mode = 'vfio';
      for (const k of Object.keys(g)) if (g[k] === undefined) delete g[k];
      return g;
    }).sort((a, b) => (+a.gpu - +b.gpu) || String(a.device).localeCompare(String(b.device)));
    const versions = { driver: common('driverVersion'), cuda: common('cudaDriverVersion') };
    for (const k of Object.keys(versions)) if (!versions[k]) delete versions[k];
    const mem = common('memGB');
    out.push(Object.assign({ t, node, vendor: first.vendor, kind: first.kind, sku: common('sku') || '', devices: whole.length, gpus },
      mem != null && !String(mem).includes(',') ? { deviceMemGB: +mem } : {}, parts.length ? { partitions: parts.length } : {},
      Object.keys(versions).length ? { versions } : {}, { source: 'dra' }));
  }
  return out;
}

// placement: one record per pod that a claim is reserved for, with the devices the claim was allocated.
export function draPlacements(objs, { t = Math.floor(Date.now() / 1000) } = {}) {
  const devices = devicesOf(objs), pods = new Map(objs.pods.map(p => [`${p.metadata.namespace}/${p.metadata.name}`, p])), out = [];
  for (const c of objs.claims) {
    if (!isAllocated(c)) continue;
    const ns = c.metadata.namespace, devs = resultsOf(c).map(r => {
      const d = devices.get(`${r.driver}/${r.pool}/${r.device}`) || {};
      const x = { node: d.node || r.pool, gpu: d.gpu, uuid: d.uuid, device: r.device, driver: r.driver, request: r.request };
      if (d.partition) Object.assign(x, { partition: true, parentUUID: d.parentUUID, profile: d.profile });
      for (const k of Object.keys(x)) if (x[k] === undefined) delete x[k];
      return x;
    });
    const nodes = [...new Set(devs.map(d => d.node).filter(Boolean))];
    for (const ref of ((c.status || {}).reservedFor || []).filter(r => (r.resource || 'pods') === 'pods')) {
      const p = pods.get(`${ns}/${ref.name}`), start = toEpoch(((p || {}).status || {}).startTime) ?? toEpoch(c.metadata.creationTimestamp) ?? t;
      const labels = ((p || {}).metadata || {}).labels || {}, owner = ((((p || {}).metadata || {}).ownerReferences) || [])[0] || {};
      out.push(Object.assign({ t: start, job: jobOfPod(p, ref.name), pod: ref.name, namespace: ns, claim: c.metadata.name },
        p ? { class: labels['gpu-health.aiinfra/class'] || labels['workload-class'] || (owner.kind === 'Job' ? 'batch' : 'inference'), owner: labels.team || labels.owner || '' } : {},
        nodes.length === 1 ? { node: nodes[0] } : {}, { gpuCount: devs.filter(d => !d.partition).length },
        devs.some(d => d.partition) ? { partitions: devs.filter(d => d.partition).length } : {}, { devices: devs, start, source: 'dra' }));
    }
  }
  return out;
}

// What a DeviceClass selects, when its CEL is the simple form the drivers ship: device.driver == 'X' (&& the type
// attribute == 'Y'). Anything else can't be evaluated here and is reported as such.
export function classSelector(cls) {
  const sels = ((cls.spec || {}).selectors || []).map(s => (s.cel || {}).expression || '').filter(Boolean);
  if (!sels.length) return null;
  const e = sels.join(' && ');
  const driver = (e.match(/device\.driver\s*==\s*['"]([^'"]+)['"]/) || [])[1];
  const type = (e.match(/device\.attributes\[['"][^'"]+['"]\]\.type\s*==\s*['"]([^'"]+)['"]/) || [])[1];
  const rest = e.replace(/device\.driver\s*==\s*['"][^'"]+['"]/, '').replace(/device\.attributes\[['"][^'"]+['"]\]\.type\s*==\s*['"][^'"]+['"]/, '').replace(/[\s&()]/g, '');
  return driver && !rest ? { driver, ...(type ? { type } : {}) } : null;
}

// The requests of a claim, v1 (exactly / firstAvailable) and v1beta1 (deviceClassName on the request) alike.
function requestsOf(c) {
  return (((c.spec || {}).devices || {}).requests || []).map(r => {
    const x = r.exactly || (r.firstAvailable ? null : r);
    const alts = x ? [x] : r.firstAvailable || [];
    return { name: r.name, alts: alts.map(a => ({ name: a.name, deviceClassName: a.deviceClassName, mode: a.allocationMode || 'ExactCount', count: a.allocationMode === 'All' ? Infinity : +(a.count || 1), selectors: (a.selectors || []).length })) };
  });
}

// The report: per node, what is published, taken and free; claims waiting and whether any node could take them; and
// claims holding a device that no ResourceSlice publishes any more (the driver dropped it: a GPU off the bus, a driver
// restart, a node gone).
export function draReport(objs) {
  const devices = devicesOf(objs), taken = takenSet(devices, objs.claims);
  const classes = Object.assign({}, KNOWN_CLASSES, ...objs.classes.map(c => ({ [c.metadata.name]: classSelector(c) })));
  const nodes = new Map();
  for (const d of devices.values()) {
    const n = d.node || `(pool ${d.pool})`;
    if (!nodes.has(n)) nodes.set(n, { node: n, driver: d.driver, sku: d.sku, gpus: 0, gpusFree: 0, partitions: 0, partitionsFree: 0 });
    const x = nodes.get(n), free = !taken.has(d.key);
    if (d.partition) { x.partitions++; if (free) x.partitionsFree++; } else { x.gpus++; if (free) x.gpusFree++; }
  }
  const freeBy = new Map();
  for (const d of devices.values()) if (!taken.has(d.key)) { const n = d.node || `(pool ${d.pool})`; if (!freeBy.has(n)) freeBy.set(n, []); freeBy.get(n).push(d); }
  const freeOn = (sel, node) => (freeBy.get(node) || []).filter(d => d.driver === sel.driver && (!sel.type || d.type === sel.type)).length;
  const pending = [];
  for (const c of objs.claims.filter(x => !isAllocated(x))) {
    const reqs = requestsOf(c), notes = [];
    // a claim's devices come from one node: some node must have, for every request, one alternative it can satisfy
    let best = null, fits = false, unknown = false;
    for (const n of nodes.keys()) {
      let ok = true, short = null;
      for (const r of reqs) {
        const alt = r.alts.find(a => { const sel = classes[a.deviceClassName]; if (!sel) return false; const f = freeOn(sel, n); return a.count === Infinity ? f > 0 : f >= a.count; });
        if (!alt) { ok = false; const a = r.alts[0] || {}; const sel = classes[a.deviceClassName]; if (!sel) unknown = true; else { const f = freeOn(sel, n); if (!short || f > short.free) short = { request: r.name, class: a.deviceClassName, need: a.count, free: f }; } }
      }
      if (ok) { fits = true; break; }
      if (short && (!best || short.free > best.free)) best = Object.assign({ node: n }, short);
    }
    for (const r of reqs) for (const a of r.alts) {
      if (!classes[a.deviceClassName]) notes.push(`class ${a.deviceClassName}: its selector is not one this report can evaluate`);
      if (a.selectors) notes.push(`request ${r.name}${a.name ? '/' + a.name : ''} has ${a.selectors} CEL selector(s): free counts ignore them, so they are an upper bound`);
    }
    let reason;
    if (fits) reason = notes.length ? 'a node has enough free devices of the class, but selectors may still rule them out' : 'a node has enough free devices: it waits on something else (scheduling, quota, the pod not yet created)';
    else if (unknown && !best) reason = 'no class it asks for could be evaluated';
    else if (!best) reason = 'no node publishes devices of the classes it asks for';
    else reason = `needs ${best.need === Infinity ? 'all' : best.need} ${best.class} on one node; the most free on one node is ${best.free} (${best.node})`;
    pending.push({ claim: c.metadata.name, namespace: c.metadata.namespace, since: toEpoch(c.metadata.creationTimestamp), fits, reason, ...(notes.length ? { notes: [...new Set(notes)] } : {}),
      requests: reqs.map(r => ({ name: r.name, classes: r.alts.map(a => a.deviceClassName), count: r.alts[0] ? (r.alts[0].count === Infinity ? 'All' : r.alts[0].count) : 1 })) });
  }
  const stale = [];
  for (const c of objs.claims) for (const r of resultsOf(c)) if (!devices.has(`${r.driver}/${r.pool}/${r.device}`)) {
    stale.push({ claim: c.metadata.name, namespace: c.metadata.namespace, device: r.device, driver: r.driver, pool: r.pool,
      pods: ((c.status || {}).reservedFor || []).map(x => x.name) });
  }
  const list = [...nodes.values()].sort((a, b) => a.node.localeCompare(b.node));
  const sum = k => list.reduce((s, x) => s + x[k], 0);
  return {
    totals: { nodes: list.length, gpus: sum('gpus'), gpusFree: sum('gpusFree'), partitions: sum('partitions'), partitionsFree: sum('partitionsFree'), claims: objs.claims.length,
      allocated: objs.claims.filter(isAllocated).length, pending: pending.length, stale: stale.length },
    nodes: list, pending, stale,
  };
}

// ---- device taints and tolerations (resource.k8s.io/v1; stable in Kubernetes 1.37) ----

// A taint as the API writes it: key, value, effect (None, NoSchedule or NoExecute) and timeAdded.
const taintOf = (x, source, extra = {}) => Object.assign({ key: String(x.key || ''), value: x.value == null ? undefined : String(x.value), effect: x.effect || 'NoSchedule', timeAdded: toEpoch(x.timeAdded) ?? undefined, source }, extra);
const clean = o => { for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k]; return o; };

// The taints a driver publishes on its devices (spec.devices[].taints; v1beta1 nests them under `basic`), from the
// newest generation of each pool, as devicesOf reads the devices: device key → taints.
export function sliceTaints({ slices }) {
  const gen = new Map();
  for (const s of slices) { const sp = s.spec || {}, k = `${sp.driver}/${(sp.pool || {}).name}`; gen.set(k, Math.max(gen.get(k) ?? -Infinity, +((sp.pool || {}).generation || 0))); }
  const out = new Map();
  for (const s of slices) {
    const sp = s.spec || {}, pool = (sp.pool || {}).name;
    if (+((sp.pool || {}).generation || 0) < gen.get(`${sp.driver}/${pool}`)) continue;
    for (const d of sp.devices || []) {
      const ts = d.taints || (d.basic && d.basic.taints) || [];
      if (ts.length) out.set(`${sp.driver}/${pool}/${d.name}`, ts.map(x => clean(taintOf(x, 'slice'))));
    }
  }
  return out;
}

// Does a DeviceTaintRule select this device? Its deviceSelector names a driver, pool and device; a field left out
// matches any, and an empty selector matches every device. A rule with no selector at all matches none.
export function ruleSelects(rule, dev) {
  const sel = (rule.spec || {}).deviceSelector;
  if (!sel) return false;
  return (!sel.driver || sel.driver === dev.driver) && (!sel.pool || sel.pool === dev.pool) && (!sel.device || sel.device === dev.name);
}

// A DeviceTaintRule: its taint, and where eviction stands (the EvictionInProgress condition the controller keeps).
export function ruleOf(rule) {
  const sp = rule.spec || {}, cond = (((rule.status || {}).conditions) || []).find(c => c.type === 'EvictionInProgress');
  return clean({ name: (rule.metadata || {}).name, selector: sp.deviceSelector || null, taint: clean(taintOf(sp.taint || {}, 'rule', { rule: (rule.metadata || {}).name })),
    eviction: cond ? clean({ inProgress: cond.status === 'True', reason: cond.reason || undefined, message: cond.message || undefined, since: toEpoch(cond.lastTransitionTime) ?? undefined }) : undefined });
}

// The tolerations a claim's requests carry, by request name: v1 `exactly` and `firstAvailable` sub-requests (named
// request/sub-request in an allocation result), v1beta1 on the request itself. An allocation result may carry the
// tolerations the scheduler used; those win.
export function claimTolerations(c) {
  const out = new Map();
  for (const r of (((c.spec || {}).devices || {}).requests || [])) {
    if (r.exactly) out.set(r.name, r.exactly.tolerations || []);
    else if (r.firstAvailable) for (const a of r.firstAvailable) out.set(`${r.name}/${a.name}`, a.tolerations || []);
    else out.set(r.name, r.tolerations || []);
  }
  return out;
}

// A toleration matches a taint as a pod's does: Exists (or no operator and no key) matches any value, Equal the
// value; no key matches every key; no effect matches every effect. An empty toleration matches every taint.
export function tolerates(tol, taint) {
  if (tol.effect && tol.effect !== taint.effect) return false;
  const op = tol.operator || (tol.key ? 'Equal' : 'Exists');
  if (!tol.key) return op === 'Exists';
  if (tol.key !== taint.key) return false;
  return op === 'Exists' || String(tol.value ?? '') === String(taint.value ?? '');
}
