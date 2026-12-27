// A price file may name a GPU the way a vendor, nvidia-smi or a person writes it ("NVIDIA H100", "h100"). Usage
// records always carry the gpuKey form ("H100"), so the rate card has to be keyed the same way, or every record of
// that GPU comes out unpriced.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rateCard, priceOf } from '../src/core.mjs';
import { ledger } from '../src/ledger.mjs';
import { insights } from '../src/insights.mjs';

const D = 86400;
const job = (gpuType, extra = {}) => Object.assign({ id: 'a', start: 0, end: D, gpus: 8, gpuType, provider: 'aws', status: 'succeeded', team: 't', user: 'u' }, extra);

for (const key of ['NVIDIA H100', 'h100', 'NVIDIA-H100-80GB-HBM3', 'Tesla H100']) {
  test(`a price keyed "${key}" prices an H100 record`, () => {
    const prices = { gpus: { [key]: { aws: 4 } } };
    assert.deepEqual(priceOf(rateCard(prices), prices, 'H100', 'aws'), { rate: 4, basis: 'list' });
    const L = ledger([job('NVIDIA H100 80GB HBM3')], { prices });
    assert.equal(L.rows[0].rate, 4);
    assert.equal(L.rows[0].cost, 8 * 24 * 4);
    assert.equal(L.coverage.priced, 1);
  });
}

test('unallocated capacity is priced through a vendor-named key too', () => {
  const prices = { gpus: { 'NVIDIA H100': { onprem: { capex: 30000, years: 4 } } } };
  const L = ledger([], { from: 0, to: D, prices, capacity: [{ gpuType: 'H100', gpus: 8 }] });
  const [u] = L.unallocated;
  assert.equal(u.rateBasis, 'amortized');
  assert.ok(Math.abs(u.cost - 8 * 24 * 30000 / (4 * 8760)) < 1e-9);
});

test('a key already in gpuKey form wins over another spelling, wherever it sits in the file', () => {
  for (const gpus of [{ H100: { aws: 4 }, 'NVIDIA H100': { aws: 9 } }, { 'NVIDIA H100': { aws: 9 }, H100: { aws: 4 } }]) {
    const card = rateCard({ gpus });
    assert.deepEqual(Object.keys(card), ['H100']);
    assert.equal(card.H100.aws.rate, 4);
  }
});

test('between two other spellings the first in the file wins', () => {
  const card = rateCard({ gpus: { 'nvidia h100': { aws: 5 }, 'NVIDIA-H100-SXM': { aws: 7 } } });
  assert.deepEqual(Object.keys(card), ['H100']);
  assert.equal(card.H100.aws.rate, 5);
});

test('unknown and anonymized GPU names keep their own key', () => {
  const anon = 'gpu_a100b200' + '0'.repeat(10);
  const card = rateCard({ gpus: { 'Custom-NPU': { onprem: 1 }, [anon]: { onprem: 2 } } });
  assert.deepEqual(Object.keys(card).sort(), ['Custom-NPU', anon].sort());
});

test('a cheaper GPU priced under its vendor name is offered for work that fits on it', () => {
  const rec = job('NVIDIA-H100-80GB-HBM3', { gpus: 1, end: 10 * D, name: 'eval-small', util: { busy: 0.9, sm: 0.1, memPeak: 0.1, samples: 1000 } });
  const L = ledger([rec], { from: 0, to: 10 * D, prices: { gpus: { 'NVIDIA H100': { aws: 6.88 }, 'nvidia l40s': { aws: 1.5 } } } });
  const [x] = insights(L).filter(i => i.kind === 'gpu-type');
  assert.ok(x, 'the right-sizing insight is found');
  assert.match(x.title, /fits on L40S instead of H100/);
  // 1 GPU on the cheaper card, scaled from the 10-day window to a 30-day month
  assert.ok(Math.abs(x.savings.usdMonth - (6.88 - 1.5) * 24 * 30) < 1e-6);
});
