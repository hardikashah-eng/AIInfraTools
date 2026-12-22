import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// An FP4 plan exported to FleetScope keeps its FP4 weights: FleetScope's engine sizes wPrec 'fp4' at 0.5625 bytes per
// weight (fleetscope/src/engine.js profile()), the same figure as the sizer (src/model.js). Exported as FP8, the graph
// held 1.78× the weights, so pools the sizer fits had little or no KV cache left in FleetScope.
const require = createRequire(import.meta.url);
const C = require('../src/catalog.js'), M = require('../src/model.js'), X = require('../src/fleetscope.js');
const E = require('../../fleetscope/src/engine.js');
const run = (model, gpu, over) => {
  const m = C.MODELS.find(x => x.id === model), g = C.GPUS.find(x => x.id === gpu);
  const r = M.plan(Object.assign({}, M.SETTINGS, m, g, { model, gpu, modelLabel: m.name, gpuLabel: g.label }, over), { noSens: true });
  const x = X.toGraph(r);
  assert.ok(x.ok, (x.errors || []).join('; '));
  const c = E.compileGraph(x.graph, () => []);
  assert.deepEqual(c.errors, []);
  return { m, x, R: E.simulate(c.spec) };
};

test('an FP4 plan exports FP4 weights, and FleetScope holds them at the sizer\'s 0.5625 bytes per weight', () => {
  const { m, x, R } = run('llama33-70b', 'B200', { wprec: 'fp4' });
  assert.equal(x.graph.nodes.find(n => n.type === 'model').cfg.wPrec, 'fp4');
  for (const p of R.pools) assert.equal(p.P.wBytes, m.total * 1e9 * 0.5625, p.id);
  assert.doesNotMatch(x.notes.join(' '), /no FP4 path/);
  assert.match(x.notes.join(' '), /FP8 rate/, 'the note says what FleetScope still does differently');
});

test('DeepSeek-V3 at FP4 on B300: the 2-GPU prefill pool the sizer fits still fits its weights in FleetScope', () => {
  // 671B × 0.5625 = 377 GB fits on 2 × 288 GB; at FP8 (671 GB) it does not, and FleetScope gave the pool no KV cache.
  const { x, R } = run('deepseek-v3', 'B300', { wprec: 'fp4' });
  assert.equal(x.graph.nodes.find(n => n.type === 'model').cfg.wPrec, 'fp4');
  const pre = R.pools.find(p => p.role === 'prefill');
  assert.ok(pre, 'the plan is disaggregated');
  assert.equal(pre.P.tp, 2);
  assert.ok(pre.P.kvCap > 0, 'prefill pool has KV cache: ' + pre.P.kvCap);
});

test('BF16 and FP8 plans export as before', () => {
  for (const wprec of ['bf16', 'fp8']) {
    const { x } = run('llama33-70b', 'B200', { wprec });
    assert.equal(x.graph.nodes.find(n => n.type === 'model').cfg.wPrec, wprec);
    assert.ok(!x.notes.some(n => /FP4/.test(n)), wprec);
  }
});
