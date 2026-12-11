// The statistics behind two query stages, DEGRADATIONS and DRIVERS (engine.mjs runs them; parse.mjs reads them).
// Pure functions over numbers: no store, no I/O, so the hosted page bundles them as they are.
//
// DEGRADATIONS metric [BY key] [THRESHOLD k]
//   Per series (one per BY key), in time order. The baseline is the median of the metric over the window and the
//   spread is its MAD (median absolute deviation, scaled by 1.4826 so it estimates a standard deviation for normal
//   data). A window is degraded when its value is above baseline + k × spread (k defaults to 3). When the spread is 0
//   (most windows identical) the rule is relative: above 1.5 × the baseline. Degraded windows next to each other in the
//   series form one episode. A median and a MAD are used, not a mean and a standard deviation, so the degradation
//   itself does not move the baseline it is measured against.
//
// DRIVERS metric FROM f1, f2, … [BY key] [THRESHOLD k]
//   Per series and candidate driver: the Spearman rank correlation of the driver with the metric over the windows that
//   have both (ties get their average rank), the driver's mean in degraded windows (by the same rule) against its mean
//   in the others, and how many windows had both values. The verdict:
//     moves with it      rho ≥ 0.6 and (no degraded windows, or the driver is ≥ 1.3× higher in them)
//     moves against it   rho ≤ −0.6 and (no degraded windows, or the driver is ≤ 0.77× in them)
//     no relation        |rho| < 0.3 and the driver is within 15% of its baseline in degraded windows
//     weak               anything in between
//     no relation        also when the driver did not change at all over the windows (it cannot explain a change)
//     not enough data    fewer than 6 windows with both values, under half the metric's windows, or a metric that
//                        itself never changed
//   This is correlation over one window of one series, not a cause: it says where to look next.
export const MAD_SCALE = 1.4826;
export const DEFAULT_K = 3;
export const MIN_POINTS = 6;
export const RELATIVE = 1.5;

const isNum = v => typeof v === 'number' && Number.isFinite(v);
const round = (v, d = 4) => (isNum(v) ? +v.toFixed(d) : null);

export function median(xs) {
  if (!xs.length) return null;
  const s = xs.slice().sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// the threshold above which a value is degraded, and how it was set
export function thresholdOf(values, k = DEFAULT_K) {
  const baseline = median(values);
  if (baseline === null) return null;
  const mad = median(values.map(v => Math.abs(v - baseline)));
  const spread = mad * MAD_SCALE;
  if (spread > 0) return { baseline, spread, threshold: baseline + k * spread, rule: `above median + ${k} × MAD×1.4826` };
  return { baseline, spread: 0, threshold: baseline > 0 ? baseline * RELATIVE : 0, rule: baseline > 0 ? `MAD is 0: above ${RELATIVE} × median` : 'MAD and median are 0: above 0' };
}

// points: [{ t, v, w? }] in time order (v a number; w the window length when the records carry one)
// → { n, baseline, spread, threshold, rule, episodes: [{ start, end, windows, peak, peakAt, baseline, peakRatio }], flags }
export function findDegradations(points, k = DEFAULT_K) {
  const n = points.length;
  if (n < MIN_POINTS) return { n, enough: false, episodes: [], flags: points.map(() => false) };
  const th = thresholdOf(points.map(p => p.v), k);
  const flags = points.map(p => p.v > th.threshold);
  const episodes = [];
  let cur = null;
  points.forEach((p, i) => {
    if (!flags[i]) { cur = null; return; }
    if (!cur) {
      cur = { start: isNum(p.w) && p.w > 0 ? p.t - p.w : p.t, end: p.t, windows: 0, peak: -Infinity, peakAt: p.t };
      episodes.push(cur);
    }
    cur.end = p.t; cur.windows++;
    if (p.v > cur.peak) { cur.peak = p.v; cur.peakAt = p.t; }
  });
  for (const e of episodes) { e.baseline = th.baseline; e.peakRatio = th.baseline > 0 ? round(e.peak / th.baseline) : null; }
  return { n, enough: true, baseline: th.baseline, spread: th.spread, threshold: th.threshold, rule: th.rule, episodes, flags };
}

// average ranks (1-based); ties share the mean of the ranks they span
export function ranks(xs) {
  const idx = xs.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
  const r = new Array(xs.length);
  for (let i = 0; i < idx.length;) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) r[idx[k][1]] = avg;
    i = j + 1;
  }
  return r;
}

function pearson(xs, ys) {
  const n = xs.length;
  if (n < 2) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const dx = xs[i] - mx, dy = ys[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : null;
}

// Spearman's rho: Pearson on average ranks (correct with ties); null when either side is constant
export function spearman(xs, ys) {
  if (xs.length !== ys.length || xs.length < 2) return null;
  return pearson(ranks(xs), ranks(ys));
}

const mean = xs => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export function verdictOf({ n, coverage, rho, lift, constant = false }) {
  if (n < MIN_POINTS || coverage < 0.5) return 'not enough data';
  if (constant) return 'no relation';
  if (rho === null) return 'not enough data';
  if (rho >= 0.6 && (lift === null || lift >= 1.3)) return 'moves with it';
  if (rho <= -0.6 && (lift === null || lift <= 0.77)) return 'moves against it';
  if (Math.abs(rho) < 0.3 && (lift === null || (lift > 0.87 && lift < 1.15))) return 'no relation';
  return 'weak';
}
export const VERDICT_ORDER = ['moves with it', 'moves against it', 'weak', 'no relation', 'not enough data'];

// rows: [{ t, v (metric or null), d: { driver: value or null } }] in time order
// → { degraded: number of degraded windows, drivers: [{ driver, n, coverage, rho, meanDegraded, meanBaseline, lift, verdict }] }
export function driverStats(rows, drivers, k = DEFAULT_K) {
  const withMetric = rows.filter(r => isNum(r.v));
  const deg = findDegradations(withMetric.map(r => ({ t: r.t, v: r.v })), k);
  const flagOf = new Map(withMetric.map((r, i) => [r, deg.flags[i]]));
  const out = drivers.map(name => {
    const both = withMetric.filter(r => isNum(r.d[name]));
    const n = both.length, coverage = withMetric.length ? n / withMetric.length : 0;
    const rho = n >= 2 ? spearman(both.map(r => r.v), both.map(r => r.d[name])) : null;
    const inDeg = both.filter(r => flagOf.get(r)).map(r => r.d[name]), outDeg = both.filter(r => !flagOf.get(r)).map(r => r.d[name]);
    const md = mean(inDeg), mb = mean(outDeg);
    const lift = md !== null && mb !== null && mb !== 0 ? md / mb : null;
    const vals = both.map(r => r.d[name]), metricVals = both.map(r => r.v);
    const constant = vals.length >= 2 && vals.every(v => v === vals[0]) && !metricVals.every(v => v === metricVals[0]);
    const metricConstant = metricVals.length >= 2 && metricVals.every(v => v === metricVals[0]);
    const r = { driver: name, n, coverage: round(coverage), rho: round(rho), meanDegraded: round(md, 6), meanBaseline: round(mb, 6), lift: round(lift), constant };
    r.verdict = verdictOf({ n, coverage, rho: r.rho, lift: r.lift, constant });
    // why there is no verdict, when there is none: no values, too few windows, too few of the metric's windows, or a metric that never moved
    r.reason = r.verdict !== 'not enough data' ? null : !n ? 'no values' : n < MIN_POINTS ? 'too few windows' : coverage < 0.5 ? 'under half the windows' : metricConstant ? 'the metric did not change' : 'no variation';
    return r;
  });
  out.sort((a, b) => VERDICT_ORDER.indexOf(a.verdict) - VERDICT_ORDER.indexOf(b.verdict) || Math.abs(b.rho ?? 0) - Math.abs(a.rho ?? 0));
  return { degraded: deg.flags.filter(Boolean).length, enough: deg.enough, rule: deg.rule, drivers: out };
}
