// A workload carrying a data class is pinned to a region only when every required node-affinity term pins it:
// Kubernetes ORs nodeSelectorTerms and ANDs the expressions inside one term ("Assigning Pods to Nodes", node affinity).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pinnedRegions, checkManifests } from '../src/policy.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'topology.kubernetes.io/region';
const terms = (...t) => ({ affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: t } } } });
const inRegion = (...values) => ({ key: KEY, operator: 'In', values });
const gpu = { key: 'nvidia.com/gpu.product', operator: 'In', values: ['NVIDIA-H100-80GB-HBM3'] };
const pol = { classes: { 'eu-personal': { allowed: ['eu-*'] } } };
const pod = spec => ({ doc: { kind: 'Deployment', metadata: { name: 'support-vllm' }, spec: { template: { metadata: { labels: { 'data-class': 'eu-personal' } }, spec: Object.assign({ containers: [] }, spec) } } }, start: 1, text: '' });

test('a term without a region In is an alternative that admits any region', () => {
  assert.equal(pinnedRegions(terms({ matchExpressions: [inRegion('eu-west-1')] }, { matchExpressions: [gpu] }), KEY), null);
  assert.equal(pinnedRegions(terms({ matchExpressions: [inRegion('eu-west-1')] }, { matchExpressions: [{ key: KEY, operator: 'Exists' }] }), KEY), null);
  assert.equal(pinnedRegions(terms({ matchExpressions: [inRegion('eu-west-1')] }, { matchFields: [{ key: 'metadata.name', operator: 'In', values: ['node-a'] }] }), KEY), null);
  const f = checkManifests([pod(terms({ matchExpressions: [inRegion('eu-west-1')] }, { matchExpressions: [gpu] }))], pol);
  assert.deepEqual(f.map(x => x.rule), ['workload/region-unpinned']);
  assert.match(f[0].message, /one of its required node affinity terms sets no topology\.kubernetes\.io\/region In/);
});

test('every term pinned: the union of the terms, each term the intersection of its own Ins', () => {
  assert.deepEqual(pinnedRegions(terms({ matchExpressions: [inRegion('eu-west-1'), gpu] }, { matchExpressions: [inRegion('eu-central-1')] }), KEY), ['eu-west-1', 'eu-central-1']);
  assert.deepEqual(pinnedRegions(terms({ matchExpressions: [inRegion('eu-west-1', 'us-east-1'), inRegion('eu-west-1')] }), KEY), ['eu-west-1']);
  assert.deepEqual(checkManifests([pod(terms({ matchExpressions: [inRegion('eu-west-1', 'us-east-1'), inRegion('eu-west-1')] }))], pol), []);
  assert.deepEqual(checkManifests([pod(terms({ matchExpressions: [inRegion('eu-west-1')] }, { matchExpressions: [inRegion('us-east-1')] }))], pol).map(x => x.rule), ['workload/region']);
  // an empty term matches no node, so it neither pins nor unpins
  assert.deepEqual(pinnedRegions(terms({ matchExpressions: [inRegion('eu-west-1')] }, {}), KEY), ['eu-west-1']);
  assert.equal(pinnedRegions(terms(), KEY), null);
});

test('policy --fail --strict exits 3 on a Deployment whose second affinity term lets it run anywhere', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-terms-'));
  try {
    fs.writeFileSync(path.join(dir, 'policy.yaml'), 'classes:\n  eu-personal:\n    allowed: [eu-*]\n    groups: [support-agent]\n');
    fs.writeFileSync(path.join(dir, 'serving.yaml'), ['apiVersion: apps/v1', 'kind: Deployment', 'metadata:', '  name: support-vllm', 'spec:', '  template:', '    metadata:', '      labels:', '        data-class: eu-personal',
      '    spec:', '      affinity:', '        nodeAffinity:', '          requiredDuringSchedulingIgnoredDuringExecution:', '            nodeSelectorTerms:',
      '              - matchExpressions:', `                  - key: ${KEY}`, '                    operator: In', '                    values: [eu-west-1]',
      '              - matchExpressions:', '                  - key: nvidia.com/gpu.product', '                    operator: In', '                    values: [NVIDIA-H100-80GB-HBM3]',
      '      containers:', '        - name: vllm', '          image: vllm/vllm-openai:v0.11.0', ''].join('\n'));
    const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'policy', '--policy', path.join(dir, 'policy.yaml'), '--manifests', path.join(dir, 'serving.yaml'), '--fail', '--strict', '--json'], { encoding: 'utf8', cwd: ROOT });
    assert.equal(r.status, 3, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).findings.map(x => x.rule), ['workload/region-unpinned']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
