// fleetops CLI: memtier (see ../fleetops.mjs for the entry point and dispatch)
import { memtierReport, gb } from '../../src/memtier.mjs';
import { J, OUT, say, time, fmt, dur } from './common.mjs';

const pct = x => (Number.isFinite(x) ? `${Math.round(x * 100)}%` : '–');

// The window and threshold flags, checked before anything is read. A value that is not a time, a duration or a
// fraction used to give a wrong report with exit 0: --window 2days or 90min (not a duration dur() reads) made the
// window start NaN, so the store returned every record it holds and tiers from weeks ago were judged as now;
// --from/--to junk fell back to the default window without a word; --full-at 5% read as NaN (no tier full on
// headroom) and --full-at 5 or a bare --full-at (true → 1) judged every tier full. Headroom is a fraction of
// capacity (../../src/memtier.mjs), so the thresholds are fractions from 0 to 1. Now each is a usage error, exit 2.
const got = (o, k) => (o[k] === true ? 'no value' : `got ${JSON.stringify(String(o[k]))}`);
export function memtierFlagError(o) {
  for (const k of ['from', 'to']) if (o[k] !== undefined && (o[k] === true || time(o[k]) == null)) return `--${k} takes a time such as 2026-12-09T03:00:00Z, a date or epoch seconds (${got(o, k)})`;
  if (o.window !== undefined && (o.window === true || !(dur(o.window) > 0))) return `--window takes a duration above 0 such as 90s, 30m, 6h or 2d (${got(o, 'window')})`;
  for (const k of ['full-at', 'near-at']) if (o[k] !== undefined && (o[k] === true || !/^\d+(?:\.\d+)?$/.test(String(o[k])) || +o[k] > 1)) return `--${k} takes a fraction of capacity free from 0 to 1, such as 0.05 for 5% (${got(o, k)})`;
  return null;
}

// fleetops memtier [--from T --to T | --window 1h] [--full-at 0.05] [--near-at 0.15]: KV-cache memory tiers, worst first
export function memtierCmd(store, o) {
  const bad = memtierFlagError(o);
  if (bad) { const msg = `fleetops memtier: ${bad}`; if (J) console.log(JSON.stringify({ error: msg })); else console.error(msg); process.exitCode = 2; return; }
  const to = time(o.to) ?? Math.floor(Date.now() / 1000), from = time(o.from) ?? to - (o.window !== undefined ? dur(o.window) : 3600);
  const r = memtierReport(store, { from, to, fullAt: o['full-at'] !== undefined ? +o['full-at'] : undefined, nearAt: o['near-at'] !== undefined ? +o['near-at'] : undefined });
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
