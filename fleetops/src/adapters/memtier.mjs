// Memory tiers that hold KV cache outside the GPU → `memtier` records { server, tier, segment?, node?, pool?, … }.
// A tier is dram (host or memory-server DRAM), cxl, ssd (local NVMe or NVMe-oF), dfs, or remote (a shared store the
// GPU node reads over the network). Gauges are as of t; counters are totals, as the server counts (the report takes
// how much they grew in a window, so totals from any source compare):
//
//   capacityBytes usedBytes keys clients healthy latencyMs                       gauges
//   lookups misses requestedTokens hitTokens                                     → hit rate
//   evictions evictedBytes allocFailures                                         → too little capacity
//   slowReads pingErrors readBytes writeBytes                                    → a slow or failing path
//
// Sources: the Mooncake Store master's /metrics (mooncake-store/src/master_metric_manager.cpp), LMCache's metrics on the
// vLLM worker's /metrics (docs.lmcache.ai/production/observability/metrics.html), and JSON lines. Anything else (a
// Redis or Infinistore tier, a CXL pool, an appliance) maps in with `fleetops data import custom --map` (kind: memtier).
import { parsePrometheus } from '../../../gpu-health/src/ingest.mjs';

const now = () => Math.floor(Date.now() / 1000);
const num = v => (Number.isFinite(v) ? v : undefined);
const clean = r => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined));

// Mooncake master /metrics: one dram record for the cluster, one per mounted segment (the client host:port that gave
// its memory), and ssd / dfs records when NVMe-oF or DFS tiers are mounted. server: the master's name.
export function mooncakeMaster(text, { server = 'mooncake', t = now(), pools } = {}) {
  const g = {}, seg = {};
  for (const s of parsePrometheus(text)) {
    const name = s.name.replace(/^mooncake_/, '');
    if (s.labels.segment != null) { const k = `${name}|${s.labels.segment}`; seg[k] = (seg[k] || 0) + s.value; } else g[name] = (g[name] || 0) + s.value;
  }
  if (g.master_total_capacity_bytes == null && !Object.keys(seg).length) return [];
  const base = { t, server, source: 'mooncake', ...(pools && pools.length ? { pools } : {}) };
  const out = [clean({
    ...base, tier: 'dram', capacityBytes: num(g.master_total_capacity_bytes), usedBytes: num(g.master_allocated_bytes), keys: num(g.master_key_count), clients: num(g.master_active_clients),
    evictions: num(g.master_successful_evictions_mem ?? g.master_successful_evictions_total), evictedBytes: num(g.master_evicted_size_bytes_mem ?? g.master_evicted_size_bytes),
    allocFailures: num(g.master_put_start_alloc_failures_total), lookups: num(g.master_get_replica_list_requests_total), misses: num(g.master_get_replica_list_failures_total),
  })];
  if (g.master_total_nof_capacity_bytes > 0) out.push(clean({ ...base, tier: 'ssd', capacityBytes: g.master_total_nof_capacity_bytes, usedBytes: num(g.master_nof_allocated_bytes), evictions: num(g.master_successful_evictions_nof), evictedBytes: num(g.master_evicted_size_bytes_nof) }));
  if (g.master_dfs_total_capacity_bytes > 0) out.push(clean({ ...base, tier: 'dfs', capacityBytes: g.master_dfs_total_capacity_bytes, usedBytes: num(g.master_dfs_allocated_bytes) }));
  const segs = new Map();
  for (const [k, v] of Object.entries(seg)) {
    const [name, segment] = k.split('|'), ssd = name.startsWith('nof_'), id = `${ssd ? 'ssd' : 'dram'}|${segment}`;
    if (!segs.has(id)) segs.set(id, { ...base, tier: ssd ? 'ssd' : 'dram', segment, node: segment.replace(/:\d+$/, '') });
    const r = segs.get(id);
    if (/segment_allocated_bytes$/.test(name)) r.usedBytes = v; else if (/segment_total_capacity_bytes$/.test(name)) r.capacityBytes = v;
  }
  return out.concat([...segs.values()].sort((a, b) => (a.tier + a.segment).localeCompare(b.tier + b.segment)));
}

// LMCache on a vLLM worker's /metrics: a dram record per worker (its local CPU cache) and, when a remote backend is in
// use, a remote record (server: --remote, or "lmcache-remote"). capacityBytes: the configured max_local_cpu_size.
export function lmcache(text, { node, pool, t = now(), capacityBytes, remote = 'lmcache-remote' } = {}) {
  const by = new Map(), series = parsePrometheus(text);
  // histogram series (x_bucket, x_sum, x_count) are skipped; a counter that happens to end in _count is kept
  const hist = new Set(series.filter(s => s.name.endsWith('_bucket')).map(s => s.name.slice(0, -7)));
  for (const s of series) {
    if (!s.name.startsWith('lmcache:') || hist.has(s.name.replace(/_(bucket|sum|count|created)$/, ''))) continue;
    const w = s.labels.worker_id ?? s.labels.worker ?? s.labels.rank ?? '';
    if (!by.has(w)) by.set(w, { model: s.labels.model_name });
    const m = by.get(w), k = s.name.slice(8); m[k] = (m[k] || 0) + s.value;
  }
  const out = [];
  for (const [w, m] of by) {
    const base = { t, node, source: 'lmcache', ...(pool ? { pool } : {}), ...(m.model ? { model: m.model } : {}), ...(w !== '' ? { segment: `worker ${w}` } : {}) };
    out.push(clean({
      ...base, server: node, tier: 'dram', capacityBytes: num(capacityBytes), usedBytes: num(m.local_cache_usage), requestedTokens: num(m.num_requested_tokens), hitTokens: num(m.num_hit_tokens),
      evictions: num(m.local_cpu_evict_count), slowReads: num(m.num_slow_retrieval_by_time), healthy: num(m.lmcache_is_healthy),
    }));
    if (m.remote_cache_usage > 0 || m.num_remote_read_requests > 0 || m.num_remote_write_requests > 0 || m.remote_ping_errors > 0) {
      out.push(clean({ ...base, server: remote, tier: 'remote', usedBytes: num(m.remote_cache_usage), readBytes: num(m.num_remote_read_bytes), writeBytes: num(m.num_remote_write_bytes), pingErrors: num(m.remote_ping_errors), latencyMs: num(m.remote_ping_latency) }));
    }
  }
  return out.filter(r => r.server);
}
