// ClusterProof explain: a share of the nodes that comes out to a whole number of nodes is that number. "At least 90%
// of 10 nodes" is 9 nodes, not 10; "at least 57% of 100 nodes" is 57, not 58. At least rounds a fraction up and at
// most rounds it down (the rule the golden files pin: 90% of 16 is 15, 10% of 16 is 1), but a whole number stays.
// Every number below is an example, not a published offer or a measurement.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate, explain } from '../src/clusterproof/contract.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const MI300X = path.join(here, '..', '..', 'docs', 'examples', 'clusterproof', 'mi300x-neocloud.yaml');
const base = fs.readFileSync(MI300X, 'utf8');

// the MI300X example (minHealthyNodes 90 percent, maxNodes 10 percent) with its node count and shares changed
function lines({ nodes, healthy = '90 percent', stragglers = '10 percent' }) {
  const swap = (text, re, to) => { assert.match(text, re); return text.replace(re, to); };
  let t = swap(base, /^ {2}nodes: 16 /m, `  nodes: ${nodes} `);
  t = swap(t, /minHealthyNodes: 90 percent/, `minHealthyNodes: ${healthy}`);
  t = swap(t, /maxNodes: 10 percent/, `maxNodes: ${stragglers}`);
  const v = validate(t, 'example.yaml');
  assert.deepEqual(v.errors, []);
  const e = explain(v);
  return { healthy: e.terms.find(x => x.id === 'serving-capacity').lines[0], stragglers: e.terms.find(x => x.id === 'stragglers').lines[0] };
}

test('at least a share that is a whole number of nodes is that many nodes, not one more', () => {
  assert.match(lines({ nodes: 10 }).healthy, /At least 90% of the 10 nodes \(9\) are healthy/);
  assert.match(lines({ nodes: 8, healthy: '50 percent' }).healthy, /At least 50% of the 8 nodes \(4\) are healthy/);
  // 57 × 0.01 is 0.5700000000000001 in floating point: 100 nodes of it is still 57
  assert.match(lines({ nodes: 100, healthy: '57 percent' }).healthy, /At least 57% of the 100 nodes \(57\) are healthy/);
  assert.match(lines({ nodes: 10, healthy: '70 percent' }).healthy, /At least 70% of the 10 nodes \(7\) are healthy/);
  assert.match(lines({ nodes: 64, healthy: '100 percent' }).healthy, /At least 100% of the 64 nodes \(64\) are healthy/);
});

test('a fraction of a node still rounds toward the promise', () => {
  assert.match(lines({ nodes: 16 }).healthy, /At least 90% of the 16 nodes \(15\)/, '14.4 up to 15');
  assert.match(lines({ nodes: 16 }).stragglers, /At most 10% of the 16 nodes \(1\)/, '1.6 down to 1');
  assert.match(lines({ nodes: 10, stragglers: '30 percent' }).stragglers, /At most 30% of the 10 nodes \(3\)/);
  assert.match(lines({ nodes: 100, stragglers: '29 percent' }).stragglers, /At most 29% of the 100 nodes \(29\)/, '0.29 × 100 is 28.999999999999996');
});
