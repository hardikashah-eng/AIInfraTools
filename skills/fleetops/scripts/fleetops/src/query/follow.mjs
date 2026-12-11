// FOLLOW: from each row to what it names, at the row's own time (never "now").
//
//   holder   a row naming a GPU (node + gpu, a GPU or MIG UUID, or a PCI address on a node) → the pod or job holding it
//   gpus     a placement (or a row with pod or job) → its GPUs, one row each (fans out)
//   node     a row with a node, or a GPU it can resolve → the node's inventory
//   pool     a row with a pool → the pool's latest serving window, at most 1 h old
//
// Every followed object carries `certainty` and `via`:
//   observed   the sources name it: a placement lists this GPU (by node/index or UUID), the row names the node or pool
//   inferred   one candidate, but not named: the only placement on the node whose GPUs aren't listed; inventory taken
//              after the row's time (the earliest after it)
//   unknown    nothing covers it, or more than one candidate does: candidates are listed, never chosen between
// Placements hold a GPU from start (inclusive) to end (exclusive). A MIG UUID resolves to its parent GPU, and the
// holder of a MIG slice shares the GPU (`shared: true`), it does not own it. Identity is resolved against the inventory
// valid at the row's time (src/identity.mjs resolves the same names the same way for impact, logs and evidence).
import { RELATIONS } from './catalog.mjs';
import { isUuid } from '../identity.mjs';

export const relation = name => (typeof name === 'string' && Object.hasOwn(RELATIONS, name) ? RELATIONS[name] : null);

const sortT = a => a.sort((x, y) => x.t - y.t);
// the entry valid at t: the latest at or before it (observed), else the earliest after it (inferred)
function at(list, t) {
  if (!list || !list.length) return null;
  let best = null;
  for (const e of list) { if (e.t <= t) best = e; else break; }
  return best ? { e: best, inferred: false } : { e: list[0], inferred: true };
}
const push = (m, k, v) => { if (!m.has(k)) m.set(k, []); m.get(k).push(v); };

// Indexes built once per query from what the store holds up to the last row's time.
class Timeline {
  constructor(store, ctx, to) { this.store = store; this.ctx = ctx; this.to = to; }
  scan(kind, opts) { const out = []; for (const r of this.store.scan(kind, opts)) { this.ctx.tick(1); out.push(r); } return out; }
  get inv() {
    if (this._inv) return this._inv;
    const byNode = new Map(), byUuid = new Map(), byPci = new Map();
    for (const r of sortT(this.scan('inventory', {}))) {
      push(byNode, r.node, r);
      for (const g of r.gpus || []) {
        const gpu = String(g.gpu);
        if (g.uuid) push(byUuid, g.uuid, { t: r.t, node: r.node, gpu, uuid: g.uuid });
        if (g.pci) push(byPci, `${r.node}|${String(g.pci).toLowerCase()}`, { t: r.t, node: r.node, gpu });
        for (const m of g.mig || []) if (m.uuid) push(byUuid, m.uuid, { t: r.t, node: r.node, gpu, uuid: g.uuid, mig: m.uuid, profile: m.profile });
      }
    }
    return (this._inv = { byNode, byUuid, byPci });
  }
  // a GPU named by a row, as { key: node/gpu, mig?, inferred, via } or null
  gpuOf(r, t) {
    const uuid = r.gpuUuid || r.uuid || (r.entity && r.entity.type === 'gpu' && isUuid(String(r.entity.id)) ? r.entity.id : null);
    if (r.node != null && r.gpu != null && r.gpu !== '' && /^\d+$/.test(String(r.gpu))) return { key: `${r.node}/${r.gpu}`, node: String(r.node), gpu: String(r.gpu), inferred: false, via: 'node/index' };
    if (uuid) {
      const x = at(this.inv.byUuid.get(uuid), t);
      if (x) return { key: `${x.e.node}/${x.e.gpu}`, node: x.e.node, gpu: x.e.gpu, mig: x.e.mig, inferred: x.inferred, via: x.e.mig ? 'MIG UUID → parent GPU (inventory)' : 'UUID (inventory)' };
    }
    if (r.pci && r.node) {
      const x = at(this.inv.byPci.get(`${r.node}|${String(r.pci).toLowerCase()}`), t);
      if (x) return { key: `${r.node}/${x.e.gpu}`, node: String(r.node), gpu: x.e.gpu, inferred: x.inferred, via: 'PCI address (inventory)' };
    }
    if (r.entity && r.entity.type === 'gpu' && /^.+\/\d+$/.test(String(r.entity.id))) { const [node, gpu] = [String(r.entity.id).replace(/\/\d+$/, ''), String(r.entity.id).split('/').pop()]; return { key: `${node}/${gpu}`, node, gpu, inferred: false, via: 'finding entity' }; }
    return null;
  }
  get placements() {
    if (this._pl) return this._pl;
    const byKey = new Map(), byNode = new Map(), byPod = new Map(), byJob = new Map();
    for (const p of this.scan('placement', { to: this.to })) {
      const start = p.start ?? p.t, end = p.end ?? Infinity, id = `${p.namespace || ''}/${p.pod || p.job}`;
      const devs = [];
      for (const d of p.devices || []) {
        if (d.node != null && d.gpu != null) { devs.push({ key: `${d.node}/${d.gpu}`, node: String(d.node), gpu: String(d.gpu), uuid: d.uuid, shared: false }); continue; }
        const u = d.uuid || d.parentUUID;
        const x = u && at(this.inv.byUuid.get(u), start);
        if (x) devs.push({ key: `${x.e.node}/${x.e.gpu}`, node: x.e.node, gpu: x.e.gpu, uuid: x.e.uuid, mig: x.e.mig, shared: !!x.e.mig, inferredDev: x.inferred });
      }
      const e = { p, id, start, end, devs };
      for (const d of devs) push(byKey, d.key, Object.assign({ dev: d }, e));
      if (!devs.length && p.node) push(byNode, p.node, e);
      if (p.pod) push(byPod, p.pod, e);
      push(byJob, String(p.job).split('#')[0], e);
    }
    return (this._pl = { byKey, byNode, byPod, byJob });
  }
  get serving() {
    if (this._sv) return this._sv;
    const byPool = new Map();
    for (const r of sortT(this.scan('serving', { to: this.to }))) push(byPool, r.pool, r);
    return (this._sv = byPool);
  }
}
const active = (list, t) => (list || []).filter(e => e.start <= t && t < e.end);
// distinct workloads (a pod re-imported many times is one holder)
const distinct = list => { const m = new Map(); for (const e of list) { const p = m.get(e.id); if (!p || p.p.t <= e.p.t) m.set(e.id, e); } return [...m.values()]; };
const holderOf = (e, extra) => clean(Object.assign({ pod: e.p.pod, job: String(e.p.job).split('#')[0], namespace: e.p.namespace, pool: e.p.pool, owner: e.p.owner, class: e.p.class, serviceType: e.p.serviceType, start: e.start, end: Number.isFinite(e.end) ? e.end : undefined }, extra));
const clean = o => { for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k]; return o; };
const unknown = (via, extra) => Object.assign({ certainty: 'unknown', via }, extra || {});

function holder(tl, r, t, ctx) {
  const g = tl.gpuOf(r, t);
  if (!g) return unknown('the row names no GPU (node and gpu, a UUID, or a PCI address on a node)');
  const base = { node: g.node, gpu: g.gpu, ...(g.mig ? { mig: g.mig } : {}) };
  const dev = distinct(active(tl.placements.byKey.get(g.key), t));
  if (dev.length > 1) { ctx.ambiguous++; return unknown(`${dev.length} placements hold ${g.key} at this time: not chosen between`, { ...base, candidates: dev.map(e => e.p.pod || e.p.job).sort() }); }
  if (dev.length === 1) {
    const e = dev[0], shared = !!(g.mig || e.dev.shared);
    return holderOf(e, { ...base, shared: shared || undefined, certainty: g.inferred || e.dev.inferredDev ? 'inferred' : 'observed',
      via: `${g.via}; placement lists ${e.dev.mig ? 'a MIG slice of ' : ''}this GPU${g.inferred || e.dev.inferredDev ? ' (inventory from after this time)' : ''}` });
  }
  const nodeLevel = distinct(active(tl.placements.byNode.get(g.node), t));
  if (nodeLevel.length === 1) return holderOf(nodeLevel[0], { ...base, certainty: 'inferred', via: `${g.via}; the only placement on ${g.node} at this time, and it does not name its GPUs` });
  if (nodeLevel.length > 1) { ctx.ambiguous++; return unknown(`${nodeLevel.length} placements on ${g.node} do not name their GPUs: not chosen between`, { ...base, candidates: nodeLevel.map(e => e.p.pod || e.p.job).sort() }); }
  return unknown(`no placement covers ${g.key} at this time`, base);
}

function gpus(tl, r, t, ds) {
  let ps;
  if (ds === 'placement') ps = [{ p: r, start: r.start ?? r.t, end: r.end ?? Infinity, id: `${r.namespace || ''}/${r.pod || r.job}` }];
  else if (r.pod) ps = distinct(active(tl.placements.byPod.get(r.pod), t));
  else if (r.job) ps = distinct(active(tl.placements.byJob.get(String(r.job).split('#')[0]), t));
  else return [unknown('the row names no placement, pod or job')];
  if (!ps.length) return [unknown('no placement for it at this time')];
  const out = [];
  for (const e of ps) {
    const devs = [];
    for (const d of e.p.devices || []) {
      if (d.node != null && d.gpu != null) { devs.push({ node: String(d.node), gpu: String(d.gpu), certainty: 'observed', via: 'placement devices (node/index)' }); continue; }
      const u = d.uuid || d.parentUUID, x = u && at(tl.inv.byUuid.get(u), e.start);
      if (x) devs.push(clean({ node: x.e.node, gpu: x.e.gpu, uuid: x.e.uuid, mig: x.e.mig, shared: x.e.mig ? true : undefined, certainty: x.inferred ? 'inferred' : 'observed', via: x.e.mig ? 'placement devices (MIG UUID → parent GPU, shared)' : 'placement devices (UUID)' }));
      else devs.push(unknown(`placement names ${u || 'a device'} that no inventory resolves`, { uuid: u }));
    }
    if (!devs.length) devs.push(unknown('a node-level placement: its GPUs are not named', clean({ node: e.p.node, gpuCount: e.p.gpuCount })));
    for (const d of devs) out.push(clean(Object.assign({ pod: e.p.pod, job: String(e.p.job).split('#')[0] }, d)));
  }
  return out;
}

function node(tl, r, t) {
  let n = r.node, via = 'the row names the node';
  if (n == null) { const g = tl.gpuOf(r, t); if (g) { n = g.node; via = g.via; } }
  if (n == null) return unknown('the row names no node or GPU');
  const x = at(tl.inv.byNode.get(String(n)), t);
  if (!x) return unknown(`no inventory for ${n}`, { node: String(n) });
  const i = x.e;
  return clean({ node: i.node, site: i.site, region: i.region, vendor: i.vendor, kind: i.kind, sku: i.sku, devices: i.devices, deviceMemGB: i.deviceMemGB, versions: i.versions, inventoryAt: i.t,
    certainty: x.inferred ? 'inferred' : 'observed', via: `${via}; inventory ${x.inferred ? 'taken after this time (the earliest)' : 'at or before this time'}` });
}

function pool(tl, r, t) {
  const p = r.pool ?? (r.entity && r.entity.type === 'pool' ? r.entity.id : undefined);
  if (p == null) return unknown('the row names no pool');
  let best = null;
  for (const s of tl.serving.get(String(p)) || []) { if (s.t <= t) best = s; else break; }
  if (!best || t - best.t > 3600) return unknown(`no serving window of ${p} in the hour before this time`, { pool: String(p) });
  const out = Object.assign({}, best);
  return Object.assign(out, { certainty: 'observed', via: `the pool's latest serving window, ${Math.round(t - best.t)} s before` });
}

// What a relation starts from: the latest earlier FOLLOW's object that has what it needs (so FOLLOW holder AS h |
// FOLLOW gpus AS g walks from the GPU to its holder to all of the holder's GPUs), else the row itself.
const NEEDS = { holder: ['gpu', 'gpuUuid', 'uuid'], gpus: ['pod', 'job'], node: ['node'], pool: ['pool'] };
function sourceOf(row, fields) {
  const names = Object.keys(row.alias);
  for (let i = names.length - 1; i >= 0; i--) {
    const a = row.alias[names[i]];
    if (a && a.certainty !== 'unknown' && fields.some(f => a[f] != null)) return { r: a, from: names[i] };
  }
  return { r: row.rec, from: null };
}

// rows → rows, one FOLLOW stage. A relation that fans out returns one row per followed object.
export function apply(store, rows, s, ctx) {
  if (!rows.length) return rows;
  ctx.ambiguous = ctx.ambiguous || 0;
  const before = ctx.ambiguous;
  const to = rows.reduce((m, r) => (r.rec.t > m ? r.rec.t : m), -Infinity);
  ctx.timeline = ctx.timeline && ctx.timeline.to >= to ? ctx.timeline : new Timeline(store, ctx, to);
  const tl = ctx.timeline, out = [];
  for (const row of rows) {
    const t = row.rec.t, { r, from } = sourceOf(row, NEEDS[s.relation]);
    let targets;
    if (s.relation === 'holder') targets = [holder(tl, r, t, ctx)];
    else if (s.relation === 'gpus') targets = gpus(tl, r, t, from ? 'alias' : ctx.dataset);
    else if (s.relation === 'node') targets = [node(tl, r, t)];
    else targets = [pool(tl, r, t)];
    if (from) for (const b of targets) b.via = `from ${from}: ${b.via}`;
    for (const b of targets) {
      ctx.tick(1);
      const alias = Object.assign(Object.create(null), row.alias); alias[s.as] = b;
      out.push({ rec: row.rec, alias, ext: Object.assign(Object.create(null), row.ext), flat: null });
    }
  }
  if (ctx.ambiguous > before) ctx.warnings.push(`FOLLOW ${s.relation}: ${ctx.ambiguous - before} row(s) matched more than one candidate; the candidates are listed, none was chosen (certainty unknown)`);
  const unk = out.filter(x => x.alias[s.as].certainty === 'unknown').length;
  if (unk) ctx.warnings.push(`FOLLOW ${s.relation}: ${unk} of ${out.length} followed row(s) are unknown (see ${s.as}.via)`);
  return out;
}
