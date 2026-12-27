import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.mjs';
import { analyze } from '../src/analyze.mjs';
import { stragglersFromSteps } from '../src/efficiency.mjs';

// `gpu-health analyze --now T` reports on the window [T - days, T]. Step timings (--steps) are a separate file that can
// run past T (replaying an earlier week from a longer export). Only the steps inside the window may name a straggler:
// a rank that slowed down after T is not a straggler of that week, and one that was slow during it is, even if it was
// swapped and ran at speed afterwards.
const cfg = loadConfig({ pricePerGpuHour: { H100: 3 } });
const T0 = 1_700_000_000, CUT = T0 + 200 * 60, END = T0 + 400 * 60;
const jobs = [{ id: 'train', class: 'training', start: T0 - 3600, gpus: Array.from({ length: 16 }, (_, r) => ({ node: r < 8 ? 'n1' : 'n2', gpu: String(r % 8) })) }];

// One step per minute from T0 to END for 16 ranks; rank 2 takes 1030 ms instead of 820 ms on one side of CUT.
function steps(slowSide) {
  const out = [];
  let x = 7; const R = () => (x = (x * 16807) % 2147483647) / 2147483647;
  for (let step = 0; step < 400; step++) for (let rank = 0; rank < 16; rank++) {
    const t = T0 + (step + 1) * 60;
    const slow = rank === 2 && (slowSide === 'after' ? t > CUT : t <= CUT);
    out.push({ job: 'train', rank, step, t, computeMs: +((slow ? 1030 : 820) * (1 + (R() - 0.5) * 0.03)).toFixed(1) });
  }
  return out;
}
// Every GPU equally busy all along, so the utilization fallback names no one and only step timings can.
function samples() {
  const out = [];
  for (let t = T0; t <= END; t += 600) for (const g of jobs[0].gpus)
    out.push({ t, site: 's', node: g.node, gpu: g.gpu, vendor: 'nvidia', kind: 'gpu', sku: 'H100', sm: 0.7, tensor: 0.5, dram: 0.4, memTotalGB: 80, memUsedGB: 60 });
  return out;
}
const run = (slowSide, now) => analyze({ samples: samples(), jobs, steps: steps(slowSide), cfg, now, windowDays: 1 });
const named = a => a.stragglers.filter(s => s.source === 'step timings').map(s => `${s.node}/${s.gpu}`);

test('--now before a slowdown: no straggler from steps after --now', () => {
  const a = run('after', CUT);
  assert.deepEqual(named(a), []);
  assert.equal(a.summary.stragglers, 0);
  assert.ok(!a.recommendations.some(r => r.lever === 'fix-straggler'));
  assert.ok(!a.suggestions.some(s => /straggler/.test(s.reason)), 'no deep-diag suggestion for a GPU that was fine in the window');
});

test('--now during a slowdown: the straggler is named even though later steps are healthy', () => {
  const a = run('before', CUT);
  assert.deepEqual(named(a), ['n1/2']);
  assert.ok(a.stragglers[0].slowdown > 1.2);
  assert.ok(a.recommendations.some(r => r.lever === 'fix-straggler' && r.target === 'n1/2'));
});

test('without --now the window ends at the last sample and the latest steps count, as before', () => {
  assert.deepEqual(named(run('after')), ['n1/2']);
  assert.deepEqual(named(run('before')), []);
});

test('stragglersFromSteps: from/to bound the steps inclusively; steps with no time are kept', () => {
  const s = steps('after');
  assert.deepEqual(stragglersFromSteps(s, jobs).map(x => x.rank), [2]); // no bounds: unchanged
  assert.deepEqual(stragglersFromSteps(s, jobs, { from: T0, to: CUT }), []);
  assert.deepEqual(stragglersFromSteps(s, jobs, { from: CUT + 1 }).map(x => x.rank), [2]);
  assert.deepEqual(stragglersFromSteps(s.filter(x => x.t > CUT).map(x => Object.assign({}, x, { t: undefined })), jobs, { from: T0, to: CUT }).map(x => x.rank), [2]);
});
