// The burn-in check's time under load uses each GPU's own sampling interval: GPUs sampled a second apart in each
// scrape are not a 1 s sampling interval.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemStore } from '../src/memstore.mjs';
import * as Adm from '../src/admission.mjs';

const H = 3600, NOW = Date.UTC(2026, 10, 22) / 1000;
// `hours` of load on 8 GPUs, a scrape a minute (the existing admission tests' cadence); GPU g is sampled off(g) seconds
// into each scrape
function burnIn(hours, off, load = () => 0.85) {
  const s = new MemStore(), dev = [];
  s.append('inventory', [{ t: NOW - 86400, node: 'n1', sku: 'H100', devices: 8, versions: {} }]);
  for (let i = 0; i < hours * 60; i++) for (let g = 0; g < 8; g++) dev.push({ t: NOW - 10 * H + i * 60 + off(g), node: 'n1', gpu: g, tensor: load(g, i), tempC: 74, memTempC: 80, eccDbeTotal: 0 });
  s.append('device', dev);
  return Adm.evaluate(s, 'n1', { now: NOW }).checks.find(c => c.name === 'burn-in');
}

test('admission burn-in: GPUs sampled a second apart in each scrape count the scrape interval, not 1 s', () => {
  const b = burnIn(7, g => g);
  assert.equal(b.status, 'pass', b.evidence);
  assert.match(b.evidence, /^7\.0 h at/);
});

test('admission burn-in: per-GPU timestamps a few milliseconds apart still count whole scrapes', () => {
  const b = burnIn(7, g => g * 0.004);
  assert.equal(b.status, 'pass', b.evidence);
  assert.match(b.evidence, /^7\.0 h at/);
});

test('admission burn-in: staggered samples do not over-count a short burn-in', () => {
  const b = burnIn(5, g => g);
  assert.equal(b.status, 'missing');
  assert.match(b.evidence, /^5\.0 h under load of 6 h/);
});

test('admission burn-in: samples taken together give the same hours as before', () => {
  assert.match(burnIn(7, () => 0).evidence, /^7\.0 h at/);
  // GPUs 0–3 loaded in the first half, 4–7 in the second: the node was under load the whole 7 h
  const b = burnIn(7, () => 0, (g, i) => ((g < 4) === (i < 210) ? 0.85 : 0.1));
  assert.match(b.evidence, /^7\.0 h at/);
});

test('loadedSeconds: the union of each sample\'s interval, at the GPUs\' own step', () => {
  // two GPUs, each every 60 s, the second 1 s later: 3 scrapes cover 3 × 60 s and the last GPU's 1 s
  assert.equal(Adm.loadedSeconds([0, 60, 120].flatMap(t => [{ t, gpu: 0 }, { t: t + 1, gpu: 1 }])), 181);
  // a gap without load counts nothing
  assert.equal(Adm.loadedSeconds([0, 60, 600, 660].map(t => ({ t, gpu: 0 }))), 240);
  // one sample per GPU: 60 s each, overlapping
  assert.equal(Adm.loadedSeconds([{ t: 0, gpu: 0 }, { t: 1, gpu: 1 }]), 61);
  assert.equal(Adm.loadedSeconds([]), 0);
});
