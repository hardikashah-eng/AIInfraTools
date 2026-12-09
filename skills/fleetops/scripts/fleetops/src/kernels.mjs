// fleetops kernels: where a profile's GPU time goes (TraceLens), what is worth optimizing, and what the fleet says about
// it: the node and GPUs it ran on, their clocks against the fleet's, faults, and the versions installed. Two profiles
// compared (the same job on two nodes, or before and after an upgrade) are attributed to a cause: GPU clocks, one kind
// of kernel (with the version changes between them), exposed communication, or the host.
const safe = (store, kind, opts) => { try { return store.query(kind, opts); } catch { return []; } };
const median = xs => { const v = xs.filter(Number.isFinite).sort((a, b) => a - b); return v.length ? (v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2) : undefined; };
const pctOf = (a, b) => (b > 0 ? (100 * a) / b : undefined);

export function profiles(store) {
  const by = new Map();
  for (const r of safe(store, 'kernel', {})) {
    if (!by.has(r.profile)) by.set(r.profile, { profile: r.profile, t: r.t, job: r.job, node: r.node, gpu: r.gpu, records: 0 });
    by.get(r.profile).records++;
  }
  return [...by.values()].sort((a, b) => (a.t ?? 0) - (b.t ?? 0));
}

function load(store, profile) {
  const recs = safe(store, 'kernel', { where: r => r.profile === profile });
  if (!recs.length) throw new Error(`no kernel records for profile "${profile}" (fleetops data import tracelens …)`);
  const head = recs[0], lv = l => recs.filter(r => r.level === l);
  const timeline = Object.fromEntries(lv('timeline').map(r => [r.name, r]));
  const total = timeline.total_time?.timeMs ?? lv('category').reduce((a, r) => a + (r.timeMs || 0), 0);
  return { profile, t: head.t, job: head.job, node: head.node, gpu: head.gpu, rank: head.rank, total, timeline,
    categories: lv('category').sort((a, b) => (b.timeMs ?? 0) - (a.timeMs ?? 0)), ops: lv('op'), kernels: lv('kernel'), roofline: lv('roofline'), collectives: lv('collective').sort((a, b) => (b.timeMs ?? 0) - (a.timeMs ?? 0)) };
}

// The fleet around a profile: its nodes and GPUs (from the profile, or the job's placements at the time), their
// device samples against same-SKU peers, hard log lines, and installed versions.
export function fleetContext(store, p, { windowS = 900 } = {}) {
  const t = p.t, nodes = new Set(p.node ? [p.node] : []), gpus = new Set(p.node && p.gpu != null ? [`${p.node}/${p.gpu}`] : []);
  if (!nodes.size && p.job && t != null) {
    for (const pl of safe(store, 'placement', { to: t, where: r => r.job === p.job })) {
      if ((pl.start != null && pl.start > t) || (pl.end != null && pl.end < t)) continue;
      if (pl.node) nodes.add(pl.node);
      for (const d of pl.devices || []) { nodes.add(d.node); if (d.gpu != null) gpus.add(`${d.node}/${d.gpu}`); }
    }
  }
  const ctx = { nodes: [...nodes].sort(), gpus: [...gpus].sort() };
  if (t == null || !nodes.size) return ctx;
  const mine = d => nodes.has(d.node) && (!gpus.size || gpus.has(`${d.node}/${d.gpu}`));
  const dev = safe(store, 'device', { from: t - windowS, to: t + windowS });
  const own = dev.filter(mine), sku = own.find(d => d.sku)?.sku;
  const peers = dev.filter(d => !nodes.has(d.node) && (!sku || d.sku === sku));
  Object.assign(ctx, { sku, clockMHz: median(own.map(d => d.clockMHz)), fleetClockMHz: median(peers.map(d => d.clockMHz)), tempC: Math.max(-Infinity, ...own.map(d => d.tempC).filter(Number.isFinite)),
    throttled: own.some(d => d.throttle || d.powerBrake), faults: [...new Set(own.flatMap(d => d.faults || []))].sort() });
  if (!Number.isFinite(ctx.tempC)) delete ctx.tempC;
  ctx.logs = safe(store, 'log', { from: t - 3600, to: t + 600, where: l => nodes.has(l.node) && l.severity === 'hard' }).map(l => ({ t: l.t, node: l.node, code: l.code, class: l.class }));
  const inv = new Map();
  for (const r of safe(store, 'inventory', { to: t, where: r => nodes.has(r.node) && r.versions })) { const q = inv.get(r.node); if (!q || q.t < r.t) inv.set(r.node, r); }
  ctx.versions = Object.fromEntries([...inv.values()].map(r => [r.node, r.versions]));
  for (const k of Object.keys(ctx)) if (ctx[k] === undefined) delete ctx[k];
  return ctx;
}

const tl = (p, k) => p.timeline[k]?.timeMs;
const share = (p, k) => p.timeline[k]?.pct ?? pctOf(tl(p, k) ?? 0, p.total);

export function kernelReport(store, profile, { top = 5 } = {}) {
  const p = load(store, profile), ctx = fleetContext(store, p), findings = [];
  const idle = share(p, 'idle_time'), comm = share(p, 'exposed_comm_time'), memcpy = share(p, 'exposed_memcpy_time');
  if (idle > 15) findings.push({ kind: 'host', ms: tl(p, 'idle_time'), what: `the GPU is idle ${idle.toFixed(0)}% of the profile`, do: 'look at the host side: data loading, kernel-launch overhead (CUDA or HIP graphs), CPU contention and synchronization' });
  if (comm > 10) findings.push({ kind: 'communication', ms: tl(p, 'exposed_comm_time'), what: `${comm.toFixed(0)}% of the time is communication not hidden behind compute`, do: `overlap it (bucket sizes, async collectives) and check the links of ${ctx.nodes?.join(', ') || 'its nodes'} (fleetops impact NODE)` });
  if (memcpy > 5) findings.push({ kind: 'memcpy', ms: tl(p, 'exposed_memcpy_time'), what: `${memcpy.toFixed(0)}% of the time is exposed memory copies`, do: 'pin host memory, copy asynchronously, and keep tensors on the device' });
  // kernel headroom: time × (1 − % of roofline), for ops that are a real share of the profile
  const headroom = p.roofline.filter(r => Number.isFinite(r.rooflinePct) && Number.isFinite(r.timeMs)).map(r => ({ ...r, recoverMs: r.timeMs * Math.max(0, 1 - r.rooflinePct / 100) }))
    .filter(r => p.total > 0 && r.recoverMs / p.total > 0.03).sort((a, b) => b.recoverMs - a.recoverMs).slice(0, top);
  for (const r of headroom) findings.push({ kind: 'kernel', ms: r.recoverMs, what: `${r.sheet}${r.args ? ` ${r.args}` : ''} (${r.name}) runs at ${r.rooflinePct.toFixed(0)}% of roofline over ${r.timeMs.toFixed(1)} ms, ${pctOf(r.timeMs, p.total).toFixed(0)}% of the profile`, do: `up to ${r.recoverMs.toFixed(1)} ms recoverable: tune or replace the kernel (a tuned GEMM library, a fused or FlashAttention kernel, a better dtype)` });
  if (ctx.clockMHz && ctx.fleetClockMHz && ctx.clockMHz < 0.85 * ctx.fleetClockMHz) {
    findings.push({ kind: 'hardware', ms: p.total * (1 - ctx.clockMHz / ctx.fleetClockMHz), what: `its GPUs ran at ${Math.round(ctx.clockMHz)} MHz against ${Math.round(ctx.fleetClockMHz)} MHz on other ${ctx.sku || ''} GPUs${ctx.throttled ? ', throttled' : ''}${ctx.tempC ? `, up to ${Math.round(ctx.tempC)} °C` : ''}`.replace('  ', ' '), do: `the kernels are fine; ${ctx.nodes.join(', ')} is slow: check cooling and power caps (gpu-health analyze), and profile again on a healthy node before tuning` });
  }
  if ((ctx.faults || []).length || (ctx.logs || []).length) findings.push({ kind: 'hardware', ms: 0, what: `fault evidence on ${ctx.nodes.join(', ')}: ${[...(ctx.faults || []), ...(ctx.logs || []).map(l => l.code)].slice(0, 5).join(', ')}`, do: 'fleetops impact NODE before trusting this profile' });
  findings.sort((a, b) => (b.ms || 0) - (a.ms || 0));
  return { ...p, context: ctx, findings };
}

// Two profiles: what grew, and why
export function compareProfiles(store, a, b, { min = 0.03 } = {}) {
  const A = load(store, a), B = load(store, b), cA = fleetContext(store, A), cB = fleetContext(store, B);
  const delta = (x, y) => ({ a: x, b: y, ms: (y ?? 0) - (x ?? 0), ratio: x > 0 && y != null ? y / x : undefined });
  const timeline = Object.fromEntries([...new Set([...Object.keys(A.timeline), ...Object.keys(B.timeline)])].map(k => [k, delta(tl(A, k), tl(B, k))]));
  const names = [...new Set([...A.categories, ...B.categories].map(r => r.name))];
  const ms = (P, n) => P.categories.find(r => r.name === n)?.timeMs;
  const categories = names.map(n => ({ name: n, ...delta(ms(A, n), ms(B, n)) })).sort((x, y) => Math.abs(y.ms) - Math.abs(x.ms));
  const totalDelta = (B.total ?? 0) - (A.total ?? 0), causes = [];
  const big = categories.filter(c => (c.a ?? 0) > min * A.total && Number.isFinite(c.ratio));
  const med = median(big.map(c => c.ratio));
  const clockRatio = cA.clockMHz && cB.clockMHz ? cA.clockMHz / cB.clockMHz : undefined;
  const uniform = big.length >= 2 && med > 1.05 && big.every(c => Math.abs(c.ratio - med) < 0.08);
  if (uniform) {
    const ms2 = big.reduce((s, c) => s + c.ms, 0);
    if (clockRatio && Math.abs(clockRatio - med) < 0.1) causes.push({ kind: 'hardware', ms: ms2, what: `every kind of kernel is ${((med - 1) * 100).toFixed(0)}% slower, as the GPU clock is (${Math.round(cA.clockMHz)} → ${Math.round(cB.clockMHz)} MHz)`, do: `the GPUs of ${cB.nodes?.join(', ') || b}, not the code: check cooling, power caps and clocks (gpu-health analyze)` });
    else causes.push({ kind: 'uniform', ms: ms2, what: `every kind of kernel is ${((med - 1) * 100).toFixed(0)}% slower`, do: 'a slower GPU, a lower clock or power cap, or a different SKU: compare the two nodes\' GPUs' + (clockRatio ? '' : ' (no clock samples to tell)') });
  } else {
    const slower = big.filter(c => c.ratio > 1.15 && c.ms > min * A.total);
    if (slower.length) {
      const changed = versionDiff(cA.versions, cB.versions), between = A.t != null && B.t != null ? safe(store, 'change', { from: Math.min(A.t, B.t), to: Math.max(A.t, B.t), where: c => [...(cA.nodes || []), ...(cB.nodes || [])].includes(c.target) || ['driver', 'firmware', 'model', 'deploy', 'config'].includes(c.kind) }) : [];
      const why = [...changed.map(d => `${d.what} ${d.from ?? '–'} → ${d.to ?? '–'}`), ...between.slice(0, 3).map(c => `${c.kind} ${c.target}${c.summary ? `: ${c.summary}` : ''}`)];
      for (const c of slower) causes.push({ kind: 'kernel', ms: c.ms, what: `${c.name} kernels ${((c.ratio - 1) * 100).toFixed(0)}% slower (${c.a.toFixed(1)} → ${c.b.toFixed(1)} ms) while the rest held`, do: why.length ? `a regression in ${c.name} kernels; between the two: ${why.join('; ')}` : `a regression in ${c.name} kernels: compare their kernel names and shapes (TraceLens_compare_perf_reports_pytorch)` });
    }
  }
  const comm = timeline.exposed_comm_time, idle = timeline.idle_time;
  if (comm && comm.ms > min * A.total) causes.push({ kind: 'communication', ms: comm.ms, what: `exposed communication grew ${comm.ms.toFixed(1)} ms`, do: `the fabric or topology of ${cB.nodes?.join(', ') || b}: fleetops impact NODE shows its links; check the placement (same leaf?)` });
  if (idle && idle.ms > min * A.total) causes.push({ kind: 'host', ms: idle.ms, what: `GPU idle time grew ${idle.ms.toFixed(1)} ms`, do: 'the host side: data loading, CPU contention, launch overhead or synchronization' });
  causes.sort((x, y) => y.ms - x.ms);
  return { a: { profile: a, t: A.t, job: A.job, total: A.total, context: cA }, b: { profile: b, t: B.t, job: B.job, total: B.total, context: cB }, totalDelta, timeline, categories, causes };
}

function versionDiff(va = {}, vb = {}) {
  const pick = v => Object.values(v)[0] || {};
  const x = pick(va), y = pick(vb), out = [];
  for (const k of [...new Set([...Object.keys(x), ...Object.keys(y)])].sort()) if (String(x[k]) !== String(y[k])) out.push({ what: k, from: x[k], to: y[k] });
  return out;
}
