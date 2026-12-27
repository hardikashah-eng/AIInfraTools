// fleetops logs: an uncorrectable ECC rise is measured from the GPU's last ECC reading. A sample without the field
// (a dropped DCGM sentinel, a source that doesn't export ECC) is not a zero, and the reading before the window counts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemStore } from '../src/memstore.mjs';
import { logView } from '../src/logview.mjs';

const T = Date.parse('2026-12-09T03:00:00Z') / 1000;
const ecc = ev => ev.filter(e => e.code === 'ecc_dbe').map(e => ({ t: e.t, msg: e.msg }));

test('a sample with no ECC reading between two equal readings is not a rise', () => {
  const s = new MemStore();
  s.append('device', [
    { t: T, node: 'gpu-a17', gpu: '0', eccDbeTotal: 2, source: 'gpu-health' },
    { t: T + 15, node: 'gpu-a17', gpu: '0', job: 'chat-1', source: 'dcgm' }, // pod label, no ECC field
    { t: T + 60, node: 'gpu-a17', gpu: '0', eccDbeTotal: 2, source: 'gpu-health' },
  ]);
  const ev = logView(s, { from: T - 60, to: T + 120 });
  assert.deepEqual(ecc(ev), []);
  assert.equal(ev.filter(e => e.severity === 'hard').length, 0);
});

test('a rise across a sample with no ECC reading counts once, from the last reading', () => {
  const s = new MemStore();
  s.append('device', [
    { t: T, node: 'gpu-a17', gpu: '0', eccDbeTotal: 2 },
    { t: T + 15, node: 'gpu-a17', gpu: '0' },
    { t: T + 60, node: 'gpu-a17', gpu: '0', eccDbeTotal: 3 },
  ]);
  assert.deepEqual(ecc(logView(s, { from: T - 60, to: T + 120 })), [{ t: T + 60, msg: 'uncorrectable ECC +1' }]);
});

test('a rise on the first sample in the window is measured from the reading before it', () => {
  const s = new MemStore();
  s.append('device', [
    { t: T - 60, node: 'gpu-a17', gpu: '2', eccDbeTotal: 0 },
    { t: T - 30, node: 'gpu-a17', gpu: '2' }, // newer, but no ECC reading: the baseline stays 0
    { t: T + 1, node: 'gpu-a17', gpu: '2', eccDbeTotal: 1 },
    { t: T + 61, node: 'gpu-a17', gpu: '2', eccDbeTotal: 1 },
    { t: T - 60, node: 'gpu-a17', gpu: '3', eccDbeTotal: 4 }, // another GPU's count is not this one's baseline
    { t: T + 1, node: 'gpu-a17', gpu: '3', eccDbeTotal: 4 },
  ]);
  const narrow = ecc(logView(s, { from: T, to: T + 120 })), wide = ecc(logView(s, { from: T - 120, to: T + 120 }));
  assert.deepEqual(narrow, [{ t: T + 1, msg: 'uncorrectable ECC +1' }]);
  assert.deepEqual(narrow, wide);
});

test('the first reading ever is not a rise, and a counter reset is not one either', () => {
  const s = new MemStore();
  s.append('device', [
    { t: T + 1, node: 'gpu-a17', gpu: '0', eccDbeTotal: 5 },
    { t: T + 60, node: 'gpu-a17', gpu: '0', eccDbeTotal: 0 }, // reboot zeroes the volatile counter
    { t: T + 120, node: 'gpu-a17', gpu: '0', eccDbeTotal: 1 },
  ]);
  assert.deepEqual(ecc(logView(s, { from: T, to: T + 180 })), [{ t: T + 120, msg: 'uncorrectable ECC +1' }]);
  assert.deepEqual(ecc(logView(s, {})), [{ t: T + 120, msg: 'uncorrectable ECC +1' }]);
});
