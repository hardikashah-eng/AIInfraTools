// What a Kubernetes watcher sends, into the store: in the same process (serve --watch-k8s) or from another cluster
// (POST /v1/k8s, fleetops cluster-watcher). One batch:
//
//   { version: 1, clusterId, records: { inventory|topology|log|change|placement|queue: […] },
//     open?: { at, sources: […], placement: [keys], queue: [keys] } }
//
// `open` is everything the watcher sees running or waiting at `at`. Whatever the store holds open for the same site and
// cluster that is not in it ended while nobody watched (a watcher restart, a hub outage): it is closed at `at` and
// marked endApprox. A cluster is told apart by clusterId, so two clusters under one site name don't close each other's.
import { versionChanges } from './adapters/topology.mjs';
import { redact } from './security.mjs';
import { podKey } from './lifecycle.mjs';

export const K8S_KINDS = ['inventory', 'topology', 'log', 'change', 'placement', 'queue'];
const SOURCES = new Set(['kubernetes', 'kubernetes-events', 'k8s-condition', 'k8s-label', 'dra']);
export const MAX_RECORDS = 20000;
const ID_RE = /^[a-f0-9]{8,64}$/;
const isObj = x => x != null && typeof x === 'object' && !Array.isArray(x);

export function checkBatch(b) {
  if (!isObj(b) || b.version !== 1) return 'version 1 expected';
  if (!ID_RE.test(String(b.clusterId || ''))) return 'clusterId: 8 to 64 hex digits';
  if (!isObj(b.records)) return 'records: an object of record kinds';
  let n = 0;
  for (const [k, v] of Object.entries(b.records)) {
    if (!K8S_KINDS.includes(k)) return `records.${String(k).slice(0, 40)}: one of ${K8S_KINDS.join(', ')}`;
    if (!Array.isArray(v) || !v.every(isObj)) return `records.${k}: an array of records`;
    if (!v.every(r => SOURCES.has(r.source))) return `records.${k}: source must be one of ${[...SOURCES].join(', ')}`;
    n += v.length;
  }
  if (n > MAX_RECORDS) return `at most ${MAX_RECORDS} records in one batch (got ${n})`;
  if (b.open !== undefined) {
    const o = b.open, strs = a => Array.isArray(a) && a.every(x => typeof x === 'string');
    if (!isObj(o) || !Number.isFinite(o.at) || !strs(o.sources) || !strs(o.placement) || !strs(o.queue)) return 'open: { at, sources, placement, queue }';
  }
  return null;
}

export class K8sApplier {
  constructor(store) { this.store = store; this.sites = new Map(); this.timer = null; }
  // What is open per site and cluster, and each node's last versions: read from the store once, then kept.
  state(site, clusterId) {
    const k = `${site}|${clusterId}`;
    if (!this.sites.has(k)) {
      const st = { open: { placement: new Map(), queue: new Map() }, versions: new Map() };
      const mine = r => (r.site || '') === site && r.clusterId === clusterId;
      for (const kind of ['placement', 'queue']) for (const r of this.store.scan(kind, { where: r => mine(r) && r.end == null && r.pod != null })) st.open[kind].set(podKey(r), r);
      for (const r of this.store.scan('inventory', { where: r => r.versions && (!site || r.site === site) })) { const p = st.versions.get(r.node); if (!p || p.t < r.t) st.versions.set(r.node, r); }
      this.sites.set(k, st);
    }
    return this.sites.get(k);
  }
  // site: the sending site, stamped on its records ('' in the hub's own cluster, whose records never carried one)
  apply(batch, { site = '' } = {}) {
    const st = this.state(site, batch.clusterId), written = {}, errors = [];
    const unknown = [];
    let closed = 0, invalid = 0;
    const put = (kind, recs) => {
      if (!recs.length) return;
      const r = this.store.append(kind, recs, { dedupe: true });
      written[kind] = (written[kind] || 0) + r.written; invalid += r.invalid; if (errors.length < 20) errors.push(...r.errors.map(e => `${kind} ${e}`));
    };
    const stamp = (kind, r) => Object.assign({}, r, site ? { site } : {}, kind === 'placement' || kind === 'queue' ? { clusterId: batch.clusterId } : {});
    for (const kind of K8S_KINDS) {
      const recs = (batch.records[kind] || []).map(r => stamp(kind, r));
      if (kind === 'log') redact('log', recs);
      if (kind === 'inventory') {
        const changes = [];
        for (const r of recs) if (r.versions) { changes.push(...versionChanges(st.versions.get(r.node), r)); st.versions.set(r.node, r); }
        put('change', site ? changes.map(c => ({ ...c, site })) : changes);
      }
      const open = st.open[kind];
      put(kind, open ? recs.filter(r => { const p = r.pod != null && open.get(podKey(r)); return !p || JSON.stringify(p) !== JSON.stringify(r); }) : recs);
      if (open) for (const r of recs) if (r.pod != null) { if (r.end == null) open.set(podKey(r), r); else open.delete(podKey(r)); }
    }
    if (batch.open) for (const kind of ['placement', 'queue']) {
      const live = new Set(batch.open[kind]), src = new Set(batch.open.sources), gone = [];
      for (const [k, r] of st.open[kind]) if (!live.has(k) && src.has(r.source) && r.t <= batch.open.at) { gone.push({ ...r, end: batch.open.at, endApprox: true, ...(kind === 'queue' ? { outcome: 'deleted' } : { podPhase: 'Deleted' }) }); st.open[kind].delete(k); }
      put(kind, gone); closed += gone.length;
      // open there and not held here (a hub that crashed, a new store, a batch dropped in an outage): asked for again
      for (const k of live) if (!st.open[kind].has(k) && unknown.length < MAX_RECORDS / 2) unknown.push(k);
    }
    // on disk within a second, also on a hub with no other traffic (the Parquet store buffers)
    if (this.store.flush && !this.timer) { this.timer = setTimeout(() => { this.timer = null; this.store.flush(); }, 1000); this.timer.unref(); }
    return { written, closed, invalid, unknown, errors: errors.slice(0, 20) };
  }
}
