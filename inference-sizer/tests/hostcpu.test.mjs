// Host CPUs: the registry's CPU sockets and platforms, the per-instance process and core model (vLLM's 2 + N and
// A + DP + N + 1), the CPU-bound warnings, host memory with a CPU KV tier, the CPU-only roofline, the CLI and the page.
// Golden outputs: tests/fixtures/hostcpu-golden.json (rewrite with UPDATE_GOLDEN=1 after a deliberate change).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url)), src = path.join(here, '..', 'src'), CLI = path.join(here, '..', 'tools', 'size.mjs');
const require = createRequire(import.meta.url);
const A = require('../src/accelerators.js'), C = require('../src/catalog.js'), M = require('../src/model.js'), H = require('../src/hostcpu.js'), X = require('../src/fleetscope.js');
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });

function settings(model, gpu, extra) {
  const m = C.MODELS.find(x => x.id === model), g = C.GPUS.find(x => x.id === gpu);
  return Object.assign({}, M.SETTINGS, H.SETTINGS, H.CPU_SETTINGS, m, g, { model, gpu, modelLabel: m.name, gpuLabel: g.label }, extra || {});
}
const hostFor = (model, gpu, extra) => { const r = M.plan(settings(model, gpu, extra), { noSens: true }); return { r, h: H.hostPlan(r) }; };
const kinds = h => h.bottlenecks.map(b => b.kind);

test('registry: every host CPU cites its spec page, and bandwidth and AMX rates follow from the spec figures', () => {
  assert.ok(A.HOST_CPUS.length >= 5);
  for (const c of A.HOST_CPUS) {
    assert.match(c.source, /^https:\/\/www\.(intel|amd|nvidia)\.com\//, `${c.id} source`);
    assert.ok(c.cores > 0 && c.memBWGBs > 0 && c.sockets >= 1, c.id);
    assert.ok(c.tdpW > 0 || c.assumed.includes('tdpW'), `${c.id}: TDP or marked assumed`);
    if (c.memChannels) assert.ok(Math.abs(c.memChannels * c.memMTs * 8 / 1000 - c.memBWGBs) / c.memBWGBs < 0.01, `${c.id}: channels × MT/s × 8 bytes`);
    if (c.amx) {
      assert.equal(c.amxSource, A.HOST_CPUS[0].amxSource);
      assert.ok(Math.abs(c.tfBf16 - c.cores * c.baseGHz * 1.024) < 0.1 && Math.abs(c.tfInt8 - 2 * c.tfBf16) < 0.2, `${c.id}: 1,024 BF16 and 2,048 INT8 ops/cycle/core`);
    }
    if (!c.amx && c.tfBf16 > 0) assert.ok(c.assumed.includes('tfBf16'), `${c.id}: a matrix rate with no vendor per-cycle figure is assumed`);
  }
  for (const [id, p] of Object.entries(A.HOST_PLATFORMS)) {
    assert.ok(A.byId(id), `${id} is a registry chip`); assert.ok(A.hostCpuOf(p.cpu), `${id}: ${p.cpu} is a host CPU`);
    assert.match(p.source, /^https:\/\/www\.nvidia\.com\//);
  }
  // DGX B200: 2 × Xeon 8570 = 112 cores for 8 GPUs, 2 TB (nvidia.com/dgx-b200); GB200: 72 Grace cores per 2 GPUs
  assert.equal(A.hostCpuOf('Xeon-8570').cores * A.HOST_PLATFORMS.B200.sockets, 112);
  assert.equal(A.hostCpuOf('Grace').cores * A.HOST_PLATFORMS['GB200-NVL72'].sockets / A.HOST_PLATFORMS['GB200-NVL72'].gpusPerHost, 36);
  assert.equal(A.hostPlatformOf('GB200').cpu, 'Grace', 'by short id too');
  assert.equal(A.hostCpuOf('xeon-6980p').id, 'Xeon-6980P', 'ids match case-insensitively');
  assert.equal(A.hostPlatformOf('H100'), null, 'no platform where no vendor system spec names the CPU');
});

test('processes per instance: vLLM\'s 2 + N, and A + DP + N + 1 with data-parallel attention', () => {
  const s = settings('llama33-70b', 'B200');
  const tp8 = H.instanceDemand(s, 8, 1, 0.1, 10, { streams: true });
  assert.deepEqual([tp8.apiServers, tp8.engines, tp8.coordinator, tp8.workers, tp8.cores], [1, 1, 0, 8, 10]);
  const dp16 = H.instanceDemand(s, 16, 16, 0.1, 10, { streams: true });
  assert.equal(dp16.cores, 16 + 16 + 16 + 1, 'A (= DP) + DP + N + 1');
  // tokenizer: 10 req/s × 8,000 tokens ÷ 80,000 tokens/s = 1 core-s/s, plus 20 ms of request handling → 2 API servers at 70%
  const t = H.instanceDemand(Object.assign({}, s, { avgIn: 8000, ctx: 32768 }), 4, 1, 10, 0, { streams: true });
  assert.ok(Math.abs(t.demand.tokenize - 1) < 1e-9); assert.equal(t.apiServers, 2); assert.equal(t.frontendTop, 'tokenizer'); assert.ok(t.frontendBound);
  const mm = H.instanceDemand(Object.assign({}, s, { mmItemsPerReq: 4 }), 4, 1, 10, 0, { streams: false });
  assert.equal(mm.mediaCores, Math.ceil(10 * 4 / 40 / 0.7), 'images decoded on their own cores');
});

test('a DGX B200 plan: cores per GPU, hosts, the 1:4 ratio, and the host has room', () => {
  const { r, h } = hostFor('llama33-70b', 'B200');
  assert.equal(r.chosen.mode, 'agg');
  assert.equal(h.host.cpu, 'Xeon-8570'); assert.equal(h.host.system, 'NVIDIA DGX B200');
  assert.equal(h.ratio.text, '1:4'); assert.equal(h.hosts, r.chosen.provGPUs / 8);
  assert.equal(h.coresPerGpuAvailable, 14); assert.equal(h.fit, 'ok'); assert.ok(!h.cpuBound);
  assert.equal(h.recommendedCoresPerGpu, 4, 'the 4-cores-per-GPU floor (arXiv 2603.22774) over the 2 + N minimum');
  assert.equal(h.coresPerSocketNeeded, 16);
  assert.deepEqual(kinds(h), ['tokenizer-latency'], 'a 16K-token peak prompt takes ~200 ms to tokenize: 20% of a 1 s TTFT');
});

test('GB200 NVL72 with wide EP: Grace hosts, 1:2, and a data-parallel instance\'s many processes', () => {
  const { r, h } = hostFor('deepseek-v3', 'GB200-NVL72');
  assert.equal(h.host.cpu, 'Grace'); assert.equal(h.ratio.text, '1:2'); assert.equal(h.coresPerGpuAvailable, 36);
  const p = h.pools[0];
  assert.equal(p.dataParallel, r.agg.best.c.g); assert.equal(p.perInstance.cores, 3 * p.gpusPerInstance + 1);
  assert.ok(h.host.assumed.includes('gpusPerHost'), 'a compute tray of two superchips is an assumption');
});

test('CPU-bound plans say why: tokenizer, front end, scheduler, cores and memory', () => {
  const tok = hostFor('gpt-oss-120b', 'B200', { conc: 2000, dau: 0, avgIn: 4000, avgOut: 100 }).h;
  assert.ok(tok.cpuBound && kinds(tok).includes('tokenizer'));
  assert.match(tok.warnings.join(' '), /--api-server-count \d/);
  const fe = hostFor('llama31-8b', 'H100', { conc: 3000, dau: 0, avgIn: 200, peakIn: 1000, avgOut: 150, ttft: 300, tpot: 40 }).h;
  assert.ok(fe.cpuBound && kinds(fe).includes('frontend'), 'short prompts at high request rates: request handling and streaming');
  assert.equal(fe.host.cpu, null); assert.match(fe.warnings.join(' '), /no host CPU is named.*buy at least \d+ physical cores per socket/);
  const sch = hostFor('llama31-8b', 'B200', { conc: 50, dau: 0 }).h;
  assert.ok(kinds(sch).includes('scheduler') && sch.decodeStepHostShare > 0.25, 'a small model\'s short decode step is mostly host overhead');
  const short = hostFor('llama33-70b', 'B200', { floorCoresPerGpu: 20 }).h;
  assert.equal(short.fit, 'short'); assert.ok(kinds(short).includes('host-cores'));
  const mem = hostFor('llama33-70b', 'B200', { cpuOffloadGB: 1000 }).h;
  assert.ok(kinds(mem).includes('host-memory') && mem.memPerHostGB > 2048, 'a 1 TB CPU KV tier per instance outgrows a 2 TB host');
  const sel = hostFor('llama33-70b', 'H100', { hostCpu: 'Xeon-6980P' }).h;
  assert.equal(sel.host.cpu, 'Xeon-6980P'); assert.equal(sel.coresPerGpuAvailable, 32);
  const dis = hostFor('llama33-70b', 'B200', { mode: 'disagg' }).h;
  assert.deepEqual(dis.pools.map(p => p.role), ['prefill', 'decode']);
  assert.equal(dis.pools[0].perInstance.demandCoreS.streaming, 0, 'prefill streams nothing');
});

test('CPU-only: the roofline on one socket, Intel\'s published Llama-2-7B INT4 point, and refusals', () => {
  // arXiv 2311.00502 Table 3: Llama-2-7B INT4 (group 32), next token 23.4 ms on one 4th Gen Xeon socket. The decode
  // efficiency was derived from this point, so this checks the arithmetic, not an independent validation.
  const l2 = { id: 'llama2-7b', name: 'Llama 2 7B', total: 6.74, active: 6.74, layers: 32, hidden: 4096, qHeads: 32, kvHeads: 32, headDim: 128, maxCtx: 4096, wprec: 'fp4' };
  const x = H.cpuSettings(Object.assign({}, M.SETTINGS, H.SETTINGS, H.CPU_SETTINGS, l2, { kvprec: 'bf16', ctx: 4096, avgIn: 32, avgOut: 32 }), 'Xeon-8480+');
  const st = M.decodeStep(x.s, M.derive(x.s), { g: 1, kind: 'TP', pp: 1, tpl: 1 }, 1);
  assert.equal(st.bound, 'memory'); assert.ok(Math.abs(st.t / 0.0234 - 1) < 0.1, `${(st.t * 1000).toFixed(1)} ms vs 23.4 ms`);
  assert.equal(x.s.tfFp8, x.cpu.tfBf16, 'INT4 weights compute at BF16');
  const base = settings('llama31-8b', 'B200', { conc: 8, dau: 0, ttft: 3000, tpot: 100 });
  const o = H.cpuOnlyPlan(base, 'Xeon-6980P');
  assert.ok(o.ok && o.found); assert.equal(o.sockets, 1); assert.equal(o.precision.weights, 'INT8 W8A8'); assert.equal(o.decodeBound, 'memory');
  assert.ok(o.estimates.tpotS < 0.1 && o.estimates.ttftPeakS < 3);
  const big = H.cpuOnlyPlan(settings('llama33-70b', 'B200', { conc: 4, dau: 0, ttft: 10000, tpot: 200, peakIn: 4000 }), 'Xeon-8480+');
  assert.ok(big.ok && !big.found); assert.match(big.why, /fastest TPOT/);
  assert.match(H.cpuOnlyPlan(base, 'Grace').error, /not sold to serve on its own/);
  assert.match(H.cpuOnlyPlan(base, 'Xeon-9999').error, /unknown host CPU/);
});

test('golden outputs', () => {
  const round = v => typeof v === 'number' ? +v.toFixed(3) : Array.isArray(v) ? v.map(round) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, round(x)])) : v;
  const host = (m, g, e) => { const h = hostFor(m, g, e).h; return round({ cpu: h.host.cpu, ratio: h.ratio.text, hosts: h.hosts, coresPerGpu: h.coresPerGpu, recommendedCoresPerGpu: h.recommendedCoresPerGpu, coresPerSocketNeeded: h.coresPerSocketNeeded, memPerHostGB: h.memPerHostGB, fit: h.fit, cpuBound: h.cpuBound, bottlenecks: kinds(h), pools: h.pools.map(p => ({ role: p.role, instances: p.instances, g: p.gpusPerInstance, cores: p.perInstance.cores, apiServers: p.perInstance.apiServers })) }); };
  const cpu = (m, c, e) => { const o = H.cpuOnlyPlan(settings(m, 'B200', e), c); return round({ found: o.found, sockets: o.sockets, servers: o.servers, pools: o.pools, tpotS: o.estimates && o.estimates.tpotS, ttftPeakS: o.estimates && o.estimates.ttftPeakS }); };
  const got = {
    'llama33-70b/B200': host('llama33-70b', 'B200'),
    'deepseek-v3/GB200-NVL72': host('deepseek-v3', 'GB200-NVL72'),
    'gpt-oss-120b/B200 long prompts': host('gpt-oss-120b', 'B200', { conc: 2000, dau: 0, avgIn: 4000, avgOut: 100 }),
    'llama31-8b/H100 short prompts': host('llama31-8b', 'H100', { conc: 3000, dau: 0, avgIn: 200, peakIn: 1000, avgOut: 150, ttft: 300, tpot: 40 }),
    'llama33-70b/B200 disagg 256 GB offload': host('llama33-70b', 'B200', { mode: 'disagg', cpuOffloadGB: 256 }),
    'cpu-only llama31-8b/Xeon-6980P': cpu('llama31-8b', 'Xeon-6980P', { conc: 8, dau: 0, ttft: 3000, tpot: 100 }),
    'cpu-only llama31-8b/EPYC-9655': cpu('llama31-8b', 'EPYC-9655', { conc: 8, dau: 0, ttft: 3000, tpot: 100 }),
  };
  const f = path.join(here, 'fixtures', 'hostcpu-golden.json');
  if (process.env.UPDATE_GOLDEN) fs.writeFileSync(f, JSON.stringify(got, null, 1) + '\n');
  assert.deepEqual(got, JSON.parse(fs.readFileSync(f, 'utf8')));
});

test('CLI: the plan carries hostCpu, --host-cpu picks the CPU, --cpu-only sizes sockets, --list names the CPUs', () => {
  const j = JSON.parse(run(['--model', 'llama33-70b', '--gpu', 'B200', '--json']).stdout);
  for (const k of ['host', 'pools', 'hosts', 'coresPerGpu', 'recommendedCoresPerGpu', 'ratio', 'fit', 'cpuBound', 'bottlenecks', 'warnings', 'memPerHostGB']) assert.ok(k in j.hostCpu, k);
  const t = run(['--model', 'llama33-70b', '--gpu', 'H100', '--host-cpu', 'epyc-9655']);
  assert.equal(t.status, 0); assert.match(t.stdout, /Host CPU: .*cores per GPU needed.*AMD EPYC 9655/); assert.match(t.stdout, /Host memory: ~\d+ GB per host/);
  const bad = run(['--model', 'llama33-70b', '--gpu', 'H100', '--host-cpu', 'Z80']); assert.equal(bad.status, 2); assert.match(bad.stderr, /Unknown host CPU "Z80"/);
  const set = JSON.parse(run(['--model', 'llama33-70b', '--gpu', 'B200', '--set', 'tokPerCoreS=200000', '--json']).stdout);
  assert.ok(set.hostCpu.peakPromptTokenizeS < j.hostCpu.peakPromptTokenizeS, '--set takes the host coefficients');
  const c = run(['--model', 'llama31-8b', '--cpu-only', 'Xeon-6980P', '--set', 'conc=8', '--set', 'dau=0', '--set', 'ttft=3000', '--set', 'tpot=100', '--json']);
  assert.equal(c.status, 0); const o = JSON.parse(c.stdout);
  assert.equal(o.cpu, 'Xeon-6980P'); assert.equal(o.sockets, 1); assert.ok(!('r' in o)); assert.equal(o.targets.tpotMs, 100);
  const ct = run(['--model', 'llama31-8b', '--cpu-only', 'EPYC-9655', '--set', 'conc=8', '--set', 'dau=0', '--set', 'ttft=3000', '--set', 'tpot=100']);
  assert.match(ct.stdout, /sockets alone \(no accelerator\)/); assert.match(ct.stdout, /Assumed: tfBf16, tfInt8/);
  const none = run(['--model', 'llama33-70b', '--cpu-only', 'Xeon-8480+', '--set', 'tpot=20']); assert.equal(none.status, 1); assert.match(none.stdout, /no layout meets/);
  assert.equal(run(['--model', 'llama33-70b', '--cpu-only', 'Grace']).status, 2);
  assert.equal(run(['--model', 'llama33-70b', '--cpu-only']).status, 2);
  const l = JSON.parse(run(['--list', '--json']).stdout);
  assert.ok(l.hostCpus.some(x => x.id === 'Xeon-6980P') && l.inputs.includes('tokPerCoreS') && l.inputs.includes('cpuEffDecodeBW'));
  assert.match(run(['--list']).stdout, /^Host CPUs/m);
});

test('FleetScope export: a CPU KV tier turns on the pool\'s offload', () => {
  const r0 = M.plan(settings('llama33-70b', 'B200'), { noSens: true });
  assert.equal(X.toGraph(r0).graph.nodes.find(n => n.type === 'pool').cfg.offloadGB, 0);
  const r1 = M.plan(settings('llama33-70b', 'B200', { cpuOffloadGB: 256 }), { noSens: true }), x = X.toGraph(r1);
  assert.equal(x.graph.nodes.find(n => n.type === 'pool').cfg.offloadGB, 256); assert.match(x.notes.join(' '), /256 GB CPU KV tier/);
});

test('the page: the Host CPU inputs and card render (stub DOM), and dist inlines hostcpu.js', () => {
  const els = new Map();
  const el = id => { if (!els.has(id)) els.set(id, { id, innerHTML: '', value: '', textContent: '', className: '', hidden: false, checked: false, dataset: {}, classList: { toggle() {} }, addEventListener() {}, querySelector: () => el('_') }); return els.get(id); };
  const ctx = { console, setTimeout, clearTimeout, navigator: {}, localStorage: { getItem: () => null, setItem() {} },
    document: { querySelector: q => el(q.replace(/^#/, '')), getElementById: el, querySelectorAll: () => [], addEventListener() {} } };
  ctx.window = ctx; ctx.self = ctx; vm.createContext(ctx);
  for (const f of ['accelerators.js', 'catalog.js', 'model.js', 'hostcpu.js', 'suggest.js', 'fleetscope.js', 'ui.js']) vm.runInContext(fs.readFileSync(path.join(src, f), 'utf8'), ctx, { filename: f });
  const html = el('results').innerHTML;
  assert.match(html, /id="hostcpu"[\s\S]*NVIDIA DGX B200: 2 × Intel Xeon Platinum 8570[\s\S]*CPU sockets : accelerators<\/dt><dd>1:4/);
  assert.ok(!/NaN|undefined/.test(html));
  assert.match(el('inputs').innerHTML, /id="in-hostCpu"[\s\S]*id="in-tokPerCoreS"/);
  const built = fs.readFileSync(path.join(here, '..', 'dist', 'index.html'), 'utf8');
  assert.ok(built.includes('root.SizerHostCpu = api') && !built.includes('/*HOSTCPU*/'));
});
