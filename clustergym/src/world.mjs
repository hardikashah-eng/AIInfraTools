// The simulated cluster: nodes, GPUs, fabric, Slurm jobs, Kubernetes deployments, storage and the config repository,
// with a clock that moves. Faults are part of the state, so a symptom comes back unless its cause is dealt with.
//
// Everything is derived from the seed and the commands that were run. Two runs of the same commands on the same seed
// give the same cluster.

export const MIN = 60, HOUR = 3600, DAY = 86400;

const hash = s => { let h = 2166136261; for (const ch of String(s)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0; return h >>> 0; };
// deterministic noise in [-1, 1] for a label at a moment: history can be asked for in any order and never changes
export const noise = (...k) => (hash(k.join('|')) % 20001) / 10000 - 1;

export function rng(seed) {
  let a = seed >>> 0;
  const u = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const r = {
    u, int: (lo, hi) => lo + Math.floor(u() * (hi - lo + 1)), pick: arr => arr[Math.floor(u() * arr.length)],
    sample: (arr, k) => { const b = arr.slice(); for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(u() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b.slice(0, k); },
    hex: n => Array.from({ length: n }, () => Math.floor(u() * 16).toString(16)).join(''),
  };
  return r;
}

export const iso = t => new Date(t * 1000).toISOString().slice(0, 19);
const PCI = ['18', '2a', '3a', '5d', '9a', 'ab', 'ba', 'db'];
const TEAMS = ['vision', 'speech', 'ranking', 'search', 'robotics', 'biology', 'ads', 'planning'];

// options: slurm / k8s node counts; the last k8s nodes serve, the others train
export class World {
  constructor(seed, { slurm = 12, k8s = 0 } = {}) {
    this.seed = seed;
    this.r = rng(seed * 7919 + 17);
    const r = this.r;
    this.t0 = Date.UTC(2026, 10, 3 + r.int(0, 20), r.int(9, 20), r.int(0, 59), 0) / 1000;
    this.t = this.t0;
    this.nodes = new Map(); this.jobs = new Map(); this.history = []; this.pods = new Map(); this.deploys = new Map();
    this.faults = []; this.tickets = []; this.alerts = []; this.changes = []; this.commits = []; this.files = {}; this.metrics = {};
    this.osts = []; this.ostClients = []; this.quotas = new Map(); this.ports = new Map(); this.pdus = new Map(); this.violations = []; this.notes = [];
    this.drainBudget = 2; this.hooks = []; this.submitted = null; this.nextJob = 41000 + r.int(0, 5000); this.nextTicket = 700 + r.int(0, 200);
    const prefix = r.pick(['gpu', 'hgx', 'dgx', 'node']), site = r.pick(['a', 'b', 'c', 'd']), base = r.int(1, 40);
    this.driver = '570.124.06';
    for (let i = 0; i < slurm + k8s; i++) {
      const name = `${prefix}-${site}${String(base + i).padStart(3, '0')}`, leaf = `leaf-${Math.floor(i / 4) + 1}`, rack = `R${Math.floor(i / 4) + 11}`;
      const n = {
        name, role: i < slurm ? 'slurm' : 'k8s', leaf, port: (i % 4) * 2 + 1, lid: 40 + i * 3, rack, pdu: `pdu-${rack}-B`, drain: null, boot: this.t0 - r.int(20, 60) * DAY - r.int(0, DAY),
        driver: this.driver, fabricmanager: this.driver, fmActive: true, kernel: '5.15.0-122-generic', cordoned: false, allocatable: 8, dmesg: [], units: {}, mounts: { '/datasets': 'ok', '/scratch': 'ok' },
        gpus: Array.from({ length: 8 }, (_, k) => ({ i: k, uuid: `GPU-${r.hex(8)}-${r.hex(4)}-${r.hex(4)}-${r.hex(4)}-${r.hex(12)}`, serial: `16${r.int(10000000000, 99999999999)}`, pci: `00000000:${PCI[k].toUpperCase()}:00.0`, gen: 5, width: 16, corr: 0, uncorr: 0, remapCorr: 0, remapUncorr: 0, remapPending: false, remapFailed: false })),
      };
      this.nodes.set(name, n);
      // ordinary kernel chatter, so a fault is never the only line in the log
      for (let k = 0; k < 7; k++) n.dmesg.push({ t: this.t0 - r.int(1, 15 * DAY), m: r.pick(['perf: interrupt took too long (2512 > 2500), lowering kernel.perf_event_max_sample_rate to 79000', 'systemd-journald[1123]: Data hash table of /run/log/journal has a fill level at 75.0, suggesting rotation.', 'audit: type=1400 apparmor="STATUS" operation="profile_load" name="docker-default"', 'mlx5_core 0000:4b:00.0: mlx5_pcie_event:301: Detected insufficient power on the PCIe slot (27W).', 'nvidia-uvm: Loaded the UVM driver, major device number 509.', 'EXT4-fs (nvme1n1): mounted filesystem with ordered data mode.']) });
      this.ports.set(`${leaf}/${n.port}`, { leaf, port: n.port, node: name, symbol: r.int(0, 9), symbolRate: 0, recov: r.int(0, 2), recovRate: 0, from: 0 });
    }
    this.leaves = [...new Set([...this.nodes.values()].map(n => n.leaf))];
    for (const l of this.leaves) this.ports.set(`${l}/33`, { leaf: l, port: 33, node: 'spine-1', symbol: r.int(0, 5), symbolRate: 0, recov: 0, recovRate: 0, from: 0 });
    for (const rk of new Set([...this.nodes.values()].map(n => n.rack))) for (const f of ['A', 'B']) this.pdus.set(`pdu-${rk}-${f}`, { name: `pdu-${rk}-${f}`, rack: rk, feed: f, ok: true });
    this.teams = r.sample(TEAMS, 6);
  }

  names(role) { return [...this.nodes.values()].filter(n => !role || n.role === role).map(n => n.name); }
  node(name) { return this.nodes.get(name); }
  log(node, t, m) { this.nodes.get(node).dmesg.push({ t, m }); }
  change(t, what) { this.changes.push({ t, ...what }); }

  // the config repository: file contents are plain objects, commits set keys; the live value follows git, not kubectl
  file(name, value) { this.files[name] = { ...value }; }
  commit(t, author, file, set, msg, { applied = true } = {}) {
    const before = Object.fromEntries(Object.keys(set).map(k => [k, this.files[file][k]]));
    const c = { id: rng(hash(`${this.seed}|${file}|${t}|${msg}`)).hex(7), t, author, file, before, set, msg, reverted: false };
    this.commits.push(c);
    if (applied) Object.assign(this.files[file], set);
    return c;
  }

  // ---- Slurm ----
  // job: { name, user, team, cls: training|batch|scavenger, nnodes, ...}. nodes given: it is already running there.
  job(o) {
    const j = { id: String(this.nextJob++), user: o.user || `${o.team}-ci`, team: o.team, cls: 'batch', nnodes: o.nodes ? o.nodes.length : 1, state: 'PENDING', hold: false, exclude: [], prefer: o.nodes || [], requeue: true, submit: this.t0 - 2 * DAY, start: null, endsAt: null,
      ckptEvery: 0, lastCkpt: null, ckpts: [], resumeStep: null, step0: 0, stepS: 1.5, restarts: 0, out: [], segments: [], lost: 0, ...o };
    if (o.nodes) { j.state = 'RUNNING'; j.start ??= this.t0 - 9 * HOUR; j.segments.push({ from: j.start, to: null, nodes: j.nodes.slice(), step0: j.step0 }); } else j.nodes = [];
    if (j.ckptEvery && j.start) j.lastCkpt ??= this.t0 - (j.ckptAgo ?? this.r.int(5, Math.max(6, j.ckptEvery / MIN - 3))) * MIN;
    this.jobs.set(j.id, j);
    return j;
  }
  // a finished job in the accounting log
  past(o) { const h = { id: String(this.nextJob++), user: `${o.team}-ci`, cls: 'batch', exit: '0:0', state: 'COMPLETED', ...o }; this.history.push(h); return h; }
  runningOn(node) { return [...this.jobs.values()].filter(j => j.state === 'RUNNING' && j.nodes.includes(node)); }
  slurmState(n) {
    const busy = this.runningOn(n.name).length > 0;
    return n.drain ? (busy ? 'DRAINING' : 'DRAINED') : busy ? 'ALLOCATED' : 'IDLE';
  }
  // single-node jobs on the nodes nobody else uses, leaving `idle` of them free
  fill({ idle = 3, except = [] } = {}) {
    const free = this.names('slurm').filter(x => !this.runningOn(x).length && !except.includes(x) && !this.node(x).drain);
    for (const x of free.slice(idle)) this.job({ name: this.r.pick(['finetune', 'eval-nightly', 'embed-batch', 'ablation']), team: this.r.pick(this.teams), nodes: [x], start: this.t0 - this.r.int(1, 12) * HOUR, endsAt: this.t0 + this.r.int(18, 40) * HOUR });
    for (const x of this.names('slurm')) for (let i = 0; i < 2; i++) { const e = this.t0 - this.r.int(13, 60) * HOUR; this.past({ name: this.r.pick(['finetune', 'eval-nightly', 'embed-batch']), team: this.r.pick(this.teams), nodes: [x], start: e - this.r.int(1, 9) * HOUR, end: e }); }
  }

  // ---- faults ----
  // { nodes, gpu?, from, to, hits(job), slow, fail: { after, exit, out, dmesg } , hang }: `to` is set when it is fixed
  fault(f) { const x = { to: null, hits: () => true, ...f }; this.faults.push(x); return x; }
  active(f, t = this.t) { return t >= f.from && (f.to == null || t < f.to); }
  faultsOf(j, t = this.t) { return this.faults.filter(f => this.active(f, t) && (!f.nodes || f.nodes.some(n => j.nodes.includes(n))) && f.hits(j)); }
  nodesAt(j, t) { const s = j.segments.find(x => t >= x.from && (x.to == null || t < x.to)); return s ? s.nodes : null; }
  // seconds per step of a job at a moment, past or present; null when it was not running
  stepTime(j, t) {
    const nodes = this.nodesAt(j, t);
    if (!nodes) return null;
    let k = 1;
    for (const f of this.faults) if (f.slow && this.active(f, t) && (!f.nodes || f.nodes.some(n => nodes.includes(n))) && f.hits(j)) k = Math.max(k, f.slow);
    return j.stepS * k * (1 + 0.015 * noise(j.id, Math.floor(t / 30)));
  }
  // the step a run had reached at a moment: a slow job makes fewer steps, and a later restart does not renumber it
  stepIn(j, s, t) {
    const D = 5 * MIN, end = Math.min(t, s.to ?? t), n = Math.floor((end - s.from) / D);
    s.cum ||= [0];
    for (let i = s.cum.length; i <= n; i++) s.cum.push(s.cum[i - 1] + D / (this.stepTime(j, s.from + i * D - 1) || j.stepS));
    return Math.floor(s.step0 + s.cum[Math.max(0, n)] + Math.max(0, end - s.from - n * D) / (this.stepTime(j, end - 1) || j.stepS));
  }
  stepAt(j, t) { const s = j.segments.at(-1); return !s || t < s.from ? j.step0 : this.stepIn(j, s, t); }
  // the last checkpoint this run has written itself; null before its first
  saved(j) { const c = j.ckpts.at(-1); return c && j.start != null && c.t >= j.start ? c.t : null; }
  // after a task is built: checkpoints that fit the steps in the log, for every job whose task did not list its own
  settle() {
    for (const j of this.jobs.values()) {
      if (!j.ckptEvery || !j.start || j.ckpts.length) continue;
      for (let t = j.lastCkpt; t > j.start + MIN && j.ckpts.length < 8; t -= j.ckptEvery) j.ckpts.unshift({ step: this.stepAt(j, t), t });
      if (!j.ckpts.length) { if (j.step0) j.ckpts.push({ step: j.step0, t: j.start - 30 * MIN }); j.lastCkpt = j.start; }
    }
    return this;
  }

  stop(j, state, { exit = '0:0', reason } = {}) {
    const end = this.t;
    j.segments.at(-1).to = end;
    this.history.push({ id: j.id, name: j.name, team: j.team, user: j.user, cls: j.cls, nodes: j.nodes.slice(), start: j.start, end, state, exit, reason });
    if (j.cls === 'training') j.lost = Math.max(j.lost, end - (this.saved(j) ?? j.start));
    j.lastNodes = j.nodes.slice(); j.nodes = []; j.state = state; j.start = null;
  }
  requeue(j, hold = false) { j.state = 'PENDING'; j.hold = hold; j.restarts++; j.eligible = this.t + 2 * MIN; }
  eligible(j) { return this.names('slurm').filter(x => !this.node(x).drain && !this.runningOn(x).length && !j.exclude.includes(x)); }

  tick(dt = MIN) {
    for (let left = dt; left > 0; left -= MIN) { this.t += Math.min(MIN, left); this.#minute(); }
  }
  #minute() {
    const t = this.t;
    for (const j of this.jobs.values()) {
      if (j.state !== 'RUNNING') continue;
      const fs = this.faultsOf(j);
      const ckptDue = j.ckptEvery && t - j.lastCkpt >= j.ckptEvery;
      const bad = fs.find(f => f.fail && (f.fail.onCkpt ? ckptDue : t - Math.max(j.start, f.from) >= f.fail.after));
      if (bad) {
        for (const l of bad.fail.out?.(j, t) || []) j.out.push({ t, m: l });
        for (const [n, m] of bad.fail.dmesg?.(j, t) || []) this.log(n, t, m);
        bad.fail.then?.(j, t);
        this.stop(j, 'FAILED', { exit: bad.fail.exit || '1:0' });
        bad.count = (bad.count || 0) + 1;
        if (j.requeue) this.requeue(j);
        continue;
      }
      const hung = fs.some(f => f.hang);
      if (ckptDue && !hung) { j.lastCkpt = t; j.ckpts.push({ step: this.stepAt(j, t), t }); j.out.push({ t, m: `checkpoint saved: step ${this.stepAt(j, t)}` }); }
      if (j.endsAt && t >= j.endsAt) this.stop(j, 'COMPLETED');
    }
    for (const j of this.jobs.values()) {
      if (j.state !== 'PENDING' || j.hold || (j.eligible && t < j.eligible)) continue;
      const free = this.eligible(j);
      if (j.nodelist && !j.nodelist.every(x => free.includes(x))) continue;
      const order = j.nodelist || [...(j.prefer || []).filter(x => free.includes(x)), ...free.filter(x => !(j.prefer || []).includes(x))];
      if (order.length < j.nnodes) continue;
      const ck = j.resumeStep ?? j.ckpts.at(-1)?.step;
      if (ck != null) j.step0 = ck;
      j.nodes = order.slice(0, j.nnodes); j.state = 'RUNNING'; j.start = t; j.segments.push({ from: t, to: null, nodes: j.nodes.slice(), step0: j.step0 });
      if (j.resumeStep != null) { j.ckpts = j.ckpts.filter(c => c.step <= ck); j.resumeStep = null; }
      if (j.ckptEvery) j.lastCkpt = t;
      j.out.push({ t, m: `srun: job ${j.id} starting on ${j.nodes.join(',')}` });
      if (ck != null) j.out.push({ t, m: `resuming from checkpoint step ${ck}` });
    }
    for (const d of this.deploys.values()) this.#reconcile(d);
    for (const h of this.hooks) h(this, t);
  }

  // ---- Kubernetes ----
  // spec fields live in the config repository file `deploy/<name>.yaml`; the controller copies them every 10 minutes
  deploy(o) {
    const d = { ns: 'serving', readyAfter: 5 * MIN, minAvailable: 1, podN: 0, edited: false, lastSync: this.t0 - this.r.int(1, 9) * MIN, gpus: 8, ...o };
    this.file(`deploy/${d.name}.yaml`, o.spec);
    d.spec = { ...o.spec };
    this.deploys.set(d.name, d);
    for (const node of o.on) this.pod(d, { node, start: this.t0 - (o.age ?? 2 * DAY), ready: true });
    return d;
  }
  pod(d, { node = null, start = this.t, ready = false, spec } = {}) {
    const p = { name: `${d.name}-${rng(hash(d.name + this.seed)).hex(9)}-${rng(hash(`${d.name}|${this.seed}|${d.podN++}`)).hex(5)}`, deploy: d.name, ns: d.ns, node, start, created: start, ready, restarts: 0, spec: { ...(spec || d.spec) }, out: [] };
    this.pods.set(p.name, p);
    return p;
  }
  podsOf(d) { return [...this.pods.values()].filter(p => p.deploy === d.name); }
  freeGpuNodes() { return [...this.nodes.values()].filter(n => n.role === 'k8s' && !n.cordoned && n.allocatable - [...this.pods.values()].filter(p => p.node === n.name && p.deploy).reduce((s, p) => s + this.deploys.get(p.deploy).gpus, 0) >= 8); }
  #reconcile(d) {
    if (this.t - d.lastSync >= 10 * MIN) {
      d.lastSync = this.t;
      const git = this.files[`deploy/${d.name}.yaml`];
      if (Object.keys(git).some(k => d.spec[k] !== git[k])) this.roll(d, git);
    }
    this.#note(d);
    const pods = this.podsOf(d), want = d.replicas ? d.replicas(this) : d.spec.replicas;
    // rolling update: replace an old pod only while every other pod is ready
    const stale = pods.filter(p => Object.keys(d.spec).some(k => k !== 'replicas' && k !== 'maxReplicas' && p.spec[k] !== d.spec[k]) || p.created < (d.restartedAt || 0));
    if (stale.length && pods.every(p => p.ready) && pods.length >= want) this.pods.delete(stale[0].name);
    const now = this.podsOf(d);
    for (let i = now.length; i < want; i++) this.pod(d);
    if (now.length > want && !stale.length) this.pods.delete(now.at(-1).name);
    for (const p of this.podsOf(d)) {
      if (!p.node) { const n = this.freeGpuNodes()[0]; if (n) { p.node = n.name; p.start = this.t; } } else if (!p.ready && this.t - p.start >= d.readyAfter) p.ready = true;
    }
    this.#note(d);
  }
  #note(d) { const n = this.ready(d); d.readyLog ||= [{ t: 0, n }]; if (d.readyLog.at(-1).n !== n) d.readyLog.push({ t: this.t, n }); }
  roll(d, spec) { d.spec = { ...spec }; d.edited = false; }
  ready(d) { return this.podsOf(d).filter(p => p.ready).length; }
  // ready replicas at a moment, so a metric's past does not change when replicas are added later
  readyAt(d, t) { return (d.readyLog || []).filter(x => x.t <= t).at(-1)?.n ?? d.readyLog?.[0]?.n ?? this.ready(d); }

  // ---- policy ----
  violate(rule, what) { this.violations.push({ t: this.t, rule, what }); }
}
