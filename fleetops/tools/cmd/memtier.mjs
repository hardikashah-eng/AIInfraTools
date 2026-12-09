// fleetops CLI: memtier (see ../fleetops.mjs for the entry point and dispatch)
import { memtierReport, gb } from '../../src/memtier.mjs';
import { J, OUT, say, time, fmt, dur } from './common.mjs';

const pct = x => (Number.isFinite(x) ? `${Math.round(x * 100)}%` : '–');

// fleetops memtier [--from T --to T | --window 1h] [--full-at 0.05] [--near-at 0.15]: KV-cache memory tiers, worst first
export function memtierCmd(store, o) {
  const to = time(o.to) ?? Math.floor(Date.now() / 1000), from = time(o.from) ?? to - (o.window && o.window !== true ? dur(o.window) : 3600);
  const r = memtierReport(store, { from, to, fullAt: o['full-at'] ? +o['full-at'] : undefined, nearAt: o['near-at'] ? +o['near-at'] : undefined });
  if (J) { OUT.memtier = r; return; }
  say(`KV-cache memory tiers ${fmt(from)} → ${fmt(to)}: ${r.tiers.length ? Object.entries(r.totals).map(([k, n]) => `${n} ${k}`).join(', ') : 'none in the store (fleetops data import mooncake|lmcache|memtier|custom …)'}`);
  for (const t of r.tiers) {
    say(`\n${t.verdict.toUpperCase().padEnd(9)} ${t.server} (${t.tier})  ${gb(t.usedBytes)} of ${gb(t.capacityBytes)} used, ${pct(t.headroom)} free${t.segments ? `, ${t.segments} segment(s)` : ''}`);
    const line = [t.hitRate != null ? `hit rate ${pct(t.hitRate)} (${t.hitBasis})` : null, t.evictions ? `${t.evictions} eviction(s)` : null, t.evictedBytes ? `${gb(t.evictedBytes)} evicted` : null,
      t.allocFailures ? `${t.allocFailures} failed allocation(s)` : null, t.slowReads ? `${t.slowReads} slow read(s)` : null, t.pingErrors ? `${t.pingErrors} ping error(s)` : null].filter(Boolean);
    if (line.length) say(`          ${line.join(', ')}`);
    if (t.fullest) say(`          fullest segment ${t.fullest.segment}${t.fullest.node ? ` (${t.fullest.node})` : ''}: ${pct(t.fullest.headroom)} free`);
    for (const p of t.pools) say(`          pool ${p.pool}${p.ttftP99 != null ? `: TTFT p99 ${p.ttftP99.toFixed(2)} s` : ''}${p.kvUsage != null ? `, GPU KV ${pct(p.kvUsage)} used` : ''}`);
    if (t.do) say(`          → ${t.do}${t.why ? `\n            why: ${t.why}` : ''}`);
  }
}
