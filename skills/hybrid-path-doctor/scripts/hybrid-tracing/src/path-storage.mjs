// Model and artifact loads across sites: where each replica pulled its weights from, how fast, what crossing sites
// cost, and which requests landed on a replica while it was still loading. A cold start on another site is often why
// a spilled request missed its first-content SLO, and the pull itself is often the largest network charge.
// Inputs are recorded loads { site, replica?, model, fromSite, store?, bytes, ms, t? } (t: epoch s when the load
// started), optionally priced with the fallback section's rate-card shape { rates: [{ fromSite, toSite, perGb }] }.
const finite = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const present = s => typeof s === 'string' && s.trim().length > 0;
const list = v => (Array.isArray(v) ? v : []);
const GB = 1e9; // decimal GB, as the fallback section's rate cards
const median = xs => { const v = xs.filter(finite).sort((a, b) => a - b); return v.length ? (v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2) : null; };
const round = (x, d = 2) => (x == null ? null : Math.round(x * 10 ** d) / 10 ** d);

export function analyzeStorage(input = {}, { minGBps = 1, requests = [] } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('storage must be an object');
  if (!finite(minGBps) || minGBps <= 0) throw new RangeError('storage options require minGBps > 0');
  const loads = [], excluded = { loads: 0 };
  for (const l of list(input.loads)) {
    if (!present(l?.site) || !present(l?.fromSite) || !present(l?.model) || !finite(l?.bytes) || !finite(l?.ms) || l.ms === 0) { excluded.loads++; continue; }
    loads.push({ site: l.site, fromSite: l.fromSite, model: l.model, store: present(l.store) ? l.store : null, replica: present(l.replica) ? l.replica : null, bytes: l.bytes, ms: l.ms, t: finite(l.t) ? l.t : null, gbps: l.bytes / GB / (l.ms / 1000) });
  }
  const rates = list(input.pricing?.rates);
  const price = (from, to, bytes) => { const r = rates.filter(x => x?.fromSite === from && x?.toSite === to); return r.length === 1 && finite(r[0].perGb) ? round((bytes / GB) * r[0].perGb, 4) : null; };
  // one row per (destination site, source site, store)
  const by = new Map();
  for (const l of loads) { const k = [l.site, l.fromSite, l.store ?? ''].join('\u0000'); if (!by.has(k)) by.set(k, []); by.get(k).push(l); }
  const routes = [...by.values()].map(ls => {
    const { site, fromSite, store } = ls[0], crossSite = site !== fromSite, bytes = ls.reduce((a, l) => a + l.bytes, 0);
    const r = { site, fromSite, store, crossSite, loads: ls.length, models: [...new Set(ls.map(l => l.model))].sort(), gb: round(bytes / GB), medianGBps: round(median(ls.map(l => l.gbps))), medianLoadS: round(median(ls.map(l => l.ms / 1000)), 1),
      estimatedCharge: crossSite ? price(fromSite, site, bytes) : 0 };
    const notes = [];
    if (crossSite) notes.push(`weights cross from ${fromSite} to ${site}: ${r.gb} GB in ${ls.length} load(s)${r.estimatedCharge != null ? `, about ${r.estimatedCharge} ${input.pricing?.currency || ''} at the rate card`.trimEnd() : ', no rate card for this pair'}`);
    if (r.medianGBps != null && r.medianGBps < minGBps) notes.push(`loads run at ${r.medianGBps} GB/s (median), below ${minGBps} GB/s: a ${r.medianLoadS} s cold start`);
    r.lead = crossSite && r.medianGBps != null && r.medianGBps < minGBps ? 'remote-and-slow' : crossSite ? 'cross-site' : r.medianGBps != null && r.medianGBps < minGBps ? 'slow-store' : 'ok';
    r.next = r.lead === 'remote-and-slow' || r.lead === 'cross-site' ? `mirror or cache the weights in ${site} (a regional bucket, a node-local or peer-to-peer cache) before spilling traffic there` : r.lead === 'slow-store' ? 'parallelize the download (more streams, larger parts) or pre-stage the weights on the nodes' : null;
    r.notes = notes;
    return r;
  }).sort((a, b) => (LEAD[b.lead] - LEAD[a.lead]) || (b.gb - a.gb));
  // requests that started while their attempt's replica was loading (needs request t and attempt replicas)
  const loading = new Map();
  for (const l of loads) if (l.replica && l.t != null) { if (!loading.has(l.replica)) loading.set(l.replica, []); loading.get(l.replica).push(l); }
  const coldHits = [];
  for (const q of list(requests)) {
    if (!finite(q?.t)) continue;
    for (const a of list(q.attempts)) {
      const hit = (loading.get(a?.replica) || []).find(l => q.t >= l.t && q.t <= l.t + l.ms / 1000);
      if (hit) coldHits.push({ request: q.id ?? null, attempt: a.id ?? null, site: a.site ?? hit.site, replica: a.replica, model: hit.model, loadRemainingS: round(hit.t + hit.ms / 1000 - q.t, 1) });
    }
  }
  return { coverage: loads.length ? 'observed' : 'missing', routes, coldHits, excluded,
    notes: ['Estimated charges use the supplied rate card and recorded bytes; they are not billed charges.', 'A cold hit needs the request start time and the attempt’s replica; without them none is reported.'] };
}
const LEAD = { 'remote-and-slow': 3, 'cross-site': 2, 'slow-store': 1, ok: 0 };
