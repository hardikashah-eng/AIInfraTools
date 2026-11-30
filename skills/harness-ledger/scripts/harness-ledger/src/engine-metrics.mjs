// The serving engine's own view of its prefix cache, from its Prometheus metrics (a /metrics scrape saved as text, or
// fetched): how much of each prompt the server actually found cached, across all its replicas.
//
//   vLLM (and llm-d, which runs vLLM)   vllm:prefix_cache_hits_total / vllm:prefix_cache_queries_total (tokens), or the
//                                       older vllm:gpu_prefix_cache_hits_total / vllm:gpu_prefix_cache_queries_total
//   SGLang                              sglang:cache_hit_rate (a gauge)
//   anything else                       a gauge whose name ends in prefix_cache_hit_rate or cache_hit_rate
//
// Counters are summed over every series (replicas, models) before dividing; gauges are averaged. The point is the gap
// between what the clients could have reused (the agent traces) and what the servers did reuse: a large gap means
// requests land on replicas that don't hold their prefix, or the cache is evicted before it is used.
const LINE = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+([-+0-9.eE]+|NaN|\+Inf|-Inf)(?:\s+\d+)?$/;

export function parseProm(text) {
  const out = [];
  for (const l of String(text || '').split(/\r?\n/)) {
    const s = l.trim(); if (!s || s.startsWith('#')) continue;
    const m = s.match(LINE); if (!m) continue;
    const labels = {}; if (m[2]) for (const kv of m[2].slice(1, -1).matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g)) labels[kv[1]] = kv[2];
    const v = Number(m[3]); if (Number.isFinite(v)) out.push({ name: m[1], labels, value: v });
  }
  return out;
}

export function prefixCacheFromProm(text, { model = null } = {}) {
  const series = parseProm(text).filter(s => !model || !s.labels.model_name || s.labels.model_name === model || s.labels.model === model);
  const total = name => { const xs = series.filter(s => s.name === name); return xs.length ? xs.reduce((a, s) => a + s.value, 0) : null; };
  for (const [hits, queries, engine] of [['vllm:prefix_cache_hits_total', 'vllm:prefix_cache_queries_total', 'vllm'], ['vllm:gpu_prefix_cache_hits_total', 'vllm:gpu_prefix_cache_queries_total', 'vllm (v0 names)']]) {
    const h = total(hits), q = total(queries);
    if (h != null && q) return { engine, hitRate: h / q, hits: h, queries: q, replicas: new Set(series.filter(s => s.name === queries).map(s => s.labels.pod || s.labels.instance || '')).size };
  }
  const gauges = series.filter(s => s.name === 'sglang:cache_hit_rate' || /(?:^|_|:)(prefix_)?cache_hit_rate$/.test(s.name));
  if (gauges.length) return { engine: gauges[0].name.startsWith('sglang') ? 'sglang' : gauges[0].name, hitRate: gauges.reduce((a, s) => a + s.value, 0) / gauges.length, replicas: gauges.length };
  return null;
}
