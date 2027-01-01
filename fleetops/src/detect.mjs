// Incident detection that adapts to the fleet: seasonal baselines and CUSUM change-point detection, then grouping.
//
// Fixed thresholds ("4× the trailing median and at least 50 an hour") are noisy on a real fleet: a busy hour of the
// day looks like a spike and a slow ramp never crosses. Here:
//   - each series gets a baseline for its time of day (the median of the same bin on previous days), falling back to
//     the trailing day's median while there is less history;
//   - a CUSUM accumulates evidence that the series moved above its baseline. Poisson for failure counts, a robust
//     z-score for latency. It alarms when the evidence passes h. The onset is where the accumulation started, so the
//     incident window begins at the change, not at the alarm;
//   - incidents with overlapping windows and the same symptom (and pool) fold into one; others that overlap are linked.

import { findSdc } from './sdc.mjs';
import { medianUpper as median, maxOf, minOf } from './stats.mjs';

const iso = t => new Date(t * 1000).toISOString().replace('.000Z', 'Z');

// Baseline for each bin start: median of the same time-of-day bin on up to `days` previous days (needs ≥ 2 of them),
// else median of the previous `trailing` seconds of bins. `values` maps bin start → value (missing bins count as 0
// when zeroFill, for counts).
//   first: where observation starts (earlier bins are unknown, not zero); defaults to the first bin with a value
export function seasonalBaseline(values, bins, { binS, days = 7, trailing = 86400, zeroFill = true, first } = {}) {
  const get = b => (values.has(b) ? values.get(b) : zeroFill ? 0 : NaN);
  first = first ?? minOf(values.keys());
  return bins.map(b => {
    const same = [];
    for (let d = 1; d <= days; d++) { const p = b - d * 86400; if (p >= first) same.push(get(p)); }
    if (same.filter(Number.isFinite).length >= 2) return median(same);
    const trail = [];
    for (let p = b - binS; p >= b - trailing && p >= first; p -= binS) trail.push(get(p));
    return median(trail);
  });
}

// Poisson CUSUM over [{ t (bin start), x (count), base (expected count) }]. Tests an upward shift to
// λ1 = max(ratio·λ0, λ0 + minExcess). Returns runs: { from (onset), alarmAt (bin end where S > h), to (S back to 0), sum,
// peak, base }. S is capped at cap·h: one huge bin then can't keep an incident open for days after the rate is back.
export function poissonCusum(series, { binS, ratio = 3, minExcess = 3, h = 6, floor = 0.2, cap = 3 } = {}) {
  const out = [];
  let S = 0, start = null, cur = null;
  for (const p of series) {
    // p.l1min: a floor for the shifted rate that a point may carry (an error-rate rise too small to matter)
    const l0 = Math.max(floor, p.base || 0), l1 = Math.max(ratio * l0, l0 + minExcess, p.l1min || 0);
    const inc = p.x * Math.log(l1 / l0) - (l1 - l0);
    const prev = S;
    S = Math.min(cap * h, Math.max(0, S + inc));
    if (prev === 0 && S > 0) start = p.t;
    if (!cur && S > h) cur = { from: start ?? p.t, alarmAt: p.t + binS, sum: 0, peak: 0, base: l0 };
    if (cur) { cur.sum += p.x; cur.peak = Math.max(cur.peak, p.x); }
    if (S === 0) { if (cur) { cur.to = p.t; out.push(cur); cur = null; } start = null; }
  }
  if (cur) { cur.to = series.length ? series[series.length - 1].t + binS : cur.alarmAt; out.push(cur); }
  // counts before the alarm (from onset) belong to the incident too
  for (const r of out) r.sum = series.filter(p => p.t >= r.from && p.t < r.to).reduce((t, p) => t + p.x, 0);
  return out;
}

// One-sided CUSUM on robust z-scores: z = (v − median) / max(1.4826·MAD, minScale·|median|).
export function zCusum(series, { k = 0.5, h = 5, minScale = 0.05, cap = 3 } = {}) {
  const out = [];
  let S = 0, start = null, cur = null;
  for (const p of series) {
    const z = (p.v - p.med) / Math.max(p.scale, minScale * Math.abs(p.med), 1e-9);
    const prev = S;
    S = Math.min(cap * h, Math.max(0, S + z - k));
    if (prev === 0 && S > 0) start = p.t0;
    if (!cur && S > h) cur = { from: start ?? p.t0, alarmAt: p.t, peak: p.v, base: p.med };
    if (cur) cur.peak = Math.max(cur.peak, p.v);
    if (S === 0) { if (cur) { cur.to = p.t; out.push(cur); cur = null; } start = null; }
  }
  if (cur) { cur.to = series.length ? series[series.length - 1].t : cur.alarmAt; out.push(cur); }
  return out;
}

// Job-failure incidents from the store. Failed jobs only (retries are attempts of a job that may still succeed).
//   where: limit to some jobs (one cluster, one source)
export function detectJobFailures(store, { from, to, binS = 300, ratio = 3, minExcess = 3, h = 6, minFailures = 5, days = 7, where } = {}) {
  const hist = Math.max(days, 1) * 86400 + 86400;
  const jobs = store.query('job', { from: from != null ? from - hist : undefined, to, where: j => j.status === 'failed' && (!where || where(j)) });
  if (!jobs.length) return [];
  const counts = new Map();
  for (const j of jobs) { const b = Math.floor(j.t / binS) * binS; counts.set(b, (counts.get(b) || 0) + 1); }
  // observation starts with the first job of any outcome: quiet bins before the first failure are zeros, not unknown
  const firstSeen = (store.query('job', { from: from != null ? from - hist : undefined, to, limit: 1, where: j => !where || where(j) })[0] || {}).t;
  // loops, not spreads: a spread argument list overflows the call stack past ~125k values (a busy week of failures)
  const lo = Math.floor(Math.min(firstSeen ?? Infinity, minOf(counts.keys())) / binS) * binS, hi = Math.floor((to ?? maxOf(jobs.map(j => j.t))) / binS) * binS;
  const bins = []; for (let b = lo; b <= hi; b += binS) bins.push(b);
  const base = seasonalBaseline(counts, bins, { binS, days, first: lo });
  const series = bins.map((t, i) => ({ t, x: counts.get(t) || 0, base: base[i] }));
  return poissonCusum(series, { binS, ratio, minExcess, h })
    .filter(r => r.sum >= minFailures && (from == null || r.to > from))
    .map(r => ({ symptom: 'job-failures', from: r.from, to: r.to, alarmAt: r.alarmAt, failures: r.sum, peak: r.peak, baselinePerBin: +r.base.toFixed(2), binS, method: 'cusum', id: `job-failures@${iso(r.from)}` }));
}

// Serving latency incidents: CUSUM on each pool's TTFT and TPOT p99 against its seasonal median; with `targets`,
// windows above the target are incidents as well (the SLO is broken whatever the baseline says).
export function detectServing(store, { from, to, targets = {}, k = 0.5, h = 5, days = 7, metrics = ['ttftP99', 'tpotP99'] } = {}) {
  const recs = store.query('serving', { from: from != null ? from - (days + 1) * 86400 : undefined, to });
  const out = [];
  for (const pool of [...new Set(recs.map(r => r.pool))]) {
    const rs = recs.filter(r => r.pool === pool);
    for (const m of metrics) {
      const pts = rs.filter(r => Number.isFinite(r[m]));
      if (pts.length < 6) continue;
      const series = pts.map(r => {
        const same = [], trail = pts.filter(x => x.t < r.t && x.t >= r.t - 86400).map(x => x[m]);
        for (let d = 1; d <= days; d++) for (const x of pts) if (Math.abs(x.t - (r.t - d * 86400)) <= (r.windowS || 300) / 2) same.push(x[m]);
        const ref = same.length >= 6 ? same : trail;
        const med = median(ref), mad = median(ref.map(v => Math.abs(v - med)));
        return { t: r.t, t0: r.t - (r.windowS || 300), v: r[m], med, scale: 1.4826 * (mad || 0) };
      }).filter(p => Number.isFinite(p.med));
      for (const r of zCusum(series, { k, h })) if (from == null || r.to > from) out.push({ symptom: 'latency', pool, metric: m, from: r.from, to: r.to, alarmAt: r.alarmAt, peak: r.peak, baseline: r.base, method: 'cusum' });
      const lim = (targets[pool] || {})[m];
      if (Number.isFinite(lim)) {
        let cur = null;
        for (const r of pts) {
          if (from != null && r.t <= from) continue;
          if (r[m] > lim) { if (cur && r.t - cur.to <= 2 * (r.windowS || 300)) { cur.to = r.t; cur.peak = Math.max(cur.peak, r[m]); } else { cur = { symptom: 'latency', pool, metric: m, from: r.t - (r.windowS || 300), to: r.t, alarmAt: r.t, peak: r[m], limit: lim, method: 'target' }; out.push(cur); } }
        }
      }
    }
  }
  return out.map(i => Object.assign(i, { id: `latency:${i.pool}:${i.metric}@${iso(i.from)}` }));
}

// Gateway incidents (LiteLLM and other gateway or proxy records: one model over a window), per gateway model; the pool
// is `gateway/model`. Two symptoms:
//   latency  a robust z-score CUSUM on latencyP99 (end to end: also non-streaming and non-LLM work such as diffusion),
//            against the same time of day on earlier days, else the trailing `refS` seconds; windows with fewer than
//            `minRequests` requests are skipped (one slow request is not a p99)
//   errors   a Poisson CUSUM on failed requests against the expected count (the trailing day's pooled failure rate ×
//            the window's requests), so a busier window is not an incident; an incident needs `minFailures`
// With `targets` ({ "gw/model": { latencyP99: 60, failRate: 0.05 } }), windows above a target are incidents as well.
const lowerBound = (a, x) => { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < x) lo = m + 1; else hi = m; } return lo; };
// Errors: each window's failures against what the model's usual failure rate would give. The usual rate is the median
// window rate over the previous `days` (an outage, however long, is a minority of windows, so it does not become the
// baseline); with fewer than 12 earlier windows, the pooled rate of the trailing `refS`. An incident needs the rate up
// by at least `minRateExcess` (a 0.1% → 0.3% blip is not an availability incident), `minFailures` failures and
// `minRequests` requests. It ends at its last bad window, and splits where bad windows are more than `maxGapS` (and
// four windows) apart: sparse or bursty traffic would otherwise hold one incident open for days. Latency runs end and
// split the same way, at windows more than two robust deviations above the baseline. Models with fewer than `minPoolRequests`
// requests in the range, or none that ever succeeded (a misspelled model name, a model never deployed), are not watched:
// `fleetops availability` lists them.
export function detectGateway(store, { from, to, targets = {}, k = 0.5, h = 5, days = 7, refS = 86400, minRequests = 20, minFailures = 5, ratio = 3, minExcess = 3, hErr = 6, floor = 0.001,
  minRateExcess = 0.05, maxGapS = 3600, minPoolRequests = 200 } = {}) {
  const recs = store.query('gateway', { from: from != null ? from - (days + 1) * 86400 : undefined, to });
  const pools = new Map();
  for (const r of recs) { const pool = `${r.gateway}/${r.model}`; if (!pools.has(pool)) pools.set(pool, []); pools.get(pool).push(r); }
  const out = [];
  const nOf = r => (Number.isFinite(r.requests) ? r.requests : Number.isFinite(r.requestsTimed) ? r.requestsTimed : Number.isFinite(r.rate) ? r.rate * (r.windowS || 60) : NaN);
  for (const [pool, rs0] of pools) {
    const rs = rs0.slice().sort((a, b) => a.t - b.t), lim = targets[pool] || {};
    // latency
    const pts = rs.filter(r => Number.isFinite(r.latencyP99) && !(nOf(r) < minRequests));
    if (pts.length >= 6) {
      const ts = pts.map(r => r.t), vs = pts.map(r => r.latencyP99);
      const series = pts.map((r, i) => {
        const w = r.windowS || 60, same = [];
        for (let d = 1; d <= days; d++) { const c = r.t - d * 86400; for (let j = lowerBound(ts, c - w / 2); j < ts.length && ts[j] <= c + w / 2; j++) same.push(vs[j]); }
        const ref = same.length >= 6 ? same : vs.slice(lowerBound(ts, r.t - refS), i);
        if (ref.length < 6) return null;
        const med = median(ref), mad = median(ref.map(v => Math.abs(v - med)));
        return { t: r.t, t0: r.t - w, v: r.latencyP99, med, scale: 1.4826 * (mad || 0) };
      }).filter(Boolean);
      // a run ends at its last window clearly above the baseline (z ≥ 2), and splits where those are maxGapS apart
      const zOf = p => (p.v - p.med) / Math.max(p.scale, 0.05 * Math.abs(p.med), 1e-9);
      for (const x of zCusum(series, { k, h })) {
        const high = series.filter(p => p.t0 >= x.from && p.t <= x.to && zOf(p) >= 2), segs = [];
        for (const p of high) { const sg = segs[segs.length - 1]; if (sg && p.t0 - sg.last.t <= Math.max(maxGapS, 4 * (p.t - p.t0))) sg.last = p; else segs.push({ first: p, last: p }); }
        if (!segs.length) segs.push({ first: { t0: x.from, t: x.alarmAt }, last: { t: x.to } });
        segs.forEach((sg, si) => {
          const lo = si === 0 ? Math.min(x.from, sg.first.t0) : sg.first.t0, hi = sg.last.t;
          if (from != null && hi <= from) return;
          const inSeg = series.filter(p => p.t0 >= lo && p.t <= hi);
          out.push({ symptom: 'latency', pool, gateway: rs[0].gateway, model: rs[0].model, metric: 'latencyP99', from: lo, to: hi, alarmAt: si === 0 && x.alarmAt <= hi ? x.alarmAt : sg.first.t,
            peak: inSeg.length ? Math.max(...inSeg.map(p => p.v)) : x.peak, baseline: x.base, method: 'cusum' });
        });
      }
    }
    // errors: failures per window against the expected count
    const ers = rs.filter(r => Number.isFinite(r.failRate) && Number.isFinite(nOf(r)) && nOf(r) > 0);
    const total = ers.reduce((t, r) => t + nOf(r), 0), okAll = ers.reduce((t, r) => t + nOf(r) * (1 - r.failRate), 0);
    if (ers.length >= 6 && total >= minPoolRequests && okAll >= 0.5) {
      const n = ers.map(nOf), f = ers.map((r, i) => Math.round(r.failRate * n[i]));
      const cn = [0], cf = [0];
      for (let i = 0; i < ers.length; i++) { cn.push(cn[i] + n[i]); cf.push(cf[i] + f[i]); }
      const ts = ers.map(r => r.t), series = [];
      let cacheKey = null, cacheP = null;
      for (let i = 0; i < ers.length; i++) {
        // the median window rate over the previous `days`, refreshed once an hour. Every window counts once, whatever its
        // volume: during an outage clients retry, so outage windows carry many requests, and weighting by volume (or
        // keeping only busy windows) would make the outage the baseline
        const hour = Math.floor(ers[i].t / 3600);
        if (hour !== cacheKey) {
          const rates = [];
          for (let j = lowerBound(ts, ers[i].t - days * 86400); j < i; j++) rates.push(f[j] / n[j]);
          cacheKey = hour; cacheP = rates.length >= 12 ? median(rates) : null;
        }
        let p0 = cacheP;
        if (p0 == null) {
          const j = lowerBound(ts, ers[i].t - refS), N = cn[i] - cn[j];
          if (N < 50) continue; // too little history for a baseline rate
          p0 = (cf[i] - cf[j]) / N;
        }
        p0 = Math.max(floor, p0);
        series.push({ t: ers[i].t - (ers[i].windowS || 60), x: f[i], base: p0 * n[i], n: n[i], p0, rate: ers[i].failRate, w: ers[i].windowS || 60, l1min: Math.min(1, p0 + minRateExcess) * n[i] });
      }
      // a window is one bin; the CUSUM's bin length is only used for the alarm time
      const runs = poissonCusum(series, { binS: series.length ? series[0].w : 60, ratio, minExcess, h: hErr, floor: 0 });
      for (const x of runs) {
        const inRun = series.filter(p => p.t >= x.from && p.t < x.to);
        // the bad windows: failures above the expected count and the rate up by at least minRateExcess
        const bad = inRun.filter(p => p.x > p.base && p.rate >= p.p0 + minRateExcess);
        const segs = [];
        for (const p of bad) { const s = segs[segs.length - 1]; if (s && p.t - s.last.t <= Math.max(maxGapS, 4 * p.w)) s.last = p; else segs.push({ first: p, last: p }); }
        segs.forEach((sg, si) => {
          const lo = si === 0 ? Math.min(x.from, sg.first.t) : sg.first.t, hi = sg.last.t + sg.last.w;
          const pts = inRun.filter(p => p.t >= lo && p.t < hi), fails = pts.reduce((t, p) => t + p.x, 0), reqs = pts.reduce((t, p) => t + p.n, 0);
          if (fails < minFailures || reqs < minRequests || (from != null && hi <= from)) return;
          const alarmAt = si === 0 && x.alarmAt <= hi ? x.alarmAt : sg.first.t + sg.first.w;
          out.push({ symptom: 'errors', pool, gateway: rs[0].gateway, model: rs[0].model, metric: 'failRate', from: lo, to: hi, alarmAt,
            failures: fails, requests: Math.round(reqs), peak: Math.max(...pts.map(p => p.rate)), baseline: +(median(pts.map(p => p.p0))).toFixed(5), method: 'cusum' });
        });
      }
    }
    // targets
    for (const m of ['latencyP99', 'failRate']) {
      if (!Number.isFinite(lim[m])) continue;
      let cur = null;
      for (const r of rs) {
        if ((from != null && r.t <= from) || !Number.isFinite(r[m]) || nOf(r) < minRequests) continue;
        const w = r.windowS || 60;
        if (r[m] > lim[m]) {
          if (cur && r.t - cur.to <= 2 * w) { cur.to = r.t; cur.peak = Math.max(cur.peak, r[m]); }
          else { cur = { symptom: m === 'failRate' ? 'errors' : 'latency', pool, gateway: r.gateway, model: r.model, metric: m, from: r.t - w, to: r.t, alarmAt: r.t, peak: r[m], limit: lim[m], method: 'target' }; out.push(cur); }
        }
      }
    }
  }
  return out.map(i => Object.assign(i, { id: `${i.symptom}:${i.pool}:${i.metric}@${iso(i.from)}` }));
}

// Fold incidents that are one event: same symptom (and pool) with windows that overlap or sit within `gapS`. Different
// symptoms that overlap are linked (`related`), not merged, since each may need its own diagnosis.
export function groupIncidents(list, { gapS = 1800 } = {}) {
  const key = i => `${i.symptom}|${i.pool || ''}|${i.what || ''}`;
  const sorted = list.slice().sort((a, b) => a.from - b.from), out = [];
  for (const i of sorted) {
    const g = out.find(x => key(x) === key(i) && i.from <= x.to + gapS);
    if (g) {
      g.to = Math.max(g.to, i.to); g.alarmAt = Math.min(g.alarmAt ?? Infinity, i.alarmAt ?? Infinity);
      if (i.failures) g.failures = (g.failures || 0) + i.failures;
      g.peak = Math.max(g.peak || 0, i.peak || 0);
      g.metrics = [...new Set([...(g.metrics || [g.metric]), i.metric].filter(Boolean))];
      if (i.symptom === 'device' && i.nodes) g.nodes = [...new Set([...(g.nodes || []), ...i.nodes])].sort();
      g.merged = [...(g.merged || []), i.id];
    } else out.push(Object.assign({}, i));
  }
  for (const a of out) a.related = out.filter(b => b !== a && b.from < a.to + gapS && a.from < b.to + gapS).map(b => b.id);
  for (const a of out) if (!a.related.length) delete a.related;
  return out;
}

// Training incidents. Slowdowns: per job, the median step time across ranks against the job's own recent steps
// (z-score CUSUM). Hangs: NCCL / PyTorch watchdog timeouts, grouped by job (or by the nodes that logged them).
export function detectTraining(store, { from, to, k = 0.5, h = 5, history = 100 } = {}) {
  const out = [];
  // divergence: silent-data-corruption evidence or non-finite values in a job (see sdc.mjs)
  const sd = findSdc(store, { from, to });
  for (const j of sd.jobs) {
    const last = Math.max(...sd.devices.filter(d => j.devices.includes(d.key)).flatMap(d => d.evidence.filter(e => e.job === j.job).map(e => e.t)));
    out.push({ symptom: 'training-divergence', job: j.job, from: j.firstBad.t - 60, to: Math.max(last, j.firstBad.t) + 60, alarmAt: j.firstBad.t, method: 'sdc', id: `training-divergence:${j.job}@${iso(j.firstBad.t - 60)}` });
  }
  const steps = store.query('step', { from: from != null ? from - 6 * 3600 : undefined, to });
  for (const job of [...new Set(steps.map(s => s.job))]) {
    const byStep = new Map();
    for (const s of steps.filter(x => x.job === job)) { if (!byStep.has(s.step)) byStep.set(s.step, []); byStep.get(s.step).push(s); }
    const pts = [...byStep.entries()].sort((a, b) => a[0] - b[0]).map(([, ss]) => ({ t: Math.max(...ss.map(x => x.t)), v: median(ss.map(x => x.durS)) }));
    const series = [];
    for (let i = 10; i < pts.length; i++) {
      const ref = pts.slice(Math.max(0, i - history), i).map(p => p.v), med = median(ref), mad = median(ref.map(v => Math.abs(v - med)));
      series.push({ t: pts[i].t, t0: pts[i - 1].t, v: pts[i].v, med, scale: 1.4826 * mad });
    }
    for (const r of zCusum(series, { k, h })) if (from == null || r.to > from) out.push({ symptom: 'training-slow', job, from: r.from, to: r.to, alarmAt: r.alarmAt, peak: r.peak, baseline: r.base, method: 'cusum', id: `training-slow:${job}@${iso(r.from)}` });
  }
  const tl = store.query('log', { from, to, where: l => l.code === 'nccl_timeout' });
  const byJob = new Map();
  for (const l of tl) { const key = l.job || `nodes:${l.node}`; if (!byJob.has(key)) byJob.set(key, []); byJob.get(key).push(l); }
  for (const [key, ls] of byJob) {
    const start = Math.min(...ls.map(l => l.t - (l.ms || 0) / 1000)), end = Math.max(...ls.map(l => l.t));
    out.push({ symptom: 'training-hang', job: key.startsWith('nodes:') ? undefined : key, nodes: [...new Set(ls.map(l => l.node))], from: start, to: end + 60, alarmAt: Math.min(...ls.map(l => l.t)), method: 'watchdog', id: `training-hang:${key}@${iso(start)}` });
  }
  return out;
}
