// aiinfra preflight: Gt and Lt in the node agent's required node affinity, as the scheduler matches them.
// k8s.io/apimachinery labels.Requirement.Matches parses the node's label value and the single requirement value with
// strconv.ParseInt(s, 10, 64); a missing label, a value that does not parse, or other than one requirement value is no
// match. The Kubernetes API reference (NodeSelectorRequirement.values): "If the operator is Gt or Lt, the values array
// must have a single element, which will be interpreted as an integer."
// https://kubernetes.io/docs/reference/kubernetes-api/common-definitions/node-selector-requirement/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as P from '../bin/preflight.mjs';
import { parseYaml } from '../inference-ops/src/cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIXED = path.join(ROOT, 'tests/fixtures/preflight/mixed');
const K = 'nvidia.com/cuda.driver.major';
const node = labels => ({ metadata: { labels }, spec: {} });
const aff = (...exprs) => ({ affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchExpressions: exprs }] } } } });
const lands = (labels, ...exprs) => P.landsOn(node(labels), aff(...exprs)) === null;

test('Gt and Lt compare the label value as a base-10 int64; a missing or unparsable label is no match', () => {
  const gt = v => ({ key: K, operator: 'Gt', values: [v] }), lt = v => ({ key: K, operator: 'Lt', values: [v] });
  for (const v of ['580', '+600', '0600', '9223372036854775807']) assert.equal(lands({ [K]: v }, gt('579')), true, v);
  // Number() would read these as 580, 580, 1000, 0 or 9.2e18; the scheduler cannot parse them, so the pod does not land
  for (const v of ['580.95', '0x244', '1e3', '', ' 600', '9223372036854775808']) assert.equal(lands({ [K]: v }, gt('579')), false, JSON.stringify(v));
  assert.equal(lands({ [K]: '' }, lt('1')), false, 'an empty label is not 0');
  assert.equal(lands({}, gt('579')), false, 'a missing label');
  assert.equal(lands({ [K]: '570' }, lt('580')), true);
  assert.equal(lands({ [K]: '580' }, lt('580')), false);
  assert.equal(lands({ [K]: '-5' }, lt('-4')), true);
  // a number in the values file is the same as its string, and integers, not strings, are compared (600 > 99)
  assert.equal(lands({ [K]: '600' }, { key: K, operator: 'Gt', values: [99] }), true);
  // a requirement value that is not one integer matches nothing
  for (const values of [[], ['579', '580'], ['579.5'], [''], ['0x10'], undefined]) assert.equal(lands({ [K]: '600' }, { key: K, operator: 'Gt', values }), false, JSON.stringify(values));
  // expressions of a term are ANDed: a driver window
  const win = [{ key: K, operator: 'Gt', values: ['569'] }, { key: K, operator: 'Lt', values: ['580'] }];
  assert.deepEqual(['570', '579', '580', '569.5'].filter(v => lands({ [K]: v }, ...win)), ['570', '579']);
});

test('aiinfra preflight CLI: a node agent pinned with Gt misses the node whose label the scheduler cannot parse', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-affinity-int-'));
  try {
    for (const f of fs.readdirSync(MIXED)) if (f.endsWith('.json')) fs.copyFileSync(path.join(MIXED, f), path.join(dir, f));
    const nodes = JSON.parse(fs.readFileSync(path.join(dir, 'nodes.json'), 'utf8'));
    // h100-a carries the driver major as an integer; h100-b as hex, which Number() reads as 580 and ParseInt rejects
    for (const n of nodes.items) if (n.metadata.name === 'h100-a') n.metadata.labels[K] = '580'; else if (n.metadata.name === 'h100-b') n.metadata.labels[K] = '0x244';
    fs.writeFileSync(path.join(dir, 'nodes.json'), JSON.stringify(nodes));
    const vf = path.join(dir, 'values.yaml');
    fs.writeFileSync(vf, ['nodeAgent:', '  affinity:', '    nodeAffinity:', '      requiredDuringSchedulingIgnoredDuringExecution:', '        nodeSelectorTerms:',
      `          - matchExpressions: [{ key: nvidia.com/gpu.present, operator: In, values: ["true"] }, { key: ${K}, operator: Gt, values: ["579"] }]`, ''].join('\n'));
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/aiinfra.mjs'), 'preflight', '--from', dir, '--namespace', 'ai', '--values', vf, '--json'], { encoding: 'utf8' });
    assert.equal(r.status, 1, r.stderr);
    const nv = JSON.parse(r.stdout).vendors.find(x => x.vendor === 'nvidia');
    assert.equal(nv.nodeAgent.reaches, 1);
    assert.deepEqual(nv.nodeAgent.missed.map(m => [m.node, m.why]), [['h100-b', 'none of the node affinity labels']]);
    // and the values it prints reach h100-b
    const agent = P.merge(P.chartValues({ files: [vf] }), parseYaml(JSON.parse(r.stdout).nodeAgentValues)).nodeAgent;
    assert.equal(P.landsOn(nodes.items.find(n => n.metadata.name === 'h100-b'), agent), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
