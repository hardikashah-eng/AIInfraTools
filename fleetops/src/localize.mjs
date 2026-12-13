// Which component changed. A fault in one service of a microservice system shows up first in that service's own
// metrics (its CPU, memory, disk I/O, sockets, latency or errors) and then spreads to its callers. This finds when the
// system changed and ranks each component by how far its metrics moved from their normal range, the way RCAEval's BARO
// baseline does (Pham et al., FSE 2024): the normal range of each series is its median and interquartile range before
// the change, and a series' score is the largest robust z-score it reaches after it. A component scores its highest
// series, so the ranking says which metric moved and by how much: it explains itself.
//
// Input: `metric` records ({ component, metric, value, t, family? }), from `fleetops data import rcaeval`, `data import
// openrca` or any source mapped with `data import custom` (kind: metric). Nothing is learned and nothing is fitted to
// the data being diagnosed.
//
// Two methods share the records. `localize` (below) ranks against the change point: RCAEval-style fault injection,
// where the fault's start is known or a clear change point exists. `localizeWindow` (the second half) ranks each
// series' change in an incident window against the same series' other windows: OpenRCA-style postmortems over long,
// noisy history. `fleetops rca localize --method change|calibrated` picks one; diagnose runs both.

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

// ---- Calibrated window ranking (OpenRCA) ---------------------------------------------------------------------------
//
// Which component a failure started on, when, and what kind of fault it looks like, from per-component metric series
// (`metric` records: { component, metric, family, value }). For microservice and host telemetry, where the GPU-fleet rules
// in rca.mjs have nothing to read: OpenRCA's Bank system, RCAEval-style fault injection, any service with host KPIs,
// span latency and log error counts.
//
// Method, per series in the incident window:
//   1. change: the best single change point in the window. The values from it on (the point itself and the median of
//      the next `after` points, whichever is smaller) are compared with every point before it, lead-in included
//      (median, robust scale); z is that shift in robust units, in the direction the family's faults push (up for CPU,
//      memory, disk, latency, errors; either way for network).
//   2. calibration: the same statistic on the series' other windows of the same length in the store (the series'
//      history), so a jump the series makes every half hour scores low and one it has never made scores high. The
//      score is the share of those windows with a smaller jump (0..1), plus a small term for how far above the
//      series' typical jump this one is. With fewer than `minRefs` other windows, the share is unknown and counts 0.5.
//   3. ranking: each component by its highest-scoring series; the onset is that series' change point, and the fault
//      class is that series' family. A family that does not say which fault it is (network: latency or packet loss;
//      span latency; log errors) gives a class and no specific reason: nothing is guessed past the data.
//
// Families come from the importer (adapters/openrca.mjs maps KPI names); `traffic` series are context only and never
// rank a component.

// The fault a family names. null: the family is a symptom class, not a specific reason.
export const REASONS = {
  cpu: 'high CPU usage', memory: 'high memory usage', 'disk-io': 'high disk I/O read usage', 'disk-space': 'high disk space usage',
  'jvm-heap': 'JVM Out of Memory (OOM) Heap', 'jvm-cpu': 'high JVM CPU load', network: null, latency: null, errors: null,
};
export const CLASSES = {
  cpu: 'CPU', memory: 'memory', 'disk-io': 'disk I/O', 'disk-space': 'disk space', 'jvm-heap': 'JVM heap', 'jvm-cpu': 'JVM CPU',
  network: 'network (latency or packet loss: the KPIs do not tell them apart)', latency: 'request latency', errors: 'log errors',
};
const UP = new Set(['cpu', 'memory', 'disk-io', 'disk-space', 'jvm-heap', 'jvm-cpu', 'latency', 'errors']);
export const RANKED = new Set([...UP, 'network']);

// Best change point of one series in [lo, hi). points: [{ t, v }] sorted by t. Returns { z, at, before, after } or null.
export function changeAt(points, lo, hi, { dir = 'up', after = 5, minBefore = 3, floor = 1e-6 } = {}) {
  let best = null;
  for (let i = minBefore; i < points.length - 1; i++) {
    const t = points[i].t;
    if (t < lo) continue;
    if (t >= hi) break;
    const b = points.slice(0, i).map(p => p.v), a = points.slice(i, i + after).map(p => p.v);
    const med = median(b), scale = Math.max(1.4826 * median(b.map(x => Math.abs(x - med))), 0.02 * Math.abs(med), floor);
    // the shift must hold (median of the next points) and start here (this point itself): otherwise the point
    // before a step, whose next points are mostly after it, would tie with the step and win
    const zs = [(median(a) - med) / scale, (a[0] - med) / scale];
    let z = dir === 'up' ? Math.max(Math.min(...zs), 0) : Math.sign(zs[0]) === Math.sign(zs[1]) ? Math.min(...zs.map(Math.abs)) : 0;
    if (!best || z > best.z) best = { z, at: t, before: med, after: median(a) };
  }
  return best;
}

// The smallest change scale a series is judged on: a tenth of its usual spread over its whole history (median absolute
// deviation, else mean absolute deviation for series that sit at one value with bursts). Without it a series flat at 0
// makes any blip infinitely unusual.
export function floorOf(s) {
  if (s.floor != null) return s.floor;
  const v = s.points.map(p => p.v), med = median(v), dev = v.map(x => Math.abs(x - med));
  const spread = 1.4826 * median(dev) || dev.reduce((a, b) => a + b, 0) / (dev.length || 1);
  return (s.floor = Math.max(0.1 * spread, 1e-6));
}

// first index whose t >= t0 (points sorted by t)
const lowerBound = (pts, t0) => { let lo = 0, hi = pts.length; while (lo < hi) { const m = (lo + hi) >> 1; if (pts[m].t < t0) lo = m + 1; else hi = m; } return lo; };

const keyOf = r => `${r.component}\u0000${r.metric}`;

// Series of the records, grouped and sorted: Map key → { component, metric, family, points }
export function seriesByKey(records) {
  const m = new Map();
  for (const r of records) {
    if (!Number.isFinite(r.value) || !Number.isFinite(r.t)) continue;
    const k = keyOf(r);
    let s = m.get(k);
    if (!s) m.set(k, s = { component: r.component, metric: r.metric, family: r.family || 'other', points: [] });
    s.points.push({ t: r.t, v: r.value });
  }
  for (const s of m.values()) s.points.sort((a, b) => a.t - b.t);
  return m;
}

// The change statistic on each of the series' other windows of length `len` (aligned to `len`), excluding [from, to).
// Only windows with about as many points as this one count (0.6x to 1.6x): a window the series barely reported in
// makes every change look unusual.
function references(s, from, len, lead, opts, cache, n) {
  const ck = cache && `${s.component}\u0000${s.metric}\u0000${len}\u0000${lead}`;
  let all = cache && cache.get(ck);
  if (!all) {
    all = new Map();
    const pts = s.points, starts = new Set(pts.map(p => Math.floor(p.t / len) * len));
    for (const g of starts) {
      const win = pts.slice(lowerBound(pts, g - lead), lowerBound(pts, g + len));
      const c = changeAt(win, g, g + len, opts);
      if (c) all.set(g, { z: c.z, n: win.length });
    }
    if (cache) cache.set(ck, all);
  }
  return [...all.entries()].filter(([g, r]) => (g + len <= from || g >= from + len) && r.n >= 0.6 * n && r.n <= 1.6 * n).map(([, r]) => r.z);
}

// Rank components for one window. records: metric records covering [from - lead, to) and, for calibration, the
// series' other windows (the more history, the better the calibration).
export function localizeWindow(records, { from, to, lead = 1800, after = 5, minZ = 3, minRefs = 5, cache = null } = {}) {
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) throw new Error('localize needs a window: from < to');
  const len = to - from, cands = [], tried = new Map();
  let checked = 0, calibrated = 0;
  for (const s of (records instanceof Map ? records : seriesByKey(records)).values()) {
    if (!RANKED.has(s.family)) continue;
    const opts = { dir: UP.has(s.family) ? 'up' : 'any', after, floor: floorOf(s) };
    const win = s.points.slice(lowerBound(s.points, from - lead), lowerBound(s.points, to));
    if (!win.some(p => p.t >= from)) continue;
    const c = changeAt(win, from, to, opts);
    checked++;
    const fk = `${s.component}\u0000${s.family}`;
    tried.set(fk, (tried.get(fk) || 0) + 1);
    if (!c || c.z < minZ) continue;
    const refs = references(s, from, len, lead, opts, cache, win.length);
    if (refs.length >= minRefs) calibrated++;
    // share of the other windows with a smaller change, smoothed so 1 of 30 and 1 of 300 are not the same certainty
    const pct = refs.length >= minRefs ? (refs.filter(z => z < c.z).length + 0.5 * refs.filter(z => z === c.z).length + 0.5) / (refs.length + 1) : 0.5;
    const typical = refs.length ? median(refs) : 0, largest = refs.length ? Math.max(...refs) : 0;
    cands.push({ component: s.component, metric: s.metric, family: s.family, z: +c.z.toFixed(2), pct: +pct.toFixed(3), refs: refs.length, typicalZ: +typical.toFixed(2),
      onset: c.at, before: c.before, after: c.after, ratio: Math.max(-3, Math.min(3, Math.log((c.z + 1) / (largest + 1)))) });
  }
  // the best of m series of one family on one component is unusual by chance more often: pct^m (Sidak) is the chance
  // that none of the m would have looked this unusual
  for (const c of cands) { c.series = tried.get(`${c.component}\u0000${c.family}`) || 1; c.score = +(c.pct ** c.series + 0.01 * c.ratio).toFixed(4); delete c.ratio; }
  cands.sort((a, b) => b.score - a.score || b.z - a.z || a.onset - b.onset);
  const byComp = new Map();
  for (const c of cands) { if (!byComp.has(c.component)) byComp.set(c.component, []); byComp.get(c.component).push(c); }
  const components = [...byComp.entries()].map(([component, cs]) => {
    const top = cs[0];
    return { component, score: top.score, family: top.family, reason: REASONS[top.family] ?? null, faultClass: CLASSES[top.family] || top.family, onset: top.onset, evidence: cs.slice(0, 5) };
  });
  return { from, to, lead, components, checked, calibrated, candidates: cands.length };
}

// ---- scoring the way OpenRCA does -----------------------------------------------------------------------------------
// A task names a window with one or more failures and asks for some of { time, component, reason } of each, in
// chronological order. Each asked element of each failure is a scoring point: time passes within 60 s; component and
// reason must match exactly (reason: OpenRCA's label text). The task's score is the share of points it passes.
//   preds: [{ component, reason, time }] in the order predicted (chronological); label: { failures: [...], asks }
export function scoreTask(preds, label) {
  const asked = label.asks || ['time', 'component', 'reason'], fails = label.failures || [], points = [];
  const list = Array.isArray(preds) ? preds : preds ? [preds] : [];
  fails.forEach((f, i) => {
    const p = list[i];
    for (const k of asked) points.push({ i, what: k, ok: !!p && (k === 'time' ? Number.isFinite(p.time) && f.time != null && Math.abs(p.time - f.time) <= 60 : p[k] != null && p[k] === f[k]) });
  });
  return { score: points.length ? points.filter(x => x.ok).length / points.length : 0, asked, points };
}

// The top `n` components of a localization, in order of onset, as predictions.
export const predictionsOf = (ranking, n = 1) => ranking.slice(0, n).map(c => ({ component: c.component, reason: c.reason ?? null, time: c.onset })).sort((a, b) => a.time - b.time);

// Scores of many tasks: mean score, fully correct share, and per element the share of its scoring points passed.
export function summarize(rows) {
  const n = rows.length || 1, per = {};
  for (const k of ['time', 'component', 'reason']) {
    const pts = rows.flatMap(r => r.points.filter(x => x.what === k));
    per[k] = { points: pts.length, correct: pts.filter(x => x.ok).length, accuracy: pts.length ? +(pts.filter(x => x.ok).length / pts.length).toFixed(3) : null };
  }
  return { tasks: rows.length, score: +(rows.reduce((s, r) => s + r.score, 0) / n).toFixed(3), fullyCorrect: +(rows.filter(r => r.score === 1).length / n).toFixed(3), per };
}

// ---- in rca diagnose: the store's metric records, loaded a day at a time and kept per store ---------------------------
const DAY = 86400;
const LOADED = new WeakMap();
const clamp01 = x => Math.max(0, Math.min(1, x));
const iso = t => new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ') + 'Z';
const fmt = v => (Math.abs(v) >= 100 ? Math.round(v).toLocaleString('en-US') : +v.toPrecision(3)).toString();

// Series around [from, to): the window and `refDays` either side for calibration. Days already read are not read again.
export function storeSeries(store, from, to, { refDays = 7 } = {}) {
  let e = LOADED.get(store);
  if (!e) LOADED.set(store, e = { days: new Set(), series: new Map(), cache: new Map() });
  let added = false;
  for (let d = Math.floor((from - refDays * DAY) / DAY) * DAY; d <= to + refDays * DAY; d += DAY) {
    if (e.days.has(d)) continue;
    e.days.add(d);
    for (const r of store.query('metric', { from: d - 1, to: d + DAY - 1, sort: false })) {
      if (!Number.isFinite(r.value)) continue;
      const k = keyOf(r);
      let s = e.series.get(k);
      if (!s) e.series.set(k, s = { component: r.component, metric: r.metric, family: r.family || 'other', points: [] });
      s.points.push({ t: r.t, v: r.value });
      added = true;
    }
  }
  if (added) { for (const s of e.series.values()) s.points.sort((a, b) => a.t - b.t); e.cache.clear(); }
  return e;
}

// The rca rule: null when the store has no metric records near the incident.
export function componentFault(store, inc, { lead = 1800, refDays = 7 } = {}) {
  if (!store || !Number.isFinite(inc.from) || !Number.isFinite(inc.to) || inc.to <= inc.from) return null;
  if (!store.query('metric', { from: inc.from - lead - 1, to: inc.to, limit: 1 }).length) return null;
  const e = storeSeries(store, inc.from, inc.to, { refDays });
  const loc = localizeWindow(e.series, { from: inc.from, to: inc.to, lead, cache: e.cache });
  const [top, next] = loc.components;
  if (!top) return null;
  const pct = top.evidence[0].pct, close = next && next.score >= top.score - 0.02;
  const ev = top.evidence.slice(0, 3).map(x => ({
    what: `${iso(x.onset)} ${x.metric} on ${top.component}: ${fmt(x.before)} → ${fmt(x.after)}, ${x.z} robust units${x.refs >= 5 ? `, more than in ${Math.round(x.pct * 100)}% of its ${x.refs} other windows` : ' (too little history to say how unusual)'}`,
    refs: [{ kind: 'metric', component: top.component, metric: x.metric, t: x.onset }] }));
  return {
    cause: 'component-fault', title: `${top.component}: ${top.faultClass} changed first and most`,
    score: clamp01(0.25 + 1.4 * Math.max(0, pct - 0.5) - (close ? 0.15 : 0)),
    evidence: ev,
    against: [...(close ? [`${next.component} changed almost as unusually (${next.faultClass}, ${iso(next.onset)})`] : []), ...(top.reason ? [] : [`${top.faultClass}: the series do not say which fault, so no reason is given`])],
    verify: [`Look at ${top.component}'s ${top.evidence[0].metric} and its neighbours around ${iso(top.onset)}.`, ...(next ? [`Rule out ${next.component} (${next.faultClass}), the next most unusual component.`] : [])],
    likelyCause: 'app', component: top.component,
    targets: { component: top.component, reason: top.reason, faultClass: top.faultClass, onset: top.onset, ranking: loc.components.slice(0, 5).map(c => ({ component: c.component, score: c.score, faultClass: c.faultClass, reason: c.reason, onset: c.onset })) },
  };
}

// rca eval: when a label says which component, reason and time (OpenRCA), score the component-fault hypothesis on them,
// and the label's baseline prediction (another tool's answer) the same way.
export function locate(d, label) {
  if (!Array.isArray(label.failures) || !label.failures.length) return {};
  const h = d.hypotheses.find(x => x.rule === 'component-fault');
  const pred = h ? predictionsOf(h.targets.ranking, label.failures.length) : [];
  return { locate: Object.assign({ pred }, scoreTask(pred, label)), ...(label.baseline !== undefined ? { baselineLocate: Object.assign({ pred: label.baseline }, scoreTask(label.baseline, label)) } : {}) };
}
export function locateSummary(rows) {
  const with_ = rows.filter(r => r.locate), base = rows.filter(r => r.baselineLocate);
  if (!with_.length) return {};
  return { localization: summarize(with_.map(r => r.locate)), ...(base.length ? { baseline: summarize(base.map(r => r.baselineLocate)) } : {}) };
}
