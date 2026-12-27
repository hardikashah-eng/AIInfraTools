// 150,000 records (a year of a busy cluster's pods): Math.min(...a) passes every element as an argument, and Node 22
// throws "Maximum call stack size exceeded" above about 125,000.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ledger } from '../src/ledger.mjs';

test('a ledger of 150,000 records finds its own first start', () => {
  const T0 = 1794182400, N = 150000;
  const records = Array.from({ length: N }, (_, i) => ({ id: `r${i}`, cluster: 'onprem-a', provider: 'onprem', start: T0 + i * 60, end: T0 + i * 60 + 30, gpus: 1, gpuType: 'H100',
    user: 'u', name: 'job', group: `job${i}`, status: 'succeeded', util: { busy: 0.5 } }));
  records.push({ id: 'no-start', cluster: 'onprem-a', provider: 'onprem', start: null, end: T0 + 5, gpus: 1, gpuType: 'H100', status: 'succeeded' });
  const L = ledger(records, {});
  assert.equal(L.from, T0);
  assert.equal(L.to, T0 + (N - 1) * 60 + 30);
});
