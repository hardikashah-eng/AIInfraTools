import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { projections, loraBytes, normalizeAdapters, slotRank, slotsNeeded, placeAdapters, evaluatePlacement, rankSplit, plan, vllmFlags } from '../src/lora.mjs';

const require = createRequire(import.meta.url);
const C = require('../../inference-sizer/src/catalog.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'lora', ...args], { encoding: 'utf8', cwd: ROOT });
const md = id => C.MODELS.find(m => m.id === id);

test('LoRA shapes and sizes from the catalog', () => {
  const p = projections(md('llama31-8b'));
  assert.ok(Math.abs(p.ffn - 14336) < 200, `Llama 3.1 8B FFN width ~14336, got ${p.ffn}`);
  // rank 16 on all seven projections of Llama 3.1 8B: ~42M parameters, ~84 MB in bf16
  const b = loraBytes(md('llama31-8b'), 16);
  assert.ok(b > 80e6 && b < 88e6, String(b));
  assert.equal(loraBytes(md('llama31-8b'), 32), 2 * b);
  assert.ok(loraBytes(md('llama31-8b'), 16, { modules: 'attn' }) < b / 3);
  assert.equal(projections(md('qwen3-235b')).mlp.length, 0, 'MoE: attention only');
});

test('adapters: rates in any unit, duplicates refused, hottest first; vLLM ranks', () => {
  const a = normalizeAdapters([{ name: 'a', rank: 8, requests_per_day: 86400 }, { name: 'b', rank: 16, rps: 3 }, { name: 'c', requests_per_hour: 7200 }, { rank: 8 }]);
  assert.deepEqual(a.map(x => [x.name, x.rank, x.rps]), [['b', 16, 3], ['c', 16, 2], ['a', 8, 1]]);
  assert.throws(() => normalizeAdapters([{ name: 'a', rps: 1 }, { name: 'a', rps: 2 }]), /listed twice/);
  assert.throws(() => normalizeAdapters([{}]), /no adapters/);
  assert.equal(slotRank(12), 16); assert.equal(slotRank(300), 320); assert.equal(slotRank(1024), 1024);
});

test('slots needed: the 99th percentile of adapters active at once', () => {
  assert.equal(slotsNeeded([]), 0);
  assert.equal(slotsNeeded([1, 1, 1]), 3);
  assert.equal(slotsNeeded(Array(100).fill(0.01)), 4, 'mean 1, p99 about 4');
  assert.ok(slotsNeeded(Array(100).fill(0.5)) >= 50 && slotsNeeded(Array(100).fill(0.5)) <= 62);
});

test('placement: spread puts every adapter everywhere, affinity by load, pinned adapters stay together', () => {
  const ads = normalizeAdapters([{ name: 'hot', rps: 6 }, { name: 'w', rps: 1 }, { name: 'x', rps: 1 }, { name: 'big', rank: 128, rps: 0.5 }]);
  assert.ok(placeAdapters(ads, 3, 'spread').every(r => r.adapters.length === 4));
  const af = placeAdapters(ads, 3, 'affinity');
  assert.equal(af.filter(r => r.adapters.some(a => a.name === 'hot')).length, 3, '70% of the load: on all three');
  assert.equal(af.filter(r => r.adapters.some(a => a.name === 'w')).length, 1);
  const pin = placeAdapters(ads, 3, 'affinity', { pinned: new Set(['big']), on: 1 });
  assert.ok(pin[0].adapters.some(a => a.name === 'big') && !pin[1].adapters.some(a => a.name === 'big'));
  const ev = evaluatePlacement(pin, { md: md('llama31-8b'), L: 10, kvBytesPerToken: 131072 });
  assert.equal(ev[0].maxRank, 128); assert.equal(ev[1].maxRank, 16);
  assert.ok(ev[0].gpuBytes > ev[1].gpuBytes);
  assert.equal(ev[1].kvTokensLost, ev[1].gpuBytes / 131072);
});

test('rank split only when one rank dominates the others', () => {
  assert.equal(rankSplit(normalizeAdapters([{ name: 'a', rank: 16, rps: 1 }, { name: 'b', rank: 32, rps: 1 }])), null);
  const s = rankSplit(normalizeAdapters([{ name: 'a', rank: 16, rps: 9 }, { name: 'b', rank: 128, rps: 1 }]));
  assert.equal(s.cut, 32); assert.deepEqual(s.high.map(a => a.name), ['b']); assert.ok(Math.abs(s.highShare - 0.1) < 1e-12);
});

test('the plan: spread vs affinity vs split, and the flags', () => {
  const ads = normalizeAdapters(Array.from({ length: 30 }, (_, i) => ({ name: `a${i}`, rank: i === 3 ? 128 : 16, rps: 4 / (i + 1) })));
  const p = plan({ adapters: ads, model: 'llama31-8b', gpu: 'H100', replicas: 4, durationS: 10 });
  assert.ok(p.affinity.gpuBytes < p.spread.gpuBytes);
  assert.equal(p.recommended, 'split');
  assert.equal(p.split.low.maxRank, 16); assert.equal(p.split.high.maxRank, 128);
  assert.match(vllmFlags(p.spread), /^--enable-lora --max-loras \d+ --max-lora-rank 128 --max-cpu-loras 30$/);
  assert.equal(plan({ adapters: ads.slice(0, 2), model: 'llama31-8b', gpu: 'H100', replicas: 1, durationS: 10 }).recommended, 'spread');
  assert.throws(() => plan({ adapters: ads, model: 'x', gpu: 'H100', replicas: 1, durationS: 1 }), /unknown model/);
  assert.throws(() => plan({ adapters: ads, model: 'llama31-8b', gpu: 'x', replicas: 1, durationS: 1 }), /unknown GPU/);
});

test('the CLI on the example', () => {
  const r = cli(['--adapters', 'examples/lora-adapters.csv', '--model', 'llama31-8b', '--gpu', 'H100', '--replicas', '4']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Recommended: split\. Keep the adapters above rank 32 together on 1 replica/);
  assert.match(r.stdout, /spread +--enable-lora --max-loras \d+ --max-lora-rank 128 --max-cpu-loras 40/);
  const j = JSON.parse(cli(['--adapters', 'examples/lora-adapters.csv', '--replicas', '2', '--duration-s', '2', '--json']).stdout);
  assert.equal(j.durationS, 2); assert.equal(j.replicas, 2);
  assert.equal(cli(['--adapters', 'examples/lora-adapters.csv', '--replicas', '0']).status, 2);
  assert.equal(cli(['--adapters', 'examples/lora-adapters.csv', '--duration-s', '0']).status, 2);
  assert.equal(cli([]).status, 2);
});
