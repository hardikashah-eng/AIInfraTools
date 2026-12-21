// aiinfra preflight: a nodeSelectorTerm as the scheduler reads it. The Kubernetes API reference (NodeSelectorTerm):
// "A null or empty node selector term matches no objects. The requirements of them are ANDed."
// (https://kubernetes.io/docs/reference/kubernetes-api/core/pod-v1/#NodeAffinity; the comment on NodeSelectorTerm in
// k8s.io/api core/v1 types.go).
// matchFields: the scheduler (k8s.io/component-helpers scheduling/corev1/nodeaffinity) compares them with the node's
// fields, of which there is one, metadata.name; pod validation allows only that key, In or NotIn, and one value.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as P from '../bin/preflight.mjs';
import { parseYaml } from '../inference-ops/src/cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIXED = path.join(ROOT, 'tests/fixtures/preflight/mixed');
const node = (name, labels = {}) => ({ metadata: { name, labels }, spec: {} });
const terms = (...t) => ({ affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: t } } } });
const name = (operator, values) => ({ key: 'metadata.name', operator, values });
const NONE = /node affinity/;

test('a null or empty nodeSelectorTerm matches no node', () => {
  assert.match(P.landsOn(node('a', { x: '1' }), terms({})), NONE);
  assert.match(P.landsOn(node('a', { x: '1' }), terms({ matchExpressions: [] })), NONE);
  assert.match(P.landsOn(node('a', { x: '1' }), terms({ matchExpressions: [], matchFields: [] })), NONE);
  assert.match(P.landsOn(node('a', { x: '1' }), terms(null)), NONE);
  // terms are ORed: an empty one beside a matching one still lets the pod land
  assert.equal(P.landsOn(node('a', { x: '1' }), terms({}, { matchExpressions: [{ key: 'x', operator: 'Exists' }] })), null);
  // no required node affinity at all is no constraint
  assert.equal(P.landsOn(node('a'), {}), null);
});

test('matchFields on metadata.name are read, and ANDed with matchExpressions', () => {
  assert.equal(P.landsOn(node('a'), terms({ matchFields: [name('In', ['a'])] })), null);
  assert.match(P.landsOn(node('a'), terms({ matchFields: [name('In', ['b'])] })), NONE);
  assert.equal(P.landsOn(node('a'), terms({ matchFields: [name('NotIn', ['b'])] })), null);
  assert.match(P.landsOn(node('a'), terms({ matchFields: [name('NotIn', ['a'])] })), NONE);
  // ANDed within a term
  assert.match(P.landsOn(node('a', { x: '1' }), terms({ matchExpressions: [{ key: 'x', operator: 'Exists' }], matchFields: [name('In', ['b'])] })), NONE);
  assert.equal(P.landsOn(node('a', { x: '1' }), terms({ matchExpressions: [{ key: 'x', operator: 'Exists' }], matchFields: [name('In', ['a'])] })), null);
  // ORed across terms
  assert.equal(P.landsOn(node('a'), terms({ matchFields: [name('In', ['b'])] }, { matchFields: [name('In', ['a'])] })), null);
  // what the API server would reject matches nothing: another field, another operator, other than one value
  assert.match(P.landsOn(node('a'), terms({ matchFields: [{ key: 'spec.unschedulable', operator: 'In', values: ['a'] }] })), NONE);
  assert.match(P.landsOn(node('a'), terms({ matchFields: [name('Exists')] })), NONE);
  assert.match(P.landsOn(node('a'), terms({ matchFields: [name('In', ['a', 'b'])] })), NONE);
});

test('the mixed cluster: a node agent pinned by matchFields misses the other nodes, and the values printed keep the pin', () => {
  const chart = P.chartValues();
  const pinned = P.merge(chart, { nodeAgent: terms({ matchFields: [name('In', ['h100-a'])] }) });
  const r = P.preflight(P.dirCluster(MIXED), { namespace: 'ai', values: pinned });
  const nv = r.vendors.find(x => x.vendor === 'nvidia');
  assert.equal(nv.nodeAgent.reaches, 1, 'the scheduler places it on h100-a only');
  assert.deepEqual(nv.nodeAgent.missed, [{ node: 'h100-b', why: 'none of the node affinity labels' }]);
  const printed = parseYaml(r.nodeAgentValues).nodeAgent;
  const t = printed.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms;
  assert.deepEqual(t[0].matchFields, [name('In', ['h100-a'])], 'the values printed keep the term\'s matchFields');
  const again = P.preflight(P.dirCluster(MIXED), { namespace: 'ai', values: P.merge(pinned, { nodeAgent: printed }) });
  for (const x of again.vendors) assert.equal(x.nodeAgent.missed.length, 0, x.vendor);
});

test('the mixed cluster: a node agent whose only term is empty lands nowhere', () => {
  const r = P.preflight(P.dirCluster(MIXED), { namespace: 'ai', values: P.merge(P.chartValues(), { nodeAgent: terms({}) }) });
  for (const x of r.vendors) assert.equal(x.nodeAgent.reaches, 0, x.vendor);
  const printed = parseYaml(r.nodeAgentValues).nodeAgent;
  const again = P.preflight(P.dirCluster(MIXED), { namespace: 'ai', values: P.merge(P.chartValues(), { nodeAgent: printed }) });
  for (const x of again.vendors) assert.equal(x.nodeAgent.missed.length, 0, x.vendor);
});
