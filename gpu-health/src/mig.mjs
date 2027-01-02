// MIG instances over a report window: what each GPU instance ran, how busy it was, which held a pod and did nothing,
// and when a GPU's MIG layout changed under a running exporter.
//
// Input: samples whose `mig` list ingest filled from dcgm-exporter's instance series (GPU_I_ID, GPU_I_PROFILE; see
// MIG_LABELS in ingest.mjs). Each instance is keyed node/gpu/id. Activity is the instance's own profiling readings
// (tensor, SM, HBM bandwidth as fractions), averaged over the samples that carry them.
//
// Findings:
//   idle-instance      an instance that held a pod for at least `efficiency.idleAlertMin` minutes of samples with tensor
//                      activity below `efficiency.idleTensor` and HBM bandwidth below `efficiency.idleDram` on average:
//                      the same idle-allocated test gpu-health applies to whole GPUs, on the slice the pod holds
//   unused-instance    an instance that no sample in the window shows a pod on: carved out, holding nothing
//   layout-changed     the set of instances (id → profile) on a GPU differs between two samples. dcgm-exporter 4.8.4
//                      needs a restart after MIG instances are created or removed on a live GPU, so the series after
//                      the change may still describe the old layout until the exporter pod restarts
//   no-instance-data   a GPU seen with instances earlier in the window whose later samples carry none: the exporter
//                      stopped publishing instance series (restart, MIG disabled, or the collector list changed)
// Read-only; it reasons only about the samples given.

export const SOURCES = {
  exporter: 'https://docs.nvidia.com/datacenter/cloud-native/gpu-telemetry/latest/dcgm-exporter.html',
  exporter484: 'https://github.com/NVIDIA/dcgm-exporter/releases',
};

const FIELDS = ['tensor', 'sm', 'dram'];
const mean = xs => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const layoutOf = s => (s.mig || []).map(i => `${i.id}:${i.profile || '?'}`).join(',');
const iso = t => new Date(t * 1000).toISOString().replace('.000Z', 'Z');

export function migSummary(samples, cfg = {}, { from = -Infinity, to = Infinity } = {}) {
  const eff = Object.assign({ idleTensor: 0.05, idleDram: 0.10, idleAlertMin: 10 }, (cfg && cfg.efficiency) || {});
  const inWin = samples.filter(s => s.t >= from && s.t <= to).sort((a, b) => a.t - b.t);
  const gpus = new Map(); // node/gpu → { node, gpu, sku, samples: [] } for GPUs that show instances in the window
  for (const s of inWin) {
    const key = s.node + '/' + s.gpu;
    if (!gpus.has(key) && !(s.mig && s.mig.length)) continue;
    if (!gpus.has(key)) gpus.set(key, { node: s.node, gpu: s.gpu, sku: s.sku || '', samples: [] });
    gpus.get(key).samples.push(s);
  }
  const instances = [], findings = [];
  for (const [key, g] of gpus) {
    const byId = new Map();
    let prev = null, lastWith = null;
    for (let n = 0; n < g.samples.length; n++) {
      const s = g.samples[n], step = n + 1 < g.samples.length ? g.samples[n + 1].t - s.t : null;
      if (s.mig && s.mig.length) {
        const layout = layoutOf(s);
        if (prev !== null && layout !== prev.layout) {
          findings.push({ severity: 'warning', rule: 'layout-changed', key, node: g.node, gpu: g.gpu, t: s.t,
            message: `MIG layout on ${key} changed at ${iso(s.t)}: ${prev.layout} → ${layout}.`,
            fix: `Check that the dcgm-exporter pod on ${g.node} restarted after ${iso(s.t)}: from 4.8.4 the exporter needs a restart after MIG instances are created or removed on a live GPU, and until then its instance series can describe the old layout.`,
            source: SOURCES.exporter484 });
        }
        prev = { layout, t: s.t };
        lastWith = s.t;
        for (const i of s.mig) {
          if (!byId.has(i.id)) byId.set(i.id, { key: `${key}/${i.id}`, node: g.node, gpu: g.gpu, id: i.id, profiles: new Set(), jobs: new Set(), n: 0, held: 0, heldSec: 0, vals: { tensor: [], sm: [], dram: [] }, heldVals: { tensor: [], dram: [] }, faults: new Set(), first: s.t, last: s.t });
          const r = byId.get(i.id);
          r.n++; r.last = s.t;
          if (i.profile) r.profiles.add(i.profile);
          for (const f of FIELDS) if (Number.isFinite(i[f])) r.vals[f].push(i[f]);
          for (const c of i.faults || []) r.faults.add(c);
          if (i.job) {
            r.jobs.add(i.job); r.held++;
            if (step !== null && step > 0) r.heldSec += step;
            for (const f of ['tensor', 'dram']) if (Number.isFinite(i[f])) r.heldVals[f].push(i[f]);
          }
        }
      }
    }
    const tail = g.samples.filter(s => s.t > lastWith && !(s.mig && s.mig.length));
    if (tail.length) {
      findings.push({ severity: 'warning', rule: 'no-instance-data', key, node: g.node, gpu: g.gpu, t: tail[0].t,
        message: `${key} showed MIG instances until ${iso(lastWith)}; its ${tail.length} later sample${tail.length === 1 ? '' : 's'} carry none.`,
        fix: `Check the dcgm-exporter on ${g.node}: whether MIG was turned off, the exporter restarted without its instance series, or its collector list changed. Until instance series come back, no pod on this GPU is measured.`,
        source: SOURCES.exporter });
    }
    for (const r of byId.values()) {
      const profile = [...r.profiles].pop() || null;
      const out = { key: r.key, node: r.node, gpu: r.gpu, id: r.id, profile, profiles: [...r.profiles], jobs: [...r.jobs].sort(), samples: r.n,
        heldSamples: r.held, tensorMean: mean(r.vals.tensor), smMean: mean(r.vals.sm), dramMean: mean(r.vals.dram), faults: [...r.faults], from: r.first, to: r.last };
      instances.push(out);
      if (!r.held) {
        findings.push({ severity: 'info', rule: 'unused-instance', key: r.key, node: r.node, gpu: r.gpu, instance: r.id, profile,
          message: `MIG instance ${r.id}${profile ? ` (${profile})` : ''} on ${key} held no pod in ${r.n} sample${r.n === 1 ? '' : 's'}.`,
          fix: 'A carved-out instance nobody uses: give it to a waiting workload, or fold it into a layout with fewer, larger instances (behind your MIG change process).',
          source: SOURCES.exporter });
        continue;
      }
      const t = mean(r.heldVals.tensor), d = mean(r.heldVals.dram);
      const idle = t !== null && t < eff.idleTensor && (d === null || d < eff.idleDram);
      if (idle && r.heldSec >= eff.idleAlertMin * 60) {
        findings.push({ severity: 'warning', rule: 'idle-instance', key: r.key, node: r.node, gpu: r.gpu, instance: r.id, profile, jobs: out.jobs,
          message: `MIG instance ${r.id}${profile ? ` (${profile})` : ''} on ${key} is held by ${out.jobs.join(', ')} and idle: tensor ${(t * 100).toFixed(1)}%${d === null ? '' : `, HBM bandwidth ${(d * 100).toFixed(1)}%`} on average over ${Math.round(r.heldSec / 60)} min.`,
          fix: `Reclaim the instance from ${out.jobs.join(', ')}, or move it to a smaller profile; gpu-health's whole-GPU idle check can't see a pod that holds a slice.`,
          source: SOURCES.exporter });
      }
    }
  }
  instances.sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));
  const capacity = capacityOf(gpus);
  const sev = { warning: 0, info: 1 };
  findings.sort((a, b) => sev[a.severity] - sev[b.severity] || a.key.localeCompare(b.key, undefined, { numeric: true }) || (a.t || 0) - (b.t || 0));
  return {
    gpus: gpus.size, instances, findings, capacity,
    counts: { instances: instances.length, held: instances.filter(i => i.heldSamples).length, idle: findings.filter(f => f.rule === 'idle-instance').length, unused: findings.filter(f => f.rule === 'unused-instance').length },
    scope: 'MIG instances as dcgm-exporter publishes them (GPU_I_ID, GPU_I_PROFILE). Activity is each instance\'s own profiling readings; device-wide readings (temperature, power, memory, ECC) stay on the GPU.',
  };
}

// Capacity as the GPUs stand at the end of the window: the instances in each GPU's last sample, whether a pod holds each
// one there, and the free slices by profile. A GPU whose last sample carries no instances is left out (its
// no-instance-data finding says why); the count is a snapshot, not an average over the window.
export function capacityOf(gpus) {
  const byProfile = new Map();
  let instances = 0, held = 0, gpusWithFree = 0, gpusCounted = 0;
  for (const g of gpus.values()) {
    const last = g.samples[g.samples.length - 1];
    if (!last || !(last.mig && last.mig.length)) continue;
    gpusCounted++;
    let free = 0;
    for (const i of last.mig) {
      const profile = i.profile || '?';
      const row = byProfile.get(profile) || { profile, instances: 0, held: 0, free: 0 };
      row.instances++; instances++;
      if (i.job) { row.held++; held++; } else { row.free++; free++; }
      byProfile.set(profile, row);
    }
    if (free) gpusWithFree++;
  }
  return {
    gpus: gpusCounted, gpusWithFree, instances, held, free: instances - held,
    byProfile: [...byProfile.values()].sort((a, b) => a.profile.localeCompare(b.profile, undefined, { numeric: true })),
  };
}
