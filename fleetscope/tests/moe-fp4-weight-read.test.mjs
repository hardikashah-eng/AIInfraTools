// FP4 MoE decode: each step reads the active experts' weights at FP4's 0.5625 bytes per weight, the same size
// the weights are held at, not FP8's 1 byte.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const E = require('../src/engine.js');
const prof = (gpu, key, wPrec, tp) => E.profile(gpu, Object.assign({ wPrec, kvPrec: 'fp8' }, E.MODELS[key]), tp);

test('MoE at FP4: the decode step reads weights at 0.5625 bytes each, like dense FP4', () => {
  // Same GPU and TP, so only the bytes per weight differ: the weight-read time (a minus the 3 ms floor) scales
  // by 0.5625 from FP8 to FP4, for a MoE model as for a dense one.
  for (const [gpu, key, tp] of [['B300', 'kimi-k3', 16], ['B200', 'moe-671b', 8], ['B200', 'llama-70b', 1]]) {
    const fp8 = prof(gpu, key, 'fp8', tp), fp4 = prof(gpu, key, 'fp4', tp);
    assert.equal(fp4.tp, fp8.tp, key);
    const ratio = (fp4.a - 0.003) / (fp8.a - 0.003);
    assert.ok(Math.abs(ratio - 0.5625) < 1e-9, `${key}: FP4/FP8 weight read ${ratio.toFixed(4)}, want 0.5625`);
  }
});

test('MoE at FP4: the decode step reads three times the active weights at 0.5625 bytes, well under the weights held', () => {
  // 37B active of 671B: 3 × 37e9 × 0.5625 = 62.4 GB per step, not the 111 GB that 1 byte per weight gave.
  const P = prof('B200', 'moe-671b', 'fp4', 8), bw = E.GPUS.B200.bw * 1e12 * 0.75;
  const want = 3 * 37e9 * 0.5625 / (8 * bw) + 0.003;
  assert.ok(Math.abs(P.a - want) < 1e-12, `a ${P.a} vs ${want}`);
  assert.ok(3 * 37e9 * 0.5625 < P.wBytes);
});

test('FP8 and BF16 weight reads are unchanged', () => {
  const fp8 = prof('H100', 'moe-671b', 'fp8', 16), bf16 = prof('H100', 'moe-671b', 'bf16', 16);
  assert.ok(Math.abs((bf16.a - 0.003) / (fp8.a - 0.003) - 2) < 1e-9);
});
