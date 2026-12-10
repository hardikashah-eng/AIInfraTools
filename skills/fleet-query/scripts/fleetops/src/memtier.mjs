// fleetops memtier: is each KV-cache memory tier (DRAM servers, CXL pools, SSD, a remote store) big enough, fast enough
// and healthy, and which serving pools lose prefix hits (so pay recompute in TTFT) when it isn't.
//
// Per server and tier, over a window: headroom (latest gauges), hit rate (hit tokens / requested tokens, or 1 − failed /
// all lookups), how much was evicted against capacity, allocation failures, slow reads and ping errors. Segments
// (Mooncake client mounts, LMCache workers) roll up when no cluster-wide record exists, and the fullest is named.
const COUNTERS = ['lookups', 'misses', 'requestedTokens', 'hitTokens', 'evictions', 'evictedBytes', 'allocFailures', 'slowReads', 'pingErrors', 'readBytes', 'writeBytes'];
const GAUGES = ['capacityBytes', 'usedBytes', 'keys', 'clients'];
const RANK = { unhealthy: 5, full: 4, thrashing: 3, slow: 2, 'near-full': 1, ok: 0, 'no-data': -1 };

// counter growth over sorted samples; a drop is a restart, and the new total counts from zero
function grow(rs, c) {
  let g = 0, prev = null, seen = false;
  for (const r of rs) { const v = r[c]; if (!Number.isFinite(v)) continue; seen = true; if (prev != null) g += v >= prev ? v - prev : v; prev = v; }
  return seen ? g : undefined;
}

const GB = 2 ** 30;
export const gb = b => (Number.isFinite(b) ? `${(b / GB).toFixed(b >= 100 * GB ? 0 : 1)} GB` : '–');
const pct = x => (Number.isFinite(x) ? `${Math.round(x * 100)}%` : '–');

export function memtierReport(store, { from, to, fullAt = 0.05, nearAt = 0.15 } = {}) {
  to = to ?? Math.floor(Date.now() / 1000); from = from ?? to - 3600;
  const recs = store.query('memtier', { from, to });
  const groups = new Map();
  for (const r of recs) {
    const k = `${r.server}|${r.tier}`;
    if (!groups.has(k)) groups.set(k, { server: r.server, tier: r.tier, segs: new Map() });
    const g = groups.get(k), s = r.segment ?? '';
    if (!g.segs.has(s)) g.segs.set(s, []);
    g.segs.get(s).push(r);
  }
  const serving = store.query('serving', { from, to });
  // GPU node → the serving pools running there, from placements live in the window (pool, or a serving pool of the job's name)
  const servingPools = new Set(serving.map(r => r.pool)), poolsOn = new Map();
  for (const p of store.query('placement', { to })) {
    if (p.start != null && p.start > to) continue;
    if (p.end != null && p.end < from) continue;
    const pool = p.pool || (servingPools.has(p.job) ? p.job : null);
    if (!pool) continue;
    for (const n of [p.node, ...(p.devices || []).map(d => d.node)].filter(Boolean)) { if (!poolsOn.has(n)) poolsOn.set(n, new Set()); poolsOn.get(n).add(pool); }
  }
  const tiers = [];
  for (const g of groups.values()) {
    const per = [...g.segs.entries()].map(([segment, rs]) => {
      rs.sort((a, b) => a.t - b.t);
      const last = rs[rs.length - 1], x = { segment, last, samples: rs.length };
      for (const c of COUNTERS) x[c] = grow(rs, c);
      return x;
    });
    const whole = per.find(p => p.segment === ''), parts = per.filter(p => p.segment !== '');
    const sum = (xs, f) => { const v = xs.map(f).filter(Number.isFinite); return v.length ? v.reduce((a, b) => a + b, 0) : undefined; };
    const src = whole ? [whole] : parts;
    const t = { server: g.server, tier: g.tier, at: Math.max(...per.map(p => p.last.t)), samples: Math.max(...per.map(p => p.samples)), segments: parts.length };
    for (const f of GAUGES) t[f] = sum(src, p => p.last[f]);
    for (const c of COUNTERS) t[c] = sum(src, p => p[c]);
    const health = per.map(p => p.last.healthy).filter(Number.isFinite);
    t.healthy = health.length ? Math.min(...health) : undefined;
    const lat = per.map(p => p.last.latencyMs).filter(Number.isFinite);
    if (lat.length) t.latencyMs = Math.max(...lat);
    t.headroom = t.capacityBytes > 0 && Number.isFinite(t.usedBytes) ? Math.max(0, 1 - t.usedBytes / t.capacityBytes) : undefined;
    t.hitRate = t.requestedTokens > 0 ? t.hitTokens / t.requestedTokens : t.lookups > 0 && Number.isFinite(t.misses) ? 1 - t.misses / t.lookups : undefined;
    t.hitBasis = t.requestedTokens > 0 ? 'tokens' : t.lookups > 0 ? 'lookups' : undefined;
    t.churn = t.capacityBytes > 0 && Number.isFinite(t.evictedBytes) ? t.evictedBytes / t.capacityBytes : undefined;
    const ranked = parts.filter(p => p.last.capacityBytes > 0 && Number.isFinite(p.last.usedBytes)).map(p => ({ segment: p.segment, node: p.last.node, headroom: Math.max(0, 1 - p.last.usedBytes / p.last.capacityBytes) })).sort((a, b) => a.headroom - b.headroom);
    if (ranked.length) t.fullest = ranked[0];
    // pools that depend on it: named on its records, plus the pools placed on the nodes its records name (segments, clients)
    const pools = new Set();
    for (const p of per) for (const r of g.segs.get(p.segment)) { if (r.pool) pools.add(r.pool); for (const x of r.pools || []) pools.add(x); for (const x of poolsOn.get(r.node) || []) pools.add(x); }
    t.pools = [...pools].sort().map(pool => {
      const sv = serving.filter(r => r.pool === pool).sort((a, b) => a.t - b.t), l = sv[sv.length - 1];
      return { pool, ttftP99: l && Number.isFinite(l.ttftP99) ? l.ttftP99 : undefined, kvUsage: l && Number.isFinite(l.kvUsage) ? l.kvUsage : undefined };
    });
    Object.assign(t, judge(t, { fullAt, nearAt }));
    tiers.push(t);
  }
  tiers.sort((a, b) => RANK[b.verdict] - RANK[a.verdict] || (a.headroom ?? 1) - (b.headroom ?? 1) || a.server.localeCompare(b.server));
  const totals = {}; for (const t of tiers) totals[t.verdict] = (totals[t.verdict] || 0) + 1;
  return { from, to, tiers, totals };
}

function judge(t, { fullAt, nearAt }) {
  const name = `${t.server} (${t.tier})`, who = t.pools.length ? `; pools ${t.pools.map(p => p.pool).join(', ')} recompute what it can't hold` : '';
  if (t.healthy === 0) return { verdict: 'unhealthy', do: `${name} reports unhealthy: check the cache process and its path from the GPU nodes`, why: `healthy = 0 at the latest sample${who}` };
  if (t.allocFailures > 0 || (t.headroom != null && t.headroom < fullAt)) {
    return { verdict: 'full', do: `add memory or segments to ${name}, or lower what each pool offloads to it`, why: [t.headroom != null ? `${pct(t.headroom)} free of ${gb(t.capacityBytes)}` : null, t.allocFailures > 0 ? `${t.allocFailures} put(s) failed to allocate` : null].filter(Boolean).join(', ') + who };
  }
  if (t.churn >= 0.5 && (t.hitRate == null || t.hitRate < 0.5)) {
    return { verdict: 'thrashing', do: `the working set doesn't fit ${name}: add capacity, or keep only the prefixes that are reused`, why: `${gb(t.evictedBytes)} evicted in the window, ${pct(t.churn)} of its ${gb(t.capacityBytes)}${t.hitRate != null ? `, hit rate ${pct(t.hitRate)}` : ''}${who}` };
  }
  if (t.slowReads > 0 || t.pingErrors > 0) {
    return { verdict: 'slow', do: `check the network path from the GPU nodes to ${name} (fabric ports, NIC, the server's load)`, why: [t.slowReads > 0 ? `${t.slowReads} slow read(s)` : null, t.pingErrors > 0 ? `${t.pingErrors} ping error(s)` : null, t.latencyMs != null ? `ping ${t.latencyMs} ms` : null].filter(Boolean).join(', ') };
  }
  if (t.headroom != null && t.headroom < nearAt) return { verdict: 'near-full', do: `plan more capacity for ${name} before evictions start costing hits`, why: `${pct(t.headroom)} free of ${gb(t.capacityBytes)}${t.fullest ? `; fullest segment ${t.fullest.segment} at ${pct(t.fullest.headroom)} free` : ''}` };
  if (t.headroom == null && t.hitRate == null && !t.evictions) return { verdict: 'no-data', do: 'import its capacity and hit counters (two snapshots or more)', why: 'no capacity, hit or eviction figures in the window' };
  return { verdict: 'ok', do: '', why: '' };
}
