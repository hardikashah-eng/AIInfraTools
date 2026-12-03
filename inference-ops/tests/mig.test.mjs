import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { profiles, fits, pickProfile, pack, plan, migParted } from '../src/mig.mjs';
import { parseYaml } from '../src/cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'mig', ...args], { encoding: 'utf8', cwd: ROOT });
const P = Object.fromEntries(profiles('H100').map(p => [p.name, p]));
const set = (...names) => names.map(n => P[n]);

test('profiles per GPU', () => {
  assert.deepEqual(profiles('H100').map(p => p.name), ['1g.10gb', '1g.20gb', '2g.20gb', '3g.40gb', '4g.40gb', '7g.80gb']);
  assert.deepEqual(profiles('H200').map(p => p.name), ['1g.18gb', '1g.35gb', '2g.35gb', '3g.71gb', '4g.71gb', '7g.141gb']);
  assert.equal(profiles('B200')[5].name, '7g.180gb');
  assert.throws(() => profiles('L40S'), /MIG profiles are known for/);
});

test('placement: the valid combinations fit, the invalid ones do not', () => {
  // documented valid layouts
  for (const s of [['7g.80gb'], ['4g.40gb', '3g.40gb'], ['3g.40gb', '3g.40gb'], ['4g.40gb', '2g.20gb', '1g.10gb'], ['3g.40gb', '2g.20gb', '1g.10gb', '1g.10gb'],
    ['2g.20gb', '2g.20gb', '2g.20gb', '1g.10gb'], Array(7).fill('1g.10gb'), Array(4).fill('1g.20gb'), ['2g.20gb', '2g.20gb', '3g.40gb']]) assert.ok(fits(set(...s)), s.join('+'));
  // too much compute, too much memory, or no placement left
  for (const s of [Array(8).fill('1g.10gb'), ['4g.40gb', '4g.40gb'], ['7g.80gb', '1g.10gb'], ['3g.40gb', '3g.40gb', '1g.10gb'], Array(5).fill('1g.20gb'), ['4g.40gb', '3g.40gb', '1g.10gb'], ['2g.20gb', '2g.20gb', '2g.20gb', '2g.20gb']]) assert.ok(!fits(set(...s)), s.join('+'));
  assert.ok(fits(set('3g.40gb', '2g.20gb', '1g.10gb', '1g.10gb')), 'memoised answers stay right');
});

test('the smallest profile with the memory and the compute', () => {
  const ps = profiles('H100');
  assert.equal(pickProfile(ps, { memGB: 6, gpuShare: 0.1 }).name, '1g.10gb');
  assert.equal(pickProfile(ps, { memGB: 12, gpuShare: 0.1 }).name, '1g.20gb');
  assert.equal(pickProfile(ps, { memGB: 6, gpuShare: 0.2 }).name, '2g.20gb');
  assert.equal(pickProfile(ps, { memGB: 37, gpuShare: 0.1 }).name, '3g.40gb');
  assert.equal(pickProfile(ps, { memGB: 39, gpuShare: 0.1 }).name, '7g.80gb', '95% of a 40 GB profile is 38 GB');
  assert.equal(pickProfile(ps, { memGB: 90, gpuShare: 0.1 }), null);
});

test('packing and the plan', () => {
  const g = pack([...Array(7)].map((_, i) => ({ workload: `w${i}`, profile: P['1g.10gb'] })).concat([{ workload: 'big', profile: P['4g.40gb'] }]));
  assert.equal(g.length, 2);
  const p = plan({ gpu: 'H100', pricePerGpuHour: 2, workloads: [{ name: 'e', memGB: 5, gpuShare: 0.1, replicas: 4 }, { name: 'huge', memGB: 120, gpuShare: 1.5, replicas: 1 }] });
  assert.equal(p.wholeGpus, 4 + 2); assert.equal(p.migGpus, 1 + 2); assert.equal(p.saved, 3);
  assert.equal(p.savedPerMonth, 3 * 2 * 730);
  assert.deepEqual(p.unpackable, ['huge']);
  assert.equal(p.workloads.find(w => w.name === 'huge').k8sResource, 'nvidia.com/gpu');
  const mp = migParted(p);
  assert.deepEqual(mp.config['mig-configs']['aiinfra-1'], [{ devices: 'all', 'mig-enabled': true, 'mig-devices': { '1g.10gb': 4 } }]);
});

test('the CLI on the example: GPUs saved, a mig-parted file, workload rows from a model', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-')), out = path.join(d, 'm.yaml');
  const r = cli(['--workloads', 'examples/mig-workloads.csv', '--gpu', 'H100', '--price', '2.49', '--mig-parted-out', out]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Whole GPUs: 12\. With MIG: 4, 8 fewer GPUs/);
  assert.match(r.stdout, /summarizer-llama-3\.1-8b +2 +18\.\d GB +40% +3g\.40gb/);
  const y = parseYaml(fs.readFileSync(out, 'utf8'));
  assert.equal(y.version, 'v1'); assert.equal(Object.keys(y['mig-configs']).length, 4);
  const j = JSON.parse(cli(['--workloads', 'examples/mig-workloads.csv', '--gpu', 'B200', '--json']).stdout);
  assert.ok(j.migGpus < j.wholeGpus);
  const bad = path.join(d, 'w.json');
  for (const rows of [[{ replicas: 1 }], [{ name: 'a' }], [{ name: 'a', memory_gb: 5, replicas: 1.5 }]]) {
    fs.writeFileSync(bad, JSON.stringify(rows));
    assert.equal(cli(['--workloads', bad]).status, 2, JSON.stringify(rows));
  }
  assert.equal(cli(['--workloads', 'examples/mig-workloads.csv', '--gpu', 'L40S']).status, 1);
  assert.equal(cli([]).status, 2);
});
