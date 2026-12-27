// fleetops whatif on a job whose placements are its attempts ("NAME#n"), as fleetops goodput's synthTraining and the
// Philly adapter write them, while its step records carry NAME. The GPUs (and so the GPU-hours and dollars) come from
// the attempt live at the end of the window; an older attempt left without an end is not counted twice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemStore } from '../src/memstore.mjs';
import { synthTraining } from '../src/goodput.mjs';
import { whatif, measure } from '../src/whatif.mjs';

const T = Date.parse('2026-12-08T12:00:00Z') / 1000, H = 3600;
const devs = (node, n) => Array.from({ length: n }, (_, g) => ({ node, gpu: String(g) }));
const steps = (job, n) => Array.from({ length: n }, (_, i) => ({ t: T - 5 * H + i * 60, job, rank: 0, step: i, durS: 1.0, computeS: 0.7, commS: 0.2, dataS: 0.1, source: 'kineto' }));

function seed(placements) {
  const s = new MemStore();
  s.append('step', steps('train', 60));
  s.append('placement', placements);
  return s;
}

test('a job known by its attempts: the live attempt\'s GPUs give the impact', () => {
  const s = seed([
    { t: T - 10 * H, job: 'train#1', class: 'training', start: T - 10 * H, end: T - 6 * H, devices: devs('n1', 8) },
    { t: T - 6 * H, job: 'train#2', class: 'training', start: T - 6 * H, devices: [...devs('n2', 8), ...devs('n3', 8)] },
  ]);
  const r = whatif(s, 'job:train', { compute: 1.25 }, { to: T, gpuHour: 2.5 });
  assert.equal(r.measured.gpus, 16, 'attempt 2 holds 16 GPUs at the end of the window');
  assert.ok(r.impact, 'GPU-hours and dollars are reported, not "GPUs unknown"');
  assert.equal(r.impact.gpus, 16);
  // saving = 1 - (0.7 / 1.25 + 0.2 + 0.1) = 0.14 of each step; 730 h a month (whatif.mjs MONTH_H)
  assert.equal(r.impact.gpuHoursPerMonth, +(16 * 730 * 0.14).toFixed(1));
});

test('an earlier attempt with no end is not counted next to the one that replaced it', () => {
  const s = seed([
    { t: T - 10 * H, job: 'train#1', start: T - 10 * H, devices: devs('n1', 8) },
    { t: T - 6 * H, job: 'train#2', start: T - 6 * H, devices: devs('n2', 8) },
  ]);
  assert.equal(measure(s, 'job:train', { from: T - 6 * H, to: T }).gpus, 8);
});

test('other jobs that share a prefix, and pods, are kept apart; an exact attempt name still works', () => {
  const s = seed([
    { t: T - 6 * H, job: 'train#3', start: T - 6 * H, devices: devs('n1', 4) },
    { t: T - 6 * H, job: 'train-eval#1', start: T - 6 * H, devices: devs('n2', 8) },
    { t: T - 6 * H, job: 'training#1', start: T - 6 * H, devices: devs('n3', 8) },
  ]);
  assert.equal(measure(s, 'job:train', { from: T - 6 * H, to: T }).gpus, 4);
  s.append('step', steps('train#3', 10));
  assert.equal(measure(s, 'job:train#3', { from: T - 6 * H, to: T }).gpus, 4);
  const pods = seed(Array.from({ length: 3 }, (_, i) => ({ t: T - 6 * H, job: 'train#1', pod: `train-w${i}`, node: `n${i}`, gpuCount: 8, start: T - 6 * H })));
  assert.equal(measure(pods, 'job:train', { from: T - 6 * H, to: T }).gpus, 24, 'one record per pod, each counted');
});

test('fleetops goodput\'s demo week: whatif finds each job\'s GPUs (256, 64, 32 as synthTraining sizes them)', () => {
  const t0 = Date.parse('2026-12-01T00:00:00Z') / 1000, rec = synthTraining({ t0 });
  const s = new MemStore();
  for (const [k, v] of Object.entries(rec)) if (v.length) s.append(k, v);
  const to = t0 + 3 * 86400;
  for (const [job, gpus] of [['pretrain-70b', 256], ['sft-8b', 64], ['rl-policy', 32]]) {
    const r = whatif(s, `job:${job}`, { compute: 1.25 }, { to });
    assert.equal(r.measured.gpus, gpus, job);
    assert.equal(r.impact.gpus, gpus, job);
  }
});
