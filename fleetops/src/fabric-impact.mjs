// The InfiniBand, RoCE or EFA links of a set of nodes and what their counters did in a window, for `fleetops impact`.
//
// A node's links are found two ways: the switch port it lands on (ibnetdiscover host→leaf edges, or a switch port
// record whose `peer` is the node, as a fabric manager's export gives it) and its own NIC ports (ethtool -S, the
// infiniband sysfs counters: records with `nic: true` and `switch` = the node). Counter growth over the window:
//   a link that went down (linkDowned)                                                → hard: jobs over it fail
//   other error counters (symbol, receive, FEC uncorrected, discards, EFA drops, RDMA)  → soft: a bad cable or optic
//   congestion counters (xmit wait, pause frames, ECN, CNPs, out of buffer, retransmits) → context, not the node's fault
import { growth, ERROR_COUNTERS, CONGESTION_COUNTERS } from './adapters/fabric.mjs';

const bare = s => String(s || '').replace(/^switch:/, '');
const safe = (store, kind, opts) => { try { return store.query(kind, opts); } catch { return []; } };

export function nodeLinks(store, nodes, { from, to }) {
  const ns = new Set(nodes);
  if (!ns.size) return [];
  const edges = safe(store, 'topology', { to, where: e => e.kind === 'ib' && !e.uplink && ns.has(e.from) && e.port != null });
  const ports = safe(store, 'port', { from, to });
  const links = new Map();
  const add = (node, name, side, rec) => { const k = `${node}|${name}`; if (!links.has(k)) links.set(k, { node, link: name, side, recs: [] }); if (rec) links.get(k).recs.push(rec); };
  for (const e of edges) { const sw = bare(e.to), name = `${sw}/${e.port}`; add(e.from, name, 'switch'); for (const r of ports) if (!r.nic && bare(r.switch) === sw && String(r.port) === String(e.port)) add(e.from, name, 'switch', r); }
  for (const r of ports) {
    if (r.nic && ns.has(r.switch)) add(r.switch, `${r.switch} ${r.port}`, 'nic', r);
    else if (!r.nic && r.peer && ns.has(r.peer)) add(r.peer, `${bare(r.switch)}/${r.port}`, 'switch', r);
  }
  const out = [];
  for (const l of links.values()) {
    const g = growth(l.recs, from, to);
    const errors = Object.fromEntries(ERROR_COUNTERS.filter(k => g[k] > 0).map(k => [k, g[k]]));
    const congestion = Object.fromEntries(CONGESTION_COUNTERS.filter(k => g[k] > 0).map(k => [k, g[k]]));
    const kind = errors.linkDowned > 0 ? 'link down' : Object.keys(errors).length ? 'errors' : Object.keys(congestion).length ? 'congestion' : g.samples > 1 ? 'clean' : 'no counters';
    const last = l.recs.reduce((a, r) => (a == null || r.t > a ? r.t : a), null);
    out.push({ node: l.node, link: l.link, side: l.side, kind, samples: g.samples, seconds: g.seconds, errors, congestion, ...(last != null ? { t: last } : {}) });
  }
  const rank = { 'link down': 0, errors: 1, congestion: 2, clean: 3, 'no counters': 4 };
  return out.sort((a, b) => rank[a.kind] - rank[b.kind] || a.node.localeCompare(b.node) || a.link.localeCompare(b.link));
}

const n = v => Math.round(v).toLocaleString('en-US');
export const counters = o => Object.entries(o).map(([k, v]) => `${k} +${n(v)}`).join(', ');

// Evidence entries for impact: hard for a link that went down, soft for other errors; congestion is not evidence
export function linkEvidence(links) {
  return links.filter(l => l.kind === 'link down' || l.kind === 'errors').map(l => ({
    t: l.t, what: 'fabric', node: l.node, code: l.link, class: 'link', severity: l.kind === 'link down' ? 'hard' : 'soft', msg: counters(l.errors), source: l.side === 'nic' ? 'nic counters' : 'switch counters',
  }));
}
