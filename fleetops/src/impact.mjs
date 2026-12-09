// Blast radius: from one thing that is wrong (a GPU by UUID or node/index, a node, a pod, a job or a serving pool) to
// everything it touches, the evidence against it and the one action that fits.
//
// The sources name the same things differently: DCGM by node and index (and the pod on it), NVSentinel and DRA by GPU
// UUID, kernel logs by PCI address, Kubernetes by pod and node, serving and flow control by pool and tenant. The data
// layer holds all of them; this resolves them into one graph at a moment in time:
//
//   GPU (node/index) ⇄ UUID ⇄ PCI address ⇄ MIG devices      inventory.gpus (nvidia-smi -q, amd-smi static, Kubernetes DRA)
//   GPU → pods and jobs                                         placement.devices (DRA, Philly), device samples' pod label (DCGM)
//   node → pods and jobs whose devices aren't known             placement.node + gpuCount (Kubernetes pods)
//   job → serving pool                                          placement.pool, or a serving/flow pool of the job's name
//   pool → priority bands and tenants                           flow records (llm-d flow control), when imported
//   GPU and node → evidence                                     log (by index, PCI or UUID), health, device faults
//   node → its network links                                    port records (switch side via ibnetdiscover or peer, NIC side)
//
// Then: which pools lose which share of their replicas, which tenants and priority bands are behind them, and an action
// for a person to take through the tools that already gate it (gpu-health's approvals, inference-ops' shift plan).
import { nodeLinks, linkEvidence, counters } from './fabric-impact.mjs';

const isUuid = s => /^(GPU|MIG)-[0-9a-fA-F-]{8,}$/.test(s);
const HARD_STATES = new Set(['quarantined', 'remediate', 'diagnose', 'rma']);

function latestBy(recs, keyOf) {
  const m = new Map();
  for (const r of recs) { const k = keyOf(r); if (k == null) continue; const p = m.get(k); if (!p || p.t <= r.t) m.set(k, r); }
  return m;
}
const safeQuery = (store, kind, opts) => { try { return store.query(kind, opts); } catch { return []; } };

// The identity index at `at`: the latest inventory per node.
export function identityIndex(store, { at } = {}) {
  const inv = latestBy(safeQuery(store, 'inventory', { to: at }), r => r.node);
  const byUuid = new Map(), byPci = new Map(), gpusOf = new Map(), nodes = new Set();
  for (const [node, r] of inv) {
    nodes.add(node);
    const list = [];
    for (const g of r.gpus || []) {
      const key = `${node}/${g.gpu}`;
      list.push(key);
      if (g.uuid) byUuid.set(g.uuid, { node, gpu: String(g.gpu), uuid: g.uuid });
      if (g.pci) byPci.set(`${node}|${String(g.pci).toLowerCase()}`, String(g.gpu));
      for (const m of g.mig || []) if (m.uuid) byUuid.set(m.uuid, { node, gpu: String(g.gpu), uuid: g.uuid, mig: m.uuid, profile: m.profile });
    }
    if (!list.length && r.devices > 0) for (let i = 0; i < r.devices; i++) list.push(`${node}/${i}`);
    gpusOf.set(node, list);
  }
  return { byUuid, byPci, gpusOf, nodes, inventory: inv };
}

// A placement's devices as node/index keys (a MIG device counts as its GPU)
function deviceKeys(p, idx) {
  const out = [];
  for (const d of p.devices || []) {
    const u = d.uuid && idx.byUuid.get(d.uuid), parent = d.parentUUID && idx.byUuid.get(d.parentUUID);
    const node = d.node || (u && u.node) || p.node, gpu = d.gpu != null ? String(d.gpu) : u ? u.gpu : parent ? parent.gpu : null;
    if (node && gpu != null) out.push(`${node}/${gpu}`);
  }
  return out;
}

// The workloads running at `at`: one per pod (or job when there is no pod), the latest record of each
function activeWorkloads(store, idx, { at, lookbackS }) {
  const recs = safeQuery(store, 'placement', { to: at }).filter(p => (p.start ?? p.t) <= at && (p.end == null || p.end > at));
  const latest = latestBy(recs, p => `${p.namespace || ''}/${p.pod || p.job}`);
  const out = [];
  for (const p of latest.values()) {
    const keys = deviceKeys(p, idx);
    out.push({ job: String(p.job).split('#')[0], pod: p.pod, namespace: p.namespace, class: p.class, owner: p.owner, pool: p.pool,
      node: p.node || (keys[0] && keys[0].split('/')[0]), gpus: keys, nodeLevel: !keys.length && !!p.node, gpuCount: p.gpuCount, source: p.source });
  }
  // the pod a DCGM sample names on a GPU, for pods no placement maps to devices
  const samples = latestBy(safeQuery(store, 'device', { from: at - lookbackS, to: at, where: s => s.job }), s => `${s.node}/${s.gpu}`);
  for (const [key, s] of samples) {
    const w = out.find(x => x.pod === s.job || (x.job === s.job && !x.pod));
    if (w) { if (!w.gpus.includes(key)) w.gpus.push(key); w.nodeLevel = false; } else out.push({ job: s.job, pod: s.job, node: s.node, gpus: [key], nodeLevel: false, source: 'device-label' });
  }
  return out;
}

// What the target names: GPUs (node/index keys) and nodes, or workloads and pools directly
export function resolveTarget(target, idx, { workloads, pools }) {
  const t = String(target).trim(), out = { kind: null, gpus: new Set(), nodes: new Set(), workloads: [], pools: new Set() };
  const [prefix, rest] = t.includes(':') && !isUuid(t) && !/^\d{4}:/.test(t) ? [t.slice(0, t.indexOf(':')), t.slice(t.indexOf(':') + 1)] : [null, t];
  const byJob = j => workloads.filter(w => w.job === j || w.pool === j), byPod = p => workloads.filter(w => w.pod === p);
  if (isUuid(rest) && !prefix) {
    const u = idx.byUuid.get(rest);
    if (u) { out.kind = u.mig ? 'mig' : 'gpu'; out.gpus.add(`${u.node}/${u.gpu}`); out.nodes.add(u.node); }
    return out;
  }
  if (prefix === 'pool' || (!prefix && pools.has(rest))) { out.kind = 'pool'; out.pools.add(rest); out.workloads = byJob(rest); return out; }
  if (prefix === 'pod' || (!prefix && byPod(rest).length)) { out.kind = 'pod'; out.workloads = byPod(rest); return out; }
  if (prefix === 'job' || (!prefix && !idx.nodes.has(rest) && byJob(rest).length)) { out.kind = 'job'; out.workloads = byJob(rest); return out; }
  const m = rest.match(/^(.+)\/(\d+)$/);
  if (m && (idx.nodes.has(m[1]) || workloads.some(w => w.node === m[1]))) { out.kind = 'gpu'; out.gpus.add(`${m[1]}/${m[2]}`); out.nodes.add(m[1]); return out; }
  if (prefix === 'node' || idx.nodes.has(rest) || workloads.some(w => w.node === rest)) {
    out.kind = 'node'; out.nodes.add(rest);
    for (const k of idx.gpusOf.get(rest) || []) out.gpus.add(k);
    return out;
  }
  return out;
}

// Evidence against the GPUs and nodes in the window: logs (resolved by index, PCI address or UUID), gpu-health state
// changes and device fault codes; hard (a fault or a state out of service) or soft (suspect, soft errors)
function evidence(store, idx, gpus, nodes, { from, to }) {
  const out = [];
  const keyOfLog = l => {
    if (l.gpu != null) return `${l.node}/${l.gpu}`;
    if (l.pci) { const g = idx.byPci.get(`${l.node}|${String(l.pci).toLowerCase()}`); if (g != null) return `${l.node}/${g}`; }
    if (l.gpuUuid) { const u = idx.byUuid.get(l.gpuUuid); if (u) return `${u.node}/${u.gpu}`; }
    return null;
  };
  for (const l of safeQuery(store, 'log', { from, to, where: l => nodes.has(l.node) || (l.gpuUuid && idx.byUuid.has(l.gpuUuid)) })) {
    if (l.severity === 'ignore' || l.severity === 'info') continue;
    const k = keyOfLog(l), node = l.node || (k && k.split('/')[0]);
    if (k ? !gpus.has(k) : !nodes.has(node)) continue;
    out.push({ t: l.t, what: 'log', node, gpu: k ? k.split('/')[1] : undefined, code: l.code, class: l.class, severity: l.severity === 'hard' ? 'hard' : 'soft', msg: l.msg, source: l.source });
  }
  for (const h of safeQuery(store, 'health', { from, to, where: h => gpus.has(`${h.node}/${h.gpu}`) })) {
    out.push({ t: h.t, what: 'health', node: h.node, gpu: String(h.gpu), code: `${h.from || '?'}→${h.to}`, severity: HARD_STATES.has(h.to) ? 'hard' : h.to === 'suspect' ? 'soft' : 'info', msg: h.why });
  }
  const faults = latestBy(safeQuery(store, 'device', { from, to, where: s => gpus.has(`${s.node}/${s.gpu}`) && (s.faults || []).length }), s => `${s.node}/${s.gpu}`);
  for (const s of faults.values()) out.push({ t: s.t, what: 'device', node: s.node, gpu: s.gpu, code: s.faults.join(','), severity: 'hard', source: s.source });
  return out.filter(e => e.severity !== 'info').map(e => { for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k]; return e; }).sort((a, b) => b.t - a.t);
}

// The blast radius of `target` at `at` (default: the newest record in the store), with evidence from `lookbackS` before.
export function impact(store, target, { at, lookbackS = 24 * 3600 } = {}) {
  if (at == null) {
    // the newest record in the store, so an older store answers for its own time; now when it is empty
    const s = typeof store.summary === 'function' ? store.summary() : {};
    const last = Object.values(s).map(x => x.to).filter(Number.isFinite);
    at = last.length ? Math.max(...last) : Math.floor(Date.now() / 1000);
  }
  const idx = identityIndex(store, { at });
  const workloads = activeWorkloads(store, idx, { at, lookbackS });
  const servingPools = new Set([...safeQuery(store, 'serving', { from: at - lookbackS, to: at }), ...safeQuery(store, 'flow', { from: at - lookbackS, to: at })].map(r => r.pool).filter(Boolean));
  const poolOf = w => w.pool || (servingPools.has(w.job) ? w.job : null);
  for (const w of workloads) w.pool = poolOf(w) || undefined;
  const r = resolveTarget(target, idx, { workloads, pools: servingPools });
  // a pool, job or pod target: their GPUs and nodes are the ones to look at
  for (const w of r.workloads) { for (const k of w.gpus) r.gpus.add(k); if (w.node) r.nodes.add(w.node); }
  const resolved = r.kind != null && (r.gpus.size || r.nodes.size || r.workloads.length || r.pools.size);
  // who runs on those GPUs (or, with no device known, on those nodes)
  const hit = w => w.gpus.some(k => r.gpus.has(k)) || (w.nodeLevel && r.nodes.has(w.node)) || r.workloads.includes(w);
  const affected = workloads.filter(hit);
  const pools = new Set([...r.pools, ...affected.map(w => w.pool).filter(Boolean)]);
  const flows = latestBy(safeQuery(store, 'flow', { from: at - lookbackS, to: at, where: f => pools.has(f.pool) }), f => `${f.pool}|${f.priority}`);
  const poolView = [...pools].sort().map(p => {
    const reps = workloads.filter(w => w.pool === p), lost = reps.filter(hit);
    const bands = [...flows.values()].filter(f => f.pool === p).sort((a, b) => +b.priority - +a.priority)
      .map(f => ({ priority: f.priority, arrivals: f.arrivals, shed: f.shed, tenants: f.tenants ? Object.keys(f.tenants).sort() : undefined }));
    return { pool: p, replicas: reps.length, affected: lost.length, remaining: reps.length - lost.length, ...(bands.length ? { bands } : {}) };
  });
  // the nodes' InfiniBand, RoCE or EFA links: a link that went down or keeps erroring is evidence, congestion is context
  const linkNodes = new Set([...r.nodes, ...[...r.gpus].map(k => k.split('/')[0])]);
  const fabric = resolved ? nodeLinks(store, linkNodes, { from: at - lookbackS, to: at }) : [];
  const ev = resolved ? [...evidence(store, idx, r.gpus, r.nodes, { from: at - lookbackS, to: at }), ...linkEvidence(fabric)].sort((a, b) => (b.t ?? 0) - (a.t ?? 0)) : [];
  const action = decide({ resolved, ev, affected, poolView, r, fabric });
  const uuidOf = k => { for (const [u, v] of idx.byUuid) if (!v.mig && `${v.node}/${v.gpu}` === k) return u; return undefined; };
  return {
    target, at, kind: r.kind, resolved: !!resolved,
    gpus: [...r.gpus].sort().map(k => ({ key: k, uuid: uuidOf(k) })).map(g => (g.uuid ? g : { key: g.key })),
    nodes: [...r.nodes].sort(),
    workloads: affected.map(w => { const x = { job: w.job, pod: w.pod, namespace: w.namespace, class: w.class, pool: w.pool, node: w.node, gpus: w.gpus.filter(k => r.gpus.has(k) || r.workloads.includes(w)) }; if (w.nodeLevel) x.deviceUnknown = true; for (const k of Object.keys(x)) if (x[k] === undefined) delete x[k]; return x; }),
    pools: poolView, evidence: ev, fabric, action,
  };
}

// One action, for a person to take through the tool that gates it
function decide(x) {
  const a = decideWork(x), bad = (x.fabric || []).filter(l => l.kind === 'link down' || l.kind === 'errors');
  if (!bad.length || a.verdict === 'unresolved') return a;
  // the evidence is the network link, not the GPUs: say which link and what to fix, as well as what to do with the work
  const onlyLinks = x.ev.every(e => e.what === 'fabric');
  const fix = `fix ${bad.map(l => `${l.link} (${counters(l.errors)})`).join('; ')}: reseat or replace the cable or optic, and check the port's FEC and speed (\`fleetops rca\` compares it with the hours before)`;
  return { ...a, fabric: bad.map(l => l.link), do: onlyLinks ? `${a.do} The GPUs show no fault; the link does: ${fix}.` : `${a.do} Also ${fix}.` };
}

function decideWork({ resolved, ev, affected, poolView, r }) {
  if (!resolved) return { verdict: 'unresolved', do: 'the target matches no GPU UUID, node, node/index, pod, job or pool in the store: import inventory (nvidia-smi -q, DRA) and placements first' };
  const hard = ev.filter(e => e.severity === 'hard'), soft = ev.filter(e => e.severity === 'soft');
  const where = r.kind === 'node' || !r.gpus.size ? [...r.nodes].join(', ') : [...r.gpus].join(', ');
  const exposed = poolView.filter(p => p.bands).map(p => `${p.pool}: priorities ${p.bands.map(b => b.priority).join(', ')}${p.bands.some(b => b.tenants) ? ` (tenants ${[...new Set(p.bands.flatMap(b => b.tenants || []))].join(', ')})` : ''}`);
  const why = hard.length ? `${hard.length} hard signal(s), latest ${hard[0].code}${hard[0].what === 'log' ? ` (${hard[0].class})` : ''}` : soft.length ? `${soft.length} soft signal(s), latest ${soft[0].code}` : 'no fault evidence in the window';
  if (!hard.length && !soft.length) return { verdict: 'no-evidence', why, do: affected.length ? `nothing to do: ${affected.length} workload(s) run on ${where} and nothing points at it` : `nothing to do: nothing runs on ${where} and nothing points at it` };
  if (!hard.length) return { verdict: 'watch', why, do: `watch ${where}: soft signals only; re-run after the next window, and act if a hard fault follows` };
  const stranded = poolView.filter(p => p.replicas > 0 && p.remaining === 0), serving = poolView.filter(p => p.affected > 0);
  const batch = affected.filter(w => w.class === 'batch' || w.class === 'training');
  const tail = exposed.length ? ` Exposed: ${exposed.join('; ')}.` : '';
  if (stranded.length) return { verdict: 'shift-first', why,
    do: `${stranded.map(p => p.pool).join(', ')} has no replica outside ${where}: shift its traffic first (plan it with \`aiinfra inference shift\`), then cordon and drain through gpu-health's approvals (gpu-health analyze, gpu-health actions approve).${tail}` };
  if (serving.length) return { verdict: 'drain', why,
    do: `cordon and drain ${where} through gpu-health's approvals (gpu-health analyze, gpu-health actions approve): ${serving.map(p => `${p.pool} keeps ${p.remaining} of ${p.replicas} replica(s)`).join(', ')}.${tail}` };
  if (batch.length) return { verdict: 'checkpoint-requeue', why, do: `checkpoint and requeue ${batch.map(w => w.job).join(', ')} off ${where}, then drain it through gpu-health's approvals` };
  if (affected.length) return { verdict: 'drain', why, do: `cordon and drain ${where} through gpu-health's approvals: ${affected.length} workload(s) move` };
  return { verdict: 'quarantine', why, do: `nothing runs on ${where}: quarantine it now through gpu-health's approvals; no workload moves` };
}
