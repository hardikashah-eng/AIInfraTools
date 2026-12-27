// The router's wait estimate counts the prompt tokens waiting in a pool's queue. A request that is admitted to a
// different instance than the one holding its session's prefix loses its cache hit and costs more prefill than it
// queued with; the backlog must still drop by what it added, or it falls below zero and the pool looks idle forever.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const E = require('../src/engine.js'), TP = require('../src/templates.js');
const lookup = (k, s) => E.scaleTrace(E.genTrace(k, 7), s || 1, 7);

// The Coding agent fleet template: 6 on-prem H100 instances (one GPU each for the 32B model), primary-first routing
// to an autoscaled neocloud pool that starts empty.
const runs = {};
function agentFleet(affinity) {
  if (runs[affinity]) return runs[affinity];
  const g = TP.TEMPLATES.find(t => t.id === 'agent').build();
  g.nodes.find(n => n.id === 'rt').cfg.affinity = affinity;
  const R = E.simulate(E.compileGraph(g, lookup).spec);
  return (runs[affinity] = { R, toNeo: R.reqs.filter(r => r.pPool === 'neo').length });
}

test('queued prompt tokens: locality misses at admission do not hide the on-prem backlog from spill', () => {
  const ideal = agentFleet('ideal');
  assert.ok(ideal.toNeo > 0, 'without locality the burst spills to the neocloud');
  for (const affinity of ['session', 'none']) {
    const { R, toNeo } = agentFleet(affinity);
    // On main the backlog went tens of millions of tokens below zero, so no request ever spilled and the
    // neocloud never scaled: every run reported 6 GPUs at peak and all traffic on-prem.
    assert.ok(toNeo > 100, affinity + ': ' + toNeo + ' requests spilled to the neocloud');
    assert.ok(R.summary.peakGpus > 6, affinity + ': peak ' + R.summary.peakGpus + ' GPUs');
  }
});

test('queued prompt tokens: KV-aware routing with spill beats the same fleet without it', () => {
  const kv = agentFleet('session').R.summary, none = agentFleet('none').R.summary;
  assert.ok(kv.slo > none.slo + 0.2, 'session ' + kv.slo + ' vs none ' + none.slo);
});
