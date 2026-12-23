// fleetops rollout plan: a wave no larger than the cut before it is left out, so no wave is empty and no node is in
// two waves. The waves were filtered against the wave before them in the list, not the last one kept, so a canary of
// 3 with waves 10%,25%,100% on 8 nodes gave cuts 3, 2, 8: an empty wave 1 queued for approval, and the canary's third
// node moved again in wave 2.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemStore } from '../src/memstore.mjs';
import * as RO from '../src/rollout.mjs';

const fleet = n => {
  const s = new MemStore();
  s.append('inventory', Array.from({ length: n }, (_, i) => ({ t: 1000, node: `gpu-${String(i).padStart(2, '0')}`, sku: 'H100', rack: `rack-${i % 2}`, versions: { driver: '550.54.15' } })));
  return s;
};
const check = (p, n) => {
  const all = p.stages.flatMap(s => s.nodes);
  for (const s of p.stages) assert.ok(s.nodes.length > 0, `${s.title} has no nodes`);
  assert.equal(new Set(all).size, all.length, `a node is in two waves: ${p.stages.map(s => s.nodes.join(',')).join(' | ')}`);
  assert.equal(all.length, n);
};

test('a canary larger than the first waves: those waves are left out, no node moves twice', () => {
  const p = RO.plan(fleet(8), { field: 'driver', version: '560.35.03', canary: 3, waves: ['10%', '25%', '100%'], now: 2000 });
  check(p, 8);
  assert.deepEqual(p.stages.map(s => s.nodes.length), [3, 5]);
  assert.match(p.stages[1].title, /^wave 1: .* on 5 node\(s\)$/);
});

test('the default canary of 2 with a 10% wave on 6 nodes: no empty wave', () => {
  const p = RO.plan(fleet(6), { field: 'driver', version: '560.35.03', waves: ['10%', '25%', '100%'], now: 2000 });
  check(p, 6);
  assert.deepEqual(p.stages.map(s => s.nodes.length), [2, 4]);
});

test('fixed sizes out of order: only the waves that reach past the last kept one stay', () => {
  const p = RO.plan(fleet(10), { field: 'driver', version: '560.35.03', canary: 2, waves: ['6', '4', '5', '10'], now: 2000 });
  check(p, 10);
  assert.deepEqual(p.stages.map(s => s.nodes.length), [2, 4, 4]);
});

test('waves that grow stay as they were', () => {
  const p = RO.plan(fleet(8), { field: 'driver', version: '560.35.03', canary: 2, waves: ['25%', '50%', '100%'], now: 2000 });
  check(p, 8);
  assert.deepEqual(p.stages.map(s => s.nodes.length), [2, 2, 4]);
});
