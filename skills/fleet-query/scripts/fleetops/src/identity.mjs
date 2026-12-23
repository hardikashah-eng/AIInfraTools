// One GPU under its many names, at a moment in time: node/index, UUID, PCI address and MIG devices (inventory), and
// what runs on it (placements, and the pod label on DCGM samples). Shared by fleetops impact, logs, evidence and the
// query layer's FOLLOW, so they all resolve a GPU the same way.

export const isUuid = s => /^(GPU|MIG)-[0-9a-fA-F-]{8,}$/.test(s);

export function latestBy(recs, keyOf) {
  const m = new Map();
  for (const r of recs) { const k = keyOf(r); if (k == null) continue; const p = m.get(k); if (!p || p.t <= r.t) m.set(k, r); }
  return m;
}
export const safeQuery = (store, kind, opts) => { try { return store.query(kind, opts); } catch { return []; } };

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
export function deviceKeys(p, idx) {
  const out = [];
  for (const d of p.devices || []) {
    const u = d.uuid && idx.byUuid.get(d.uuid), parent = d.parentUUID && idx.byUuid.get(d.parentUUID);
    const node = d.node || (u && u.node) || p.node, gpu = d.gpu != null ? String(d.gpu) : u ? u.gpu : parent ? parent.gpu : null;
    if (node && gpu != null) out.push(`${node}/${gpu}`);
  }
  return out;
}

// The workloads running at `at`: one per pod, the latest record of each. A placement with no pod is one per job and
// node: a job written as one record per node (`gpuCount` + `node`, from a scheduler export) runs on every one of them,
// so its records on other nodes are not older reports of the same thing.
export function activeWorkloads(store, idx, { at, lookbackS }) {
  const recs = safeQuery(store, 'placement', { to: at }).filter(p => (p.start ?? p.t) <= at && (p.end == null || p.end > at));
  const nodesOf = p => { const ks = deviceKeys(p, idx); return ks.length ? [...new Set(ks.map(k => k.split('/')[0]))].sort().join(',') : p.node || ''; };
  const latest = latestBy(recs, p => `${p.namespace || ''}/${p.pod ? p.pod : `${p.job}@${nodesOf(p)}`}`);
  const out = [];
  for (const p of latest.values()) {
    const keys = deviceKeys(p, idx);
    out.push({ job: String(p.job).split('#')[0], pod: p.pod, namespace: p.namespace, class: p.class, owner: p.owner, pool: p.pool,
      node: p.node || (keys[0] && keys[0].split('/')[0]), gpus: keys, nodeLevel: !keys.length && !!p.node, gpuCount: p.gpuCount, source: p.source });
  }
  // the pod a DCGM sample names on a GPU, for pods no placement maps to devices
  const samples = latestBy(safeQuery(store, 'device', { from: at - lookbackS, to: at, where: s => s.job }), s => `${s.node}/${s.gpu}`);
  for (const [key, s] of samples) {
    const named = out.filter(x => x.pod === s.job || (x.job === s.job && !x.pod)), w = named.find(x => x.node === s.node) || named[0];
    if (w) { if (!w.gpus.includes(key)) w.gpus.push(key); w.nodeLevel = false; } else out.push({ job: s.job, pod: s.job, node: s.node, gpus: [key], nodeLevel: false, source: 'device-label' });
  }
  return out;
}
