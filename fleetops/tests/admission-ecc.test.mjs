// The burn-in check counts new uncorrectable ECC errors per GPU, over time: one GPU's old count is not new errors.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemStore } from '../src/memstore.mjs';
import * as Adm from '../src/admission.mjs';

const H = 3600, NOW = Date.UTC(2026, 10, 22) / 1000;
// 7 h of load on 8 GPUs, a sample a minute; dbe(g, i) gives GPU g's eccDbeTotal at minute i (undefined leaves it out)
function burnIn(dbe) {
  const s = new MemStore(), dev = [];
  s.append('inventory', [{ t: NOW - 86400, node: 'n1', sku: 'H100', devices: 8, versions: {} }]);
  for (let i = 0; i < 7 * 60; i++) for (let g = 0; g < 8; g++) {
    const d = { t: NOW - 10 * H + i * 60, node: 'n1', gpu: g, tensor: 0.85, tempC: 74, memTempC: 80 }, v = dbe(g, i);
    if (v !== undefined) d.eccDbeTotal = v;
    dev.push(d);
  }
  s.append('device', dev);
  return Adm.evaluate(s, 'n1', { now: NOW }).checks.find(c => c.name === 'burn-in');
}

test('admission burn-in: a GPU that had uncorrectable ECC errors before the window is not failed for them', () => {
  // GPU 3 carries 2 errors from before the window and gets no more; the others have none
  const b = burnIn(g => (g === 3 ? 2 : 0));
  assert.equal(b.status, 'pass', b.evidence);
});

test('admission burn-in: a new uncorrectable ECC error during the burn-in still fails it, with the count', () => {
  const b = burnIn((g, i) => (g === 3 ? (i < 200 ? 2 : 3) : 0));
  assert.equal(b.status, 'fail');
  assert.match(b.evidence, /^1 new uncorrectable ECC error/);
  // rises on two GPUs add up
  assert.match(burnIn((g, i) => (g === 1 || g === 6) && i >= 100 ? 1 : 0).evidence, /^2 new uncorrectable ECC error/);
});

test('admission burn-in: a sample without the counter is not a zero, and a counter reset is not a rise', () => {
  // every GPU has 1 old error; the exporter leaves the field out of some samples
  assert.equal(burnIn((g, i) => (i % 10 === 0 ? undefined : 1)).status, 'pass');
  // a reboot zeroes the volatile counter part-way through
  assert.equal(burnIn((g, i) => (i < 100 ? 2 : 0)).status, 'pass');
  assert.equal(Adm.newDbe([{ t: 3, gpu: 0, eccDbeTotal: 1 }, { t: 1, gpu: 0, eccDbeTotal: 4 }, { t: 2, gpu: 0, eccDbeTotal: 0 }, { t: 1, gpu: 1, eccDbeTotal: 9 }]), 1);
});
