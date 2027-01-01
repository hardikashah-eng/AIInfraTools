// Root-cause analysis, version 1: ranked hypotheses from rules over the shared store.
//
// An incident is a symptom in a window: job failures, a serving latency regression, or devices leaving service.
// Each rule looks for one kind of cause and, when it finds support, returns a hypothesis with a score (0–1), the
// records that support it (evidence), what argues against it, and the steps that would confirm it. Hypotheses are
// ranked by score. The narrative is written from the top hypothesis' evidence; it adds nothing the evidence doesn't say.
//
// Rules: workload (one submitter/namespace), hardware (few nodes, device signals incl. log faults), change (a change shortly before
// onset, in scope), infrastructure (many users and nodes at once, devices fine), kv-pressure, load (above baseline or
// calibrated capacity), monitoring-gap (telemetry vanished),
// shared-component (affected nodes behind one leaf/spine switch, rack, PDU or row), version-cohort (affected nodes run a
// driver/firmware/kernel/image/NCCL version the rest of the fleet doesn't), straggler (one training rank computes
// slower; the others wait in NCCL), collective-hang (watchdog timeouts; the rank that never joined), replica-tail (one
// serving replica holds the slow requests), slow-link (one node's NCCL bandwidth well below the others'), slow-stage (the request stage that grew: queue, prefill, decode),
// and in config-faults.mjs, faults that are a version, a limit or a setting while the hardware is fine: fabric-manager, quota-full,
// device-plugin, health-check-limit.

import { groups } from './adapters/topology.mjs';
import { growth, ERROR_COUNTERS, CONGESTION_COUNTERS } from './adapters/fabric.mjs';
import { findSdc } from './sdc.mjs';
import { DEVICE_CLASSES } from './adapters/logs.mjs';
import { medianUpper as median } from './stats.mjs';
import * as Localize from './localize.mjs';
import { componentFault, locate, locateSummary } from './localize.mjs';
import { configFaultRules, SPACE_CODES } from './config-faults.mjs';

const H = 3600;
const share = (counts, total) => [...counts.entries()].map(([k, n]) => ({ k, n, share: total ? n / total : 0 })).sort((a, b) => b.n - a.n);
const count = (arr, f) => { const m = new Map(); for (const x of arr) for (const k of [].concat(f(x)).filter(v => v != null)) m.set(k, (m.get(k) || 0) + 1); return m; };
// how to check a straggling GPU on each vendor (amd-smi and rvs as admit-node.sh runs them)
const VERIFY_DEVICE = { nvidia: 'clocks and throttle reasons (nvidia-smi -q -d PERFORMANCE), temperature, and run a level-2 diag',
  amd: 'clocks, temperature and thermal violations (amd-smi metric), and run the ROCm Validation Suite (rvs)', other: "clocks, temperature and throttling with the vendor's tool, and run its diagnostic" };
const clamp01 = v => Math.max(0, Math.min(1, v));
const mostCommon = a => { const m = new Map(); for (const v of a) m.set(v, (m.get(v) || 0) + 1); let b = null, n = 0; for (const [k, c] of m) if (c > n) { b = k; n = c; } return b; };
const ref = (kind, r, extra = {}) => Object.assign({ kind, t: r.t }, extra);
const iso = t => new Date(t * 1000).toISOString().replace('.000Z', 'Z');

// ---------- incident detection ----------

// Hours whose failed-job count is well above the trailing day's hourly median: { from, to, symptom: 'job-failures', … }.
// Adjacent flagged hours merge into one incident.
export function detectJobFailureSpikes(store, { from, to, minFailures = 50, ratio = 4 } = {}) {
  const jobs = store.query('job', { from: from != null ? from - 86400 : undefined, to, where: j => j.status === 'failed' || j.status === 'retried' });
  const byHour = new Map();
  for (const j of jobs) { const h = Math.floor(j.t / H) * H; byHour.set(h, (byHour.get(h) || 0) + (j.status === 'failed' ? 1 : 0)); }
  const hours = [...byHour.keys()].sort((a, b) => a - b), out = [];
  for (const h of hours) {
    if (from != null && h < from) continue;
    const trail = hours.filter(x => x < h && x >= h - 86400).map(x => byHour.get(x));
    const base = Math.max(1, median(trail.length ? trail : [0]));
    const n = byHour.get(h);
    if (n >= minFailures && n >= ratio * base) {
      const last = out[out.length - 1];
      if (last && last.to === h) { last.to = h + H; last.failures += n; last.peak = Math.max(last.peak, n); }
      else out.push({ symptom: 'job-failures', from: h, to: h + H, failures: n, peak: n, baselinePerHour: base });
    }
  }
  return out.map(i => Object.assign(i, { id: `job-failures@${iso(i.from)}` }));
}

// Serving windows where TTFT or TPOT p99 is above the target (or 1.5× its trailing median when no target is given).
export function detectServingRegressions(store, { from, to, targets = {}, factor = 1.5 } = {}) {
  const recs = store.query('serving', { from: from != null ? from - 86400 : undefined, to });
  const pools = [...new Set(recs.map(r => r.pool))], out = [];
  for (const pool of pools) {
    // the open incident of each metric: TTFT and TPOT can regress together, and each run still merges into one incident
    const rs = recs.filter(r => r.pool === pool), open = new Map();
    for (const r of rs) {
      if (from != null && r.t <= from) continue;
      const trail = rs.filter(x => x.t < r.t && x.t >= r.t - 86400);
      for (const m of ['ttftP99', 'tpotP99']) {
        const lim = (targets[pool] || {})[m] ?? factor * median(trail.map(x => x[m]));
        if (Number.isFinite(lim) && r[m] > lim) {
          const last = open.get(m);
          if (last && r.t - last.to <= 2 * (r.windowS || 300)) { last.to = r.t; last.peak = Math.max(last.peak, r[m]); }
          else { const i = { symptom: 'latency', pool, metric: m, from: r.t - (r.windowS || 300), to: r.t, peak: r[m], limit: lim }; open.set(m, i); out.push(i); }
        }
      }
    }
  }
  return out.map(i => Object.assign(i, { id: `latency:${i.pool}:${i.metric}@${iso(i.from)}` }));
}

// ---------- evidence gathering ----------

function context(store, inc, { lookbackH = 24 } = {}) {
  const from = inc.from, to = inc.to;
  const before = from - lookbackH * H;
  const c = { inc, from, to, before };
  c.jobs = store.query('job', { from, to });
  c.jobsBefore = store.query('job', { from: before, to: from });
  c.placements = store.query('placement', { to }).filter(p => (p.end == null || p.end > before));
  c.changes = store.query('change', { from: before, to });
  c.health = store.query('health', { from: before, to });
  // Device telemetry is the biggest kind by far (10,000 GPUs at 10 s is 86M samples a day), and the rules need only:
  // faulty or offline samples near the incident, and which devices reported when. Those are narrow queries (pushed
  // down to DuckDB on the Parquet backend); the day before comes from the hourly rollup when the store has one.
  const bad = d => (d.faults || []).length > 0 || (d.offlineMinutes || 0) > 0;
  c.devices = store.query('device', { from: from - 2 * H, to, where: bad, sql: 'bad' });
  c.deviceSeen = store.distinct('device', ['node', 'gpu'], { from: from - 2 * H, to });
  c.deviceNow = store.distinct('device', ['node', 'gpu'], { from, to });
  c.deviceBefore = (store.coarse || store).distinct('device', ['node', 'gpu'], { from: before, to: from - 2 * H });
  c.serving = store.query('serving', { from: before, to });
  // a gateway model's windows when the incident is on one (pool `gateway/model`, from detectGateway)
  c.gateway = inc.pool && inc.pool.includes('/') ? store.query('gateway', { from: before, to, where: r => `${r.gateway}/${r.model}` === inc.pool }) : [];
  c.calibration = store.query('calibration', { to });
  c.store = store; // for narrow, rule-specific lookups (one node's samples)
  // training steps of the job (6 h of history for its own baseline) and requests of the pool (the day before too)
  c.steps = store.query('step', { from: from - 6 * H, to, where: s => !inc.job || s.job === inc.job });
  c.requests = inc.pool ? store.query('request', { from: before, to, where: r => r.pool === inc.pool }) : [];
  c.collectives = inc.symptom && inc.symptom.startsWith('training') ? store.query('collective', { from: from - 2 * H, to, where: x => !inc.job || !x.job || x.job === inc.job }) : [];
  // switch and NIC port counters, and storage I/O per target (6 h of history for baselines)
  c.ports = store.query('port', { from: from - 6 * H, to });
  c.storage = store.query('storage', { from: from - 6 * H, to });
  c.ibEdges = store.query('topology', { to, where: e => e.kind === 'ib' });
  // logs: the whole lookback (for baselines) and the incident window (2 h lead-in)
  c.logs = store.query('log', { from: before, to });
  c.logsWin = c.logs.filter(l => l.t >= from - 2 * H);
  // what nodes share (switches, racks, PDUs) and what they run (latest versions; NCCL from job logs)
  c.topo = groups(store.query('topology', { to }));
  c.versions = new Map();
  for (const r of store.query('inventory', { to })) if (r.versions) { const p = c.versions.get(r.node); if (!p || p.t <= r.t) c.versions.set(r.node, { t: r.t, v: Object.assign({}, p ? p.v : {}, r.versions) }); }
  for (const l of store.query('log', { from: before - 6 * 24 * H, to, where: l => l.code === 'nccl_version' })) { const p = c.versions.get(l.node) || { t: l.t, v: {} }; p.v.nccl = l.version; c.versions.set(l.node, p); }
  // owner and namespace of each job, from its placements (attempt suffixes stripped)
  c.jobMeta = new Map();
  for (const p of c.placements) c.jobMeta.set(p.job.split('#')[0], { owner: p.owner, namespace: p.namespace, class: p.class });
  return c;
}
const failedOf = c => c.jobs.filter(j => j.status === 'failed' || j.status === 'retried');
// node names only: a count (older AcmeTrace imports stored node_num as `nodes`) names no node
const nodesOf = j => [...new Set((j.devices || []).map(d => d.node).concat(Array.isArray(j.nodes) ? j.nodes : []))];
// The nodes the incident touches: named nodes, plus the nodes failed jobs ran on.
// A node with one stray failure while others have several is background noise, not part of the incident.
const affectedNodes = c => {
  const s = new Set(c.inc.nodes || []);
  if (c.inc.symptom === 'job-failures') {
    const per = count(failedOf(c), nodesOf), max = Math.max(0, ...per.values());
    const keep = max >= 2 ? Math.max(2, 0.2 * max) : 1;
    for (const [n, k] of per) if (k >= keep) s.add(n);
  }
  return s;
};
// The smallest switch, rack, PDU or row holding at least `cover` of `nodes`, if it is at most half the fleet.
const holdingGroup = (c, nodes, cover = 0.8) => {
  const fleetN = Object.keys(c.topo.byNode).length, ns = [...nodes];
  if (ns.length < 2 || !fleetN) return null;
  return Object.entries(c.topo.members).filter(([, g]) => { if (!DIM_NAME[g.dim] || g.nodes.size >= fleetN) return false; const share = ns.filter(n => g.nodes.has(n)).length / ns.length; return share >= cover && share >= g.nodes.size / fleetN + 0.25; })
    .sort((a, b) => a[1].nodes.size - b[1].nodes.size).map(([id, g]) => ({ id, dim: g.dim, name: id.split(':').slice(1).join(':') }))[0] || null;
};
// Log lines that point at a node's own hardware: device faults, CPU/DIMM errors, and its NIC (kernel IB link down).
const isHardwareLog = l => l.severity === 'hard' && (DEVICE_CLASSES.has(l.class) || l.class === 'cpu' || l.class === 'host-memory' || (l.class === 'network' && l.source === 'kernel'));
const where = l => `${l.node}${l.gpu != null ? '/' + l.gpu : l.pci ? ` (${l.pci})` : ''}`;

// The switch port a node's link lands on (ibnetdiscover edges carry it), and what its counters and the node's own NIC
// counters did in the incident against the hours before: error counters growing → a bad cable, transceiver or port;
// xmit wait or pause frames growing → congestion.
const bareSw = s => String(s || '').replace(/^switch:/, '');
function portOf(c, node) {
  const e = c.ibEdges.find(x => !x.uplink && x.from === node && x.port != null);
  const sw = e && bareSw(e.to), name = e ? `${sw}/${e.port}` : null, evidence = [];
  const recs = c.ports.filter(r => (e && bareSw(r.switch) === sw && String(r.port) === String(e.port)) || r.switch === node);
  if (!recs.length) return { name, kind: null, evidence: name ? [{ what: `${node} connects to ${name}; no counters for that port in the store` }] : [] };
  const now = growth(recs.filter(r => r.switch !== node), c.from - 600, c.to), nic = growth(recs.filter(r => r.switch === node), c.from - 600, c.to);
  const base = growth(recs.filter(r => r.switch !== node), c.from - 6 * H, c.from - 600), baseNic = growth(recs.filter(r => r.switch === node), c.from - 6 * H, c.from - 600);
  const rate = (g, k) => (g.seconds > 0 && Number.isFinite(g[k]) ? g[k] / g.seconds : null);
  const errs = ERROR_COUNTERS.filter(k => (now[k] || 0) + (nic[k] || 0) > 0 && ((rate(now, k) ?? rate(nic, k) ?? 0) > 3 * Math.max(rate(base, k) ?? 0, rate(baseNic, k) ?? 0)));
  const cong = CONGESTION_COUNTERS.filter(k => { const r = rate(now, k) ?? rate(nic, k), b = rate(base, k) ?? rate(baseNic, k); return r != null && r > 0 && (b == null || r > 3 * b); });
  const fmtN = v => Math.round(v).toLocaleString('en-US');
  for (const k of errs) evidence.push({ what: `${name || node}: ${k} grew by ${fmtN((now[k] || 0) + (nic[k] || 0))} in the incident, ${fmtN((base[k] || 0) + (baseNic[k] || 0))} in the hours before`, refs: [ref('port', { t: c.from }, { switch: sw || node, port: e ? e.port : undefined })] });
  for (const k of cong) evidence.push({ what: `${name || node}: ${k} rose ${Number.isFinite(rate(base, k) ?? rate(baseNic, k)) && (rate(base, k) ?? rate(baseNic, k)) > 0 ? `${((rate(now, k) ?? rate(nic, k)) / (rate(base, k) ?? rate(baseNic, k))).toFixed(1)}×` : 'from nothing'} against the hours before`, refs: [ref('port', { t: c.from }, { switch: sw || node })] });
  return { name, kind: errs.length ? 'bad link' : cong.length ? 'congestion' : null, evidence: evidence.length ? evidence : [{ what: `${name || node}: its counters did not change in the incident (the link itself looks clean)` }] };
}
// P(X ≥ k) for X ~ Binomial(n, p)
const binomTail = (n, k, p) => { let t = 0, c = 1; for (let i = 0; i <= n; i++) { if (i > 0) c = c * (n - i + 1) / i; if (i >= k) t += c * p ** i * (1 - p) ** (n - i); } return Math.min(1, t); };
const DIM_NAME = { leaf: 'leaf switch', spine: 'spine switch', rack: 'rack', pdu: 'PDU', row: 'row' };

// ---------- rules ----------

const RULES = {
  // A version, a limit or a setting, with the hardware fine (src/config-faults.mjs)
  ...configFaultRules({ failedOf, nodesOf, affectedNodes, holdingGroup, isHardwareLog, ref, iso, clamp01, DIM_NAME }),
  // Per-component service and host telemetry (`metric` records: KPIs, span latency, log errors): the component whose
  // series changed most unusually for it, when, and the fault class its family names (src/localize.mjs).
  'component-fault'(c) { return componentFault(c.store, c.inc); },
  // Communication slowed on every node of a job at once, and the uplinks of the leaf switches they sit behind show
  // congestion (xmit wait, pause frames) the hours before didn't: the fabric between them, not one node.
  'fabric-congestion'(c) {
    if (c.inc.symptom !== 'training-slow') return null;
    const st = c.steps.filter(s => s.commS != null), during = st.filter(s => s.t > c.from && s.t <= c.to), before = st.filter(s => s.t <= c.from);
    const cb = median(before.map(s => s.commS)), cd = median(during.map(s => s.commS));
    if (!(cd > 1.3 * cb) || during.length < 10) return null;
    const nodes = [...new Set(during.map(s => s.node).filter(Boolean))];
    const perNode = nodes.map(n => median(during.filter(s => s.node === n).map(s => s.commS)) / Math.max(1e-9, median(before.filter(s => s.node === n).map(s => s.commS))));
    if (perNode.filter(r => r > 1.2).length < 0.6 * nodes.length) return null; // one node's link is slow-link's case
    const leaves = [...new Set(nodes.flatMap(n => c.ibEdges.filter(e => !e.uplink && e.from === n).map(e => bareSw(e.to))))];
    const hot = [];
    for (const l of leaves) for (const e of c.ibEdges.filter(e => e.uplink && bareSw(e.from) === l)) {
      const recs = c.ports.filter(r => bareSw(r.switch) === l && String(r.port) === String(e.port)); if (!recs.length) continue;
      const now = growth(recs, c.from - 600, c.to), base = growth(recs, c.from - 6 * H, c.from - 600);
      const k = CONGESTION_COUNTERS.find(k => now.seconds > 0 && (now[k] || 0) / now.seconds > 3 * ((base[k] || 0) / Math.max(1, base.seconds)) && (now[k] || 0) > 0);
      if (k) hot.push({ leaf: l, port: e.port, to: bareSw(e.to), k, ratio: base[k] ? ((now[k] / now.seconds) / (base[k] / Math.max(1, base.seconds))) : Infinity });
    }
    if (!hot.length) return null;
    const leaf = mostCommon(hot.map(h => h.leaf)), mine = hot.filter(h => h.leaf === leaf);
    return {
      cause: 'fabric-congestion', title: `Fabric congestion on ${leaf}'s uplinks (${mine.map(h => `${leaf}/${h.port}`).join(', ')}): communication ${((cd / cb - 1) * 100).toFixed(0)}% slower on ${nodes.length} node(s)`,
      score: clamp01(0.55 + 0.2 * Math.min(1, (cd / cb - 1)) + 0.05 * Math.min(4, mine.length)),
      evidence: [{ what: `communication per step ${cb.toFixed(3)} → ${cd.toFixed(3)} s on ${perNode.filter(r => r > 1.2).length} of ${nodes.length} nodes at once` },
        ...mine.slice(0, 4).map(h => ({ what: `${h.leaf}/${h.port} → ${h.to}: ${h.k} ${Number.isFinite(h.ratio) ? `${h.ratio.toFixed(1)}×` : 'from nothing'} against the hours before`, refs: [ref('port', { t: c.from }, { switch: h.leaf, port: h.port })] }))],
      against: [], verify: [`Find the other traffic on ${leaf}'s uplinks then (other jobs' all-reduce, storage, checkpoint writes); check adaptive routing, the uplink count and QoS.`, 'Place the job under fewer leaves (topology-aware scheduling) if it spans several.'],
      likelyCause: 'infra', component: `switch:${leaf}`, targets: { job: c.inc.job, switch: leaf, ports: mine.map(h => h.port) },
    };
  },

  // Steps wait longer on data or on checkpoint writes, and one storage target the job uses got slower: that target.
  'storage-stall'(c) {
    if (c.inc.symptom !== 'training-slow') return null;
    const st = c.steps, during = st.filter(s => s.t > c.from && s.t <= c.to), before = st.filter(s => s.t <= c.from);
    // share of step time (checkpoints happen on a few steps, so totals, not medians); seconds per step that has it
    const share = (xs, k) => xs.reduce((a, s) => a + (s[k] ?? 0), 0) / Math.max(1e-9, xs.reduce((a, s) => a + (s.durS || 0), 0));
    const per = (xs, k) => { const v = xs.map(s => s[k]).filter(x => x > 0); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0; };
    const which = ['dataS', 'ckptS'].map(k => ({ k, b: share(before, k), d: share(during, k), bs: per(before, k), ds: per(during, k) }))
      .filter(x => x.ds > 1.5 * Math.max(x.bs, 1e-3) && x.d >= 0.1 && x.d > x.b + 0.05).sort((a, b) => b.d - a.d)[0];
    if (!which) return null;
    const op = which.k === 'ckptS' ? 'write' : 'read', jobNodes = new Set(during.map(s => s.node));
    const mine = c.storage.filter(r => (r.job ? r.job === c.inc.job : jobNodes.has(r.node)) && (r.op === op || (op === 'read' && r.op === 'meta')) && Number.isFinite(r.latMs));
    const lat = (rs, a, b) => { const xs = rs.filter(r => r.t > a && r.t <= b); const ops = xs.reduce((s, r) => s + (r.ops || 1), 0); return ops ? xs.reduce((s, r) => s + r.latMs * (r.ops || 1), 0) / ops : NaN; };
    const targets = [...new Set(mine.map(r => r.target))].map(t => { const rs = mine.filter(r => r.target === t); return { t, now: lat(rs, c.from - 600, c.to), base: lat(rs, c.from - 6 * H, c.from - 600) }; })
      .map(x => Object.assign(x, { ratio: x.now / x.base })).filter(x => Number.isFinite(x.ratio)).sort((a, b) => b.ratio - a.ratio);
    const top = targets[0], logs = c.logsWin.filter(l => l.class === 'storage' && jobNodes.has(l.node));
    const what = which.k === 'ckptS' ? 'checkpoint writes' : 'the input pipeline (data loading)';
    const stepEv = { what: `steps wait on ${what} ${(which.b * 100).toFixed(0)}% → ${(which.d * 100).toFixed(0)}% of each step (${which.bs.toFixed(2)} → ${which.ds.toFixed(2)} s)` };
    if (!top || !(top.ratio >= 1.5)) {
      return { cause: 'storage-stall', title: `${c.inc.job || 'The job'} waits on ${what}${logs.length ? `; storage errors on its nodes` : ''}`, score: clamp01(0.35 + (logs.length ? 0.2 : 0) + Math.min(0.2, which.d)),
        evidence: [stepEv, ...logs.slice(0, 3).map(l => ({ what: `${where(l)} logged ${l.code}${l.server ? ` (${l.server})` : ''} at ${iso(l.t)}`, refs: [ref('log', l, { node: l.node, code: l.code })] }))],
        against: targets.length ? [{ what: `the storage targets it uses did not slow (${targets.slice(0, 3).map(x => `${x.t} ×${x.ratio.toFixed(1)}`).join(', ')}): the loader itself (CPU, workers, decode) is more likely` }] : [],
        verify: targets.length ? ['Profile the data loader: workers, CPU, decode, prefetch.'] : ['Import per-target storage metrics (Lustre job_stats, NFS mountstats, or the loader\'s own read timing) to name the target.'],
        likelyCause: 'infra', component: c.inc.job, targets: { job: c.inc.job } };
    }
    const others = [...new Set(c.storage.filter(r => r.target === top.t && r.job && r.job !== c.inc.job && r.t > c.from - 600 && r.t <= c.to).map(r => r.job))];
    return {
      cause: 'storage-stall', title: `${top.t} slowed: ${op} latency ${top.base.toFixed(1)} → ${top.now.toFixed(1)} ms, and ${c.inc.job || 'the job'} waits on ${what}`,
      score: clamp01(0.5 + 0.25 * Math.min(1, (top.ratio - 1) / 4) + (logs.length ? 0.1 : 0) + (others.length ? 0.05 : 0)),
      evidence: [stepEv, { what: `${top.t}: ${op} latency ×${top.ratio.toFixed(1)} against the hours before`, refs: [ref('storage', { t: c.from }, { target: top.t })] },
        ...targets.slice(1, 3).map(x => ({ what: `${x.t}: ×${x.ratio.toFixed(1)} (the job's other targets)` })),
        ...(others.length ? [{ what: `${others.length} other job(s) use ${top.t} too: ${others.slice(0, 4).join(', ')}` }] : []),
        ...logs.slice(0, 2).map(l => ({ what: `${where(l)} logged ${l.code} at ${iso(l.t)}`, refs: [ref('log', l, { node: l.node, code: l.code })] }))],
      against: [], verify: [`Check ${top.t}'s server: load, disk or network errors, failover, a scrub or rebuild; who else is hitting it.`, op === 'write' ? 'Stagger checkpoint writes or write to node-local disk first.' : 'Spread the dataset over more targets (striping) or cache it locally.'],
      likelyCause: 'infra', component: top.t, targets: { job: c.inc.job, target: top.t },
    };
  },

  // One submitter or namespace owns most of the failures while the rest of the fleet runs normally.
  workload(c) {
    if (c.inc.symptom !== 'job-failures') return null;
    const f = failedOf(c);
    if (f.length < 5) return null;
    const meta = j => c.jobMeta.get(j.job.split('#')[0]) || {};
    const owners = share(count(f, j => meta(j).owner), f.length), nss = share(count(f, j => meta(j).namespace), f.length);
    const top = [owners[0], nss[0]].filter(Boolean).sort((a, b) => b.share - a.share)[0];
    if (!top || top.share < 0.5) return null;
    const dim = top === owners[0] ? 'owner' : 'namespace';
    const others = c.jobs.filter(j => meta(j)[dim] !== top.k), otherFail = others.filter(j => j.status === 'failed').length / Math.max(1, others.filter(j => j.status !== 'retried').length);
    const beforeOthers = c.jobsBefore.filter(j => meta(j)[dim] !== top.k && j.status !== 'retried'), beforeRate = beforeOthers.filter(j => j.status === 'failed').length / Math.max(1, beforeOthers.length);
    const nodes = new Set(f.filter(j => meta(j)[dim] === top.k).flatMap(nodesOf));
    const runMin = median(f.filter(j => meta(j)[dim] === top.k && j.start != null).map(j => (j.end ?? j.t) - j.start)) / 60;
    // what the devices under those jobs were doing: telemetry that stayed up and fault-free argues against hardware
    const seen = new Set(c.deviceSeen.map(d => d.node)), watched = [...nodes].filter(n => seen.has(n));
    const bad = [...c.devices.filter(d => nodes.has(d.node) && ((d.offlineMinutes || 0) > 0 || (d.faults || []).length)), ...c.logsWin.filter(l => nodes.has(l.node) && isHardwareLog(l))];
    // the tenant's own job logs: application errors (CUDA OOM, illegal access) support "it's their workload"
    const appErr = c.logsWin.filter(l => l.class === 'app' && l.job && (c.jobMeta.get(String(l.job).split('#')[0]) || {})[dim] === top.k);
    const sick = c.health.filter(h => nodes.has(h.node) && ['quarantined', 'rma'].includes(h.to) && h.t >= c.from - 2 * H);
    // on one or two nodes where other tenants fail too, the node is the common factor, not the tenant
    const sameNodesOthers = nodes.size <= 2 ? f.filter(j => meta(j)[dim] !== top.k && nodesOf(j).some(n => nodes.has(n))).length : 0;
    // their jobs ran out of space or files: the limit is what to change, and quota-full names it
    const space = c.logsWin.filter(l => SPACE_CODES.has(l.code) && l.path !== '/dev/shm' && l.job && (c.jobMeta.get(String(l.job).split('#')[0]) || {})[dim] === top.k);
    // all their failures on ≤ 3 nodes that logged a hard hardware fault: that is the node, not the workload
    const hwOnTheirNodes = nodes.size <= 3 ? c.logsWin.filter(l => nodes.has(l.node) && isHardwareLog(l)) : [];
    const score = clamp01(0.4 + 0.5 * top.share + (nodes.size >= 10 ? 0.1 : 0) + (appErr.length ? 0.05 : 0) - (otherFail > 2 * beforeRate + 0.05 ? 0.3 : 0) - (sick.length ? 0.2 : 0) - (sameNodesOthers >= 2 ? 0.3 : 0) - (hwOnTheirNodes.length ? 0.3 : 0) - (space.length ? 0.25 : 0));
    return {
      cause: 'workload', title: `One ${dim} (${top.k}) owns ${Math.round(top.share * 100)}% of the failures`, score,
      evidence: [
        { what: `${top.n} of ${f.length} failed or retried jobs belong to ${dim} ${top.k}`, refs: [ref('job', { t: c.from }, { [dim]: top.k, count: top.n })] },
        { what: `they ran on ${nodes.size} different nodes${Number.isFinite(runMin) ? `, and failed after a median ${runMin.toFixed(0)} minutes` : ''}` },
        { what: `other ${dim}s failed at ${(otherFail * 100).toFixed(0)}% in the window vs ${(beforeRate * 100).toFixed(0)}% in the day before` },
        ...(watched.length ? [{ what: bad.length || sick.length ? `${bad.length + sick.length} device signal(s) on those nodes` : `telemetry from ${watched.length} of those nodes shows no offline GPUs, fault codes or health events` }] : []),
        ...(appErr.length ? [{ what: `${appErr.length} application error(s) in their job logs: ${[...new Set(appErr.map(l => l.code))].join(', ')}`, refs: appErr.slice(0, 3).map(l => ref('log', l, { node: l.node, code: l.code })) }] : []),
      ],
      against: [...(otherFail > 2 * beforeRate + 0.05 ? [`other ${dim}s are failing more than usual too`] : []), ...(sameNodesOthers >= 2 ? [`${sameNodesOthers} failures of other ${dim}s on the same node(s)`] : []), ...(hwOnTheirNodes.length ? [`${hwOnTheirNodes[0].node} logged ${hwOnTheirNodes[0].code}, and all their failures ran on ${nodes.size} node(s)`] : []), ...(space.length ? [`their jobs logged ${[...new Set(space.map(l => l.code))].join(' and ')}: a limit they ran into, not their code`] : [])],
      verify: [`Read the exit codes and logs of a few of ${top.k}'s failed jobs: a shared error (bad input, config, code change) confirms it.`,
        `Check whether ${top.k} submitted a new job version or config just before ${iso(c.from)}.`,
        `If they share an error, contact the owner and pause their retries; the GPUs are not the cause.`],
      likelyCause: 'app', targets: { [dim]: top.k, nodes: [...nodes] },
    };
  },

  // Failures or device signals concentrated on a few nodes; device evidence on those nodes.
  hardware(c) {
    const f = c.inc.symptom === 'job-failures' ? failedOf(c) : [];
    const nodeCount = count(f, nodesOf), totalNodes = new Set(c.placements.flatMap(p => (p.devices || []).map(d => d.node).concat(p.node || []))).size || 1;
    const hot = share(nodeCount, f.length).filter(x => x.n >= 3 && x.share >= 0.1).slice(0, 5);
    const sick = c.health.filter(h => ['quarantined', 'rma', 'suspect'].includes(h.to) && h.t >= c.from - 2 * H);
    const faults = c.devices.filter(d => (d.faults || []).length);
    const offline = c.devices.filter(d => (d.offlineMinutes || 0) > 0);
    // hardware faults found in logs (dmesg XIDs, AER, AMD RAS, MCE, NIC link). Spread over many nodes they point at
    // something shared, which the shared-component and infrastructure rules weigh; here they count on ≤ 3 nodes.
    const hwLogsAll = c.logsWin.filter(isHardwareLog), hwNodes = new Set(hwLogsAll.map(l => l.node));
    const logFaults = hwNodes.size <= 3 ? hwLogsAll : hwLogsAll.filter(l => DEVICE_CLASSES.has(l.class));
    const scopeNodes = new Set([...hot.map(x => x.k), ...sick.map(h => h.node), ...faults.map(d => d.node), ...logFaults.map(l => l.node), ...(c.inc.nodes || [])]);
    if (!scopeNodes.size) return null;
    let score = 0.15;
    if (hot.length) score += 0.25 * Math.min(1, hot.reduce((t, x) => t + x.share, 0));
    if (sick.length) score += 0.3;
    if (faults.length || logFaults.length) score += faults.length && logFaults.length ? 0.35 : 0.3;
    if (offline.length) score += 0.1;
    // the failures land where the log faults are: the same node(s)
    if (hot.length && logFaults.length && hot.some(x => logFaults.some(l => l.node === x.k))) score += 0.1;
    if (hot.length && !sick.length && !faults.length && !logFaults.length && !offline.length) score -= 0.15; // failures cluster, devices look fine
    // several nodes with faults or failures that all sit behind one switch, rack or PDU: that is what they share
    const sharedBy = scopeNodes.size >= 2 ? holdingGroup(c, scopeNodes) : null;
    if (sharedBy) score -= 0.25;
    const evidence = [];
    for (const x of hot) evidence.push({ what: `${x.n} failed jobs (${Math.round(x.share * 100)}%) ran on ${x.k}`, refs: [ref('job', { t: c.from }, { node: x.k })] });
    for (const h of sick.slice(0, 5)) evidence.push({ what: `${h.key} went ${h.from || 'serving'} → ${h.to} at ${iso(h.t)}: ${h.why}`, refs: [ref('health', h, { key: h.key })] });
    for (const d of faults.slice(0, 5)) evidence.push({ what: `${d.node}/${d.gpu} reported ${d.faults.join(', ')} at ${iso(d.t)}`, refs: [ref('device', d, { node: d.node, gpu: d.gpu })] });
    for (const l of logFaults.slice(0, 5)) evidence.push({ what: `${where(l)} logged ${l.code} (${l.class}, ${l.severity}) at ${iso(l.t)}: ${l.msg.slice(0, 120)}`, refs: [ref('log', l, { node: l.node, gpu: l.gpu, code: l.code })] });
    if (offline.length) evidence.push({ what: `${new Set(offline.map(d => d.node + '/' + d.gpu)).size} device(s) had offline minutes in the window` });
    return {
      cause: 'hardware', title: `Device or node fault on ${[...scopeNodes].slice(0, 3).join(', ')}${scopeNodes.size > 3 ? ` and ${scopeNodes.size - 3} more` : ''}`, score: clamp01(score), evidence,
      against: [...(!sick.length && !faults.length && !logFaults.length ? ['no health events, fault codes or hardware log errors on these devices'] : []), ...(sharedBy ? [`these nodes all sit behind ${DIM_NAME[sharedBy.dim]} ${sharedBy.name}`] : []), ...(hot.length && totalNodes > 20 && hot.reduce((t, x) => t + x.share, 0) < 0.3 ? ['failures are spread over many nodes'] : [])],
      verify: ['Run a level-3 diag on the named nodes (gpu-health run-diag).', 'Check dmesg for XIDs and the exporter for ECC and link counters around the onset.', 'If jobs fail on these nodes but not elsewhere for the same owner, drain the nodes.'],
      likelyCause: 'device',
      targets: { nodes: [...scopeNodes], gpus: [...new Set([...sick.map(h => h.key), ...faults.map(d => `${d.node}/${d.gpu}`), ...logFaults.filter(l => l.gpu != null).map(l => `${l.node}/${l.gpu}`)])] },
    };
  },

  // A change shortly before onset, in scope: the most predictive single signal.
  change(c) {
    const lookback = 6 * H, aff = affectedNodes(c), known = new Set([...c.versions.keys(), ...Object.keys(c.topo.byNode)]);
    const inScope = ch => {
      const t = String(ch.target || '').toLowerCase();
      // a change to one node is in scope only if that node is affected
      if (known.has(ch.target) && aff.size) return aff.has(ch.target);
      // otherwise it must name the pool, an affected node, or a namespace/owner of the failed jobs, or be fleet-wide
      const tenants = c.inc.symptom === 'job-failures' ? failedOf(c).flatMap(j => { const m = c.jobMeta.get(j.job.split('#')[0]) || {}; return [m.namespace, m.owner]; }) : [];
      const scope = [...new Set([c.inc.pool, ...(c.inc.nodes || []), ...aff, ...tenants].filter(Boolean).map(s => String(s).toLowerCase()))];
      if (/\b(cluster|fleet|global|all)\b/.test(t) || ((ch.kind === 'driver' || ch.kind === 'firmware') && !known.size)) return true;
      return !scope.length || scope.some(s => t.includes(s) || s.includes(t.split('/').pop()));
    };
    // with nothing to scope by (no pool, nodes or tenants), any change matches: it counts for less
    const unscoped = !c.inc.pool && !(c.inc.nodes || []).length && !aff.size;
    // a version change found by comparing two inventory snapshots happened somewhere in [since, t]
    const eff = ch => (ch.since != null && ch.since <= c.from + 15 * 60 && ch.t >= c.from ? Math.min(c.from, ch.t) : ch.t);
    const cands = c.changes.filter(ch => eff(ch) <= c.from + 15 * 60 && eff(ch) >= c.from - lookback && inScope(ch))
      .map(ch => ({ ch, near: 1 - Math.max(0, c.from - eff(ch)) / lookback }))
      .sort((a, b) => b.near - a.near);
    if (!cands.length) return null;
    const best = cands[0], ch = best.ch;
    const kindW = ({ driver: 1, firmware: 1, deploy: 0.9, model: 0.9, config: 0.8, scale: 0.6, policy: 0.6 }[ch.kind] ?? 0.5) * (unscoped ? 0.5 : 1);
    return {
      cause: 'change', title: `${ch.kind} change "${ch.summary || ch.id}" on ${ch.target}, ${Math.round((c.from - ch.t) / 60)} min before onset`, score: clamp01(0.35 + 0.5 * best.near * kindW),
      evidence: cands.slice(0, 3).map(x => ({ what: `${iso(x.ch.t)} ${x.ch.kind} on ${x.ch.target}: ${x.ch.summary || ''}${x.ch.by ? ` (by ${x.ch.by})` : ''}`, refs: [ref('change', x.ch, { id: x.ch.id, target: x.ch.target })] })),
      against: [],
      verify: [`Compare the symptom on targets the change did and did not reach (canary vs rest).`, `Roll back ${ch.id || 'the change'} on one target, or replay the pre-change config in FleetScope, and see whether the symptom clears.`],
      likelyCause: ch.kind === 'driver' || ch.kind === 'firmware' ? 'infra' : 'app',
      targets: { change: { id: ch.id, kind: ch.kind, target: ch.target, summary: ch.summary, release: ch.release, namespace: ch.namespace, revision: ch.revision, from: ch.from } },
    };
  },

  // Many users and nodes failing together while devices look healthy: something they all share.
  infrastructure(c) {
    if (c.inc.symptom !== 'job-failures') return null;
    const f = failedOf(c);
    if (f.length < 10) return null;
    const owners = share(count(f, j => (c.jobMeta.get(j.job.split('#')[0]) || {}).owner), f.length);
    const nodes = affectedNodes(c);
    const perNode = share(count(f, nodesOf), f.length), oneNode = perNode[0] && perNode[0].share >= 0.4 ? perNode[0] : null;
    // shared services seen in logs on the failing nodes: storage (NFS, Lustre, mounts) or the fabric (NCCL, IB)
    const svc = cls => { const ls = c.logsWin.filter(l => l.class === cls && l.severity === 'hard' && nodes.has(l.node)); return { logs: ls, nodes: new Set(ls.map(l => l.node)) }; };
    const storage = svc('storage'), fabric = svc('network');
    const named = [storage, fabric].map((x, i) => ({ x, what: ['storage', 'network fabric'][i] })).filter(y => y.x.nodes.size >= Math.max(2, 0.3 * nodes.size)).sort((a, b) => b.x.nodes.size - a.x.nodes.size)[0];
    if (!owners.length || owners[0].share >= 0.5 || nodes.size < (named ? 3 : 5)) return null;
    const devOk = !c.health.some(h => h.t >= c.from - H && ['quarantined', 'rma'].includes(h.to)) && !c.devices.some(d => (d.faults || []).length) && !c.logsWin.some(l => DEVICE_CLASSES.has(l.class) && l.severity === 'hard' && nodes.has(l.node));
    const codes = named ? [...new Set(named.x.logs.map(l => l.code))].join(', ') : '';
    // errors that all sit behind one switch, rack or PDU are that component's (the shared-component rule), not a
    // fleet-wide service's
    const g1 = named ? holdingGroup(c, named.x.nodes) : null, g2 = holdingGroup(c, affectedNodes(c), 0.6);
    const behind = g1 || g2;
    return {
      cause: 'infrastructure', title: named ? `Shared ${named.what}: ${named.x.nodes.size} of ${nodes.size} failing nodes logged ${codes}` : `Failures across ${owners.length} owners and ${nodes.size} nodes at once`,
      score: clamp01(0.3 + 0.3 * (1 - owners[0].share) + (devOk ? 0.2 : 0) + (nodes.size >= 20 ? 0.1 : 0) + (named ? 0.2 * named.x.nodes.size / nodes.size : 0) - (behind ? 0.25 : 0) - (oneNode ? 0.3 : 0)),
      evidence: [{ what: `${f.length} failed or retried jobs from ${owners.length} owners on ${nodes.size} nodes; the largest owner has ${Math.round(owners[0].share * 100)}%` },
        ...(named ? [{ what: `${named.x.logs.length} ${named.what} errors (${codes}) on ${named.x.nodes.size} of those nodes, first at ${iso(Math.min(...named.x.logs.map(l => l.t)))}`, refs: named.x.logs.slice(0, 3).map(l => ref('log', l, { node: l.node, code: l.code })) }] : []),
        ...(devOk ? [{ what: 'no device health events, fault codes or device errors in logs in the window' }] : [])],
      against: [...(devOk ? [] : ['device faults were reported in the window']), ...(behind ? [`${g1 ? `the ${named.what} errors` : 'most failing nodes'} sit behind ${DIM_NAME[behind.dim]} ${behind.name}`] : []), ...(oneNode ? [`${oneNode.k} has ${Math.round(oneNode.share * 100)}% of the failures`] : [])],
      verify: named && named.what === 'storage' ? [`Check the storage servers named in the logs (${[...new Set(storage.logs.map(l => l.server).filter(Boolean))].join(', ') || 'NFS/Lustre'}) at ${iso(c.from)}: load, failover, network path.`, 'Confirm the failed jobs died on checkpoint or dataset I/O.']
        : ['Check shared services at the onset: storage (checkpoint/dataset mounts), network fabric, scheduler, image registry.', 'Look for a common error string in the failed jobs\' logs.'],
      likelyCause: 'infra',
    };
  },

  // KV cache near full while latency rose: preemption and queueing.
  'kv-pressure'(c) {
    if (c.inc.symptom !== 'latency') return null;
    const rs = c.serving.filter(r => r.pool === c.inc.pool), during = rs.filter(r => r.t > c.from && r.t <= c.to), before = rs.filter(r => r.t <= c.from);
    const kv = median(during.map(r => r.kvUsage)), kv0 = median(before.map(r => r.kvUsage));
    if (!Number.isFinite(kv) || kv < 0.85) return null;
    const pre = median(during.map(r => r.preemptions)), q = median(during.map(r => r.queued ?? r.running));
    return {
      cause: 'kv-pressure', title: `KV cache ${Math.round(kv * 100)}% full on ${c.inc.pool}`, score: clamp01(0.4 + (kv - 0.85) * 3 + (Number.isFinite(pre) && pre > 0 ? 0.15 : 0) + (Number.isFinite(kv0) && kv - kv0 > 0.1 ? 0.1 : 0)),
      evidence: [{ what: `KV-cache use ${Math.round(kv * 100)}% during the regression${Number.isFinite(kv0) ? ` vs ${Math.round(kv0 * 100)}% before` : ''}`, refs: during.slice(0, 3).map(r => ref('serving', r, { pool: r.pool })) },
        ...(Number.isFinite(pre) && pre > 0 ? [{ what: `${pre} preemptions per window` }] : []), ...(Number.isFinite(q) ? [{ what: `${q} requests running/queued per window` }] : [])],
      against: [],
      verify: ['Check vLLM preemption counters (vllm:num_preemptions_total) and queue depth over the window.', 'In FleetScope, replay the window with lower per-replica concurrency or one more decode replica and compare TTFT p99.'],
      likelyCause: 'capacity', targets: { pool: c.inc.pool },
    };
  },

  // Request rate well above its baseline, or above the pool's calibrated capacity.
  load(c) {
    if (c.inc.symptom !== 'latency' && c.inc.symptom !== 'errors') return null;
    const sv = c.serving.filter(r => r.pool === c.inc.pool), kind = sv.length ? 'serving' : 'gateway';
    const rs = sv.length ? sv : c.gateway, during = rs.filter(r => r.t > c.from && r.t <= c.to);
    // a gateway's traffic follows the day: compare with the same hours the day before when they were seen, so an
    // evening peak is not "load" against a day median that includes the night
    const sameHours = kind === 'gateway' ? rs.filter(r => r.t > c.from - 86400 && r.t <= c.to - 86400) : [];
    const before = sameHours.length >= 3 ? sameHours : rs.filter(r => r.t <= c.from);
    const r1 = median(during.map(r => r.rate)), r0 = median(before.map(r => r.rate));
    if (!Number.isFinite(r1) || !Number.isFinite(r0) || r0 <= 0 || r1 < 1.2 * r0) return null;
    const isl1 = median(during.map(r => r.islMean)), isl0 = median(before.map(r => r.islMean));
    return {
      cause: 'load', title: `Traffic on ${c.inc.pool} ${(r1 / r0).toFixed(1)}× its baseline`, score: clamp01(0.3 + 0.4 * Math.min(1, (r1 / r0 - 1))),
      evidence: [{ what: `request rate ${r1.toFixed(2)}/s vs ${r0.toFixed(2)}/s ${sameHours.length >= 3 ? 'in the same hours the day before' : 'in the day before'}`, refs: during.slice(0, 3).map(r => ref(kind, r, kind === 'serving' ? { pool: r.pool } : { gateway: r.gateway, model: r.model })) },
        ...(Number.isFinite(isl1) && Number.isFinite(isl0) && isl1 > 1.2 * isl0 ? [{ what: `prompts ${Math.round(isl1)} tokens on average vs ${Math.round(isl0)}` }] : [])],
      against: [],
      verify: ['Check the autoscaler: did replicas scale up, and how fast?', 'Run the FleetScope live twin with this rate to see whether the calibrated pool meets the SLO.'],
      likelyCause: 'capacity', targets: { pool: c.inc.pool, rateRatio: r1 / r0 },
    };
  },

  // The affected nodes sit behind one switch, rack, PDU or row, and most of that group is affected.
  'shared-component'(c) {
    const aff = affectedNodes(c), fleet = new Set(Object.keys(c.topo.byNode));
    if (aff.size < 2 || !fleet.size) return null;
    // any group smaller than the whole fleet (a spine over everything explains nothing); purity favours the small ones
    const best = Object.entries(c.topo.members).filter(([, g]) => DIM_NAME[g.dim] && g.nodes.size < fleet.size)
      // cover measured above chance: a rack holding 2/3 of the fleet holds 2/3 of any random set of nodes
      .map(([id, g]) => { const inG = [...aff].filter(n => g.nodes.has(n)).length, chance = g.nodes.size / fleet.size, cover = inG / aff.size;
        return { id, g, inG, cover, purity: inG / g.nodes.size, chance, lift: Math.max(0, (cover - chance) / (1 - chance)) }; })
      .filter(x => x.inG >= 2 && x.cover >= 0.6 && x.cover >= x.chance + 0.25)
      // the smallest component that explains the most: lift first, then how much of it is affected, then specificity
      .sort((a, b) => b.lift * (0.5 + 0.5 * b.purity) - a.lift * (0.5 + 0.5 * a.purity) || a.g.nodes.size - b.g.nodes.size)[0];
    if (!best) return null;
    const name = best.id.split(':').slice(1).join(':'), dim = best.g.dim;
    // logs that fit the component: fabric errors behind a switch; nodes dropping out behind a rack or PDU
    const fits = dim === 'leaf' || dim === 'spine' ? l => l.class === 'network' : l => (l.class === 'node' && !/^(?:fabric_manager|cuda_not_ready|device_plugin|gpus_not_offered)/.test(l.code)) || l.code === 'mce';
    const fitting = c.logsWin.filter(l => best.g.nodes.has(l.node) && fits(l) && l.severity !== 'info');
    const outside = [...aff].filter(n => !best.g.nodes.has(n) && fleet.has(n)).length;
    // one node with most of the failures is that node's problem, whatever it shares
    const per = c.inc.symptom === 'job-failures' ? count(failedOf(c), nodesOf) : new Map();
    const inGroup = [...per].filter(([n]) => best.g.nodes.has(n)), tot = inGroup.reduce((t, [, k]) => t + k, 0), dom = inGroup.sort((a, b) => b[1] - a[1])[0];
    const dominated = dom && tot >= 5 && dom[1] / tot >= 0.6;
    // a Ready node that offers Kubernetes no GPUs is reachable and powered: what it shares is the plugin, not a switch or rack
    const noGpus = new Set(c.logsWin.filter(l => l.code === 'gpus_not_offered' && aff.has(l.node)).map(l => l.node)).size === aff.size;
    return {
      cause: 'shared-component', title: `${DIM_NAME[dim]} ${name}: ${best.inG} of ${aff.size} affected nodes sit behind it`,
      score: clamp01(0.25 + 0.45 * best.lift * (0.5 + 0.5 * best.purity) + (fitting.length ? 0.15 : 0) + (['leaf', 'rack', 'pdu'].includes(dim) ? 0.05 : 0) - (dominated ? 0.25 : 0) - (best.inG === 2 && !fitting.length ? 0.1 : 0) - (noGpus ? 0.3 : 0)),
      evidence: [
        { what: `${best.inG} of ${best.g.nodes.size} nodes behind ${DIM_NAME[dim]} ${name} are affected (${[...aff].filter(n => best.g.nodes.has(n)).slice(0, 6).join(', ')})`, refs: [ref('topology', { t: c.to }, { group: best.id })] },
        { what: `${outside ? `${outside} affected node(s) are elsewhere` : 'no affected node is elsewhere'}; by chance it would hold ${Math.round(best.chance * 100)}% of them` },
        ...(fitting.length ? [{ what: `${fitting.length} ${dim === 'leaf' || dim === 'spine' ? 'fabric' : 'node'} error(s) behind it: ${[...new Set(fitting.map(l => l.code))].join(', ')}, first at ${iso(Math.min(...fitting.map(l => l.t)))}`, refs: fitting.slice(0, 3).map(l => ref('log', l, { node: l.node, code: l.code })) }] : []),
      ],
      against: [...(best.purity < 0.5 ? [`only ${Math.round(best.purity * 100)}% of the nodes behind it are affected`] : []), ...(dominated ? [`${dom[0]} has ${dom[1]} of the ${tot} failures behind it`] : []), ...(noGpus ? ['the nodes are Ready and only their GPUs are missing from Kubernetes: a switch, rack or PDU does not do that'] : [])],
      verify: dim === 'leaf' || dim === 'spine' ? [`Check ${name}'s port counters and logs (symbol errors, link flaps) around ${iso(c.from)}; run ibdiagnet on that fabric segment.`, `Move one affected job to nodes behind another switch: if it runs, the switch is the cause.`]
        : [`Check power and cooling for ${DIM_NAME[dim]} ${name} at ${iso(c.from)} (PDU and BMC/IPMI event logs).`, 'Drain the group if more nodes drop.'],
      likelyCause: 'infra', targets: { group: best.id, dim, nodes: [...best.g.nodes].sort(), affected: [...aff].filter(n => best.g.nodes.has(n)).sort() },
    };
  },

  // The affected nodes run a version (driver, firmware, kernel, image, NCCL) the rest of the fleet doesn't.
  'version-cohort'(c) {
    const aff = [...affectedNodes(c)].filter(n => c.versions.has(n)), rest = [...c.versions.keys()].filter(n => !aff.includes(n));
    if (aff.length < 2 || rest.length < 2) return null;
    const fields = new Set(aff.flatMap(n => Object.keys(c.versions.get(n).v)));
    let best = null;
    // weighted by failures when there are any: a stray node with two failures doesn't hide a cohort with ten
    const per = c.inc.symptom === 'job-failures' ? count(failedOf(c), nodesOf) : new Map(), wt = n => per.get(n) || 1, total = aff.reduce((t, n) => t + wt(n), 0);
    for (const f of fields) {
      const vals = new Map(); for (const n of aff) { const v = c.versions.get(n).v[f]; if (v != null) vals.set(v, (vals.get(v) || 0) + wt(n)); }
      const top0 = [...vals.entries()].sort((a, b) => b[1] - a[1])[0], top = top0 && { k: top0[0], share: top0[1] / total, n: aff.filter(n => String(c.versions.get(n).v[f]) === String(top0[0])).length };
      if (!top || top.share < 0.8) continue;
      const restWith = rest.filter(n => c.versions.get(n).v[f] != null), restSame = restWith.filter(n => String(c.versions.get(n).v[f]) === String(top.k)).length;
      if (restWith.length < 2) continue;
      const contrast = top.share - restSame / restWith.length;
      if (contrast >= 0.5 && (!best || contrast > best.contrast)) best = { f, v: top.k, n: top.n, contrast, restSame, restWith: restWith.length };
    }
    if (!best) return null;
    const changed = c.changes.filter(ch => ch.field === best.f && String(ch.to) === String(best.v) && aff.includes(ch.target));
    return {
      cause: 'version-cohort', title: `${best.f} ${best.v} on ${best.n} of ${aff.length} affected nodes, ${best.restSame} of ${best.restWith} others`,
      score: clamp01(0.35 + 0.45 * best.contrast + (changed.length ? 0.1 : 0)),
      evidence: [
        { what: `${best.n} of ${aff.length} affected nodes run ${best.f} ${best.v}; ${best.restSame} of ${best.restWith} unaffected nodes do`, refs: [ref('inventory', { t: c.to }, { field: best.f, value: best.v })] },
        ...(changed.length ? [{ what: `${changed.length} of them moved to ${best.v} recently (${changed.slice(0, 3).map(ch => `${ch.target}: ${ch.summary}`).join('; ')})`, refs: changed.slice(0, 3).map(ch => ref('change', ch, { id: ch.id })) }] : []),
      ],
      against: [],
      verify: [`Roll one affected node back to the fleet's ${best.f} and rerun a failed job there.`, `Hold the ${best.f} ${best.v} rollout until that test passes.`],
      likelyCause: 'infra', targets: { field: best.f, version: best.v, nodes: aff.filter(n => String(c.versions.get(n).v[best.f]) === String(best.v)).sort() },
    };
  },

  // One rank computes slower than the others in a synchronous training job; the others wait for it in collectives.
  straggler(c) {
    if (!['training-slow', 'training-hang', 'job-failures'].includes(c.inc.symptom)) return null;
    const win = c.steps.filter(s => s.t > c.from && s.t <= c.to);
    if (!win.length) return null;
    const job = c.inc.job || share(count(win, s => s.job), win.length)[0].k;
    const per = [...new Set(win.filter(s => s.job === job).map(s => s.rank))].map(r => {
      const ss = win.filter(s => s.job === job && s.rank === r);
      return { rank: r, node: ss[0].node, gpu: ss[0].gpu, compute: median(ss.map(s => s.computeS ?? (s.commS != null ? s.durS - s.commS : s.durS))), comm: median(ss.map(s => s.commS)), dur: median(ss.map(s => s.durS)) };
    });
    if (per.length < 4) return null;
    const comp = per.map(p => p.compute), med = median(comp), mad = median(comp.map(v => Math.abs(v - med)));
    const worst = per.slice().sort((a, b) => b.compute - a.compute)[0], ratio = worst.compute / med, z = (worst.compute - med) / Math.max(1.4826 * mad, 0.02 * med);
    if (!(ratio >= 1.2 && z >= 3)) return null;
    const othersComm = median(per.filter(p => p !== worst).map(p => p.comm)), waiting = Number.isFinite(othersComm) && Number.isFinite(worst.comm) && othersComm > worst.comm * 1.5;
    // that GPU's own telemetry and logs: throttled clocks, heat, faults
    const dev = c.store.query('device', { from: c.from, to: c.to, where: d => d.node === worst.node && (worst.gpu == null || String(d.gpu) === String(worst.gpu)) });
    const clk = median(dev.map(d => d.clockMHz)), maxClk = median(dev.map(d => d.maxClockMHz)), temp = median(dev.map(d => d.tempC));
    const peers = c.store.query('device', { from: c.from, to: c.to, where: d => d.node !== worst.node && Number.isFinite(d.clockMHz) }), peerClk = median(peers.map(d => d.clockMHz));
    const slowClock = Number.isFinite(clk) && ((Number.isFinite(maxClk) && clk < 0.8 * maxClk) || (Number.isFinite(peerClk) && clk < 0.8 * peerClk));
    const hw = c.logsWin.filter(l => l.node === worst.node && isHardwareLog(l));
    const evidence = [
      { what: `rank ${worst.rank} on ${worst.node}${worst.gpu != null ? '/' + worst.gpu : ''} computes ${worst.compute.toFixed(3)} s per step vs ${med.toFixed(3)} s for the median of ${per.length} ranks (${ratio.toFixed(2)}×)`, refs: [ref('step', { t: c.from }, { job, rank: worst.rank })] },
      ...(waiting ? [{ what: `the other ranks spend ${othersComm.toFixed(3)} s per step in NCCL vs ${worst.comm.toFixed(3)} s for rank ${worst.rank}: they wait for it` }] : []),
      ...(slowClock ? [{ what: `its SM clock runs at ${Math.round(clk)} MHz vs ${Math.round(Number.isFinite(maxClk) ? maxClk : peerClk)} MHz${Number.isFinite(temp) ? ` (${Math.round(temp)} °C)` : ''}`, refs: [ref('device', { t: c.from }, { node: worst.node, gpu: worst.gpu })] }] : []),
      ...hw.slice(0, 2).map(l => ({ what: `${where(l)} logged ${l.code} at ${iso(l.t)}`, refs: [ref('log', l, { node: l.node, code: l.code })] })),
    ];
    return {
      cause: 'straggler', title: `Straggler: rank ${worst.rank} on ${worst.node}${worst.gpu != null ? ' GPU ' + worst.gpu : ''} of ${job}`, score: clamp01(0.45 + 0.3 * Math.min(1, ratio - 1) + (slowClock || hw.length ? 0.15 : 0) + (waiting ? 0.05 : 0)),
      evidence, against: [],
      verify: [`Check ${worst.node}${worst.gpu != null ? ' GPU ' + worst.gpu : ''}: ${VERIFY_DEVICE[(dev.find(d => d.vendor) || {}).vendor || 'nvidia'] || VERIFY_DEVICE.other}.`, 'Restart the job without that GPU (or node); step time should return to the others\' pace.'],
      likelyCause: 'device', component: worst.node, targets: { job, node: worst.node, gpu: worst.gpu != null ? String(worst.gpu) : undefined, rank: worst.rank },
    };
  },

  // A collective hung: ranks report NCCL watchdog timeouts; the rank that didn't (or stopped first) is the one stuck.
  'collective-hang'(c) {
    const tl = c.logsWin.filter(l => l.code === 'nccl_timeout' && (!c.inc.job || !l.job || l.job === c.inc.job) && (!c.inc.nodes || c.inc.nodes.includes(l.node) || l.job));
    if (!tl.length) return null;
    const job = c.inc.job || share(count(tl, l => l.job), tl.length)[0]?.k;
    const steps = c.steps.filter(s => !job || s.job === job), rankNode = new Map();
    for (const s of steps) rankNode.set(s.rank, s.node);
    for (const l of tl) if (l.rank != null && !rankNode.has(l.rank)) rankNode.set(l.rank, l.node);
    const reported = new Set(tl.map(l => l.rank).filter(r => r != null)), silent = [...rankNode.keys()].filter(r => !reported.has(r));
    const lastSeq = new Map(); for (const l of tl) if (l.rank != null && l.seq != null) lastSeq.set(l.rank, Math.max(lastSeq.get(l.rank) ?? -1, l.seq));
    const seqs = [...lastSeq.values()], minSeq = Math.min(...seqs), lowSeq = [...lastSeq].filter(([, v]) => v === minSeq).map(([r]) => r);
    const lastStep = new Map(); for (const s of steps) lastStep.set(s.rank, Math.max(lastStep.get(s.rank) ?? -Infinity, s.t));
    const firstStop = [...lastStep].sort((a, b) => a[1] - b[1]), stoppedFirst = firstStop.length > 1 && firstStop[1][1] - firstStop[0][1] > 30 ? firstStop[0][0] : null;
    const culprit = silent.length === 1 ? silent[0] : seqs.length > 1 && lowSeq.length === 1 && minSeq < Math.max(...seqs) ? lowSeq[0] : stoppedFirst;
    const node = culprit != null ? rankNode.get(culprit) : null;
    const hw = node ? c.logsWin.filter(l => l.node === node && isHardwareLog(l)) : [];
    return {
      cause: 'collective-hang', title: `Collective hang in ${job || 'a job'}${culprit != null ? `: rank ${culprit} on ${node} never joined` : ''}`, score: clamp01(0.5 + (culprit != null ? 0.25 : 0) + (hw.length ? 0.15 : 0)),
      evidence: [
        { what: `${tl.length} watchdog timeout(s) from ${reported.size || new Set(tl.map(l => l.node)).size} rank(s), op ${[...new Set(tl.map(l => l.op).filter(Boolean))].join(', ') || '?'}, after ${Math.round(median(tl.map(l => l.ms)) / 1000)} s`, refs: tl.slice(0, 3).map(l => ref('log', l, { node: l.node, rank: l.rank })) },
        ...(culprit != null && silent.length === 1 ? [{ what: `rank ${culprit} on ${node} is the only rank that logged no timeout: it never reached the collective` }] : []),
        ...(culprit != null && silent.length !== 1 && lowSeq.length === 1 && lastSeq.size > 1 ? [{ what: `rank ${culprit} stopped at collective #${minSeq}; the others reached #${Math.max(...seqs)}` }] : []),
        ...(culprit != null && culprit === stoppedFirst && silent.length !== 1 ? [{ what: `rank ${culprit}'s last step ended ${Math.round(firstStop[1][1] - firstStop[0][1])} s before the next rank's` }] : []),
        ...hw.slice(0, 2).map(l => ({ what: `${where(l)} logged ${l.code} at ${iso(l.t)}`, refs: [ref('log', l, { node: l.node, code: l.code })] })),
      ],
      against: [],
      verify: [culprit != null ? `Get a stack from rank ${culprit} on ${node} (py-spy dump, or cuda-gdb for a GPU hang) and check that GPU's health.` : 'Get stacks from every rank (py-spy dump) and compare the last collective each reached.', 'Rerun with NCCL_DEBUG=INFO and TORCH_NCCL_TRACE_BUFFER_SIZE set to capture the flight recorder.'],
      likelyCause: hw.length ? 'device' : 'app', component: node || undefined, targets: { job, node: node || undefined, rank: culprit ?? undefined },
    };
  },

  // One node's links are slow: NCCL bus bandwidth on its ranks well below the other nodes' for the same operations,
  // while their compute is normal (that would be a straggler).
  'slow-link'(c) {
    const win = c.collectives.filter(x => x.t > c.from && x.t <= c.to && Number.isFinite(x.busbw) && x.node);
    const nodes = [...new Set(win.map(x => x.node))];
    if (nodes.length < 2 || win.length < 20) return null;
    const key = x => `${x.op}|${x.bytes ?? x.msgSize ?? ''}`, typical = new Map(); // like with like: same op and size
    for (const k of new Set(win.map(key))) typical.set(k, median(win.filter(x => key(x) === k).map(x => x.busbw)));
    const per = nodes.map(n => { const xs = win.filter(x => x.node === n); return { n, ratio: median(xs.map(x => x.busbw / typical.get(key(x)))), bw: median(xs.map(x => x.busbw)), count: xs.length }; });
    const worst = per.slice().sort((a, b) => a.ratio - b.ratio)[0], others = median(per.filter(p => p !== worst).map(p => p.ratio));
    if (!(worst.ratio <= 0.7 * others)) return null;
    const steps = c.steps.filter(s => s.t > c.from && s.t <= c.to);
    const comp = n => median(steps.filter(s => s.node === n).map(s => s.computeS ?? (s.commS != null ? s.durS - s.commS : NaN)));
    const cw = comp(worst.n), co = median(nodes.filter(n => n !== worst.n).map(comp));
    if (Number.isFinite(cw) && Number.isFinite(co) && cw > 1.2 * co) return null; // slow compute: a straggler, not the link
    const net = c.logsWin.filter(l => l.node === worst.n && (l.class === 'network' || l.class === 'pcie') && l.severity !== 'info');
    const leaf = ((c.topo.byNode[worst.n] || {}).leaf || [])[0], othersBw = median(per.filter(p => p !== worst).map(p => p.bw));
    const port = portOf(c, worst.n);
    return {
      cause: 'slow-link', title: `Slow links on ${worst.n}${port.name ? ` (${port.name}, ${port.kind})` : ''}: NCCL bus bandwidth ${worst.bw.toFixed(0)} GB/s vs ${othersBw.toFixed(0)} GB/s on the other ${nodes.length - 1} node(s)`,
      score: clamp01(0.45 + 0.35 * Math.min(1, (1 - worst.ratio / others) / 0.6) + (net.length ? 0.15 : 0) + (port.kind ? 0.1 : 0)),
      evidence: [{ what: `${worst.count} collectives from ${worst.n} ran at ${Math.round(worst.ratio * 100)}% of the bandwidth the same operations got elsewhere (${Math.round(others * 100)}% for the median node)`, refs: [ref('collective', { t: c.from }, { node: worst.n })] },
        ...(Number.isFinite(cw) ? [{ what: `compute per step on its ranks ${cw.toFixed(3)} s vs ${co.toFixed(3)} s elsewhere: not a straggler` }] : []),
        ...net.slice(0, 3).map(l => ({ what: `${where(l)} logged ${l.code} at ${iso(l.t)}`, refs: [ref('log', l, { node: l.node, code: l.code })] })),
        ...port.evidence,
        ...(leaf && !port.name ? [{ what: `${worst.n} sits behind ${leaf.replace('switch:', 'leaf switch ')}` }] : [])],
      against: [],
      verify: port.kind === 'bad link' ? [`Reseat or replace the cable and transceiver on ${port.name} (${worst.n}'s side and the switch's); clear the counters and watch them.`, `Run nccl-tests between ${worst.n} and a known-good node afterwards.`]
        : port.kind === 'congestion' ? [`Look at what else crosses ${port.name}'s switch at the same time (other jobs, storage traffic) and the uplinks' load; check adaptive routing and the QoS/PFC settings.`]
        : [`Check ${worst.n}'s NICs and cables: ibstat / ethtool error counters, link speed and width, PCIe AER.`, `Run nccl-tests (all_reduce_perf) between ${worst.n} and a known-good node.`, 'Import switch port counters (perfquery, ibqueryerrors, UFM or SONiC through Prometheus) to name the port.'],
      likelyCause: 'infra', component: port.name ? `${worst.n} ${port.name}` : worst.n, targets: { job: c.inc.job || win[0]?.job, node: worst.n, port: port.name || undefined },
    };
  },

  // One replica serves most of the slow requests: that replica, not the pool.
  'replica-tail'(c) {
    if (c.inc.symptom !== 'latency') return null;
    const m = /tpot/i.test(c.inc.metric || '') ? 'e2e' : 'ttft';
    const rq = c.requests.filter(r => r.t > c.from && r.t <= c.to && Number.isFinite(r[m]) && r.replica);
    if (rq.length < 20) return null;
    // the slowest 10%; one replica holding far more of them than its traffic share, beyond chance (binomial tail < 1%)
    const thr = rq.map(r => r[m]).sort((a, b) => a - b)[Math.floor(0.9 * (rq.length - 1))], slow = rq.filter(r => r[m] >= thr);
    if (slow.length < 5) return null;
    const all = count(rq, r => r.replica), sl = count(slow, r => r.replica);
    const best = [...sl].map(([rep, n]) => ({ rep, n, slowShare: n / slow.length, allShare: all.get(rep) / rq.length, p: binomTail(slow.length, n, all.get(rep) / rq.length) })).sort((a, b) => a.p - b.p)[0];
    if (!best || best.slowShare < 2 * best.allShare || best.p > 0.01) return null;
    const mine = median(rq.filter(r => r.replica === best.rep).map(r => r[m])), others = median(rq.filter(r => r.replica !== best.rep).map(r => r[m]));
    // and it is slow as a whole, not a few unlucky requests (a quiet replica can hold a small share of the slow ones)
    if (!(mine >= 1.5 * others || best.slowShare >= 0.4)) return null;
    const node = (rq.find(r => r.replica === best.rep) || {}).node, hw = node ? c.logsWin.filter(l => l.node === node && isHardwareLog(l)) : [];
    return {
      cause: 'replica-tail', title: `Replica ${best.rep}${node && node !== best.rep ? ` on ${node}` : ''} serves ${Math.round(best.slowShare * 100)}% of the slow requests and ${Math.round(best.allShare * 100)}% of the traffic`,
      score: clamp01(0.4 + 0.25 * Math.min(1, (best.slowShare - best.allShare) / Math.max(0.01, 1 - best.allShare)) + 0.15 * Math.min(1, (mine / others - 1) / 2) + (hw.length ? 0.1 : 0) + (rq.length >= 100 ? 0.05 : 0)),
      evidence: [{ what: `${m} median ${mine.toFixed(3)} s on ${best.rep} vs ${others.toFixed(3)} s on the other ${all.size - 1} replica(s); ${best.n} of the ${slow.length} slowest requests (p90, ${thr.toFixed(3)} s) are on it (chance ${best.p < 1e-4 ? '< 0.01%' : (best.p * 100).toFixed(2) + '%'})`, refs: slow.filter(r => r.replica === best.rep).slice(0, 3).map(r => ref('request', r, { traceId: r.traceId })) },
        ...hw.slice(0, 2).map(l => ({ what: `${where(l)} logged ${l.code} at ${iso(l.t)}`, refs: [ref('log', l, { node: l.node, code: l.code })] }))],
      against: [],
      verify: [`Take ${best.rep} out of the load balancer: the pool's ${m} p99 should drop.`, `Open the slowest traces (refs) and compare their stages with the same stages on another replica.`],
      likelyCause: hw.length ? 'device' : 'capacity', component: best.rep, targets: { pool: c.inc.pool, replica: best.rep, node },
    };
  },

  // The stage of the request that grew: queueing, prefill or decode (from request traces).
  'slow-stage'(c) {
    if (c.inc.symptom !== 'latency') return null;
    const win = c.requests.filter(r => r.t > c.from && r.t <= c.to && r.stages), pre = c.requests.filter(r => r.t <= c.from && r.stages);
    if (win.length < 20 || pre.length < 20) return null;
    // a TTFT regression can only come from the stages before the first token
    const stagesOf = /ttft/i.test(c.inc.metric || 'ttft') ? ['router', 'queue', 'prefill'] : ['router', 'queue', 'prefill', 'decode'];
    const grow = stagesOf.map(st => ({ st, a: median(pre.map(r => r.stages[st])), b: median(win.map(r => r.stages[st])) })).filter(x => Number.isFinite(x.a) && Number.isFinite(x.b)).map(x => Object.assign(x, { d: x.b - x.a }));
    const total = grow.reduce((t, x) => t + Math.max(0, x.d), 0), top = grow.sort((a, b) => b.d - a.d)[0], base = grow.reduce((t, x) => t + x.a, 0);
    if (!top || top.d <= 0 || top.d < 0.3 * base) return null;
    const shareG = top.d / total, isl0 = median(pre.map(r => r.isl)), isl1 = median(win.map(r => r.isl)), sameIsl = !(isl1 > 1.2 * isl0);
    const hint = { queue: 'requests wait for a slot: capacity or scheduling', prefill: sameIsl ? 'prompts are no longer, so prefill itself got slower: contention, a kernel or config change, or slower GPUs' : 'prompts got longer', decode: 'token generation slowed: larger batches, KV-cache pressure or slower GPUs', router: 'the router or gateway added time' }[top.st];
    return {
      cause: 'slow-stage', title: `${top.st} time per request ${top.a.toFixed(3)} → ${top.b.toFixed(3)} s (${Math.round(shareG * 100)}% of the added latency)`,
      score: clamp01(0.3 + 0.35 * shareG + (top.st === 'prefill' && sameIsl ? 0.1 : 0)),
      evidence: [{ what: `median ${top.st} ${top.a.toFixed(3)} s in the day before vs ${top.b.toFixed(3)} s during, over ${win.length} traced requests; ${hint}` },
        ...grow.filter(x => x !== top).map(x => ({ what: `${x.st}: ${x.a.toFixed(3)} → ${x.b.toFixed(3)} s` }))],
      against: [],
      verify: [`Compare ${top.st} spans of slow and normal requests in the trace view (exemplars).`, top.st === 'queue' ? 'Check replica count and the scheduler\'s waiting queue.' : 'Check for a model, kernel or engine change at the onset, and GPU clocks on the engines.'],
      likelyCause: top.st === 'queue' ? 'capacity' : 'infra', targets: { pool: c.inc.pool, stage: top.st },
    };
  },

  // A gateway model's end-to-end latency rose: which part of the request grew, from the gateway's own per-window fields.
  // queue (queueWaitP50: waiting for a worker), loading (pipelineUpdateP50: model, LoRA or ControlNet swaps before the
  // run) or inference (predictP50: the run itself; with a flat request rate, heavier requests or slower GPUs).
  'gateway-stage'(c) {
    if (c.inc.symptom !== 'latency' || !c.gateway.length) return null;
    const during = c.gateway.filter(r => r.t > c.from && r.t <= c.to), before = c.gateway.filter(r => r.t <= c.from);
    if (during.length < 3 || before.length < 10) return null;
    const STAGES = [['queue', 'queueWaitP50'], ['loading', 'pipelineUpdateP50'], ['inference', 'predictP50']];
    const grow = STAGES.map(([st, f]) => ({ st, f, a: median(before.map(r => r[f])), b: median(during.map(r => r[f])) }))
      .filter(x => Number.isFinite(x.a) && Number.isFinite(x.b)).map(x => Object.assign(x, { d: x.b - x.a }));
    if (!grow.length) return null;
    const e0 = median(before.map(r => r.latencyP50)), e1 = median(during.map(r => r.latencyP50)), added = e1 - e0;
    const top = grow.slice().sort((a, b) => b.d - a.d)[0], total = grow.reduce((t, x) => t + Math.max(0, x.d), 0);
    if (!(top.d > 0) || !(top.b >= 1.3 * top.a) || !(Number.isFinite(added) && added > 0) || top.d < 0.3 * added) return null;
    const r0 = median(before.map(r => r.rate)), r1 = median(during.map(r => r.rate)), flatRate = !(r1 >= 1.2 * r0);
    const loads = x => ['baseModelLoads', 'loraLoads', 'controlnetLoads'].reduce((t, k) => t + (x[k] || 0), 0);
    const l0 = median(before.map(loads)), l1 = median(during.map(loads));
    const hint = { queue: 'requests wait for a worker: capacity or scheduling', loading: `the pipeline spends longer swapping base models, LoRAs or ControlNets before it runs${Number.isFinite(l0) && Number.isFinite(l1) ? ` (loads per window ${l0} → ${l1})` : ''}: adapter churn or slower model storage`, inference: flatRate ? 'the run itself got longer while the request rate stayed flat: heavier requests (more steps, images or resolution) or slower GPUs' : 'the run itself got longer as traffic rose' }[top.st];
    return {
      cause: 'gateway-stage', title: `${top.st} time per request on ${c.inc.pool} ${top.a.toFixed(2)} → ${top.b.toFixed(2)} s (${Math.round(100 * Math.min(1, top.d / added))}% of the added latency)`,
      score: clamp01(0.3 + 0.35 * Math.min(1, top.d / Math.max(total, 1e-9)) + 0.15 * Math.min(1, top.d / added)),
      evidence: [{ what: `median ${top.st} ${top.a.toFixed(2)} s in the day before vs ${top.b.toFixed(2)} s during (end to end ${e0.toFixed(2)} → ${e1.toFixed(2)} s); ${hint}`, refs: during.slice(0, 3).map(r => ref('gateway', r, { gateway: r.gateway, model: r.model })) },
        ...grow.filter(x => x !== top).map(x => ({ what: `${x.st}: ${x.a.toFixed(2)} → ${x.b.toFixed(2)} s` })),
        ...(Number.isFinite(r0) && Number.isFinite(r1) ? [{ what: `request rate ${r1.toFixed(2)}/s vs ${r0.toFixed(2)}/s` }] : [])],
      against: [],
      verify: [top.st === 'inference' ? 'Compare the slow requests\' parameters (steps, images, resolution, model) with normal ones, and the GPU duty cycle of the workers over the window.'
        : top.st === 'loading' ? 'Count model and adapter swaps per worker over the window and check where the weights are read from.' : 'Check the worker count and the gateway queue over the window.'],
      likelyCause: top.st === 'queue' ? 'capacity' : top.st === 'loading' ? 'infra' : flatRate ? 'app' : 'capacity', targets: { pool: c.inc.pool, stage: top.st },
    };
  },

  // A GPU computing wrong answers: replicas that disagree, a failed canary or replay, the first rank to go non-finite.
  'silent-corruption'(c) {
    if (!['training-divergence', 'training-slow', 'training-hang', 'job-failures'].includes(c.inc.symptom)) return null;
    const r = findSdc(c.store, { from: c.from - 6 * H, to: c.to });
    const d = r.devices.find(x => x.verdict !== 'watch' && (!c.inc.job || !x.jobs.length || x.jobs.includes(c.inc.job)));
    if (!d) return null;
    const j = r.jobs.find(x => x.job === (c.inc.job || d.jobs[0]) && x.devices.includes(d.key));
    const others = r.devices.filter(x => x !== d && x.verdict !== 'watch');
    return {
      cause: 'silent-corruption', title: `Silent data corruption on ${d.key}${d.verdict === 'confirmed' ? ' (confirmed)' : ''}`,
      score: clamp01((d.verdict === 'confirmed' ? 0.75 : 0.45) + 0.2 * d.score - (others.length >= 2 ? 0.25 : 0)),
      evidence: d.evidence.slice(0, 4).map(e => ({ what: `${iso(e.t)} ${e.why}`, refs: [ref('sdc_check', e, { node: d.node, gpu: d.gpu, check: e.check })] })),
      against: others.length >= 2 ? [`${others.length} other GPUs show evidence too: something shared (software, a numerics bug) is more likely than one bad GPU`] : [],
      verify: [`Run the canary (tools/sdc-canary.py) on ${d.node}: every GPU, the same deterministic work, compared.`, `Replay a step from ${j && j.firstBad.step != null ? `step ${j.firstBad.step}` : 'the window'} on ${d.key} and on another GPU and compare the outputs.`,
        j && j.lastCleanCheckpoint ? `Resume ${j.job} from the checkpoint at step ${j.lastCleanCheckpoint.step} (before the first sign), without ${d.node}.` : 'Find the last checkpoint saved before the first sign, and resume from it without that GPU.'],
      likelyCause: 'device', component: d.node,
      targets: { node: d.node, gpu: d.gpu, job: j ? j.job : c.inc.job, resumeStep: j && j.lastCleanCheckpoint ? j.lastCleanCheckpoint.step : null, firstBadStep: j ? j.firstBad.step : null, verdict: d.verdict },
    };
  },

  // Telemetry vanished: the symptom may be the monitoring, not the fleet.
  'monitoring-gap'(c) {
    // devices reporting during the incident vs before it (the 2 h lead-in would still count devices that went silent)
    const now = c.deviceNow.length, before = c.deviceBefore.length;
    if (!before || now >= 0.7 * before) return null;
    return {
      cause: 'monitoring-gap', title: `Telemetry from ${before - now} of ${before} devices stopped`, score: clamp01(0.3 + 0.6 * (1 - now / before)),
      evidence: [{ what: `${now} devices reported in the window vs ${before} the day before` }], against: [],
      verify: ['Check the exporters and the scrape pipeline before acting on devices (gpu-health\'s circuit breaker does this too).'],
      likelyCause: 'infra',
    };
  },
};

export const RULE_IDS = Object.keys(RULES);

// Diagnose one incident: every rule, ranked; plus a narrative from the top hypothesis' evidence.
//   weights: { rule: multiplier } fitted on labeled incidents (rca bench --fit). Scores are scaled, never the evidence.
export function diagnose(store, inc, opts = {}) {
  const c = context(store, inc, opts), w = (opts.weights && opts.weights.rules) || opts.weights || {};
  const hyps = Object.entries(RULES).map(([id, f]) => { try { const h = f(c); return h && Object.assign({ rule: id }, h); } catch (e) { return { rule: id, error: e.message, score: 0 }; } })
    .filter(h => { if (h && h.error && process.env.FLEETOPS_DEBUG) console.error('rule', h.rule, h.error); return h && !h.error && h.score > 0.05; })
    .map(h => (w[h.rule] != null && w[h.rule] !== 1 ? Object.assign(h, { rawScore: h.score, score: clamp01(h.score * w[h.rule]) }) : h))
    .sort((a, b) => b.score - a.score);
  const top = hyps[0], ruledOut = Object.keys(RULES).filter(id => !hyps.some(h => h.rule === id));
  const conf = !top ? 'none' : top.score >= 0.75 && (!hyps[1] || top.score - hyps[1].score >= 0.15) ? 'high' : top.score >= 0.5 ? 'medium' : 'low';
  const narrative = !top ? 'No rule found support for a cause in the store for this window.'
    : `Most likely: ${top.title} (${conf} confidence). ${top.evidence.map(e => e.what).join('; ')}.${top.against.length ? ` Against: ${top.against.join('; ')}.` : ''} To confirm: ${top.verify[0]}${hyps[1] ? ` Next most likely: ${hyps[1].title}.` : ''}`;
  const d = { t: inc.to, id: inc.id || `${inc.symptom}@${iso(inc.from)}`, incident: inc, confidence: conf, hypotheses: hyps, ruledOut, narrative, source: 'fleetops-rca' };
  // per-component metrics in the store (services, pods): which component moved first and most from its normal range
  const loc = Localize.localize(store, { from: inc.start ?? inc.from - (opts.lookbackH || 1) * 3600, to: inc.to, at: inc.from });
  if (loc.found) {
    d.components = loc.ranked.slice(0, 5).map(x => ({ component: x.component, metric: x.metric, fault: x.fault, score: +x.score.toFixed(2), median: x.median, peak: x.peak, peakAt: x.peakAt }));
    const c0 = d.components[0];
    d.narrative += ` Component that moved most: ${c0.component} (${c0.metric} reached ${c0.score}× its normal spread; points at ${c0.fault}).`;
  }
  return d;
}

// Top-1 / top-3 accuracy on labeled incidents: [{ incident, cause }] where cause is a rule id.
export function evaluate(store, labeled, opts) {
  // cause "component": the label names the component at fault (RCAEval's root-cause service); score the localizer.
  // Labels with component / reason / time (OpenRCA tasks) are also scored the way OpenRCA scores them (locate).
  const rows = labeled.map(l => {
    const d = diagnose(store, l.incident, opts);
    if (l.cause === 'component') { const got = (d.components || []).map(c => c.component), rank = got.indexOf(l.component); return { id: d.id, cause: `component:${l.component}`, got: got.slice(0, 3), rank: rank < 0 ? null : rank + 1 }; }
    const rank = d.hypotheses.findIndex(h => h.rule === l.cause);
    return Object.assign({ id: d.id, cause: l.cause, got: d.hypotheses.slice(0, 3).map(h => h.rule), rank: rank < 0 ? null : rank + 1 }, locate(d, l));
  });
  const n = rows.length || 1;
  return Object.assign({ incidents: rows.length, top1: rows.filter(r => r.rank === 1).length / n, top3: rows.filter(r => r.rank && r.rank <= 3).length / n, rows }, locateSummary(rows));
}

export function markdown(d) {
  const L = [`## ${d.id}`, '', `**${d.hypotheses[0] ? d.hypotheses[0].title : 'No cause found'}** — confidence ${d.confidence}`, '', d.narrative, '', `Checked with no support: ${d.ruledOut.join(', ') || '–'}.`, ''];
  if (d.components) L.push('Components that moved most from their normal range:', '', ...d.components.map((c, i) => `${i + 1}. ${c.component}: ${c.metric}, ${c.score}× its normal spread (points at ${c.fault})`), '');
  d.hypotheses.forEach((h, i) => {
    L.push(`### ${i + 1}. ${h.title} (${h.rule}, score ${h.score.toFixed(2)})`, '');
    for (const e of h.evidence) L.push(`- ${e.what}`);
    if (h.against.length) L.push(`- *Against:* ${h.against.join('; ')}`);
    L.push('', 'Verify:', ...h.verify.map(v => `1. ${v}`), '');
  });
  return L.join('\n');
}
