// Which component changed. A fault in one service of a microservice system shows up first in that service's own
// metrics (its CPU, memory, disk I/O, sockets, latency or errors) and then spreads to its callers. This finds when the
// system changed and ranks each component by how far its metrics moved from their normal range, the way RCAEval's BARO
// baseline does (Pham et al., FSE 2024): the normal range of each series is its median and interquartile range before
// the change, and a series' score is the largest robust z-score it reaches after it. A component scores its highest
// series, so the ranking says which metric moved and by how much: it explains itself.
//
// Input: `metric` records ({ component, metric, value, t }), from `fleetops data import rcaeval` or any source mapped
// with `data import custom` (kind: metric). Nothing is learned and nothing is fitted to the data being diagnosed.

const median = xs => { if (!xs.length) return NaN; const s = xs.slice().sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const quantile = (s, q) => { if (!s.length) return NaN; const i = (s.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i); return s[lo] + (s[hi] - s[lo]) * (i - lo); };

// The fault type a metric points at: what a component's top series says went wrong in it.
export function faultOf(metric) {
  const m = String(metric).toLowerCase();
  if (/cpu/.test(m)) return 'cpu';
  if (/mem/.test(m)) return 'mem';
  if (/disk|io/.test(m)) return 'disk';
  if (/socket|conn/.test(m)) return 'socket';
  if (/err|fail|5xx/.test(m)) return 'errors';
  if (/lat|duration|rt\b|time/.test(m)) return 'latency';
  if (/load|workload|rate|qps|req/.test(m)) return 'load';
  return 'other';
}

// records → one series per (component, metric), in time order
export function seriesOf(records) {
  const by = new Map();
  for (const r of records) {
    if (r == null || r.component == null || r.metric == null) continue;
    const v = typeof r.value === 'number' ? r.value : Number(r.value);
    if (!Number.isFinite(v) || !Number.isFinite(r.t)) continue;
    const k = `${r.component}\u0000${r.metric}`;
    if (!by.has(k)) by.set(k, { component: String(r.component), metric: String(r.metric), pts: [] });
    by.get(k).pts.push([r.t, v]);
  }
  for (const s of by.values()) s.pts.sort((a, b) => a[0] - b[0]);
  return [...by.values()];
}

// The normal range of a series: median and a scale that is never zero (IQR, else the standard deviation, else 1, as
// scikit-learn's RobustScaler that BARO uses falls back to 1).
// `minRel` floors the scale at that share of the median's size, so a series that barely moves while healthy (a
// process's resident memory) does not rank first for a change of a few percent.
export function normalRange(values, { minRel = 0 } = {}) {
  const s = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!s.length) return null;
  const med = quantile(s, 0.5), iqr = quantile(s, 0.75) - quantile(s, 0.25), floor = minRel * Math.abs(med);
  if (floor > 0 && !(iqr >= floor)) return { median: med, scale: floor, by: 'level' };
  if (iqr > 0) return { median: med, scale: iqr, by: 'iqr' };
  // a zero IQR means at least half the points sit on the median (so their MAD is zero too): fall back to the spread
  const mean = s.reduce((a, b) => a + b, 0) / s.length, sd = Math.sqrt(s.reduce((a, b) => a + (b - mean) ** 2, 0) / s.length);
  return sd > 0 ? { median: med, scale: sd, by: 'sd' } : { median: med, scale: 1, by: 'constant' };
}

// Rank components by how far their metrics moved after `at` (the change point, or the time a fault was injected).
// Only points in [from, at) set the normal range and only (at, to] count as after. Returns the components best first,
// each with the series that moved most: { component, score, metric, fault, median, scale, peak, peakAt }.
export function rank(series, at, { from = -Infinity, to = Infinity, minBefore = 10, minRel = 0.01 } = {}) {
  const comp = new Map();
  for (const s of series) {
    const before = s.pts.filter(([t]) => t >= from && t < at).map(p => p[1]);
    const after = s.pts.filter(([t]) => t >= at && t <= to);
    if (before.length < minBefore || !after.length) continue;
    const nr = normalRange(before, { minRel });
    let z = 0, peak = null, peakAt = null;
    for (const [t, v] of after) { const d = Math.abs(v - nr.median) / nr.scale; if (d > z) { z = d; peak = v; peakAt = t; } }
    const cur = comp.get(s.component);
    if (!cur || z > cur.score) comp.set(s.component, { component: s.component, score: z, metric: s.metric, fault: faultOf(s.metric), median: nr.median, scale: nr.scale, scaleBy: nr.by, peak, peakAt });
  }
  return [...comp.values()].sort((a, b) => b.score - a.score || (a.component < b.component ? -1 : 1));
}

// When did the system change? An online check every `everyS` seconds: each series' median over the last `windowS`
// seconds against its normal range so far (everything up to `gapS` before the window). The change is declared where
// at least `minSeries` series sit `z` or more scale units away for `persist` checks in a row; the onset is the start of
// the first such window. Returns null when nothing changed, so a quiet period is a quiet period.
export function onset(series, { from, to, everyS = 10, windowS = 30, gapS = 0, minBeforeS = 120, z = 10, minSeries = 3, persist = 6 } = {}) {
  if (!series.length) return null;
  const t0 = Number.isFinite(from) ? from : Math.min(...series.map(s => s.pts[0][0]));
  const t1 = Number.isFinite(to) ? to : Math.max(...series.map(s => s.pts[s.pts.length - 1][0]));
  let run = 0, first = null;
  // the normal range is recomputed as history grows, at most once a minute per series
  const cache = new Map();
  for (let t = t0 + minBeforeS + windowS; t <= t1; t += everyS) {
    const hot = [];
    for (const s of series) {
      let nr = cache.get(s);
      if (!nr || t - nr.at >= 60) {
        const base = s.pts.filter(([u]) => u >= t0 && u < t - windowS - gapS).map(p => p[1]);
        nr = base.length >= 10 ? Object.assign(normalRange(base), { at: t }) : null;
        cache.set(s, nr || { at: t, none: true });
      }
      if (!nr || nr.none) continue;
      const cur = s.pts.filter(([u]) => u >= t - windowS && u < t).map(p => p[1]);
      if (cur.length < 2) continue;
      const d = Math.abs(median(cur) - nr.median) / nr.scale;
      if (d >= z) hot.push({ component: s.component, metric: s.metric, z: d });
    }
    if (hot.length >= minSeries) {
      if (!run) first = { t: t - windowS, alarmAt: t, series: hot.sort((a, b) => b.z - a.z).slice(0, 5) };
      if (++run >= persist) return first;
    } else run = 0;
  }
  return null;
}

// The whole localization over a store window: the change point (given, or found), then the ranking.
export function localize(store, { from, to, at, components, ...opts } = {}) {
  let recs = store.query('metric', { from, to });
  if (components) recs = recs.filter(r => components.includes(r.component));
  const series = seriesOf(recs);
  if (!series.length) return { from, to, at: at ?? null, found: false, why: 'no metric records in the window', ranked: [] };
  const on = at != null ? null : onset(series, { from, to, ...opts });
  const when = at ?? (on && on.t);
  if (when == null) return { from, to, at: null, found: false, why: 'no change point: every series stayed in its normal range', series: series.length, ranked: [] };
  const ranked = rank(series, when, { from, to });
  return { from, to, at: when, atSource: at != null ? 'given' : 'onset', onset: on, found: ranked.length > 0, series: series.length, ranked };
}
