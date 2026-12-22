// One log view across every source, each line resolved to the GPU it concerns and what ran there.
//
// When a GPU fails, the evidence is spread across sources that name it differently:
//   the kernel log           by PCI address          NVRM: Xid (PCI:0000:3b:00): 79, GPU has fallen off the bus
//   NVSentinel, DRA          by UUID                 GPU-8f2c… quarantined
//   DCGM, gpu-health         by node and index       gpu-a17 GPU 3: xid79, ECC DBE +1
//   NCCL and PyTorch logs    by node and rank        NCCL WARN … unhandled cuda error
//   Kubernetes               by pod and node         Pod llama-0 BackOff, node NotReady
//   NIC counters, changes    by node and port        mlx5_0/1 link down; driver 550 → 560
// This merges them into one time-ordered stream. Every line gets the same identity: node, GPU index, UUID, and the
// pods and jobs that held that GPU at that moment (placements, DRA devices by UUID, DCGM pod labels), so a failure
// reads as one story whatever source it came from.
import { identityIndex } from './identity.mjs';
import { ERROR_COUNTERS } from './adapters/fabric.mjs';

const safe = (store, kind, opts) => { try { return store.query(kind, opts); } catch { return []; } };
const SEV_RANK = { hard: 3, soft: 2, info: 1, ignore: 0 };
const HARD_STATES = new Set(['quarantined', 'remediate', 'diagnose', 'rma']);

// Who held each GPU and when: intervals from placements, by node/index (DRA UUIDs resolved through inventory)
function holders(store, idx, to) {
  const byGpu = new Map(), byNode = new Map();
  const put = (m, k, v) => { if (!m.has(k)) m.set(k, []); m.get(k).push(v); };
  for (const p of safe(store, 'placement', { to })) {
    const who = { pod: p.pod, job: String(p.job).split('#')[0], pool: p.pool, start: p.start ?? p.t, end: p.end ?? Infinity };
    let any = false;
    for (const d of p.devices || []) {
      const u = d.uuid && idx.byUuid.get(d.uuid), node = d.node || (u && u.node), gpu = d.gpu != null ? String(d.gpu) : u && u.gpu;
      if (node && gpu != null) { put(byGpu, `${node}/${gpu}`, who); any = true; }
    }
    if (!any && p.node) put(byNode, p.node, who);
  }
  // DCGM samples carry the pod on a GPU: a point-in-time holder, good for ±10 minutes
  for (const d of safe(store, 'device', { to, where: d => d.job })) put(byGpu, `${d.node}/${d.gpu}`, { pod: d.job, job: d.job, start: d.t - 600, end: d.t + 600, sampled: true });
  return (node, gpu, t) => {
    const hit = h => h.start <= t && t <= h.end;
    const g = gpu != null ? (byGpu.get(`${node}/${gpu}`) || []).filter(hit) : [];
    const n = (byNode.get(node) || []).filter(hit);
    const seen = new Set(), out = [], short = x => String(x || '').split('/').pop();
    // placements first, so a DCGM pod label (a bare pod name) folds into the placement's namespace/pod
    const all = [...g, ...(gpu == null ? [...byGpu.entries()].filter(([k]) => k.startsWith(`${node}/`)).flatMap(([, v]) => v.filter(hit)) : []), ...n].sort((a, b) => !!a.sampled - !!b.sampled);
    for (const h of all) {
      const k = short(h.pod || h.job); if (seen.has(k)) continue; seen.add(k);
      out.push({ pod: h.pod, job: h.job, ...(h.pool ? { pool: h.pool } : {}), ...(gpu != null && !g.includes(h) ? { nodeLevel: true } : {}) });
    }
    return out;
  };
}

// Every event in the window as { t, source, kind, node, gpu?, uuid?, severity, code, msg, who: [{pod, job}] }
export function logView(store, { from, to, severity = 'soft', target } = {}) {
  const idx = identityIndex(store, { at: to }), who = holders(store, idx, to);
  const uuidOf = new Map(); for (const [u, v] of idx.byUuid) if (!v.mig) uuidOf.set(`${v.node}/${v.gpu}`, u);
  const ev = [];
  const push = e => {
    if (e.gpu != null) e.gpu = String(e.gpu);
    if (e.node && e.gpu != null && !e.uuid) e.uuid = uuidOf.get(`${e.node}/${e.gpu}`);
    for (const k of Object.keys(e)) if (e[k] === undefined || e[k] === null) delete e[k];
    ev.push(e);
  };
  // logs: kernel (PCI), NVSentinel (UUID), app/NCCL (rank), Kubernetes events (pod)
  for (const l of safe(store, 'log', { from, to })) {
    let node = l.node, gpu = l.gpu, how = l.gpu != null ? 'index' : undefined;
    if (gpu == null && l.pci && node) { const g = idx.byPci.get(`${node}|${String(l.pci).toLowerCase()}`); if (g != null) { gpu = g; how = 'pci'; } }
    if (gpu == null && l.gpuUuid) { const u = idx.byUuid.get(l.gpuUuid); if (u) { node = node || u.node; gpu = u.gpu; how = 'uuid'; } }
    push({ t: l.t, source: l.source || 'log', kind: 'log', node, gpu, uuid: l.gpuUuid, pci: l.pci, rank: l.rank, pod: l.pod, severity: l.severity || 'info', code: l.code, class: l.class, msg: l.msg, resolvedBy: how });
  }
  for (const h of safe(store, 'health', { from, to })) push({ t: h.t, source: 'gpu-health', kind: 'health', node: h.node, gpu: h.gpu, severity: HARD_STATES.has(h.to) ? 'hard' : h.to === 'suspect' ? 'soft' : 'info', code: `${h.from || '?'}→${h.to}`, msg: h.why });
  // device samples: a fault code the first time it shows, and uncorrectable ECC or a pending remap as it appears
  const dev = safe(store, 'device', { from, to }).sort((a, b) => a.t - b.t), last = new Map();
  // The uncorrectable ECC count is a running total per GPU, so a rise is measured from the GPU's last reading of it: a
  // sample without the field is not a zero (ingest drops DCGM's "not supported" and "nothing sampled yet" sentinels, and
  // some sources don't export ECC), and the reading before the window counts, or a rise on its first sample is lost.
  const dbe = new Map();
  if (Number.isFinite(from)) for (const d of safe(store, 'device', { to: from, where: r => Number.isFinite(r.eccDbeTotal) })) { const k = `${d.node}/${d.gpu}`, b = dbe.get(k); if (!b || d.t >= b.t) dbe.set(k, { t: d.t, v: d.eccDbeTotal }); }
  for (const d of dev) {
    const k = `${d.node}/${d.gpu}`, p = last.get(k);
    for (const f of d.faults || []) if (!(p?.faults || []).includes(f)) push({ t: d.t, source: d.source || 'exporter', kind: 'device', node: d.node, gpu: d.gpu, severity: 'hard', code: f, msg: `reported by ${d.source || 'the exporter'}` });
    if (Number.isFinite(d.eccDbeTotal)) {
      const b = dbe.get(k);
      if (b && d.eccDbeTotal > b.v) push({ t: d.t, source: d.source || 'exporter', kind: 'device', node: d.node, gpu: d.gpu, severity: 'hard', code: 'ecc_dbe', msg: `uncorrectable ECC +${d.eccDbeTotal - b.v}` });
      dbe.set(k, { t: d.t, v: d.eccDbeTotal });
    }
    if (d.remapPending && !p?.remapPending) push({ t: d.t, source: d.source || 'exporter', kind: 'device', node: d.node, gpu: d.gpu, severity: 'hard', code: 'remap_pending', msg: 'row remap pending: reset the GPU' });
    last.set(k, d);
  }
  // admission and diagnostics that failed; SDC canaries that disagreed
  for (const c of safe(store, 'check', { from, to, where: c => c.ok === false })) push({ t: c.t, source: c.source || 'check', kind: 'check', node: c.node, gpu: c.gpu, severity: 'hard', code: `${c.check} failed`, msg: c.detail });
  for (const c of safe(store, 'sdc_check', { from, to, where: c => c.ok === false })) push({ t: c.t, source: c.source || 'sdc-canary', kind: 'check', node: c.node, gpu: c.gpu, severity: 'hard', code: 'sdc_mismatch', msg: `${c.test || c.check}: checksum disagrees with peers` });
  // NIC and switch ports: error counters that grew between consecutive records
  const ports = safe(store, 'port', { from, to }).sort((a, b) => a.t - b.t), lp = new Map();
  for (const r of ports) {
    const k = `${r.switch}|${r.port}`, p = lp.get(k); lp.set(k, r);
    if (!p) continue;
    const grew = ERROR_COUNTERS.filter(c => Number.isFinite(r[c]) && Number.isFinite(p[c]) && r[c] > p[c]);
    if (!grew.length) continue;
    const node = r.nic ? r.switch : r.peer;
    push({ t: r.t, source: r.source || 'port', kind: 'port', node, severity: grew.includes('linkDowned') ? 'hard' : 'soft', code: `${r.nic ? '' : `${r.switch}/`}${r.port}: ${grew.join(', ')}`, msg: grew.map(c => `${c} +${r[c] - p[c]}`).join(', ') });
  }
  // job outcomes and placements starting or ending, so a failure lines up with what was running
  for (const j of safe(store, 'job', { from, to, where: j => j.status && j.status !== 'ok' })) push({ t: j.t, source: j.source || 'scheduler', kind: 'job', job: j.job, node: j.node || (j.nodes?.length === 1 ? j.nodes[0] : j.devices?.[0]?.node), severity: j.cause === 'device' ? 'hard' : 'soft', code: `job ${j.status}`, msg: [j.cause && `cause ${j.cause}`, j.exitCode != null && `exit ${j.exitCode}`].filter(Boolean).join(', ') });
  for (const c of safe(store, 'change', { from, to })) push({ t: c.t, source: c.source || 'change', kind: 'change', node: idx.nodes.has(c.target) ? c.target : undefined, target: c.target, severity: 'info', code: `${c.kind} ${c.target}`, msg: c.summary });
  // the identity on every line: who held the GPU (or node) at that moment
  for (const e of ev) {
    if (e.node) { const w = who(e.node, e.gpu, e.t); if (w.length) e.who = w; }
    if (e.pod && !e.who) e.who = [{ pod: e.pod }];
  }
  const min = SEV_RANK[severity] ?? 0;
  let out = ev.filter(e => (SEV_RANK[e.severity] ?? 0) >= min || e.kind === 'change' || e.kind === 'job');
  if (target) out = out.filter(matcher(target, idx));
  return out.sort((a, b) => a.t - b.t || (SEV_RANK[b.severity] ?? 0) - (SEV_RANK[a.severity] ?? 0));
}

// TARGET: GPU-UUID | MIG-UUID | NODE/INDEX | NODE | pod:NAME | job:NAME | pool:NAME
export function matcher(target, idx) {
  const t = String(target);
  if (/^(GPU|MIG)-/.test(t)) { const u = idx.byUuid.get(t); return e => e.uuid === t || (u && e.node === u.node && (e.gpu == null || e.gpu === u.gpu)); }
  const m = t.match(/^([^/:]+)\/(\d+)$/);
  if (m) return e => e.node === m[1] && (e.gpu == null || e.gpu === m[2]);
  const k = t.match(/^(pod|job|pool):(.+)$/);
  if (k) {
    const [, kind, name] = k, hit = w => (kind === 'pod' ? w.pod === name || String(w.pod || '').endsWith(`/${name}`) : kind === 'job' ? w.job === name : w.pool === name);
    return e => (e.who || []).some(hit) || (kind === 'job' && e.job === name) || e.target === name || String(e.target || '').endsWith(`/${name}`);
  }
  return e => e.node === t || e.target === t;
}

// The story in one paragraph: the first hard event, what it hit, and what followed
export function storyOf(events) {
  const hard = events.filter(e => e.severity === 'hard');
  if (!hard.length) return null;
  const first = hard[0], gpus = [...new Set(hard.filter(e => e.gpu != null).map(e => `${e.node}/${e.gpu}`))];
  const victims = [...new Set(events.filter(e => e.t >= first.t).flatMap(e => (e.who || []).map(w => w.pod || w.job)))];
  const sources = [...new Set(hard.map(e => e.source))];
  const after = events.filter(e => e.t > first.t && (e.kind === 'job' || e.kind === 'health' || e.source === 'kubernetes-events')).slice(0, 4);
  return { first, gpus, victims, sources, after, hardCount: hard.length };
}
