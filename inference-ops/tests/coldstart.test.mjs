import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stages, standingCost, plan, OPTIONS, SITE_DEFAULTS } from '../src/coldstart.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'coldstart', ...args], { encoding: 'utf8', cwd: ROOT });
const W = 100e9; // 100 GB of weights
const sum = o => Object.values(o).reduce((a, b) => a + b, 0);

test('stages: node, image, weights, load, engine start', () => {
  const cloud = { kind: 'cloud', gpus: 4, nodeReadyS: 300, imageGb: 10, registryGbps: 1, objectStoreGbps: 2, initS: 60 };
  assert.deepEqual(stages(cloud, 'cold', W), { node: 300, image: 10, weights: 50, load: 0, init: 60 }, 'streamed: the fetch bounds it');
  assert.deepEqual(stages(Object.assign({ streaming: false }, cloud), 'cold', W), { node: 300, image: 10, weights: 50, load: 100 / 6, init: 60 }, 'downloaded, then read from NVMe');
  assert.equal(stages(cloud, 'peer', W), null, 'no peer bandwidth, no peer option');
  assert.equal(stages(Object.assign({ peerGbps: 50 }, cloud), 'peer', W).weights, 2);
  assert.equal(stages(cloud, 'prestaged', W).load, 100 / 6);
  assert.equal(stages(cloud, 'warm-node', W).load, 1);
  assert.equal(sum(stages(cloud, 'sleeping', W)), 1 + SITE_DEFAULTS.wakeS);
  assert.equal(sum(stages(cloud, 'hot', W)), 0);
  const onprem = { kind: 'onprem', gpus: 4, nodeReadyS: 300, imageGb: 10 };
  assert.equal(stages(onprem, 'cold', W).node + stages(onprem, 'cold', W).image, 0, 'on-prem nodes are up, images cached');
  assert.equal(stages(Object.assign({ imageCached: true }, cloud), 'cold', W).image, 0);
  assert.throws(() => stages(cloud, 'teleport', W), /unknown option/);
});

test('standing costs', () => {
  const cloud = { kind: 'cloud', gpus: 4, gpuHour: 2, storagePerGbMonth: 0.1 };
  assert.equal(standingCost(cloud, 'cold', W), 0);
  assert.equal(standingCost(cloud, 'hot', W, 2), 2 * 8 * 730);
  assert.equal(standingCost(cloud, 'prestaged', W), 10 + 8 * 730, 'a cloud node must stay up to keep its disk');
  assert.equal(standingCost(Object.assign({}, cloud, { kind: 'onprem' }), 'prestaged', W), 10);
  assert.equal(standingCost(Object.assign({}, cloud, { kind: 'onprem' }), 'warm-node', W), 0);
  assert.equal(standingCost(Object.assign({}, cloud, { kind: 'onprem' }), 'sleeping', W), 8 * 730);
  assert.throws(() => standingCost(cloud, 'teleport', W), /unknown option/);
});

test('the plan picks the cheapest option that meets the target', () => {
  const sites = [{ name: 'a', kind: 'onprem', gpus: 4, gpuHour: 1, objectStoreGbps: 1, initS: 30 }, { name: 'b', kind: 'cloud', gpus: 4, gpuHour: 2, nodeReadyS: 600, initS: 30 }];
  const [a, b] = plan({ sites, weightBytes: W, readyWithinS: 120, standby: 1 });
  assert.equal(a.pick.option, 'warm-node', 'cold (130 s) misses; a warm on-prem node is free');
  assert.equal(a.coldBottleneck.stage, 'weights');
  assert.equal(b.coldBottleneck.stage, 'node');
  assert.equal(b.pick.option, 'hot', 'in the cloud, sleeping and hot cost the same as a warm node');
  assert.equal(plan({ sites, weightBytes: W, readyWithinS: 1e4 })[1].pick.option, 'cold');
  assert.equal(plan({ sites: [{ name: 'c', initS: 30 }], weightBytes: W, readyWithinS: -1 })[0].pick, null);
  assert.deepEqual(OPTIONS, ['cold', 'peer', 'prestaged', 'warm-node', 'sleeping', 'hot']);
});

test('the CLI on the example, and bad input', () => {
  const r = cli(['--sites', 'examples/coldstart-sites.yaml', '--model', 'llama33-70b']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /dc1 \(onprem\)[\s\S]*→ warm-node: ready in 1\.0 min for \$0\.00 a month/);
  assert.match(r.stdout, /most of it node \(4\.0 min\)/);
  const j = JSON.parse(cli(['--sites', 'examples/coldstart-sites.yaml', '--model', 'llama31-8b', '--ready-within', '600', '--json']).stdout);
  assert.ok(j.sites.every(s => s.pick.option === 'cold' || s.pick.costPerMonth === 0));
  assert.match(cli(['--sites', 'examples/coldstart-sites.yaml', '--ready-within', '1']).stdout, /→ hot/);
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-')), f = path.join(d, 's.json');
  fs.writeFileSync(f, JSON.stringify([{ kind: 'cloud' }]));
  assert.equal(cli(['--sites', f]).status, 2);
  assert.equal(cli(['--sites', 'examples/coldstart-sites.yaml', '--standby', '0']).status, 2);
  const w = JSON.parse(cli(['--sites', 'examples/coldstart-sites.yaml', '--weights-gb', '1', '--json']).stdout);
  assert.equal(w.weightBytes, 1e9);
  assert.match(cli(['--sites', 'examples/coldstart-sites.yaml', '--weights-gb', '1']).stdout, /^Cold starts: a model \(1\.0 GB weights\)/);
  assert.equal(cli(['--sites', 'examples/coldstart-sites.yaml', '--weights-gb', '0']).status, 2);
  assert.equal(cli(['--sites', 'examples/coldstart-sites.yaml', '--model', 'nope']).status, 2);
  assert.equal(cli([]).status, 2);
});
