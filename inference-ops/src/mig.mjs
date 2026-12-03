// MIG packing: the small models around an LLM (embedders, rerankers, guard and router models, speech) each get a
// whole GPU by default and use a fraction of it. Multi-Instance GPU splits an A100, H100, H200 or B200 into up to
// seven isolated instances. This picks each workload's smallest MIG profile that holds its memory and compute, packs
// the instances onto as few GPUs as the placement rules allow, and writes the layouts.
//
// A GPU has 8 memory slices and 7 compute slices. An instance of profile Ng.Mgb takes N compute slices and a run of
// memory slices that must start at one of the profile's placements (as `nvidia-smi mig -lgipp` lists them):
//   1g (1 slice):  starts 0..6      1g (2 slices): 0, 2, 4, 6      2g: 0, 2, 4      3g: 0, 4      4g: 0      7g: 0
// A set of instances fits a GPU when the compute slices add up to at most 7 and the memory runs can be placed without
// overlap; that is checked exactly by search (a 3g has to go at 4 for 3g + 2g + 1g + 1g to fit).

// profiles per GPU: [name, compute slices, memory slices, placements]
const SHAPES = [['1g', 1, 1, [0, 1, 2, 3, 4, 5, 6]], ['1g', 1, 2, [0, 2, 4, 6]], ['2g', 2, 2, [0, 2, 4]], ['3g', 3, 4, [0, 4]], ['4g', 4, 4, [0]], ['7g', 7, 8, [0]]];
const MEM = { A100: [10, 20, 20, 40, 40, 80], H100: [10, 20, 20, 40, 40, 80], H200: [18, 35, 35, 71, 71, 141], B200: [23, 45, 45, 90, 90, 180] };

export function profiles(gpu) {
  const m = MEM[gpu];
  if (!m) throw new Error(`MIG profiles are known for ${Object.keys(MEM).join(', ')}; not ${gpu}`);
  return SHAPES.map(([g, c, s, at], i) => ({ name: `${g}.${m[i]}gb`, compute: c, slices: s, memGB: m[i], placements: at }));
}

// can this multiset of profiles be placed on one GPU?
const memo = new Map();
export function fits(list) {
  if (list.reduce((a, p) => a + p.compute, 0) > 7 || list.reduce((a, p) => a + p.slices, 0) > 8) return false;
  const key = list.map(p => `${p.compute}/${p.slices}`).sort().join(',') + '|' + list.map(p => p.placements.join('.')).sort().join(',');
  if (memo.has(key)) return memo.get(key);
  // biggest first: they have the fewest placements
  const ps = list.slice().sort((a, b) => b.slices - a.slices || a.placements.length - b.placements.length);
  const used = new Array(8).fill(false);
  const go = i => {
    if (i === ps.length) return true;
    for (const s of ps[i].placements) {
      if (s + ps[i].slices > 8) continue;
      let free = true;
      for (let k = s; k < s + ps[i].slices; k++) if (used[k]) { free = false; break; }
      if (!free) continue;
      for (let k = s; k < s + ps[i].slices; k++) used[k] = true;
      if (go(i + 1)) return true;
      for (let k = s; k < s + ps[i].slices; k++) used[k] = false;
    }
    return false;
  };
  const ok = go(0);
  memo.set(key, ok);
  return ok;
}

// the smallest profile (fewest compute slices, then memory) with the memory and compute a workload needs; a usable
// share of each profile's memory (headroom for the driver and fragmentation)
export function pickProfile(ps, { memGB, gpuShare }, usable = 0.95) {
  const needC = Math.max(1, Math.ceil(gpuShare * 7 - 1e-9));
  const ok = ps.filter(p => p.memGB * usable >= memGB && p.compute >= needC);
  if (!ok.length) return null;
  return ok.sort((a, b) => a.compute - b.compute || a.slices - b.slices)[0];
}

// first-fit decreasing over GPUs, with the exact placement check
export function pack(instances) {
  const gpus = [];
  const order = instances.slice().sort((a, b) => b.profile.slices - a.profile.slices || b.profile.compute - a.profile.compute || a.workload.localeCompare(b.workload));
  for (const it of order) {
    let g = gpus.find(x => fits(x.map(y => y.profile).concat(it.profile)));
    if (!g) { g = []; gpus.push(g); }
    g.push(it);
  }
  return gpus;
}

export function plan({ gpu, workloads, pricePerGpuHour = 0 }) {
  const ps = profiles(gpu);
  const rows = workloads.map(w => Object.assign({}, w, { profile: pickProfile(ps, w) }));
  const whole = rows.filter(r => !r.profile), instances = [];
  for (const r of rows) if (r.profile) for (let k = 0; k < r.replicas; k++) instances.push({ workload: r.name, profile: r.profile });
  const packed = pack(instances);
  const wholeGpus = rows.reduce((a, r) => a + r.replicas * Math.max(1, Math.ceil(r.gpuShare - 1e-9)), 0);
  const migGpus = packed.length + whole.reduce((a, r) => a + r.replicas * Math.max(1, Math.ceil(r.gpuShare - 1e-9)), 0);
  const layouts = packed.map((g, i) => ({ gpu: i, instances: g.map(x => ({ workload: x.workload, profile: x.profile.name })), computeUsed: g.reduce((a, x) => a + x.profile.compute, 0), memSlicesUsed: g.reduce((a, x) => a + x.profile.slices, 0) }));
  return { gpu, profiles: ps.map(p => p.name), workloads: rows.map(r => ({ name: r.name, replicas: r.replicas, memGB: r.memGB, gpuShare: r.gpuShare, profile: r.profile ? r.profile.name : null, k8sResource: r.profile ? `nvidia.com/mig-${r.profile.name}` : 'nvidia.com/gpu' })),
    wholeGpus, migGpus, saved: wholeGpus - migGpus, savedPerMonth: (wholeGpus - migGpus) * pricePerGpuHour * 730, layouts, unpackable: whole.map(r => r.name) };
}

// one NVIDIA mig-parted config per distinct layout (for the GPU Operator's MIG manager)
export function migParted(p) {
  const configs = {}, byKey = new Map();
  for (const l of p.layouts) {
    const counts = {};
    for (const x of l.instances) counts[x.profile] = (counts[x.profile] || 0) + 1;
    const key = Object.entries(counts).sort().map(([k, v]) => `${v}x${k}`).join('+');
    if (!byKey.has(key)) byKey.set(key, { name: `aiinfra-${byKey.size + 1}`, counts, gpus: [] });
    byKey.get(key).gpus.push(l.gpu);
  }
  for (const c of byKey.values()) configs[c.name] = [{ devices: 'all', 'mig-enabled': true, 'mig-devices': c.counts }];
  return { config: { version: 'v1', 'mig-configs': configs }, assignment: [...byKey.values()].map(c => ({ config: c.name, gpus: c.gpus.length, layout: Object.entries(c.counts).map(([k, v]) => `${v}× ${k}`).join(' + ') })) };
}
