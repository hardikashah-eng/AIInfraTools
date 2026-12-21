import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const C = require('../src/catalog.js'), M = require('../src/model.js');
const input = over => Object.assign({}, M.SETTINGS, C.MODELS.find(x => x.id === 'llama31-8b'), C.GPUS.find(x => x.id === 'B200'), { concSource: 'conc' }, over);

// 1,600 sessions + 12% headroom is exactly 1,792 streams: 7 GPUs at the 256-sequence cap, not 8 (1.12 is not exact in
// binary, and 1600 × 1.12 = 1792.0000000000002 rounded up to an eighth GPU and a second node).
test('headroom lands on whole streams: an exact multiple of the per-GPU cap needs no extra GPU', () => {
  for (const [conc, headroom, streams] of [[1600, 12, 1792], [2560, 10, 2816], [100, 10, 110], [25600, 9, 27904]]) {
    assert.equal(M.computeLoad(input({ conc, headroom })).Cs, streams, `${conc} sessions + ${headroom}%`);
  }
  const r = M.plan(input({ conc: 1600, headroom: 12 }), { noSens: true });
  assert.equal(r.chosen.gpus, 7);
  assert.equal(r.chosen.provGPUs, 8, 'seven serving GPUs and the N+1 spare fit one 8-GPU node');
});
