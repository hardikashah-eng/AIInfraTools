// Regression: power report and jobs over long series. Math.max(...a) and push(...a) pass every element as an argument,
// and V8 throws "Maximum call stack size exceeded" above about 125,000 of them (measured on Node 22: 125,000 passes,
// 130,000 throws). One 8-GPU job sampled every 15 s for 3.5 days is 8 × 20,160 = 161,280 samples.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemStore } from '../src/memstore.mjs';
import * as PW from '../src/power.mjs';

test('jobs: an 8-GPU job with 161,280 power samples is read, not thrown on', () => {
  const s = new MemStore(), n = 20160, step = 15, to = n * step;
  const devices = Array.from({ length: 8 }, (_, g) => ({ node: 'n1', gpu: String(g) }));
  s.append('placement', [{ t: 0, start: 0, end: to, job: 'big', devices }]);
  const dev = [];
  for (let i = 0; i < n; i++) for (let g = 0; g < 8; g++) dev.push({ t: i * step, node: 'n1', gpu: String(g), sku: 'NVIDIA H100 80GB HBM3', powerW: 500 + g, powerLimitW: g === 3 && i === n - 1 ? 650 : 600, sm: 0.9 });
  s.append('device', dev);
  const [j] = PW.jobs(s, { from: 0, to });
  assert.equal(j.job, 'big');
  assert.equal(j.limitW, 650, 'the highest exported limit, from the last sample of one GPU');
  assert.ok(j.draws.length > 130000, `${j.draws.length} busy samples`);
  // no exported limit and an unknown chip: the limit falls back to the highest draw
  const s2 = new MemStore();
  s2.append('placement', [{ t: 0, start: 0, end: to, job: 'nolimit', devices }]);
  s2.append('device', dev.map(d => ({ ...d, powerLimitW: undefined, sku: 'unknown-chip', powerW: d.t === step * 7 && d.gpu === '5' ? 777 : d.powerW })));
  assert.equal(PW.jobs(s2, { from: 0, to })[0].limitW, 777);
});

test('report: a node with 140,000 bins gives its peak and per-SKU p95, not a RangeError', () => {
  const s = new MemStore(), n = 140000, dev = [];
  for (let i = 0; i < n; i++) dev.push({ t: i, node: 'n1', gpu: '0', sku: 'NVIDIA H100 80GB HBM3', powerW: i === 70000 ? 700 : 350 });
  s.append('device', dev);
  const r = PW.report(s, { from: 0, to: n, opts: { binS: 1, gpuShare: 0.7 } }), g = r.groups.find(x => x.group === 'fleet:all');
  assert.ok(r.bins > 130000, `${r.bins} bins`);
  assert.equal(g.peakKw, 700 / 0.7 / 1000);
  assert.equal(g.nodeKwP95, 350 / 0.7 / 1000);
});
