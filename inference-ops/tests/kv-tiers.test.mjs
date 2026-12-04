import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { requests, stackDistances, analyse, serve, costs, evaluate, sweep, defaultSizes, GB } from '../src/kv-tiers.mjs';
import { readRecords } from '../src/cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'kv-tiers', ...args], { encoding: 'utf8', cwd: ROOT });

// brute force: distinct ids since the last access
const brute = ids => ids.map((id, t) => { const s = t ? ids.lastIndexOf(id, t - 1) : -1; return s < 0 ? Infinity : new Set(ids.slice(s + 1, t)).size; });

test('stack distances match a brute-force count', () => {
  let x = 12345;
  const rnd = () => { x = (x * 1103515245 + 12345) % 2 ** 31; return x; };
  const ids = Array.from({ length: 400 }, () => rnd() % 37);
  assert.deepEqual([...stackDistances(ids)], brute(ids));
  assert.deepEqual([...stackDistances(['a', 'b', 'a', 'a', 'c', 'b'])], [Infinity, Infinity, 1, 0, Infinity, 2]);
});

test('requests from Mooncake and plain rows, in time order', () => {
  const r = requests([{ timestamp: 2000, input_length: 700, output_length: 5, hash_ids: [1, 2] }, { t: 1, blocks: [1], in: 100 }, { nope: 1 }], 512);
  assert.deepEqual(r.map(q => q.t), [1, 2]);
  assert.equal(r[1].isl, 700);
  assert.throws(() => requests([{ a: 1 }], 512), /no requests/);
});

test('a miss ends the prefix, tiers serve in order, the last block is partial', () => {
  // three requests sharing blocks 1,2; the third also re-reads 3
  const reqs = requests([{ t: 0, hash_ids: [1, 2, 3], input_length: 1100 }, { t: 1, hash_ids: [1, 9, 3], input_length: 1100 }, { t: 2, hash_ids: [1, 2, 3], input_length: 1100 }], 512);
  const acc = analyse(reqs, { block: 512, countOutput: false });
  assert.deepEqual([...acc.local], [Infinity, Infinity, Infinity, 2, Infinity, 2, 2, 3, 2]);
  assert.deepEqual(acc.tok, [512, 512, 76, 512, 512, 76, 512, 512, 76]);
  // capacity 10: request 2 hits block 1, misses 9, and block 3 is not reused after the miss
  const big = serve(acc, { gpu: 10 });
  assert.equal(big.by.gpu, 512 + 512 + 512 + 76);
  // capacity 3 in HBM: request 3's block 2 (distance 3) comes from the next tier, its block 3 (distance 2) from HBM
  const t = serve(acc, { gpu: 3, cpu: 1 });
  assert.equal(t.by.gpu, 512 + 512 + 76); assert.equal(t.by.cpu, 512);
  assert.equal(serve(acc, { gpu: 3 }).by.gpu, 1024);
});

test('affinity routing keeps sessions on one replica; a shared tier catches what round-robin scatters', () => {
  const reqs = requests(readRecords(path.join(ROOT, 'examples', 'kv-tiers-trace.jsonl')), 512);
  const aff = analyse(reqs, { replicas: 4, routing: 'affinity' }), rr = analyse(reqs, { replicas: 4, routing: 'round-robin' });
  const cap = { gpu: 400 };
  assert.ok(serve(aff, cap).hit > serve(rr, cap).hit + 0.05);
  const withShared = serve(rr, { gpu: 400, shared: 1e6 });
  assert.ok(withShared.by.shared > 0 && withShared.hit > serve(rr, cap).hit);
  // output blocks take room: without them the same capacity hits more
  assert.ok(serve(analyse(reqs, { countOutput: false }), { gpu: 200 }).hit >= serve(analyse(reqs, {}), { gpu: 200 }).hit);
});

test('costs: KV bytes, HBM left for KV, prefill vs load', () => {
  const c = costs({ model: 'llama33-70b', gpu: 'H100', tp: 4 });
  assert.equal(c.kvBytesPerToken, 2 * 80 * 8 * 128 * 2);
  assert.ok(c.hbmKvBytes > 150e9 && c.hbmKvBytes < 220e9);
  assert.ok(c.loadS.cpu < c.loadS.nvme && c.loadS.gpu === 0);
  assert.ok(c.prefillS > c.loadS.cpu, 'loading from DRAM beats recomputing a 70B prefill');
  assert.throws(() => costs({ model: 'x', gpu: 'H100' }), /unknown model/);
  assert.throws(() => costs({ model: 'llama31-8b', gpu: 'x' }), /unknown GPU/);
  assert.equal(costs({ model: 'llama31-8b', gpu: 'H100', bw: { cpu: 1e9 } }).bw.cpu, 1e9);
});

test('the sweep finds the knee', () => {
  const reqs = requests(readRecords(path.join(ROOT, 'examples', 'kv-tiers-trace.jsonl')), 512);
  const acc = analyse(reqs, { replicas: 2 }), c = costs({ model: 'qwen3-32b', gpu: 'H100' });
  const sw = sweep(acc, reqs, c, { gpu: c.hbmKvBytes }, 512, 'cpu', defaultSizes('cpu'));
  assert.ok(sw.knee && sw.knee.size > 0);
  for (let i = 1; i < sw.rows.length; i++) assert.ok(sw.rows[i].hit >= sw.rows[i - 1].hit - 1e-12, 'more room never lowers the hit');
  assert.ok(sw.knee.hit >= sw.unlimited - 0.01);
  const e = evaluate(acc, reqs, c, { gpu: c.hbmKvBytes, cpu: 64 * GB }, 512);
  assert.ok(e.ttftSavedMsPerRequest > 0 && e.perTier.find(t => t.tier === 'cpu').worthIt);
  assert.equal(defaultSizes('gpu')[0], 0); assert.ok(defaultSizes('shared').at(-1) > defaultSizes('cpu').at(-1));
});

test('the CLI: recommendation, JSON, a tier slower than prefill, usage errors', () => {
  const t = cli(['--trace', 'examples/kv-tiers-trace.jsonl', '--model', 'qwen3-32b', '--gpu', 'H100', '--replicas', '2']);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /Size the cpu tier at 32\.0 GB per replica/);
  const j = JSON.parse(cli(['--trace', 'examples/kv-tiers-trace.jsonl', '--model', 'qwen3-32b', '--gpu', 'H100', '--size', 'nvme', '--sizes', '0,100', '--json']).stdout);
  assert.equal(j.sweep.tier, 'nvme'); assert.equal(j.sweep.rows.length, 2);
  // an 8B model prefills fast: a slow network store is not worth it
  assert.match(cli(['--trace', 'examples/kv-tiers-trace.jsonl', '--model', 'llama31-8b', '--gpu', 'B200', '--size', 'shared', '--bw-shared', '0.5']).stdout, /Don't use a shared tier/);
  assert.match(cli(['--trace', 'examples/kv-tiers-trace.jsonl', '--gpu-kv-gb', '1000']).stdout, /not where the misses are/);
  const small = cli(['--trace', 'examples/kv-tiers-trace.jsonl', '--model', 'qwen3-32b', '--gpu', 'H100', '--gpu-kv-gb', '1', '--sizes', '0,1']).stdout;
  assert.match(small, /The reuse needs more than the largest cpu size tried: 1\.0 GB reaches [\d.]+%, an unlimited tier [\d.]+%/);
  assert.doesNotMatch(small, /not where the misses are/);
  assert.equal(cli([]).status, 2);
  assert.equal(cli(['--trace', 'examples/kv-tiers-trace.jsonl', '--size', 'disk']).status, 2);
  assert.equal(cli(['--trace', 'examples/kv-tiers-trace.jsonl', '--routing', 'random']).status, 2);
  assert.equal(cli(['--trace', 'examples/kv-tiers-trace.jsonl', '--replicas', '1.5']).status, 2);
});
