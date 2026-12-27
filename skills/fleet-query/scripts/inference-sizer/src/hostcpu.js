/* Host CPUs for a plan: cores and host memory per serving instance (front end, tokenizer, scheduler, one process per
   GPU, media loading, CPU KV tier), hosts per pool, the CPU:accelerator ratio, and when the CPU limits the plan. Also a
   CPU-only estimate: src/model.js's roofline with one socket in place of a GPU. Method: docs/HOST-CPU.md. */
(function (root) {
  'use strict';
  const node = typeof module !== 'undefined' && module.exports;
  const REG = node ? require('./accelerators.js') : root.AIInfraAccelerators;
  const Model = node ? require('./model.js') : root.SizerModel;

  // Coefficients: each names its source or says "assumed" (a knob); docs/HOST-CPU.md has the derivations.
  const SETTINGS = {
    hostCpu: '',            // HOST_CPUS id; '' = the chip's platform (HOST_PLATFORMS), else none named
    hostSockets: 0,         // 0 = platform, else 2 (assumed)
    gpusPerHost: 0,         // 0 = platform, else min(domain, 8) (assumed)
    hostMemGB: 0,           // 0 = platform figure, else not checked
    workerCoresPerGpu: 1,   // vLLM: "2 + N physical cores", A + DP + N + 1 with DP (docs.vllm.ai configuration/optimization)
    tokPerCoreS: 80000,     // HF tokenizers, one core: arXiv 2603.02597 Table 1
    reqCpuMs: 2,            // assumed: HTTP, chat template, JSON, admission per request
    streamCpuUs: 30,        // assumed: detokenization, output processing, SSE chunk per output token
    apiUtilMax: 0.7,        // assumed: busiest share of one API server process
    mmItemsPerReq: 0,       // images per request
    mmItemsPerCoreS: 40,    // assumed: ~1 MP images decoded and resized per core-second
    sysCoresPerHost: 4,     // assumed: OS, kubelet, exporters, NIC interrupts
    floorCoresPerGpu: 4,    // arXiv 2603.22774 §II-B: "below 4–8 cores per GPU risk measurable slowdown"
    procMemGB: 4,           // assumed: resident memory per vLLM process
    sysMemGB: 64,           // assumed: OS and headroom per host
    weightStage: 1,         // assumed: share of the checkpoint in host memory while loading
    cpuOffloadGB: 0,        // CPU KV tier per instance (vLLM cpu_bytes_to_use; LMCache max_local_cpu_size × workers)
    stepShareWarn: 0.25,    // assumed: warn above this share of fixed host overhead in a decode step
    tokTtftWarn: 0.1,       // assumed: warn when tokenizing the peak prompt takes over this share of TTFT
  };
  // CPU-only serving: one socket stands in for one GPU in src/model.js
  const CPU_SETTINGS = {
    cpuDimmGB: 64,          // assumed: one 64 GB DIMM per channel
    cpuMemGB: 0,            // 0 = channels × cpuDimmGB
    cpuEffDecodeBW: 0.55,   // derived from arXiv 2311.00502 Table 3 (Llama-2-7B INT4, 23.4 ms/token, one Xeon socket)
    cpuEffPrefill: 0.3,     // assumed
    cpuEffDecodeComp: 0.3,  // assumed
    cpuStepMs: 1.5,         // assumed: as the GPU default
    cpuMaxSeq: 64,          // assumed
    cpuReserveGB: 16,       // assumed: OS, runtime, activations per socket
    cpuUpiGBs: 100,         // assumed: socket-to-socket per direction
    cpuNicGbps: 100,        // assumed
  };

  const num = (v, d) => (v === '' || v == null || !isFinite(+v) ? d : +v);

  function hostFor(s) {
    const plat = REG.hostPlatformOf(s.gpu) || null;
    const cpu = REG.hostCpuOf(s.hostCpu) || (plat && REG.hostCpuOf(plat.cpu)) || null;
    const D = Math.max(1, Math.round(s.domain || 8));
    const sockets = num(s.hostSockets, 0) > 0 ? +s.hostSockets : plat ? plat.sockets : 2;
    const gpusPerHost = num(s.gpusPerHost, 0) > 0 ? Math.round(+s.gpusPerHost) : plat ? plat.gpusPerHost : Math.min(D, 8);
    const memGB = num(s.hostMemGB, 0) > 0 ? +s.hostMemGB : plat ? plat.memGB : null;
    const assumed = [];
    if (!plat) assumed.push('sockets', 'gpusPerHost');
    else if (plat.assumed) assumed.push(...plat.assumed);
    return { system: plat ? plat.system : null, source: plat ? plat.source : null, cpu, sockets, gpusPerHost, memGB, assumed,
      cores: cpu ? cpu.cores * sockets : null };
  }

  // one instance of g GPUs: CPU demand (core-s/s) and processes
  function instanceDemand(s, g, dp, lam, outTok, opts) {
    const tokenize = lam * Math.min(s.avgIn, s.ctx) / num(s.tokPerCoreS, SETTINGS.tokPerCoreS); // whole prompt: before the prefix-cache lookup
    const requests = lam * num(s.reqCpuMs, SETTINGS.reqCpuMs) / 1000;
    const stream = opts.streams ? outTok * num(s.streamCpuUs, SETTINGS.streamCpuUs) / 1e6 : 0;
    const media = lam * num(s.mmItemsPerReq, 0) / num(s.mmItemsPerCoreS, SETTINGS.mmItemsPerCoreS);
    const util = Math.min(0.95, Math.max(0.1, num(s.apiUtilMax, SETTINGS.apiUtilMax)));
    const frontend = tokenize + requests + stream;
    const minApi = dp > 1 ? dp : 1; // vLLM: A defaults to DP
    const apiServers = Math.max(minApi, Math.ceil(frontend / util));
    const engines = dp > 1 ? dp : 1, coordinator = dp > 1 ? 1 : 0;
    const workers = g * num(s.workerCoresPerGpu, 1);
    const mediaCores = media > 0 ? Math.ceil(media / util) : 0;
    const cores = apiServers + engines + coordinator + workers + mediaCores;
    const top = [['tokenizer', tokenize], ['request handling', requests], ['streaming and detokenization', stream]].sort((a, b) => b[1] - a[1])[0];
    return { g, dp, lam, outTok, demand: { tokenize, requests, stream, media, frontend }, apiServers, engines, coordinator, workers, mediaCores, cores,
      processes: apiServers + engines + coordinator + g, frontendBound: apiServers > minApi, frontendTop: top[0] };
  }

  // Model.plan's result → host sizing; null without a plan
  function hostPlan(r) {
    const s = r.s, c = r.chosen;
    if (!c) return null;
    const host = hostFor(s), L = r.load, warnings = [], bottlenecks = [];
    const H = host.gpusPerHost;
    const pools = [], drow = c.mode === 'disagg' ? r.dis.D : r.agg.best;
    const outAll = Math.max(L.Dtok, L.Cs / drow.tpotOp); // output tokens/s at peak, as the page's load card counts them
    const add = (role, row, opts) => {
      const g = row.c.g, N = row.N, dp = row.c.kind === 'DPEP' && g > 1 ? g : 1;
      const inst = instanceDemand(s, g, dp, L.lam / N, outAll / N, opts);
      const instPerHost = H / g; // fractional when an instance spans hosts
      const sysShare = num(s.sysCoresPerHost, SETTINGS.sysCoresPerHost);
      const coresPerGpu = inst.cores / g + sysShare / H;
      // host memory: processes, checkpoint staged once per instance, CPU KV tier, OS
      const wBytes = (r.md.Wd + r.md.We) / 1e9;
      const memPerHostGB = instPerHost * (inst.processes * num(s.procMemGB, SETTINGS.procMemGB) + wBytes * num(s.weightStage, 1) + num(s.cpuOffloadGB, 0)) + num(s.sysMemGB, SETTINGS.sysMemGB);
      pools.push({ role, instances: N, gpusPerInstance: g, dataParallel: dp, layout: row.label,
        hosts: Math.ceil(N * g / H), perInstance: { apiServers: inst.apiServers, engineCores: inst.engines, coordinator: inst.coordinator, gpuWorkers: inst.workers, mediaCores: inst.mediaCores, cores: inst.cores,
          demandCoreS: { tokenize: inst.demand.tokenize, requests: inst.demand.requests, streaming: inst.demand.stream, media: inst.demand.media } },
        coresPerGpu, memPerHostGB, frontendBound: inst.frontendBound, frontendTop: inst.frontendTop });
    };
    if (c.mode === 'disagg') {
      // the P/D proxy sends the request to prefill, then decode: both tokenize, only decode streams
      add('prefill', r.dis.P, { streams: false });
      add('decode', r.dis.D, { streams: true });
    } else add('aggregated', r.agg.best, { streams: true });

    const servingGpus = pools.reduce((a, p) => a + p.instances * p.gpusPerInstance, 0);
    const totalHosts = Math.ceil(c.provGPUs / H);
    const spareHosts = Math.max(0, totalHosts - pools.reduce((a, p) => a + p.hosts, 0));
    const coresPerGpu = pools.reduce((a, p) => a + p.coresPerGpu * p.instances * p.gpusPerInstance, 0) / servingGpus;
    const floor = num(s.floorCoresPerGpu, SETTINGS.floorCoresPerGpu);
    const recommendedCoresPerGpu = Math.max(Math.ceil(coresPerGpu), floor);
    const worst = Math.max(...pools.map(p => p.coresPerGpu));
    const coresPerHostNeeded = Math.ceil(Math.max(worst, floor) * H);
    const memPerHostGB = Math.max(...pools.map(p => p.memPerHostGB));
    // NUMA / PCIe: a GPU's worker runs on its PCIe root's socket, which feeds H / sockets GPUs
    const gpusPerSocket = H / host.sockets, coresPerSocketNeeded = Math.ceil(Math.max(worst, floor) * gpusPerSocket);

    for (const p of pools) if (p.frontendBound) {
      const d = p.perInstance.demandCoreS, tot = d.tokenize + d.requests + d.streaming;
      bottlenecks.push({ kind: p.frontendTop === 'tokenizer' ? 'tokenizer' : 'frontend', pool: p.role,
        detail: `${p.role}: one API server cannot keep up (${tot.toFixed(2)} core-s/s per instance, ${Math.round(100 * d.tokenize / tot)}% tokenizing); run --api-server-count ${p.perInstance.apiServers}` });
    }
    const tokS = Math.min(s.peakIn, s.ctx) / num(s.tokPerCoreS, SETTINGS.tokPerCoreS);
    if (tokS > num(s.tokTtftWarn, 0.1) * s.ttft / 1000) bottlenecks.push({ kind: 'tokenizer-latency', pool: 'all',
      detail: `tokenizing the ${Math.min(s.peakIn, s.ctx)}-token peak prompt takes ~${Math.round(tokS * 1000)} ms on one core, ${Math.round(tokS / (s.ttft / 1000) * 100)}% of the ${s.ttft} ms TTFT target; the GPU estimate leaves it out` });
    const stepShare = drow.st && drow.st.t > 0 ? (s.stepMs / 1000) / drow.st.t : 0;
    if (stepShare > num(s.stepShareWarn, 0.25)) bottlenecks.push({ kind: 'scheduler', pool: c.mode === 'disagg' ? 'decode' : 'aggregated',
      detail: `${Math.round(stepShare * 100)}% of each decode step is fixed host overhead (${s.stepMs} ms of ${(drow.st.t * 1000).toFixed(1)} ms: scheduling, sampling, launch); single-thread CPU speed sets throughput here` });
    let fit = 'unknown';
    if (host.cpu) {
      fit = coresPerSocketNeeded > host.cpu.cores ? 'short' : coresPerSocketNeeded > 0.8 * host.cpu.cores ? 'tight' : 'ok';
      if (fit === 'short') bottlenecks.push({ kind: 'host-cores', pool: 'all', detail: `each socket needs ${coresPerSocketNeeded} cores for its ${gpusPerSocket} GPUs; ${host.cpu.label} has ${host.cpu.cores}` });
    }
    if (host.memGB && memPerHostGB > host.memGB) bottlenecks.push({ kind: 'host-memory', pool: 'all', detail: `each host needs ~${Math.round(memPerHostGB)} GB of memory; the ${host.system || 'host'} has ${host.memGB} GB` });
    const cpuBound = bottlenecks.some(b => ['tokenizer', 'frontend', 'scheduler', 'host-cores'].includes(b.kind));
    for (const b of bottlenecks) warnings.push(b.detail);
    if (!host.cpu) warnings.push(`no host CPU is named for ${s.gpuLabel || s.gpu}: buy at least ${coresPerSocketNeeded} physical cores per socket (${host.sockets} sockets, ${H} GPUs per host), or pass --set hostCpu=ID`);
    if (host.assumed.length) warnings.push(`host layout assumed: ${host.assumed.join(', ')}`);

    const g = (a, b) => (b ? g(b, a % b) : a);
    const k = g(host.sockets, H);
    return {
      host: { system: host.system, cpu: host.cpu ? host.cpu.id : null, cpuLabel: host.cpu ? host.cpu.label : null, sockets: host.sockets, gpusPerHost: H,
        coresPerHost: host.cores, memGB: host.memGB, source: host.source, assumed: host.assumed },
      pools, hosts: totalHosts, spareHosts,
      coresPerGpu, recommendedCoresPerGpu, coresPerHostNeeded, coresPerSocketNeeded, gpusPerSocket,
      coresPerGpuAvailable: host.cores ? host.cores / H : null, fit,
      ratio: { cpuSockets: host.sockets / k, accelerators: H / k, text: `${host.sockets / k}:${H / k}` },
      memPerHostGB, cpuOffloadGB: num(s.cpuOffloadGB, 0), peakPromptTokenizeS: tokS, decodeStepHostShare: stepShare,
      cpuBound, bottlenecks, warnings,
    };
  }

  // CPU-only: a socket's memory, bandwidth and matrix rate as one GPU, sockets per server as the domain (one TP rank per
  // NUMA node). vLLM on x86 serves BF16, INT8 W8A8, INT4 AWQ/GPTQ: fp8 = INT8 at the INT8 rate, fp4 = INT4 at BF16
  function cpuSettings(s, cpuId) {
    const cpu = REG.hostCpuOf(cpuId);
    if (!cpu) return { error: `unknown host CPU "${cpuId}"; known: ${REG.HOST_CPUS.map(x => x.id).join(', ')}` };
    if (!(cpu.tfBf16 > 0)) return { error: `${cpu.label}: ${cpu.note}` };
    const k = (n) => num(s[n], CPU_SETTINGS[n]);
    const mem = num(s.cpuMemGB, 0) > 0 ? +s.cpuMemGB : cpu.memGB || cpu.memChannels * k('cpuDimmGB');
    const t = Object.assign({}, s, {
      gpu: cpu.id, gpuLabel: `${cpu.label}, per socket`, hbmGB: mem, hbmTBs: cpu.memBWGBs / 1000,
      tfBf16: cpu.tfBf16, tfFp8: s.wprec === 'fp8' ? cpu.tfInt8 : cpu.tfBf16, tfFp4: 0,
      scaleUpGBs: k('cpuUpiGBs'), domain: cpu.sockets, nicGbps: k('cpuNicGbps'), nodeKW: 0, price: num(s.cpuPrice, cpu.price),
      effDecodeBW: k('cpuEffDecodeBW'), effPrefill: k('cpuEffPrefill'), effDecodeComp: k('cpuEffDecodeComp'), stepMs: k('cpuStepMs'),
      maxSeqPerGPU: k('cpuMaxSeq'), reserveGB: k('cpuReserveGB'),
    });
    return { cpu, s: t };
  }
  function cpuOnlyPlan(s, cpuId) {
    const x = cpuSettings(s, cpuId);
    if (x.error) return { ok: false, error: x.error };
    const r = Model.plan(x.s, { noSens: true }), c = r.chosen, cpu = x.cpu;
    const out = { ok: true, cpu: cpu.id, cpuLabel: cpu.label, assumed: cpu.assumed, note: cpu.note, source: cpu.source, found: !!c,
      precision: { weights: { bf16: 'BF16', fp8: 'INT8 W8A8', fp4: 'INT4 (AWQ/GPTQ)' }[x.s.wprec] || x.s.wprec, kv: x.s.kvprec } };
    if (!c) {
      out.why = `no layout meets TTFT ${s.ttft} ms / TPOT ${s.tpot} ms (fastest TPOT ${(r.tpotFloor * 1000).toFixed(1)} ms, peak-prompt TTFT ${(r.ttftFloor * 1000).toFixed(0)} ms)`;
      out.floors = { tpotS: r.tpotFloor, ttftS: r.ttftFloor };
      return Object.assign(out, { r });
    }
    const row = c.mode === 'disagg' ? r.dis.D : r.agg.best;
    Object.assign(out, {
      mode: c.mode, sockets: c.gpus, servers: c.totalNodes, socketsPerServer: r.md.D, provisionedSockets: c.provGPUs,
      pools: c.mode === 'disagg'
        ? [{ role: 'prefill', instances: r.dis.P.N, layout: r.dis.P.label.replace(/GPU/g, 'socket'), socketsPerInstance: r.dis.P.c.g }, { role: 'decode', instances: r.dis.D.N, layout: r.dis.D.label.replace(/GPU/g, 'socket'), socketsPerInstance: r.dis.D.c.g }]
        : [{ role: 'aggregated', instances: r.agg.best.N, layout: r.agg.best.label.replace(/GPU/g, 'socket'), socketsPerInstance: r.agg.best.c.g }],
      estimates: c.mode === 'disagg' ? { ttftAvgS: r.dis.P.ttftAvg, ttftPeakS: r.dis.P.ttftPeak, tpotS: r.dis.D.tpotOp } : { ttftAvgS: row.ttftAvg, ttftPeakS: row.ttftPeak, tpotS: row.tpotOp },
      decodeBound: row.st ? row.st.bound : null, oneSocketWhy: r.agg.rows[0].feasible ? null : r.agg.rows[0].why.replace(/GPU/g, 'socket'), kw: cpu.tdpW ? c.provGPUs * cpu.tdpW / 1000 : null,
      costPerHour: c.provGPUs * x.s.price, costPerMOutputTokens: r.econ.perMOut,
    });
    return Object.assign(out, { r });
  }

  const api = { SETTINGS, CPU_SETTINGS, hostFor, instanceDemand, hostPlan, cpuSettings, cpuOnlyPlan };
  if (node) module.exports = api; else root.SizerHostCpu = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
