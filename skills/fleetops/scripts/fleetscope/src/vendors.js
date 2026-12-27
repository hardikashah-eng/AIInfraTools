/* FleetScope vendors: replay one trace on the same fleet built from each vendor's chip, and compare cost and latency.
   For every candidate chip, the chosen pools take that chip (GPUs per instance re-derived the way the engine does for
   a pool left on auto), the identical traffic is replayed through the simulator, and the rows are ranked by $ per
   million output tokens among the chips that meet the SLO attainment target. Two things can be held constant:
     slo   (default) each chip's pools are sized to the smallest fleet that meets the target on this trace
     gpus  each pool keeps its GPU count (instances × GPUs per instance), whatever the chip does with it
   Figures come from the shared accelerator registry (inference-sizer/src/accelerators.js): spec-sheet, or estimated
   where the registry marks them so. Prices are the registry's placeholders unless overridden. Uncalibrated, except a
   pool left on the chip it was calibrated on. Used by `fleetscope vendors`; docs/VENDORS.md. */
(function (root) {
  'use strict';
  const node = typeof module !== 'undefined' && module.exports;
  const E = node ? require('./engine.js') : root.FleetEngine;
  const REG = node ? require('../../inference-sizer/src/accelerators.js') : root.AIInfraAccelerators;
  const clone = o => JSON.parse(JSON.stringify(o));
  const pctOf = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))] : NaN);

  // One chip per vendor when none is named: the current 8-GPU part each vendor ships in volume. B200 and MI355X are the
  // same generation (HBM3e, FP4); Gaudi 3 is Intel's shipping accelerator (Crescent Island has no datasheet yet, so all
  // its performance figures are assumed). A vendor added to the registry later falls back to its first spec-sheet chip.
  const REPRESENTATIVE = { NVIDIA: 'B200', AMD: 'MI355X', Intel: 'Gaudi3' };
  const HOLDS = ['slo', 'gpus'];

  const entryOf = key => REG.ACCELERATORS.find(a => (a.short || a.id) === key) || null;
  // A FleetScope GPU key from a key or registry id, any case. Throws with the reason when FleetScope can't simulate it.
  function resolveChip(name) {
    const s = String(name || '').trim().toLowerCase();
    const a = REG.ACCELERATORS.find(x => x.id.toLowerCase() === s || (x.short && x.short.toLowerCase() === s));
    if (!a) throw new Error(`Unknown chip "${name}". Chips: ${Object.keys(E.GPUS).join(', ')}`);
    const key = a.short || a.id;
    if (!E.GPUS[key]) throw new Error(`${a.label} is in the accelerator registry, but FleetScope cannot simulate it: the registry gives it no board power (tdpW), which FleetScope's GPU table needs.`);
    return key;
  }
  // Chips in the registry that FleetScope's GPU table leaves out, and why
  function unsupported() {
    return REG.ACCELERATORS.filter(a => !E.GPUS[a.short || a.id]).map(a => ({ id: a.short || a.id, vendor: a.vendor, why: 'no board power (tdpW) in the registry' }));
  }
  function chipInfo(key) {
    const a = entryOf(key), G = E.GPUS[key];
    return { chip: key, label: a.label, vendor: a.vendor, vendorKey: a.vendorKey, kind: a.kind, figures: a.estimated ? 'estimated' : 'spec-sheet',
      estimated: a.estimated ? { basis: a.estimated.basis, assumed: a.estimated.assumed, note: a.estimated.note } : null, source: a.source,
      hbmGB: G.hbm, hbmTBs: G.bw, tfBf16: G.bf16, tfFp8: G.fp8 };
  }
  // The graph's own chips on the chosen pools, then one per vendor in FleetScope's GPU table not already there
  function defaultChips(graph, poolIds) {
    const own = [];
    for (const n of graph.nodes) if (n.type === 'pool' && (!poolIds || poolIds.includes(n.id)) && E.GPUS[n.cfg.gpu] && !own.includes(n.cfg.gpu)) own.push(n.cfg.gpu);
    const out = own.slice(), vendors = new Set(own.map(k => entryOf(k).vendor));
    const keys = Object.keys(E.GPUS);
    for (const v of [...new Set(keys.map(k => entryOf(k).vendor))]) {
      if (vendors.has(v)) { const rep = REPRESENTATIVE[v]; if (rep && E.GPUS[rep] && !out.includes(rep)) out.push(rep); continue; }
      const rep = REPRESENTATIVE[v] && E.GPUS[REPRESENTATIVE[v]] ? REPRESENTATIVE[v] : keys.find(k => entryOf(k).vendor === v && !entryOf(k).estimated) || keys.find(k => entryOf(k).vendor === v);
      out.push(rep);
    }
    return out;
  }
  // Pool ids from ids or names; all pools when none are given
  function resolvePools(graph, names) {
    const pools = graph.nodes.filter(n => n.type === 'pool');
    if (!names || !names.length) return pools.map(n => n.id);
    return names.map(x => {
      const n = pools.find(p => p.id === x || p.cfg.name === x);
      if (!n) throw new Error(`No pool "${x}". Pools: ${pools.map(p => `${p.id} (${p.cfg.name})`).join(', ')}`);
      return n.id;
    });
  }

  // The compiled spec with `chip` on the chosen pools (null: the pools as drawn). A pool already on the chip keeps its
  // GPUs per instance and its calibration. A swapped pool gets the engine's auto GPUs per instance for the new chip, loses
  // its prefill and decode multipliers (they were measured on the old chip) but keeps its fixed first-token overhead
  // (gateway and network, no GPU), and keeps its GPU count: instances × old GPUs per instance ÷ new. A pool name that
  // names the old chip ("On-prem H100") is renamed, so a bottleneck is reported on the chip that has it.
  function swapSpec(spec0, chip, ids) {
    const spec = clone(spec0);
    for (const p of spec.pools) {
      p.swapped = false;
      if (!ids.includes(p.id) || !chip || p.gpu === chip) continue;
      const tpOld = E.profile(p.gpu, spec.model, p.tp).tp, tpNew = E.profile(chip, spec.model, 0).tp, r = tpOld / tpNew;
      Object.assign(p, { name: String(p.name).replace(new RegExp('\\b' + p.gpu + '\\b'), chip), gpu: chip, tp: tpNew, calib: null, swapped: true });
      if (p.auto) { p.min = Math.round(p.min * r); p.max = Math.max(1, p.min, Math.round(p.max * r)); }
      else p.min = p.max = p.min > 0 ? Math.max(1, Math.round(p.min * r)) : 0;
    }
    return spec;
  }
  // Every chosen pool's instance counts times f (fixed size, min and max), as the engine's scaleFleet does for all pools
  function scaleSpec(spec, f, ids) {
    const s = clone(spec);
    for (const p of s.pools) {
      if (!ids.includes(p.id)) continue;
      if (!p.auto) p.min = p.max = Math.max(1, Math.round(p.min * f));
      else { p.min = Math.round(p.min * f); p.max = Math.max(1, p.min, Math.round(p.max * f)); }
    }
    return s;
  }
  // The smallest scale of the chosen pools (lo to hi times the GPU-equivalent fleet, geometric bisection) that meets the
  // target. Fleets that round to the same instance counts are simulated once.
  function sizeToSlo(spec, ids, o) {
    const seen = new Map();
    const run = f => {
      const s = scaleSpec(spec, f, ids), key = s.pools.map(p => p.min + '-' + p.max).join(',');
      if (!seen.has(key)) seen.set(key, { spec: s, R: E.simulate(s) });
      return Object.assign({ factor: f }, seen.get(key));
    };
    let hiRun = run(o.hi);
    if (!(hiRun.R.summary.slo >= o.target)) return Object.assign(hiRun, { meets: false, runs: seen.size });
    const loRun = run(o.lo);
    if (loRun.R.summary.slo >= o.target) return Object.assign(loRun, { meets: true, runs: seen.size });
    let lo = o.lo, hi = o.hi;
    for (let i = 0; i < o.iters; i++) {
      const mid = Math.sqrt(lo * hi), r = run(mid);
      if (r.R.summary.slo >= o.target) { hi = mid; hiRun = r; } else lo = mid;
    }
    return Object.assign(hiRun, { meets: true, runs: seen.size });
  }

  // What one run gives: latency, throughput, GPUs and cost. prices: { chip: $/GPU-hour } overrides the placeholders.
  function measure(R, spec, prices) {
    const s = R.summary, hrs = Math.max(1, s.duration) / 3600;
    const tpot = R.reqs.filter(r => isFinite(r.tFinish) && r.osl > 1).map(r => r.tpot).sort((a, b) => a - b);
    let gpuCost = 0, gpuHours = 0;
    for (const p of R.pools) {
      const gs = R.series.gpus[p.id].reduce((a, b) => a + b, 0) / 3600;
      gpuHours += gs;
      gpuCost += gs * (prices && prices[p.gpu] != null ? prices[p.gpu] : p.price);
    }
    const cost = gpuCost + s.egress;
    const b = s.bottleneck && s.bottleneck.first;
    return { slo: s.slo, ttftP50: s.ttftP50, ttftP99: s.ttftP99, tpotP50: pctOf(tpot, 0.5), tpotP99: s.tpotP99,
      outTokPerS: s.outTokens / Math.max(1, s.duration), reqPerS: s.completed / Math.max(1, s.duration), requests: s.requests, completed: s.completed, rejected: s.rejected, lost: s.lost,
      peakGpus: s.peakGpus, gpuHours, costPerHr: cost / hrs, costPerMTok: s.outTokens ? cost / (s.outTokens / 1e6) : NaN,
      bottleneck: b ? { at: b.t, where: b.name, what: b.label } : null, warnings: E.lintSpec(spec).map(x => x.msg) };
  }
  const poolsOf = (spec, ids) => spec.pools.filter(p => ids.includes(p.id)).map(p => ({ id: p.id, name: p.name, gpu: p.gpu, gpusPerInstance: E.profile(p.gpu, spec.model, p.tp).tp,
    auto: p.auto, min: p.min, max: p.max, swapped: !!p.swapped, calibrated: !!p.calib }));

  // graph: a FleetScope graph. opt: { chips, hold, target, pools, prices, traceLookup, lo, hi, iters }
  function compareVendors(graph, opt) {
    opt = Object.assign({ hold: 'slo', target: 0.95, lo: 0.125, hi: 8, iters: 6 }, opt || {});
    if (!HOLDS.includes(opt.hold)) throw new Error(`--hold is ${HOLDS.join(' or ')}, not "${opt.hold}"`);
    if (!(opt.target > 0 && opt.target <= 1)) throw new Error(`The SLO attainment target is a share between 0 and 1, not ${opt.target}`);
    const ids = resolvePools(graph, opt.pools);
    if (!ids.length) throw new Error('The graph has no GPU pool to put the chips on.');
    const chips = [...new Set((opt.chips && opt.chips.length ? opt.chips : defaultChips(graph, ids)).map(resolveChip))];
    const prices = {};
    for (const [k, v] of Object.entries(opt.prices || {})) {
      if (!(v >= 0)) throw new Error(`The price for ${k} is not a number of dollars per GPU-hour`);
      prices[resolveChip(k)] = +v;
    }
    const lookup = opt.traceLookup || ((k, s) => E.scaleTrace(E.genTrace(k === 'uploaded' || k === 'live' ? 'chat' : k, 7), s || 1, 7));
    const c = E.compileGraph(graph, lookup);
    if (c.errors.length) throw new Error('The graph cannot run: ' + c.errors.map(e => e.msg).join('; '));
    const drawn = [...new Set(c.spec.pools.filter(p => ids.includes(p.id)).map(p => p.gpu))];
    // a graph with several chips on the chosen pools also gets a row for the chips as drawn
    const cands = (drawn.length > 1 ? [null] : []).concat(chips);
    const rows = cands.map(chip => {
      const spec = swapSpec(c.spec, chip, ids);
      const sized = opt.hold === 'slo' ? sizeToSlo(spec, ids, opt) : null;
      const runSpec = sized ? sized.spec : spec, R = sized ? sized.R : E.simulate(spec);
      const info = chip ? chipInfo(chip) : { chip: 'as drawn', label: 'As drawn: ' + drawn.join(' + '), vendor: [...new Set(drawn.map(k => entryOf(k).vendor))].join(' + '), vendorKey: null, kind: null,
        figures: drawn.some(k => entryOf(k).estimated) ? 'estimated' : 'spec-sheet', estimated: null, source: null };
      const pools = poolsOf(runSpec, ids), cal = pools.filter(p => p.calibrated).length;
      if (cal) info.figures = cal === pools.length ? 'calibrated' : info.figures + ', partly calibrated';
      const m = measure(R, runSpec, prices);
      const price = chip ? (prices[chip] != null ? { override: prices[chip] } : { onprem: E.GPUS[chip].onprem, rent: E.GPUS[chip].rent }) : null;
      return Object.assign(info, { drawn: !chip || (drawn.length === 1 && drawn[0] === chip), pools, factor: sized ? sized.factor : 1, simulations: sized ? sized.runs : 1,
        meets: m.slo >= opt.target, price }, m);
    });
    const byCost = (a, b) => (isFinite(a.costPerMTok) ? a.costPerMTok : Infinity) - (isFinite(b.costPerMTok) ? b.costPerMTok : Infinity) || a.costPerHr - b.costPerHr;
    const ok = rows.filter(r => r.meets).sort(byCost), rest = rows.filter(r => !r.meets).sort((a, b) => (b.slo || 0) - (a.slo || 0) || byCost(a, b));
    const ranked = ok.concat(rest);
    ranked.forEach((r, i) => { r.rank = i + 1; });
    const pick = ok[0] || null;
    return { hold: opt.hold, target: opt.target, slo: { ttft: c.spec.slo.ttft, tpot: c.spec.slo.tpot }, model: c.spec.model.label || c.spec.model.key, pools: ids, seed: c.spec.seed,
      chips, rows: ranked, pick: pick ? pick.chip : null, unsupported: unsupported(), prices, uncalibrated: true };
  }

  // The graph with one row's chip and fleet applied to its pools (for writing the pick out). A swapped pool takes the
  // new name, chip and GPUs per instance, and its prefill and decode multipliers are reset.
  function applyRow(graph, row) {
    const g = clone(graph);
    for (const p of row.pools) {
      const n = g.nodes.find(x => x.id === p.id);
      if (p.swapped) Object.assign(n.cfg, { name: p.name, gpu: p.gpu, tp: p.gpusPerInstance, calibPrefill: 1, calibDecode: 1 });
      if (n.cfg.autoscale) Object.assign(n.cfg, { min: p.min, max: p.max });
      else n.cfg.instances = p.min;
    }
    return g;
  }

  const api = { compareVendors, applyRow, defaultChips, resolveChip, chipInfo, unsupported, swapSpec, REPRESENTATIVE };
  if (node) module.exports = api;
  else root.FleetVendors = api;
})(typeof window !== 'undefined' ? window : this);
