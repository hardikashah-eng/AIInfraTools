// aiinfra review: an on-prem site with no price_per_gpu_hour is priced at the catalog's amortized on-prem placeholder
// (`onprem` in inference-sizer/src/accelerators.js), a rented one at its rent placeholder (`price`)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { normalize, option, review } from '../bin/review.mjs';

const REG = createRequire(import.meta.url)('../inference-sizer/src/accelerators.js');
const chip = id => REG.ACCELERATORS.find(a => a.id === id);
const w = { name: 'w', model: 'llama33-70b', rps: 3, peak_factor: 2 };

test('an on-prem site with no price is sized at the catalog\'s on-prem figure, a neocloud one at its rent figure', () => {
  const H100 = chip('H100');
  assert.ok(H100.onprem < H100.price, 'the catalog documents an amortized on-prem figure below the rent one');
  const own = option(w, { name: 'dc', kind: 'onprem', gpu: 'H100' }), rent = option(w, { name: 'neo', kind: 'neocloud', gpu: 'H100' });
  assert.ok(own.fits && rent.fits); assert.equal(own.gpus, rent.gpus, 'same chip, same traffic: same GPUs');
  assert.equal(own.pricePerGpuHour, H100.onprem);
  assert.equal(rent.pricePerGpuHour, H100.price);
  assert.ok(Math.abs(own.perYear - own.gpus * H100.onprem * 8760) < 1e-6);
  const plain = option(w, normalize({ sites: [{ name: 'dc', gpu: 'H100' }], workloads: [w] }).sites[0]);
  assert.equal(plain.pricePerGpuHour, H100.onprem, 'a GPU site with no kind is on-prem, and priced so');
});

test('a price in the review file, or the workload\'s own sizer price, still wins over the placeholder', () => {
  assert.equal(option(w, { name: 'dc', kind: 'onprem', gpu: 'H100', price_per_gpu_hour: 1.9 }).pricePerGpuHour, 1.9);
  assert.equal(option({ ...w, sizer: { price: 1.7 } }, { name: 'dc', kind: 'onprem', gpu: 'H100' }).pricePerGpuHour, 1.7);
});

test('placement: owned GPUs at their amortized cost beat a cheaper-than-list rental, and the Sources say which placeholder', () => {
  const H100 = chip('H100'), deal = (H100.onprem + H100.price) / 2;
  const j = review(normalize({
    sites: [{ name: 'dc', kind: 'onprem', gpu: 'H100', region: 'eu' }, { name: 'neo', kind: 'neocloud', gpu: 'H100', region: 'eu', price_per_gpu_hour: deal }],
    workloads: [{ ...w, current: 'neo' }],
  }));
  assert.equal(j.workloads[0].proposed, 'dc', `on-prem at $${H100.onprem} beats the neocloud at $${deal}`);
  assert.ok(j.workloads[0].savingsPerYear > 0);
  assert.match(j.sources.find(s => s.startsWith('dc:')), new RegExp(`\\$${H100.onprem}/GPU-hour \\(.*on-prem placeholder`));
});

test('a chip the catalog has no on-prem figure for falls back to its rent figure, and the Sources say so', () => {
  const a = REG.ACCELERATORS.find(x => x.onprem == null && x.price != null && x.id === 'SN40L');
  assert.ok(a, 'SN40L carries only a rent placeholder in the catalog');
  const j = review(normalize({ sites: [{ name: 'sn', kind: 'onprem', gpu: 'SN40L', region: 'x' }], workloads: [w] }));
  assert.match(j.sources[0], new RegExp(`\\$${a.price}/GPU-hour \\(.*rent placeholder.*no on-prem figure`));
});
