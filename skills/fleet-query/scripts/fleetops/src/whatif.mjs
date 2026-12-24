// fleetops whatif: what a kernel or infrastructure optimization is worth before anyone builds it, and how far to trust
// that number, from how much of their predicted saving past changes delivered.
//
// The model is Amdahl over measured time: a job's step (per-rank step records: compute, exposed communication, data)
// or a pool's service time (request records: prefill and decode; queueing is left out and only improves further).
// Compute is split by kind of kernel from the newest TraceLens profile of the job or pool (kernel records), when one
// exists. A change speeds up the parts it touches:
//   --speedup gemm=1.3,attention=1.2   kinds of kernel (a profile's categories; attention also matches SDPA and flash)
//   --speedup compute=1.1              all compute (no profile needed)
//   --speedup comm=1.5,data=2          exposed communication, data loading (training)
//   --speedup prefill=1.2,decode=1.1   serving stages
// new time = Σ part / speedup. Capacity scales with 1 / time, so at today's load the same work needs that share of the
// GPUs: GPU-hours a month freed, and dollars with --gpu-hour.
//
// Calibration: a prediction is recorded (--record) with the time the change shipped (--at, or the first change record
// for the job or pool after it). `whatif verify` measures the same quantity in the windows before and after and stores
// the realized ratio. New predictions then report the share of predicted savings past changes delivered (realization:
// observed saving / predicted saving) and an adjusted figure.
const safe = (store, kind, opts) => { try { return store.query(kind, opts); } catch { return []; } };
const median = xs => { const v = xs.filter(Number.isFinite).sort((a, b) => a - b); return v.length ? (v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2) : undefined; };
const H = 3600, MONTH_H = 730;
const ALIASES = { attention: /sdpa|attn|attention|flash/i, gemm: /gemm|matmul|mm\b|linear/i, elementwise: /elementwise|pointwise/i, conv: /conv/i, norm: /norm/i, moe: /moe|expert/i };

export function parseSpeedups(v) {
  if (!v || v === true) throw new Error('--speedup PART=FACTOR[,PART=FACTOR…] (e.g. gemm=1.3,comm=1.5)');
  return Object.fromEntries(String(v).split(',').map(x => {
    const [k, f] = x.split('='), n = Number(f);
    if (!k || !(n > 0)) throw new Error(`--speedup: "${x}" is not PART=FACTOR with a positive factor`);
    return [k.trim().toLowerCase(), n];
  }));
}

// job:NAME or pool:NAME → [type, NAME], split at the first colon only: a pool named after a model id (llama3:70b,
// meta.llama3-70b-instruct-v1:0) or a job name with a colon in it stays whole
const splitScope = scope => { const s = String(scope), i = s.indexOf(':'); return i < 0 ? [s, ''] : [s.slice(0, i), s.slice(i + 1)]; };

// The measured time split of a job's step or a pool's service time, in seconds
export function measure(store, scope, { from, to }) {
  const [type, name] = splitScope(scope);
  if (!name || !['job', 'pool'].includes(type)) throw new Error('scope is job:NAME or pool:NAME');
  const parts = {}, out = { scope, type, name, from, to };
  if (type === 'job') {
    const steps = safe(store, 'step', { from, to, where: s => s.job === name && Number.isFinite(s.durS) });
    if (!steps.length) throw new Error(`no steps for job ${name} in the window (data import kineto | step-log)`);
    out.samples = steps.length; out.unit = 'step';
    parts.compute = median(steps.map(s => s.computeS)); parts.comm = median(steps.map(s => s.commS)); parts.data = median(steps.map(s => s.dataS));
    const known = Object.values(parts).filter(Number.isFinite).reduce((a, b) => a + b, 0), total = median(steps.map(s => s.durS));
    if (!Number.isFinite(parts.compute)) parts.compute = Math.max(0, total - known);
    out.total = total;
  } else {
    const reqs = safe(store, 'request', { from, to, where: r => r.pool === name && r.stages && (Number.isFinite(r.stages.prefill) || Number.isFinite(r.stages.decode)) });
    if (!reqs.length) throw new Error(`no requests with prefill or decode stages for pool ${name} in the window (data import otlp-traces, then data requests)`);
    out.samples = reqs.length; out.unit = 'request (prefill + decode)';
    parts.prefill = median(reqs.map(r => r.stages.prefill)); parts.decode = median(reqs.map(r => r.stages.decode));
    out.total = Object.values(parts).filter(Number.isFinite).reduce((a, b) => a + b, 0);
  }
  for (const k of Object.keys(parts)) if (!Number.isFinite(parts[k]) || parts[k] < 0) delete parts[k];
  // the newest kernel profile of the job or pool splits compute (training) or both stages (serving) by kind of kernel
  const cats = safe(store, 'kernel', { to, where: k => k.job === name && k.level === 'category' && Number.isFinite(k.timeMs) });
  const newest = cats.reduce((a, k) => (!a || k.t > a.t ? k : a), null);
  if (newest) {
    const mine = cats.filter(k => k.profile === newest.profile), sum = mine.reduce((a, k) => a + k.timeMs, 0);
    out.profile = newest.profile; out.kernelShares = Object.fromEntries(mine.map(k => [k.name, k.timeMs / sum]));
  }
  out.parts = parts;
  out.gpus = gpusOf(store, type, name, to);
  return out;
}

// The GPUs the job or pool holds at `at`. A job's placements may be its attempts, "NAME#n" (fleetops goodput, the Philly
// adapter), while its steps carry NAME: both count, and only the newest record per pod (or per job, across attempts).
const baseJob = j => String(j).split('#')[0];
function gpusOf(store, type, name, at) {
  const live = safe(store, 'placement', { to: at }).filter(p => (p.start ?? p.t) <= at && (p.end == null || p.end > at) && (p.job === name || (type === 'job' && baseJob(p.job) === name) || p.pool === name));
  const latest = new Map(); for (const p of live) { const k = p.pod || baseJob(p.job); const q = latest.get(k); if (!q || q.t < p.t) latest.set(k, p); }
  const n = [...latest.values()].reduce((a, p) => a + (p.devices?.length || p.gpuCount || 0), 0);
  return n || undefined;
}

// Amdahl over the measured parts. Kernel kinds apply inside compute (training) or inside each stage (serving).
export function predict(m, speedups) {
  const used = new Set(), byPart = {};
  const kernelFactor = () => {
    if (!m.kernelShares) return null;
    let t = 0, any = false;
    for (const [cat, share] of Object.entries(m.kernelShares)) {
      const key = Object.keys(speedups).find(k => !['compute', 'comm', 'data', 'prefill', 'decode'].includes(k) && (cat.toLowerCase() === k || ALIASES[k]?.test(cat)));
      if (key) { used.add(key); any = true; t += share / speedups[key]; } else t += share;
    }
    return any ? t : null;
  };
  const kf = kernelFactor();
  let after = 0;
  for (const [part, s] of Object.entries(m.parts)) {
    let f = 1;
    if (speedups[part]) { f = 1 / speedups[part]; used.add(part); }
    else if (['compute', 'prefill', 'decode'].includes(part)) {
      if (speedups.compute) { f = 1 / speedups.compute; used.add('compute'); } else if (kf != null) f = kf;
    }
    byPart[part] = { before: s, after: s * f };
    after += s * f;
  }
  const unused = Object.keys(speedups).filter(k => !used.has(k));
  const before = Object.values(m.parts).reduce((a, b) => a + b, 0), ratio = before > 0 ? after / before : 1;
  return { before, after, ratio, saving: 1 - ratio, byPart, unused };
}

// Past predictions for the same kind of scope, verified: what share of the predicted saving they delivered
export function calibration(store, type, { keys } = {}) {
  const evs = safe(store, 'prediction', {});
  const pred = new Map(evs.filter(e => e.event === 'predicted').map(e => [e.id, e]));
  const done = evs.filter(e => e.event === 'verified' && pred.has(e.id) && pred.get(e.id).scope.startsWith(`${type}:`) && (!keys || Object.keys(pred.get(e.id).speedups || {}).some(k => keys.includes(k))));
  const rates = done.map(e => { const p = pred.get(e.id), predicted = 1 - p.ratio, observed = 1 - e.observedRatio; return predicted > 0 ? observed / predicted : undefined; }).filter(Number.isFinite);
  if (!rates.length) return { n: 0 };
  const sorted = [...rates].sort((a, b) => a - b);
  return { n: rates.length, realization: median(rates), low: sorted[0], high: sorted.at(-1) };
}

export function whatif(store, scope, speedups, { from, to = Math.floor(Date.now() / 1000), windowS = 6 * H, gpuHour, gpus } = {}) {
  const m = measure(store, scope, { from: from ?? to - windowS, to });
  const p = predict(m, speedups);
  if (p.unused.length === Object.keys(speedups).length) throw new Error(`nothing in ${scope} matches ${p.unused.join(', ')}: ${m.kernelShares ? `its profile has ${Object.keys(m.kernelShares).join(', ')}` : 'no kernel profile, so use compute='}; parts are ${Object.keys(m.parts).join(', ')}`);
  const g = gpus ?? m.gpus, cal = calibration(store, m.type, { keys: Object.keys(speedups) });
  const impact = g ? { gpus: g, gpuHoursPerMonth: +(g * MONTH_H * p.saving).toFixed(1), ...(gpuHour ? { usdPerMonth: +(g * MONTH_H * p.saving * gpuHour).toFixed(0) } : {}) } : null;
  const adjusted = cal.n ? { saving: p.saving * cal.realization, ...(impact ? { gpuHoursPerMonth: +(impact.gpuHoursPerMonth * cal.realization).toFixed(1), ...(impact.usdPerMonth != null ? { usdPerMonth: +(impact.usdPerMonth * cal.realization).toFixed(0) } : {}) } : {}) } : null;
  return { scope, speedups, measured: m, prediction: p, capacity: 1 / p.ratio, impact, calibration: cal, adjusted };
}

// Recorded predictions with a ship time: measure before and after, store the realized ratio
export function verify(store, { now = Math.floor(Date.now() / 1000), windowS = 6 * H, id } = {}) {
  const evs = safe(store, 'prediction', {}), verified = new Set(evs.filter(e => e.event === 'verified').map(e => e.id));
  const out = [];
  for (const p of evs.filter(e => e.event === 'predicted' && (!id || e.id === id) && !verified.has(e.id))) {
    const [, name] = splitScope(p.scope);
    const at = p.at ?? safe(store, 'change', { from: p.t, to: now, where: c => c.target === name }).sort((a, b) => a.t - b.t)[0]?.t;
    if (at == null) { out.push({ id: p.id, scope: p.scope, status: 'waiting', why: `no ship time: record with --at, or a change record for ${name} after the prediction` }); continue; }
    if (now < at + windowS) { out.push({ id: p.id, scope: p.scope, status: 'waiting', why: `the window after the change ends at ${at + windowS}` }); continue; }
    let before, after;
    try { before = measure(store, p.scope, { from: at - windowS, to: at - 1 }); after = measure(store, p.scope, { from: at, to: at + windowS }); } catch (e) { out.push({ id: p.id, scope: p.scope, status: 'waiting', why: e.message }); continue; }
    const tb = Object.values(before.parts).reduce((a, b) => a + b, 0), ta = Object.values(after.parts).reduce((a, b) => a + b, 0);
    const observedRatio = tb > 0 ? ta / tb : undefined;
    const rec = { t: now, id: p.id, event: 'verified', scope: p.scope, at, observedRatio, predictedRatio: p.ratio, realization: 1 - p.ratio > 0 && observedRatio != null ? (1 - observedRatio) / (1 - p.ratio) : undefined, samples: [before.samples, after.samples], source: 'whatif' };
    for (const k of Object.keys(rec)) if (rec[k] === undefined) delete rec[k];
    out.push({ ...rec, status: 'verified' });
  }
  return out;
}

export function predictionRecord(r, { id, t, at }) {
  const rec = { t, id, event: 'predicted', scope: r.scope, speedups: r.speedups, ratio: r.prediction.ratio, before: r.prediction.before, after: r.prediction.after, ...(r.measured.profile ? { profile: r.measured.profile } : {}), ...(at != null ? { at } : {}), source: 'whatif' };
  return rec;
}
