// Inputs past ~125,000 elements: Math.max(...a), Math.min(...a) and push(...a) pass every element as an argument, and
// Node 22 throws "Maximum call stack size exceeded" above about that many. Each test builds 200,000 in-test (a few days
// of one node's device samples at a 15 s scrape) and fails with that error on the spread versions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { maxOf, minOf } from '../src/stats.mjs';
import { MemStore } from '../src/memstore.mjs';
import { handleApi } from '../src/api.mjs';
import { Pipeline } from '../src/ingest.mjs';
import { readCase } from '../src/adapters/rcaeval.mjs';
import { fromGpuHealth } from '../src/optimize.mjs';

const N = 200000, T0 = 1767225600;

test('maxOf and minOf give what Math.max and Math.min give, and take any length', () => {
  for (const a of [[], [3, 1, 2], [1, NaN, 2], [-0, 0], [null, -1], ['5', 2], [undefined, 1]]) {
    assert.ok(Object.is(maxOf(a), Math.max(...a)), `max of ${JSON.stringify(a)}`);
    assert.ok(Object.is(minOf(a), Math.min(...a)), `min of ${JSON.stringify(a)}`);
  }
  const big = Array.from({ length: N }, (_, i) => (i * 7919) % N);
  assert.equal(maxOf(big), N - 1);
  assert.equal(minOf(big), 0);
  assert.equal(maxOf(new Map([[1, 4], [2, 9]]).values()), 9);
});

test('a store of 200,000 device samples has a summary, and /api/series takes max and min over all of them', () => {
  const s = new MemStore();
  const recs = Array.from({ length: N }, (_, i) => ({ t: T0 + i, node: 'n1', gpu: i % 8, tempC: 40 + (i % 50) }));
  assert.equal(s.append('device', recs).written, N);
  const sum = s.summary().device;
  assert.deepEqual([sum.records, sum.from, sum.to], [N, T0, T0 + N - 1]);
  assert.equal(JSON.parse(handleApi(s, { tenant: '*' }, 'GET', '/api/summary').body).device.to, T0 + N - 1);
  const series = agg => JSON.parse(handleApi(s, { tenant: '*' }, 'GET', `/api/series?field=tempC&agg=${agg}&step=${10 * N}&from=${T0 - 1}&to=${T0 + N}`).body);
  assert.deepEqual(series('max').map(b => b.value), [89]);
  assert.deepEqual(series('min').map(b => b.value), [40]);
  // the optimizer's gpu-health pass sizes its window from the first and last sample
  assert.deepEqual(fromGpuHealth(s, {}), []);
});

test('the ingest pipeline queues one batch of 150,000 records', () => {
  const written = [];
  const store = { append: (kind, r) => { written.push(r.length); return { written: r.length, invalid: 0 }; } };
  const pipe = new Pipeline(store, { now: () => T0 + 100, dedupeWindowS: 0, batch: 1e9 });
  const recs = Array.from({ length: 150000 }, (_, i) => ({ t: T0 - 10 + (i % 5), node: `n${i}`, gpu: 0 }));
  assert.equal(pipe.offer('device', recs), true);
  pipe.flush();
  assert.deepEqual(written, [150000]);
});

test('an RCAEval case with 200,000 metric values reads, with its start and end', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 're2ob_cartservice_cpu_1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const caseDir = path.join(dir, 're2ob_cartservice_cpu_1');
  fs.mkdirSync(caseDir);
  const cols = Array.from({ length: 200 }, (_, i) => `svc${i}_cpu`), rows = 1000;
  const lines = [['time', ...cols].join(',')];
  for (let r = 0; r < rows; r++) lines.push([T0 + r, ...cols.map((_, c) => (r + c) % 100)].join(','));
  fs.writeFileSync(path.join(caseDir, 'metrics.csv'), lines.join('\n') + '\n');
  fs.writeFileSync(path.join(caseDir, 'inject_time.txt'), String(T0 + 500));
  const c = readCase(caseDir);
  assert.equal(c.records.length, rows * cols.length);
  assert.deepEqual([c.start, c.end, c.label.incident.to], [T0, T0 + rows - 1, T0 + rows - 1]);
});
