// aiinfra inference cuda-preflight: a required nodeSelectorTerm as the scheduler reads it.
// The Kubernetes API reference (NodeSelectorTerm): "A null or empty node selector term matches no objects. The
// requirements of them are ANDed." https://kubernetes.io/docs/reference/kubernetes-api/core/pod-v1/#NodeAffinity
// matchFields: k8s.io/component-helpers scheduling/corev1/nodeaffinity compares them with the node's fields, of which it
// builds one, metadata.name; they become a field selector that takes In or NotIn with exactly one value, and pod
// validation admits only the key metadata.name. Anything else fails to parse and that term matches nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { schedulable, preflight, readNodes, readEngines } from '../src/cuda-preflight.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EX = p => path.join(ROOT, 'examples', p);
const nodes = () => readNodes(fs.readFileSync(EX('cuda-nodes.json'), 'utf8'), 'cuda-nodes.json');
const e = (...terms) => ({ name: 'e', nodeSelector: {}, terms, wants: null });
const names = (eng, ns = nodes()) => schedulable(eng, ns).nodes.map(x => x.node).sort();
const host = (operator, values) => ({ key: 'metadata.name', operator, values });
const GPU = ['a100-c1', 'h100-a1', 'h100-a2', 'h100-b1', 'h100-b2', 'mi300x-e1', 'v100-d1'];

test('a null or empty nodeSelectorTerm matches no node, and the engine says so', () => {
  for (const t of [{}, { matchExpressions: [] }, { matchFields: [] }, { matchExpressions: [], matchFields: [] }, null]) {
    const s = schedulable(e(t), nodes());
    assert.deepEqual(s.nodes, [], JSON.stringify(t));
    assert.deepEqual(s.notes, ['its required node affinity has only empty terms (no matchExpressions or matchFields): Kubernetes schedules it on no node']);
  }
  // terms are ORed: an empty one beside a matching one still lets the pod land, with no note
  const s = schedulable(e({}, { matchExpressions: [{ key: 'karpenter.sh/nodepool', operator: 'In', values: ['v100'] }] }), nodes());
  assert.deepEqual(s.nodes.map(x => x.node), ['v100-d1']); assert.deepEqual(s.notes, []);
  // nodes with no labels (DRA) do not make an empty term match either
  assert.deepEqual(names(e({}), [{ node: 'd1', vendor: 'nvidia', labels: null }]), []);
  // no required node affinity is still no constraint
  assert.deepEqual(names(e()), GPU);
});

test('matchFields on metadata.name are evaluated, ANDed with matchExpressions and ORed across terms', () => {
  assert.deepEqual(names(e({ matchFields: [host('In', ['v100-d1'])] })), ['v100-d1']);
  assert.deepEqual(names(e({ matchFields: [host('NotIn', ['v100-d1'])] })), GPU.filter(x => x !== 'v100-d1'));
  assert.deepEqual(schedulable(e({ matchFields: [host('In', ['v100-d1'])] }), nodes()).notes, [], 'evaluated: no "cannot evaluate" note');
  // ANDed within a term
  const pool = v => ({ key: 'karpenter.sh/nodepool', operator: 'In', values: [v] });
  assert.deepEqual(names(e({ matchExpressions: [pool('h100-new')], matchFields: [host('In', ['h100-a2'])] })), ['h100-a2']);
  assert.deepEqual(names(e({ matchExpressions: [pool('v100')], matchFields: [host('In', ['h100-a2'])] })), []);
  // ORed across terms
  assert.deepEqual(names(e({ matchFields: [host('In', ['a100-c1'])] }, { matchFields: [host('In', ['v100-d1'])] })), ['a100-c1', 'v100-d1']);
  // what the API server would reject matches nothing: another field, another operator, other than one value
  for (const f of [{ key: 'spec.unschedulable', operator: 'In', values: ['v100-d1'] }, host('Exists'), host('In', ['v100-d1', 'a100-c1']), host('In', [])]) {
    assert.deepEqual(names(e({ matchFields: [f] })), [], JSON.stringify(f));
  }
  // a node known only from DRA has a name: matchFields still apply to it
  const dra = [{ node: 'd1', vendor: 'nvidia', labels: null }, { node: 'd2', vendor: 'nvidia', labels: null }];
  assert.deepEqual(names(e({ matchFields: [host('In', ['d2'])] }), dra), ['d2']);
});

test('the example fleet: an engine pinned to the H100 nodes by name is not blocked by the V100 and A100 it never runs on', () => {
  const chat = readEngines(fs.readFileSync(EX('cuda-engines.yaml'), 'utf8'), 'cuda-engines.yaml').find(x => x.name === 'chat-vllm/vllm');
  const onH100 = ['h100-a1', 'h100-a2', 'h100-b1', 'h100-b2'].map(h => ({ matchFields: [host('In', [h])] }));
  const r = preflight([{ ...chat, terms: onH100 }], nodes()).engines[0];
  assert.equal(r.schedulable, 4);
  assert.deepEqual(r.groups.flatMap(g => g.nodes).sort(), ['h100-a1', 'h100-a2', 'h100-b1', 'h100-b2']);
  assert.equal(r.groups.some(g => g.findings.some(f => f.id === 'arch-removed' || f.id === 'driver-below-floor')), false);
  assert.equal(r.notes.some(x => /cannot evaluate/.test(x)), false);
  // an engine whose only term is empty runs nowhere: nothing to check, not "starts on every node"
  const none = preflight([{ ...chat, terms: [{}] }], nodes()).engines[0];
  assert.equal(none.schedulable, 0); assert.equal(none.status, 'unknown'); assert.equal(none.starts, 0);
  assert.match(none.notes.join('\n'), /only empty terms/);
});
