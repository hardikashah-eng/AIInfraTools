import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { requests, analyse, serve, localReach } from '../src/kv-tiers.mjs';

// vLLM's CPU offload, LMCache and Dynamo's KVBM copy a block down and keep it in the tier above until that tier evicts
// it, so HBM, DRAM and NVMe each hold the most recent C_t blocks: the node keeps max(C_t) blocks, not their sum.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// one request re-reading `n` single-block prefixes in a cycle: every re-read is at stack distance n − 1
const cycle = (n, rounds) => {
  const rows = [];
  for (let r = 0; r < rounds; r++) for (let i = 0; i < n; i++) rows.push({ t: rows.length, hash_ids: [i], input_length: 512 });
  return analyse(requests(rows, 512), { block: 512, countOutput: false });
};

test('inclusive tiers: reach is the running maximum of the capacities', () => {
  assert.deepEqual(localReach({ gpu: 3, cpu: 4, nvme: 10 }), [3, 4, 10]);
  assert.deepEqual(localReach({ gpu: 3, cpu: 2, nvme: 1 }), [3, 3, 3]);
  assert.deepEqual(localReach({ cpu: 5 }), [0, 5, 5]);
  assert.deepEqual(localReach({}), [0, 0, 0]);
});

test('a working set larger than every tier misses, however many tiers add up past it', () => {
  // 6 blocks cycling (distance 5): 3 in HBM and 3 in DRAM hold the 3 most recent blocks twice, not 6
  const acc = cycle(6, 4);
  const s = serve(acc, { gpu: 3, cpu: 3 });
  assert.equal(s.hit, 0);
  assert.equal(serve(acc, { gpu: 3, cpu: 3, nvme: 5 }).hit, 0);
  // DRAM that holds the whole working set serves every re-read
  const big = serve(acc, { gpu: 3, cpu: 6 });
  assert.equal(big.by.gpu, 0); assert.equal(big.by.cpu, 18 * 512); assert.equal(big.hit, 18 / 24);
});

test('a lower tier no larger than the one above serves nothing', () => {
  const acc = cycle(4, 3); // distance 3
  assert.deepEqual(serve(acc, { gpu: 4, cpu: 2, nvme: 3 }).by, { gpu: 8 * 512, cpu: 0, nvme: 0, shared: 0 });
  assert.deepEqual(serve(acc, { gpu: 2, cpu: 3, nvme: 100 }).by, { gpu: 0, cpu: 0, nvme: 8 * 512, shared: 0 });
});

test('the CLI sizes DRAM past HBM: 32 GB beside 31 GB of HBM adds almost nothing', () => {
  const run = args => JSON.parse(spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'kv-tiers', '--trace', 'examples/kv-tiers-trace.jsonl', '--model', 'qwen3-32b', '--gpu', 'H100', '--replicas', '2', '--json', ...args], { encoding: 'utf8', cwd: ROOT }).stdout);
  const j = run(['--sizes', '0,32,64']);
  const at = gb => j.sweep.rows.find(r => r.size === gb * 1e9).hit;
  assert.ok(j.tiersGB.gpu > 31 && j.tiersGB.gpu < 32, `HBM for KV ${j.tiersGB.gpu} GB`);
  assert.ok(at(32) - at(0) < 0.005, `32 GB of DRAM adds ${(100 * (at(32) - at(0))).toFixed(2)} points`);
  assert.equal(j.sweep.knee.size, 64e9);
});
