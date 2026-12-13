// Prefill on one chip, decode on another (planMixed, --prefill-gpu/--decode-gpu, --pd-search): each pool sized by the
// same physics as on its own chip, the KV cache at the slower NIC, each pool in its own nodes with its own spare.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const M = require('../src/model.js'), C = require('../src/catalog.js');
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'size.mjs');
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
const gpu = id => C.GPUS.find(g => g.id === id);
const S = (model, id, over = {}) => Object.assign({}, M.SETTINGS, C.MODELS.find(m => m.id === model), gpu(id), { gpu: id, gpuLabel: gpu(id).label }, over);
const LONG = { avgIn: 16000, peakIn: 64000, ctx: 131072 };

test('the same chip on both sides sizes each pool exactly as the disaggregated plan does', () => {
  for (const [model, id] of [['llama33-70b', 'MI355X'], ['deepseek-v3', 'B200'], ['gpt-oss-120b', 'H200']]) {
    const s = S(model, id, { mode: 'disagg' }), p = M.plan(s, { noSens: true }), x = M.planMixed(s, s);
    assert.ok(x.feasible, `${model} on ${id}`);
    assert.equal(x.prefill.N, p.dis.P.N); assert.equal(x.prefill.label, p.dis.P.label); assert.equal(x.prefill.ttftPeak, p.dis.P.ttftPeak);
    assert.equal(x.decode.N, p.dis.D.N); assert.equal(x.decode.label, p.dis.D.label); assert.equal(x.decode.tpotOp, p.dis.D.tpotOp);
    assert.equal(x.prefill.xferAvg, p.dis.P.xferAvg, 'same NIC, same transfer');
    // separate nodes and a spare per pool never take fewer chips than one shared pool of nodes
    assert.ok(x.provGPUs >= p.chosen.provGPUs);
  }
});

test('the KV cache moves at the slower NIC: half the NIC, twice the transfer', () => {
  const fast = S('llama33-70b', 'MI355X', LONG), slow = Object.assign({}, fast, { gpu: 'slow-nic', nicGbps: fast.nicGbps / 2 });
  const a = M.planMixed(fast, fast), b = M.planMixed(fast, slow), c = M.planMixed(slow, fast);
  assert.equal(b.xferGbps, fast.nicGbps / 2); assert.equal(c.xferGbps, fast.nicGbps / 2);
  const t = x => x.prefill.xferPeak - 0.002;
  assert.equal(a.prefill.label, b.prefill.label, 'the same prefill layout');
  assert.ok(Math.abs(t(b) / t(a) - 2) < 1e-9);
  assert.ok(b.prefill.ttftPeak > a.prefill.ttftPeak);
});

test('cost is each pool at its own price; N+1 keeps a spare per pool; $/M from the day\'s output tokens', () => {
  const sP = S('llama33-70b', 'Gaudi3', LONG), sD = S('llama33-70b', 'MI300X', LONG);
  const x = M.planMixed(sP, sD);
  assert.ok(x.feasible);
  assert.equal(x.prefill.gpu, 'Gaudi3'); assert.equal(x.decode.gpu, 'MI300X');
  for (const [p, s] of [[x.prefill, sP], [x.decode, sD]]) {
    assert.equal(p.provGPUs, (p.nodes + p.spareNodes) * p.nodeGPUs);
    assert.equal(p.costPerHour, p.provGPUs * s.price);
    assert.ok(p.spareNodes >= 1, 'a spare of each chip');
    assert.ok(p.nodes * p.nodeGPUs >= p.gpus);
  }
  assert.equal(x.costPerHour, x.prefill.costPerHour + x.decode.costPerHour);
  assert.ok(Math.abs(x.perMOut - x.costPerHour * 24 / (sD.dau * sD.rpu * sD.avgOut / 1e6)) < 1e-9);
  const noSpare = M.planMixed(Object.assign({}, sP, { nPlus1: false }), Object.assign({}, sD, { nPlus1: false }));
  assert.equal(noSpare.prefill.spareNodes, 0); assert.equal(noSpare.decode.spareNodes, 0);
  assert.ok(noSpare.costPerHour < x.costPerHour);
});

test('a pool no layout can serve says which side and why', () => {
  const big = S('llama31-405b', 'H200'), small = S('llama31-405b', 'L40S', { tpot: 8 });
  const d = M.planMixed(big, Object.assign({}, small, { tpot: 8 }));
  assert.equal(d.feasible, false); assert.match(d.why, /no NVIDIA L40S .* decode layout meets TPOT 8 ms/);
  const p = M.planMixed(S('llama33-70b', 'L40S', { ttft: 50 }), S('llama33-70b', 'H200', { ttft: 50 }));
  assert.equal(p.feasible, false); assert.match(p.why, /prefill layout meets TTFT 50 ms \(/);
});

test('--prefill-gpu/--decode-gpu: the pair against each chip alone, cheapest first, with a verdict', () => {
  const r = run(['--model', 'llama33-70b', '--prefill-gpu', 'Gaudi3', '--decode-gpu', 'MI300X', '--set', 'avgIn=16000', '--set', 'peakIn=64000', '--set', 'ctx=131072', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.deepEqual(j.results.map(o => o.kind).sort(), ['mixed', 'single', 'single']);
  const costs = j.results.map(o => o.costPerHour); assert.deepEqual(costs, costs.slice().sort((a, b) => a - b));
  const mixed = j.results.find(o => o.kind === 'mixed');
  assert.equal(mixed.label, 'Gaudi3 → MI300X'); assert.deepEqual(mixed.pools.map(p => [p.role, p.gpu]), [['prefill', 'Gaudi3'], ['decode', 'MI300X']]);
  assert.equal(mixed.provisionedGpus, mixed.pools.reduce((a, p) => a + p.provisionedGpus, 0));
  assert.deepEqual(mixed.estimated, ['Gaudi3']); assert.ok(mixed.kvTransfer.peakS > 0);
  assert.equal(j.best, j.results[0].label);
  assert.match(j.verdict, /Splitting pays|alone is cheapest/);
  if (j.results[0].estimated.length) assert.match(j.verdict, /figures are estimated/);
  const t = run(['--model', 'llama33-70b', '--prefill-gpu', 'B200', '--decode-gpu', 'MI355X']);
  assert.equal(t.status, 0); assert.match(t.stdout, /B200 → MI355X/); assert.match(t.stdout, /MI355X alone/); assert.match(t.stdout, /^ {2}Pairs: each pool has its own nodes/m);
});

test('--pd-search: every chip alone and every ordered pair; usage errors exit 2', () => {
  const j = JSON.parse(run(['--model', 'llama33-70b', '--pd-search', 'MI355X,B200,Gaudi3', '--json']).stdout);
  assert.equal(j.results.length, 3 + 6);
  assert.equal(new Set(j.results.map(o => o.label)).size, 9);
  const found = j.results.filter(o => o.found);
  assert.deepEqual(found.map(o => o.costPerHour), found.map(o => o.costPerHour).sort((a, b) => a - b));
  // nothing meets a 2 ms TPOT: exit 1, every option says why
  const none = run(['--model', 'llama31-405b', '--pd-search', 'L40S,H100', '--set', 'tpot=2', '--json']);
  assert.equal(none.status, 1); assert.ok(JSON.parse(none.stdout).results.every(o => !o.found && o.why));
  for (const a of [['--prefill-gpu', 'H100'], ['--pd-search', 'H100'], ['--pd-search', 'A100,H100,H200,B200,B300,L40S,MI300X,MI325X,MI355X'], ['--prefill-gpu', 'H100', '--decode-gpu', 'nope']]) {
    const r = run(['--model', 'llama33-70b', ...a]); assert.equal(r.status, 2, a.join(' ')); assert.ok(r.stderr.trim());
  }
});
