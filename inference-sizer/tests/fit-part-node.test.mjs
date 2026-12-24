// fit.js on part of a node (hw.gpus below one node's worth): the N+1 spare is one more instance of the largest layout,
// as plan() keeps it, not a second copy of every serving GPU. Before the fix, 4 H100s carried 2 one-GPU instances and
// 7 H100s 3, where one node of 8 carries 7 and a spare.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const F = require('../src/fit.js');
const here = path.dirname(fileURLToPath(import.meta.url));
const wl = { isl: 2000, osl: 400 }, tg = { ttftS: 2, tpotS: 0.05 };
const rateOn = (gpus, profile) => F.maxRate('llama31-8b', { gpu: 'H100', gpus }, wl, tg, { profile });

test('production keeps one spare instance on part of a node, not one spare per serving GPU', () => {
  for (const gpus of [2, 4, 7]) {
    const r = rateOn(gpus, 'production');
    assert.equal(r.layout.mode, 'agg');
    assert.equal(r.layout.gpusPerInstance, 1);
    assert.equal(r.layout.instances, gpus - 1, `${gpus} H100s serve ${gpus - 1} one-GPU instances and keep 1 spare`);
    assert.equal(r.gpus, gpus - 1);
  }
});

test('the edge profile (no spare) uses every GPU, and production carries more on more GPUs', () => {
  assert.equal(rateOn(4, 'edge').layout.instances, 4);
  const rates = [2, 4, 7, 8].map(g => rateOn(g, 'production').rate);
  for (let i = 1; i < rates.length; i++) assert.ok(rates[i] > rates[i - 1], `rates rise with GPUs: ${rates.join(', ')}`);
  // 7 GPUs serve 6 instances, 8 GPUs (one node) 7: per serving instance the two are within the bisection's resolution
  const per7 = rates[2] / 6, per8 = rates[3] / 7;
  assert.ok(Math.abs(per7 - per8) / per8 < 0.02, `per-instance rate ${per7} vs ${per8}`);
});

test('one GPU says it needs two with the N+1 spare, not "1 node"', () => {
  const r = rateOn(1, 'production');
  assert.equal(r.rate, 0);
  assert.match(r.why, /needs 2 GPU\(s\) with the N\+1 spare/);
  assert.ok(rateOn(1, 'edge').rate > 0, 'without the spare one GPU carries load');
});

test('fleetops serving capacity --gpus 4 reports 3 instances and the matching load', () => {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'fit-part-node-'));
  try {
    const out = JSON.parse(execFileSync(process.execPath, [path.join(here, '../../fleetops/tools/fleetops.mjs'), '--store', store,
      'serving', 'capacity', '--model', 'llama31-8b', '--gpu', 'H100', '--gpus', '4', '--json'], { encoding: 'utf8' }));
    const p = out.capacity.production;
    assert.equal(p.layout.instances, 3);
    assert.ok(Math.abs(p.rate - rateOn(4, 'production').rate) < 1e-9);
  } finally { fs.rmSync(store, { recursive: true, force: true }); }
});
