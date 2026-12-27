import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { schedulable, preflight, readNodes, readEngines } from '../src/cuda-preflight.mjs';

// Gt and Lt in required node affinity, as the scheduler matches them: k8s.io/apimachinery labels.Requirement.Matches
// parses the node's label value and the single requirement value with strconv.ParseInt(s, 10, 64), and a missing
// label, a value that does not parse, or other than one requirement value is no match. The Kubernetes API reference
// (NodeSelectorRequirement.values): "If the operator is Gt or Lt, the values array must have a single element, which
// will be interpreted as an integer." https://kubernetes.io/docs/reference/kubernetes-api/common-definitions/node-selector-requirement/

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EX = p => path.join(ROOT, 'examples', p);
const nodes = () => readNodes(fs.readFileSync(EX('cuda-nodes.json'), 'utf8'), 'cuda-nodes.json');
const n = (node, labels) => ({ node, pool: null, vendor: 'nvidia', driver: '595.58.03', cudaDriver: null, product: null, cc: 9.0, ccFrom: 'labels', labels, from: 'node' });
const e = (...exprs) => ({ name: 'e', nodeSelector: {}, terms: [{ matchExpressions: exprs }], wants: null });
const names = (eng, ns) => schedulable(eng, ns).nodes.map(x => x.node).sort();

test('Gt and Lt compare the label value as a base-10 int64; a missing or unparsable label is no match', () => {
  const k = 'nvidia.com/cuda.driver.major';
  const ns = [n('580', { [k]: '580' }), n('579', { [k]: '579' }), n('570', { [k]: '570' }), n('none', {}), n('dotted', { [k]: '580.95' }),
    n('hex', { [k]: '0x244' }), n('plus', { [k]: '+600' }), n('zeros', { [k]: '0600' }), n('huge', { [k]: '9223372036854775808' }), n('blank', { [k]: '' })];
  assert.deepEqual(names(e({ key: k, operator: 'Gt', values: ['579'] }), ns), ['580', 'plus', 'zeros']);
  assert.deepEqual(names(e({ key: k, operator: 'Lt', values: ['580'] }), ns), ['570', '579']);
  // a number in the manifest is the same as its string; integers, not strings, are compared (600 > 99)
  assert.deepEqual(names(e({ key: k, operator: 'Gt', values: [99] }), [n('600', { [k]: '600' })]), ['600']);
  // a requirement value that is not one integer matches nothing, as in the scheduler
  for (const values of [[], ['579', '580'], ['579.5'], undefined]) assert.deepEqual(names(e({ key: k, operator: 'Gt', values }), ns), [], JSON.stringify(values));
  // expressions of a term are ANDed: a driver window
  assert.deepEqual(names(e({ key: k, operator: 'Gt', values: ['569'] }, { key: k, operator: 'Lt', values: ['580'] }), ns), ['570', '579']);
  // evaluated, so no "cannot evaluate" note
  assert.deepEqual(schedulable(e({ key: k, operator: 'Gt', values: ['579'] }), ns).notes, []);
  // an operator Kubernetes does not have still makes the affinity unevaluable
  const odd = schedulable(e({ key: k, operator: 'Ge', values: ['580'] }), ns);
  assert.equal(odd.nodes.length, ns.length); assert.match(odd.notes[0], /cannot evaluate \(only In, NotIn, Exists, DoesNotExist, Gt and Lt\)/);
});

test('following the driver-below-floor advice (Gt on the driver major) clears the blocker it was given for', () => {
  const ns = nodes();
  const engines = readEngines(fs.readFileSync(EX('cuda-engines.yaml'), 'utf8'), 'cuda-engines.yaml');
  const chat = engines.find(x => x.name === 'chat-vllm/vllm');
  const before = preflight([chat], ns).engines[0];
  const below = before.groups.flatMap(g => g.findings.filter(f => f.id === 'driver-below-floor').map(f => ({ nodes: g.nodes, action: f.action })));
  assert.deepEqual(below.map(b => b.nodes), [['a100-c1']]);
  // the advice names the label and the bound; the older (cuda.driver) and newer (cuda.driver-version) GFD label are both tried
  const [, key, bound] = /node affinity: (\S+) Gt (\d+)/.exec(below[0].action);
  assert.equal(key, 'nvidia.com/cuda.driver.major');
  for (const label of [key, 'nvidia.com/cuda.driver-version.major']) {
    const labelled = ns.map(x => (x.labels && x.labels['nvidia.com/cuda.driver-version.major'] ? { ...x, labels: { ...x.labels, [label]: x.labels['nvidia.com/cuda.driver-version.major'] } } : x));
    const after = preflight([{ ...chat, terms: [{ matchExpressions: [{ key: label, operator: 'Gt', values: [bound] }] }] }], labelled).engines[0];
    assert.equal(after.groups.some(g => g.findings.some(f => f.id === 'driver-below-floor')), false, label);
    assert.equal(after.schedulable, before.schedulable - 1, label);
    assert.deepEqual(after.notes, [], label);
  }
});

test('cuda-preflight CLI: an engine pinned with the advised Gt affinity is no longer blocked on the old driver', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuda-preflight-int-'));
  const nodesJson = JSON.parse(fs.readFileSync(EX('cuda-nodes.json'), 'utf8'));
  for (const x of nodesJson.items) {
    const l = x.metadata.labels || {};
    if (l['nvidia.com/cuda.driver-version.major']) l['nvidia.com/cuda.driver.major'] = l['nvidia.com/cuda.driver-version.major'];
  }
  const nf = path.join(dir, 'nodes.json'); fs.writeFileSync(nf, JSON.stringify(nodesJson));
  const ef = path.join(dir, 'engine.json');
  fs.writeFileSync(ef, JSON.stringify({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'chat-vllm' }, spec: { template: { spec: {
    affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchExpressions: [{ key: 'nvidia.com/cuda.driver.major', operator: 'Gt', values: ['579'] }] }] } } },
    containers: [{ name: 'vllm', image: 'vllm/vllm-openai:v0.35.0', resources: { limits: { 'nvidia.com/gpu': '2' } } }] } } } }));
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'cuda-preflight', '--profile', ef, '--nodes', nf, '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const eng = JSON.parse(r.stdout).engines[0];
  assert.equal(eng.groups.some(g => g.nodes.includes('a100-c1')), false);
  assert.equal(eng.groups.some(g => g.findings.some(f => f.id === 'driver-below-floor')), false);
  assert.equal(eng.notes.some(x => /cannot evaluate/.test(x)), false);
  fs.rmSync(dir, { recursive: true, force: true });
});
