#!/usr/bin/env node
// Inference Sizer from the command line.
//
//   node tools/size.mjs --model llama33-70b --gpu B200 [--set conc=800 --set tpot=25 ...]
//                       [--input inputs.json|-] [--catalog specs/example.json] [--calibration profile.json] [--json] [--fleetscope graph.json]
//   node tools/size.mjs --model llama33-70b --compare B200,H200,MI300X [--json]   # same targets on several GPUs, cheapest first
//   node tools/size.mjs --model llama33-70b --prefill-gpu Gaudi3 --decode-gpu MI355X [--json]  # prefill on one chip, decode on another
//   node tools/size.mjs --model llama33-70b --pd-search B200,MI355X,Gaudi3 [--json]  # every chip alone and every prefill/decode pair
//   node tools/size.mjs --list [--json]                                           # GPU, model and host CPU ids (with specs in JSON)
//   node tools/size.mjs --model llama31-8b --cpu-only Xeon-6980P [--json]         # serve on CPU sockets alone (no GPU)
//
// --input takes a JSON object of inputs ({ "model": "...", "gpu": "...", "conc": 800, "tpot": 25, ... }; "-" reads stdin).
// --set takes any input name from the page (see docs/METHOD.md) and wins over --input. Percentages are whole numbers
// except the engine efficiencies, which are fractions (effPrefill=0.4). A number input takes a number of 0 or more and
// nPlus1 takes true or false; wprec, kvprec, mode, kvPolicy, concSource and attn take one of their options (any case) and
// hostCpu a host CPU id; any other value is a usage error. --catalog adds or overrides GPUs and models
// from a spec sheet or a Hugging Face config.json. --calibration applies measured engine efficiencies for the GPU and
// model from a calibration profile (fleetops calibrate benchmarks); --input and --set still win over it.
// Every plan also sizes the host CPUs (docs/HOST-CPU.md): --host-cpu ID picks the CPU (default: the chip's platform),
// and --set takes the host coefficients too (tokPerCoreS, cpuOffloadGB, mmItemsPerReq, ...).
// Exit code: 0 a plan was found (for --compare: on at least one GPU), 1 none meets the targets, 2 usage error.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const C = require('../src/catalog.js'), M = require('../src/model.js'), X = require('../src/fleetscope.js'), H = require('../src/hostcpu.js'), A = require('../src/accelerators.js');
const args = process.argv.slice(2), opt = { set: [] };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (!a.startsWith('--')) continue;
  const n = args[i + 1], has = n !== undefined && (!n.startsWith('--') || n === '-');
  if (a === '--set') { if (has) { opt.set.push(n); i++; } continue; }
  opt[a.slice(2)] = has ? n : true; if (has) i++;
}
const die = m => { if (opt.json) console.log(JSON.stringify({ error: m })); else console.error(m); process.exit(2); };
if (opt.help || args.includes('-h')) { // the comment above is the help
  const lines = readFileSync(new URL(import.meta.url), 'utf8').split('\n');
  console.log(lines.slice(1, lines.findIndex((l, i) => i > 0 && !l.startsWith('//'))).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
  process.exit(0);
}

let gpus = C.GPUS.slice(), models = C.MODELS.slice();
if (opt.catalog) {
  for (const f of String(opt.catalog).split(',')) {
    const r = C.parseSheet(readFileSync(f, 'utf8'));
    if (!r.gpus.length && !r.models.length) die(`${f}: ${r.errors.join('; ')}`);
    if (r.errors.length) console.error(`${f}: skipped ${r.errors.join('; ')}`);
    gpus = C.merge(gpus, r.gpus); models = C.merge(models, r.models);
  }
}
if (opt.list) {
  if (opt.json) {
    const strip = o => Object.fromEntries(Object.entries(o).filter(([k]) => !['builtin', 'custom'].includes(k)));
    console.log(JSON.stringify({ gpus: gpus.map(strip), models: models.map(strip), hostCpus: A.HOST_CPUS, inputs: Object.keys(M.SETTINGS).concat(Object.keys(H.SETTINGS), Object.keys(H.CPU_SETTINGS)) }, null, 1));
  } else {
    console.log('GPUs:'); for (const g of gpus) console.log(`  ${g.id.padEnd(16)} ${g.label}`);
    console.log('Models:'); for (const m of models) console.log(`  ${m.id.padEnd(20)} ${m.name}`);
    console.log('Host CPUs (--host-cpu, --cpu-only):'); for (const c of A.HOST_CPUS) console.log(`  ${c.id.padEnd(16)} ${c.label}`);
  }
  process.exit(0);
}

let input = {};
if (opt.input) {
  try { input = JSON.parse(readFileSync(opt.input === '-' ? 0 : opt.input, 'utf8')); } catch (e) { die(`--input: ${e.message}`); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) die('--input must be a JSON object of inputs');
}
const modelId = opt.model || input.model || 'llama33-70b';
const m = models.find(x => x.id === modelId) || die(`Unknown model "${modelId}". Use --list.`);
const META = ['weightOmissions', 'id', 'name', 'label', 'source', 'vendor', 'builtin', 'custom'];
// Inputs that take one of a few words. src/model.js looks each up in a fixed table and reads any other word as one of
// them (an unknown wprec is 1 byte a weight at the BF16 rate, an unknown kvprec 1 byte, an unknown mode auto, kvPolicy
// paged, concSource max), so `wprec=BF16` or `kvprec=fp4` sized a plan on figures nobody asked for, with exit 0.
// wprec and attn take the catalog's own options (MODEL_FIELDS, which reads a spec sheet's "BF16" as bf16); the others
// take the page's options (GROUPS in src/ui.js, which tests/cli-set-choices.test.mjs holds this list to).
const CHOICES = Object.assign(Object.fromEntries(C.MODEL_FIELDS.filter(f => f.type === 'enum').map(f => [f.k, f.opts])),
  { kvprec: ['bf16', 'fp8'], mode: ['auto', 'disagg', 'agg'], kvPolicy: ['paged', 'reserve'], concSource: ['max', 'conc', 'dau'] });
const coerce = v => (v === 'true' ? true : v === 'false' ? false : typeof v === 'string' && v !== '' && isFinite(+v) ? +v : v);

let calibration = null;
if (opt.calibration) { try { calibration = JSON.parse(readFileSync(opt.calibration, 'utf8')); } catch (e) { die(`--calibration: ${e.message}`); } }
const EFF_KEYS = ['effPrefill', 'effDecodeBW', 'effDecodeComp', 'stepMs'];
// The profile entry for this GPU and model, if the calibration has one: { key, eff: {…}, fitOn }.
function calibrationFor(g) {
  const p = calibration && calibration.sizer && (calibration.sizer[`${g.id}|${m.id}`] || calibration.sizer[`${g.id}|*`]);
  if (!p) return null;
  return { key: calibration.sizer[`${g.id}|${m.id}`] ? `${g.id}|${m.id}` : `${g.id}|*`, eff: Object.fromEntries(EFF_KEYS.filter(k => typeof p[k] === 'number').map(k => [k, p[k]])), fitOn: p.fitOn || '' };
}

function settingsFor(g) {
  const s = Object.assign({}, M.SETTINGS, H.SETTINGS, H.CPU_SETTINGS, m, g, { model: m.id, gpu: g.id, modelLabel: m.name, gpuLabel: g.label });
  const cal = calibrationFor(g);
  if (cal) Object.assign(s, cal.eff);
  // A number input takes a number of 0 or more and a true/false input takes true or false, as the page's fields do: a
  // value the page would not accept (tpot=abc, conc=, nPlus1=no) used to reach the model as is and size a plan from NaN
  // or a truthy string, with exit 0.
  const apply = (k, v, from) => {
    if (!(k in s)) die(`Unknown input "${k}". Inputs: ${Object.keys(s).filter(x => !META.includes(x)).join(', ')}`);
    const c = coerce(v), shown = typeof v === 'string' ? `"${v}"` : JSON.stringify(v);
    // a word input takes one of its options, in any case (as a spec sheet's are read); anything else is a usage error
    if (CHOICES[k]) {
      const o = typeof v === 'string' && CHOICES[k].find(x => x === v.toLowerCase());
      if (!o) die(`${from} ${k} takes one of ${CHOICES[k].join(', ')} (got ${shown})`);
      s[k] = o; return;
    }
    // hostCpu: a HOST_CPUS id, as --host-cpu takes, or '' for the chip's platform; an unknown id fell back to the platform
    if (k === 'hostCpu') {
      const cpu = typeof v === 'string' && (v === '' ? { id: '' } : A.hostCpuOf(v));
      if (!cpu) die(`${from} hostCpu takes a host CPU id or nothing (got ${shown}). Known: ${A.HOST_CPUS.map(x => x.id).join(', ')}`);
      s[k] = cpu.id; return;
    }
    if (typeof s[k] === 'number' && !(typeof c === 'number' && Number.isFinite(c) && c >= 0)) die(`${from} ${k} takes a number, 0 or more (got ${shown})`);
    if (typeof s[k] === 'boolean' && typeof c !== 'boolean') die(`${from} ${k} takes true or false (got ${shown})`);
    s[k] = c;
  };
  for (const [k, v] of Object.entries(input)) if (!['model', 'gpu', 'compare'].includes(k)) apply(k, v, '--input');
  for (const kv of opt.set) { const i = kv.indexOf('='); if (i < 1) die(`--set takes NAME=VALUE (got "${kv}")`); apply(kv.slice(0, i), kv.slice(i + 1), '--set'); }
  if (opt['host-cpu']) { if (!A.hostCpuOf(opt['host-cpu'])) die(`Unknown host CPU "${opt['host-cpu']}". Known: ${A.HOST_CPUS.map(x => x.id).join(', ')}`); s.hostCpu = A.hostCpuOf(opt['host-cpu']).id; }
  return s;
}

function planFor(g) {
  const s = settingsFor(g), r = M.plan(s), weightCoverage = C.weightCoverage(m);
  const out = {
    model: m.name, modelId: m.id, weightCoverage, gpu: g.label, gpuId: g.id, ...(g.estimated ? { gpuEstimated: g.estimated } : {}), found: !!r.chosen, mode: r.chosen && r.chosen.mode, reason: r.reason,
    targets: { ttftMs: s.ttft, tpotMs: s.tpot, concurrency: r.conc != null ? r.conc : s.conc, contextTokens: s.ctx },
    gpus: r.chosen && r.chosen.gpus, nodes: r.chosen && r.chosen.totalNodes, gpusPerNode: r.md.D, provisionedGpus: r.chosen && r.chosen.provGPUs,
    pools: !r.chosen ? [] : r.chosen.mode === 'disagg'
      ? [{ role: 'prefill', instances: r.dis.P.N, layout: r.dis.P.label, gpusPerInstance: r.dis.P.c.g }, { role: 'decode', instances: r.dis.D.N, layout: r.dis.D.label, gpusPerInstance: r.dis.D.c.g }]
      : [{ role: 'aggregated', instances: r.agg.best.N, layout: r.agg.best.label, gpusPerInstance: r.agg.best.c.g }],
    estimates: !r.chosen ? null : r.chosen.mode === 'disagg'
      ? { ttftAvgS: r.dis.P.ttftAvg, ttftPeakS: r.dis.P.ttftPeak, tpotS: r.dis.D.tpotOp }
      : { ttftAvgS: r.agg.best.ttftAvg, ttftPeakS: r.agg.best.ttftPeak, tpotS: r.agg.best.tpotOp },
    pricePerGpuHour: s.price, costPerHour: r.chosen ? r.chosen.provGPUs * s.price : null,
    costPerMOutputTokens: r.econ.perMOut, tpotSensitivity: r.sens,
    floors: { tpotS: r.tpotFloor, ttftS: r.ttftFloor },
    calibration: (() => { const c = calibrationFor(g); return c ? { profile: c.key, fitOn: c.fitOn, efficiencies: Object.fromEntries(EFF_KEYS.map(k => [k, s[k]])) } : null; })(),
    hostCpu: H.hostPlan(r),
  };
  return { s, r, out };
}

// a chip whose figures are estimated (accelerators.js): say which figures no source gives, on every text answer
function showEstimated(g) {
  if (g && g.estimated) console.log(`  Estimated chip: ${g.estimated.basis}${g.estimated.assumed.length ? `; assumed ${g.estimated.assumed.join(', ')}` : ''}. ${g.estimated.note}`);
}
function showCoverage(c) {
  if (c.status === 'partial') console.log('  Partial weight-memory coverage: excludes ' + c.omissions.join(', ') + '. This is not a verified fit.');
}
const ms = t => (t * 1000).toFixed(t < 0.1 ? 1 : 0) + ' ms';
// host CPUs next to the accelerators (src/hostcpu.js)
function showHost(h) {
  if (!h) return;
  const host = h.host;
  console.log(`  Host CPU: ${h.coresPerGpu.toFixed(1)} cores per GPU needed (${h.recommendedCoresPerGpu} recommended), ${h.coresPerSocketNeeded} per socket; ${h.hosts} hosts of ${host.gpusPerHost} GPUs, CPU:accelerator ${h.ratio.text}`
    + (host.cpu ? `; ${host.system || 'host'} with ${host.sockets} × ${host.cpuLabel} has ${h.coresPerGpuAvailable} per GPU (${h.fit})` : ''));
  console.log(`  Host memory: ~${Math.round(h.memPerHostGB)} GB per host${host.memGB ? ` of ${host.memGB} GB` : ''}${h.cpuOffloadGB ? ` (incl. ${h.cpuOffloadGB} GB CPU KV tier per instance)` : ''}`);
  for (const w of h.warnings) console.log(`  ${h.cpuBound && h.bottlenecks.some(b => b.detail === w && b.kind !== 'tokenizer-latency') ? 'CPU-bound: ' : 'Host: '}${w}`);
}

// ---- prefill on one chip, decode on another: one pair, or every pair of a list against each chip alone -------------
// options share one shape: kind single (the usual plan, aggregated or disaggregated) or mixed (planMixed)
function singleOption(g) {
  const o = planFor(g).out;
  return { kind: 'single', label: g.id, prefillGpu: g.id, decodeGpu: g.id, found: o.found, why: o.found ? null : `no layout meets the targets (fastest TPOT ${ms(o.floors.tpotS)}, TTFT ${ms(o.floors.ttftS)})`,
    mode: o.mode, provisionedGpus: o.provisionedGpus, costPerHour: o.costPerHour, costPerMOutputTokens: o.found ? o.costPerMOutputTokens : null,
    pools: o.pools.map(p => ({ ...p, gpu: g.id })), estimates: o.estimates, kvTransfer: null, estimated: g.estimated ? [g.id] : [] };
}
function mixedOption(gP, gD) {
  const sP = settingsFor(gP), sD = settingsFor(gD), r = M.planMixed(sP, sD);
  const pool = (role, p) => ({ role, gpu: p.gpu, instances: p.N, layout: p.label, gpusPerInstance: p.g, nodes: p.nodes, spareNodes: p.spareNodes, provisionedGpus: p.provGPUs, costPerHour: p.costPerHour });
  return { kind: 'mixed', label: `${gP.id} → ${gD.id}`, prefillGpu: gP.id, decodeGpu: gD.id, found: r.feasible, why: r.feasible ? null : r.why,
    mode: 'disagg', provisionedGpus: r.feasible ? r.provGPUs : null, costPerHour: r.feasible ? r.costPerHour : null, costPerMOutputTokens: r.feasible ? r.perMOut : null,
    pools: r.feasible ? [pool('prefill', r.prefill), pool('decode', r.decode)] : [],
    estimates: r.feasible ? { ttftAvgS: r.prefill.ttftAvg, ttftPeakS: r.prefill.ttftPeak, tpotS: r.decode.tpotOp } : null,
    kvTransfer: r.feasible ? { nicGbps: r.xferGbps, avgS: r.prefill.xferAvg, peakS: r.prefill.xferPeak } : null,
    estimated: [gP, gD].filter(g => g.estimated).map(g => g.id) };
}
// ---- CPU sockets alone, no accelerator (src/hostcpu.js cpuOnlyPlan) -------------------------------------------------
const cpuOnly = opt['cpu-only'] || input.cpuOnly;
if (cpuOnly) {
  if (cpuOnly === true) die(`--cpu-only takes a host CPU id: ${A.HOST_CPUS.map(x => x.id).join(', ')}`);
  const g0 = gpus.find(x => x.id === (opt.gpu || input.gpu || 'B200')) || gpus[0];
  const s = settingsFor(g0), o = H.cpuOnlyPlan(s, String(cpuOnly));
  if (!o.ok) die(o.error);
  const { r: _r, ...rest } = o;
  const out = { model: m.name, modelId: m.id, weightCoverage: C.weightCoverage(m), targets: { ttftMs: s.ttft, tpotMs: s.tpot, concurrency: s.conc, contextTokens: s.ctx }, ...rest };
  if (opt.json) console.log(JSON.stringify(out, null, 2));
  else {
    console.log(`${m.name} on ${o.cpuLabel} sockets alone (no accelerator)`);
    showCoverage(out.weightCoverage);
    if (o.assumed.length) console.log(`  Assumed: ${o.assumed.join(', ')}. ${o.note}`);
    if (!o.found) console.log(`  ${o.why}`);
    else {
      console.log(`  ${o.pools.map(p => `${p.role}: ${p.instances} × ${p.layout}`).join('; ')}, ${o.precision.weights} weights${o.oneSocketWhy ? ` (one socket alone: ${o.oneSocketWhy})` : ''}`);
      console.log(`  ${o.sockets} socket${o.sockets === 1 ? '' : 's'} serving → ${o.servers} × ${o.socketsPerServer}-socket server${o.servers === 1 ? '' : 's'} = ${o.provisionedSockets} sockets provisioned${o.kw ? `, ${o.kw.toFixed(1)} kW CPU TDP` : ''}`);
      console.log(`  TTFT ${ms(o.estimates.ttftAvgS)} avg / ${ms(o.estimates.ttftPeakS)} peak prompt; TPOT ${ms(o.estimates.tpotS)} (targets ${s.ttft} / ${s.tpot} ms); decode is ${o.decodeBound}-bound`);
      if (isFinite(o.costPerMOutputTokens)) console.log(`  $${o.costPerMOutputTokens.toFixed(2)} per 1M output tokens at a placeholder $${(o.costPerHour / o.provisionedSockets).toFixed(2)}/socket-hr`);
    }
    console.log('  Uncalibrated: one roofline with a decode bandwidth efficiency derived from one published CPU run; see docs/HOST-CPU.md.');
  }
  process.exit(o.found ? 0 : 1);
}
const pdSearch = opt['pd-search'] || input.pdSearch, preGpu = opt['prefill-gpu'] || input.prefillGpu, decGpu = opt['decode-gpu'] || input.decodeGpu;
if (pdSearch || preGpu || decGpu) {
  const find = id => gpus.find(x => x.id === String(id).trim()) || die(`Unknown GPU "${id}". Use --list.`);
  if (!pdSearch && !(preGpu && decGpu)) die('--prefill-gpu and --decode-gpu go together (or --pd-search G1,G2,…)');
  const ids = pdSearch ? [...new Set((Array.isArray(pdSearch) ? pdSearch : String(pdSearch).split(',')).map(x => String(x).trim()).filter(Boolean))] : [preGpu, decGpu];
  if (pdSearch && ids.length < 2) die('--pd-search needs at least two GPU ids');
  if (ids.length > 8) die('--pd-search takes up to 8 GPU ids (every ordered pair is sized)');
  const chips = ids.map(find);
  const results = [...new Set(chips)].map(singleOption);
  if (pdSearch) { for (const a of chips) for (const b of chips) if (a !== b) results.push(mixedOption(a, b)); }
  else if (chips[0] !== chips[1]) results.push(mixedOption(chips[0], chips[1]));
  results.sort((a, b) => (b.found - a.found) || ((a.costPerHour ?? Infinity) - (b.costPerHour ?? Infinity)) || (a.kind === 'single' ? -1 : 1));
  const s0 = settingsFor(chips[chips.length - 1]);
  const best = results.find(o => o.found) || null, bestSingle = results.find(o => o.found && o.kind === 'single') || null, bestMixed = results.find(o => o.found && o.kind === 'mixed') || null;
  const verdict = !best ? 'No chip or pair meets the targets.'
    : !bestMixed ? `No prefill/decode pair meets the targets; ${bestSingle.label} alone is cheapest.`
      : !bestSingle ? `Only a pair meets the targets: ${bestMixed.label}.`
        : bestMixed.costPerHour < bestSingle.costPerHour ? `Splitting pays: ${bestMixed.label} is $${(bestSingle.costPerHour - bestMixed.costPerHour).toFixed(2)}/h (${((1 - bestMixed.costPerHour / bestSingle.costPerHour) * 100).toFixed(1)}%) below ${bestSingle.label} alone${bestMixed.costPerHour > bestSingle.costPerHour * 0.95 ? '; under 5%, which is small next to running two kinds of chip' : ''}.`
          : `${bestSingle.label} alone is cheapest; the best pair, ${bestMixed.label}, costs $${(bestMixed.costPerHour - bestSingle.costPerHour).toFixed(2)}/h more.`;
  const verdictEst = best && best.estimated.length ? ` ${best.estimated.join(' and ')} figures are estimated.` : '';
  const summary = { model: m.name, modelId: m.id, weightCoverage: C.weightCoverage(m), targets: { ttftMs: s0.ttft, tpotMs: s0.tpot, concurrency: s0.conc, contextTokens: s0.ctx }, verdict: verdict + verdictEst, best: best && best.label, results };
  if (opt.json) console.log(JSON.stringify(summary, null, 2));
  else {
    console.log(`${m.name}: each chip alone and prefill → decode pairs, cheapest first (TTFT ${s0.ttft} ms, TPOT ${s0.tpot} ms)`);
    showCoverage(summary.weightCoverage);
    const est = [...new Set(results.flatMap(o => o.estimated))];
    if (est.length) console.log(`  Estimated figures (not measured, some assumed): ${est.join(', ')}. aiinfra sizer --gpu ID says which.`);
    for (const o of results) console.log(o.found
      ? `  ${(o.kind === 'single' ? `${o.label} alone` : o.label).padEnd(24)} ${String(o.provisionedGpus).padStart(5)} chips  $${o.costPerHour.toFixed(0).padStart(5)}/h  $${o.costPerMOutputTokens.toFixed(2)}/M out  ${o.pools.map(p => `${p.role} ${p.instances}×${p.layout}${o.kind === 'mixed' ? ` on ${p.gpu}` : ''}`).join(', ')}  TTFT ${ms(o.estimates.ttftPeakS)} peak, TPOT ${ms(o.estimates.tpotS)}${o.kvTransfer ? `, KV ${ms(o.kvTransfer.peakS)} at ${o.kvTransfer.nicGbps} Gb/s` : ''}`
      : `  ${(o.kind === 'single' ? `${o.label} alone` : o.label).padEnd(24)}  ${o.why}`);
    console.log(`  ${summary.verdict}`);
    if (results.some(o => o.kind === 'mixed')) console.log('  Pairs: each pool has its own nodes and, with N+1, its own spare; the KV cache moves over the slower NIC, and both engines must share the model\'s KV layout and an RDMA fabric (NIXL/UCX).');
  }
  process.exit(best ? 0 : 1);
}

const compare = opt.compare || input.compare;
if (compare) {
  const ids = (Array.isArray(compare) ? compare : String(compare).split(',')).map(x => String(x).trim()).filter(Boolean);
  const rows = ids.map(id => { const g = gpus.find(x => x.id === id) || die(`Unknown GPU "${id}". Use --list.`); return planFor(g).out; });
  rows.sort((a, b) => (b.found - a.found) || ((a.costPerHour ?? Infinity) - (b.costPerHour ?? Infinity)));
  if (opt.json) console.log(JSON.stringify({ model: m.name, modelId: m.id, results: rows }, null, 2));
  else {
    console.log(`${m.name}: cheapest first`);
    showCoverage(C.weightCoverage(m));
    const est = rows.filter(o => o.gpuEstimated).map(o => o.gpuId);
    if (est.length) console.log(`  Estimated figures (not measured, some assumed): ${est.join(', ')}. aiinfra sizer --gpu ID says which.`);
    for (const o of rows) console.log(o.found
      ? `  ${o.gpu.padEnd(30)} ${String(o.provisionedGpus).padStart(5)} GPUs  $${o.costPerHour.toFixed(0)}/h  ${o.pools.map(p => `${p.role} ${p.instances}×${p.layout}`).join(', ')}  TTFT ${ms(o.estimates.ttftPeakS)} peak, TPOT ${ms(o.estimates.tpotS)}`
      : `  ${o.gpu.padEnd(30)}  no layout meets the targets (fastest TPOT ${ms(o.floors.tpotS)}, TTFT ${ms(o.floors.ttftS)})`);
  }
  process.exit(rows.some(o => o.found) ? 0 : 1);
}

const gpuId = opt.gpu || input.gpu || 'B200';
const g = gpus.find(x => x.id === gpuId) || die(`Unknown GPU "${gpuId}". Use --list.`);
const { s, r, out } = planFor(g);
if (opt.json) console.log(JSON.stringify(out, null, 2));
else if (!r.chosen) { showEstimated(g); showCoverage(out.weightCoverage); console.log(`No ${g.label} layout meets TTFT ${s.ttft} ms / TPOT ${s.tpot} ms for ${m.name}. Fastest possible: TPOT ${ms(r.tpotFloor)}, peak-prompt TTFT ${ms(r.ttftFloor)}.`); }
else {
  console.log(`${m.name} on ${g.label}`);
  showEstimated(g);
  showCoverage(out.weightCoverage);
  console.log(`  ${out.pools.map(p => `${p.role}: ${p.instances} × ${p.layout}`).join('; ')}`);
  console.log(`  ${out.gpus} GPUs serving → ${out.nodes} × ${out.gpusPerNode}-GPU ${out.gpusPerNode > 8 ? 'racks' : 'nodes'} = ${out.provisionedGpus} GPUs provisioned`);
  console.log(`  TTFT ${ms(out.estimates.ttftAvgS)} avg / ${ms(out.estimates.ttftPeakS)} peak prompt; TPOT ${ms(out.estimates.tpotS)} (targets ${s.ttft} / ${s.tpot} ms)`);
  if (isFinite(out.costPerMOutputTokens)) console.log(`  $${out.costPerMOutputTokens.toFixed(2)} per 1M output tokens at $${s.price}/GPU-hr`);
  console.log(`  ${r.reason}`);
  showHost(out.hostCpu);
  if (out.calibration) console.log(`  calibrated efficiencies (${out.calibration.profile}, fit on ${out.calibration.fitOn || 'measurements'}): ${Object.entries(out.calibration.efficiencies).map(([k, v]) => `${k} ${v}`).join(', ')}`);
}
if (opt.fleetscope) {
  const x = X.toGraph(r);
  if (!x.ok) die('FleetScope export skipped: ' + x.errors.join(' '));
  writeFileSync(opt.fleetscope, JSON.stringify(x.graph, null, 1));
  console.error(`FleetScope graph written to ${opt.fleetscope}. ${x.notes.join(' ')}`);
}
process.exit(r.chosen ? 0 : 1);
