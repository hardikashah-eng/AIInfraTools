// The optimiser's growth step on a target that more instances can't reach. Before: it grew the failing pool x1.25
// per step for up to 40 steps whatever the outcome did, so the xpd template at --target 1 ended at 71,718 decode
// instances with the SLO stuck at 35.1% from the first step, and the agent template (whose SLO stops at 98.5% from
// 55 instances) was still growing past 18,800 instances after two minutes and 2.5 GB. `fleetops optimize candidates
// --graph` runs the same code at its default target 0.99, and so does the browser editor's "Find the cheapest setup".
// After: once growing the same pool leaves the outcome unchanged three times in a row, it stops with status
// 'stalled', names the pool and keeps the graph from before the flat run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const O = require('../src/optimize.js'), TP = require('../src/templates.js');
const build = id => TP.TEMPLATES.find(t => t.id === id).build();

// Runs the optimiser step by step and fails as soon as a growth step passes `cap` instances, so the old unbounded
// growth fails in seconds here instead of running for minutes.
function run(graph, opt, cap = 1000) {
  const it = O.optimizeIter(graph, opt), sizes = [];
  for (;;) {
    const x = it.next();
    if (x.done) return { r: x.value, sizes };
    const m = /^Growing .+ to (\d+)/.exec(x.value.text);
    if (m) { sizes.push(+m[1]); assert.ok(+m[1] <= cap, `grew a pool to ${m[1]} instances: ${x.value.text}`); }
  }
}

test('a pool whose growth changes nothing: stops after three flat steps with status stalled and the pre-flat graph', () => {
  const { r, sizes } = run(build('xpd'), { target: 1, maxEvals: 40 });
  assert.equal(r.status, 'stalled');
  assert.deepEqual(sizes, [13, 17, 22], 'three growth steps of the decode pool, all with the same outcome');
  assert.deepEqual(r.stalled && { name: r.stalled.name, size: r.stalled.size }, { name: 'Neocloud decode', size: 10 });
  assert.equal(r.stalled.slo, r.after.slo);
  assert.equal(r.after.ok, false);
  assert.equal(r.evals, 4);
  const decode = r.graph.nodes.find(n => n.type === 'pool' && n.cfg.name === 'Neocloud decode');
  assert.equal(decode.cfg.autoscale ? decode.cfg.max : decode.cfg.instances, 10, 'the returned graph is the one from before the flat run');
});

test('a target above where the SLO levels off (agent template, target 1 and the CLI default 0.99) stops within a few hundred instances', () => {
  for (const target of [1, 0.99]) {
    const { r, sizes } = run(build('agent'), { target, maxEvals: 40 });
    assert.equal(r.status, 'stalled', `target ${target}`);
    assert.ok(Math.max(...sizes) <= 200, `largest pool tried: ${Math.max(...sizes)}`);
    assert.ok(r.after.slo < target && r.after.slo > 0.98, `closest SLO ${r.after.slo}`);
  }
});

test('reachable targets are unchanged: the agent template still meets 95% the same way', () => {
  const { r, sizes } = run(build('agent'), { target: 0.95, maxEvals: 40 });
  assert.equal(r.status, 'ok');
  assert.deepEqual(sizes, [8, 10, 13], 'the SLO falls on the first step and is met on the third; neither is a flat run');
  assert.ok(r.after.ok && r.after.slo >= 0.95);
});
