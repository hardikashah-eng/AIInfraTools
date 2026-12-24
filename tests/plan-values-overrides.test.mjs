// aiinfra plan with --values: the review step must show what helm would install with those files merged over the
// chart (the store's size and class, the requests, the image tag), not the chart's defaults; quantities in decimal
// units (500G) count as the API server reads them; and a values file that is missing exits 2 with one line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as Plan from '../bin/plan.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aiinfra-plan-values-'));
const probe = { has: c => c === 'kubectl', context: () => 'prod-east', reaches: () => true, docker: () => null };
const plan = argv => Plan.makePlan(argv, { probe, version: VERSION });
const write = (name, text) => { const f = path.join(tmp, name); fs.writeFileSync(f, text); return f; };

// a large-fleet values file: the chart's own comment suggests 500Gi for a large fleet; G is the decimal gigabyte
const big = write('big.yaml', [
  'image:', '  tag: "0.8.0"',
  'fleetops:', '  resources: { requests: { cpu: "2", memory: 16Gi } }',
  '  persistence:', '    size: 500G', '    storageClass: premium-rwo', '    keep: false', '',
].join('\n'));

test('the plan shows the store, requests and image tag from the --values files, not the chart defaults', () => {
  const p = plan(['k8s', '--values', big]);
  assert.deepEqual(p.storage, [{ name: 'fleetops', size: '500G', storageClass: 'premium-rwo', keptOnUninstall: false }]);
  // 500G = 500e9 bytes = 465.66 GiB; the chart default would say 50
  assert.equal(p.totals.storageGiB, 465.66);
  const fleetops = p.workloads.find(w => w.component === 'fleetops');
  assert.deepEqual(fleetops.requests, { cpu: '2', memory: '16Gi' });
  assert.match(fleetops.image, /:0\.8\.0$/);
  // steady pods: fleetops 2 + grafana 0.1 + web 0.05 + collector 0.1 CPU; 16Gi + 256Mi + 64Mi + 256Mi memory
  assert.equal(p.totals.cpu, 2.25);
  assert.equal(p.totals.memoryGiB, 16.56);
  assert.match(p.billing, /a 500G volume of class premium-rwo for the store/);
  const text = Plan.render(p);
  assert.match(text, /a 500G volume \(premium-rwo\)/);
  assert.doesNotMatch(text, /50Gi/);
});

test('later values files win, and a value they do not set keeps the chart default', () => {
  const small = write('small.yaml', 'fleetops:\n  persistence:\n    size: 1Ti\n');
  const p = plan(['k8s', '--values', big, '--values', small]);
  assert.equal(p.storage[0].size, '1Ti');
  assert.equal(p.totals.storageGiB, 1024);
  assert.equal(p.storage[0].storageClass, 'premium-rwo');
  const only = plan(['k8s', '--values', small]);
  assert.deepEqual(only.workloads.find(w => w.component === 'fleetops').requests, { cpu: '500m', memory: '2Gi' });
  assert.equal(only.storage[0].storageClass, 'the cluster default');
  assert.equal(only.storage[0].keptOnUninstall, true);
});

test('without --values the plan is the chart defaults, as before', () => {
  const p = plan(['aws']);
  assert.deepEqual(p.storage, [{ name: 'fleetops', size: '50Gi', storageClass: 'gp3 (made by the chart)', keptOnUninstall: true }]);
  assert.equal(p.totals.storageGiB, 50);
  assert.match(p.billing, /a gp3 volume of 50Gi for the store/);
});

test('a values file that is not a mapping, or is missing, stops the plan with exit 2 and one line', () => {
  const list = write('list.yaml', '- a\n- b\n');
  assert.throws(() => plan(['k8s', '--values', list]), /values file .*list\.yaml is not a YAML mapping/);
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/plan.mjs'), 'k8s', '--values', path.join(tmp, 'nope.yaml')], { encoding: 'utf8' });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /^aiinfra plan: .*nope\.yaml/);
  assert.doesNotMatch(r.stderr, /TypeError|at /);
});
