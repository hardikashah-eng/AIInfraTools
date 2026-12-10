/* Suggestions for the Inference Sizer and FleetScope pages: the changes that would change the answer, shown next to it.
   forSizer re-plans the same request with one change at a time (weight and KV precision, speculative decoding, prefix
   caching, a shorter context) and keeps the ones that need fewer GPUs. forFleet reads a FleetScope run's first
   bottleneck and cache numbers and proposes what-ifs the page's Ask box can run in one click.
   Both are models: `aiinfra assess` on real traces, then fleetops shadow, check them. */
(function (root) {
  'use strict';
  // speculative decoding: k drafted tokens verified in one step, E accepted per step at acceptance a. A memory-bound
  // step barely grows with k+1 tokens; a compute-bound one grows with them (same model as harness-ledger advise).
  function specFactor(st, opt) {
    const a = (opt && opt.accept) || 0.7, k = (opt && opt.tokens) || 3;
    const E = (1 - Math.pow(a, k + 1)) / (1 - a), base = Math.max(st.tm, st.tc) + st.comm + st.ovh;
    const t = Math.max(st.tm * 1.05, st.tc * (k + 1)) + st.comm + st.ovh + 0.05 * Math.max(st.tm, st.tc);
    return { E: E, factor: t / E / base };
  }
  const HOURS = 730;
  const gpusOf = r => (r && r.chosen ? r.chosen.provGPUs : null);

  function forSizer(s, r, M) {
    const base = gpusOf(r), out = [];
    const tryIt = (id, title, patch, extra) => {
      let r2; try { r2 = M.plan(Object.assign({}, s, patch), { noSens: true }); } catch (e) { return; }
      const g = gpusOf(r2);
      if (g == null || (base != null && g >= base)) return;
      out.push(Object.assign({ id: id, title: title, before: base, after: g, saved: base != null ? base - g : null,
        costBefore: base != null && s.price ? base * s.price * HOURS : null, costAfter: s.price ? g * s.price * HOURS : null }, extra));
    };
    const wprec = s.wprec || 'bf16';
    if (wprec === 'bf16' && s.tfFp8) tryIt('fp8-weights', 'FP8 weights', { wprec: 'fp8' }, { risk: 'quality', how: 'vLLM --quantization fp8, or an FP8 checkpoint' });
    if (wprec !== 'fp4' && s.tfFp4) tryIt('fp4-weights', 'FP4 weights (NVFP4/MXFP4)', { wprec: 'fp4' }, { risk: 'quality', how: 'an NVFP4 or MXFP4 checkpoint' });
    if (s.kvprec === 'bf16') tryIt('fp8-kv', 'FP8 KV cache', { kvprec: 'fp8' }, { risk: 'quality', how: 'vLLM --kv-cache-dtype fp8' });
    // speculative decoding on the layout the plan chose, at its operating batch
    const best = r && r.agg && r.agg.best;
    if (best && best.c && best.Bop) {
      try {
        const md = M.derive(s), st = M.decodeStep(s, md, best.c, Math.max(1, Math.round(best.Bop / (best.c.pp || 1)))), sf = specFactor(st);
        if (sf.factor < 0.95) tryIt('spec-decode', 'Speculative decoding (3 drafted tokens, 70% acceptance assumed)', { tpot: s.tpot / sf.factor },
          { risk: 'none', how: 'vLLM --speculative-config (MTP heads where the model has them, else a draft model)', note: `about ${Math.round(100 * (1 - sf.factor))}% faster tokens at this batch` });
      } catch (e) { /* layout without a decode step: skip */ }
    }
    if ((s.prefixHit || 0) < 50 && s.avgIn >= 2000) tryIt('prefix-cache', 'Half of each prompt served from the prefix cache (shared system prompts, agent sessions)', { prefixHit: 50 },
      { risk: 'none', how: 'stable prompt prefixes, prefix caching on, prefix-aware routing', note: 'measure your real hit rate: aiinfra assess traces/' });
    const need = (s.peakIn || 0) + (s.peakOut || 0);
    if (need > 0 && s.ctx > 2 * need) { let c = 4096; while (c < need * 1.25) c *= 2; if (c < s.ctx) tryIt('context', `Serve a ${c >= 1024 ? Math.round(c / 1024) + 'K' : c} context instead of ${Math.round(s.ctx / 1024)}K (your peak request is ${Math.round(need / 1024)}K)`, { ctx: c }, { risk: 'none', how: 'vLLM --max-model-len' }); }
    return out.sort((a, b) => (b.saved || 0) - (a.saved || 0));
  }

  // FleetScope: from a run's summary (first bottleneck, cache locality, speculative decoding) to what-ifs for its Ask box.
  // Titles are short (the tile sits next to the bottleneck, which names the pool); the Ask phrase names it.
  function forFleet(sum) {
    const out = [], bf = sum && sum.bottleneck && sum.bottleneck.first, add = (id, title, why, ask) => out.push({ id: id, title: title, why: why, ask: ask || null });
    if (bf) {
      const nm = bf.name;
      if (bf.kind === 'kv') { add('kv-routing', 'Route sessions to the replica that holds their prefix', `${nm}: KV cache full; reuse cuts what each session holds`, 'Turn on KV-aware routing'); add('kv-more', 'Add 2 instances', 'more KV memory in total', `Add 2 instances to ${nm}`); }
      if (bf.kind === 'compute') { add('compute-more', 'Add 2 instances', `${nm}: compute saturated`, `Add 2 instances to ${nm}`); add('compute-gpu', 'Move to B200', 'more FLOPS per instance', `What if ${nm} moves to B200?`); }
      if (bf.kind === 'tpot') { add('tpot-spec', 'Speculative decoding', `${nm}: decode batches too large for the TPOT target`, 'Turn on speculative decoding'); add('tpot-more', 'Add 2 instances', 'smaller decode batches each', `Add 2 instances to ${nm}`); }
      if (bf.kind === 'queue') add('queue-more', 'Add 2 instances', `${nm}: requests queue`, `Add 2 instances to ${nm}`);
      if (bf.kind === 'cold') add('cold-warm', 'Keep warm capacity', 'requests wait on cold starts: a higher minimum, or weights cached on local NVMe', null);
      if (bf.kind === 'link' || bf.kind === 'linkdown') add('link', 'Relieve the link', 'link saturated: send less traffic across it, or raise its bandwidth', null);
      if (bf.kind === 'down') add('down', 'Capacity for the outage', `${nm} lost instances: spare instances elsewhere carry it`, null);
    }
    const loc = sum && sum.locality;
    if (loc && (loc.misses || loc.hits) && loc.cachedShare < 0.5 && !out.some(x => x.id === 'kv-routing')) add('cache-routing', 'Route sessions to the replica that holds their prefix', `only ${Math.round(100 * loc.cachedShare)}% of prompt tokens came from cache`, 'Turn on KV-aware routing');
    if (!sum || !sum.spec) { if (bf && bf.kind !== 'tpot' && sum && sum.tpotP99 && !out.some(x => x.id === 'tpot-spec')) add('spec', 'Speculative decoding', 'faster tokens at the same GPUs', 'Turn on speculative decoding'); }
    return out.slice(0, 4);
  }

  const api = { forSizer: forSizer, forFleet: forFleet, specFactor: specFactor };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.SizerSuggest = api;
})(this);
