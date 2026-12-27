import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { costs } from '../src/kv-tiers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const plan = (...args) => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'kv-tiers', '--trace', path.join(ROOT, 'examples', 'kv-tiers-trace.jsonl'),
    '--model', 'llama33-70b', '--gpu', 'H100', '--tp', '4', '--cpu-gb', '64', '--gpu-kv-gb', '1', ...args, '--json'], { encoding: 'utf8', cwd: ROOT });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};

// the usage shows [--bw-cpu 25] and says the default is 25 GB/s per GPU: passing it must plan what omitting it plans
test('kv-tiers: --bw-cpu 25 at --tp 4 plans what the default plans', () => {
  const dflt = plan(), given = plan('--bw-cpu', '25');
  assert.equal(given.perToken.loadUs.cpu, dflt.perToken.loadUs.cpu);
  assert.deepEqual(given.now, dflt.now);
  assert.equal(given.recommendation, dflt.recommendation);
});

test('kv-tiers: --bw-cpu is per GPU, scaled by --tp; NVMe and shared stay per replica', () => {
  const dflt = plan(), twice = plan('--bw-cpu', '50', '--bw-nvme', '12', '--bw-shared', '12.5');
  assert.ok(Math.abs(twice.perToken.loadUs.cpu - dflt.perToken.loadUs.cpu / 2) < 1e-9);
  assert.equal(twice.perToken.loadUs.nvme, dflt.perToken.loadUs.nvme);
  assert.equal(twice.perToken.loadUs.shared, dflt.perToken.loadUs.shared);
});

test('costs: bw.cpu is one GPU\'s link; the replica loads at tp times it', () => {
  const base = { model: 'llama33-70b', gpu: 'H100', tp: 4 };
  assert.equal(costs(base).bw.cpu, 100e9);
  assert.equal(costs({ ...base, bw: { cpu: 25e9 } }).bw.cpu, 100e9);
  assert.equal(costs({ ...base, bw: { nvme: 6e9, shared: 25e9 } }).bw.nvme, 6e9);
  assert.equal(costs({ ...base, bw: { nvme: 6e9, shared: 25e9 } }).bw.shared, 25e9);
  assert.equal(costs({ model: 'llama31-8b', gpu: 'H100', bw: { cpu: 1e9 } }).bw.cpu, 1e9);
});
