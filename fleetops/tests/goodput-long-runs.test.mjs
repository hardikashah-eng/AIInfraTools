// fleetops goodput on long runs: an attempt that logs more than about 125,000 step records, or one step logged by more
// than about 125,000 ranks, used to throw "Maximum call stack size exceeded" (Math.min/Math.max spread over every
// record). 130,000 one-second steps is 36 hours of a job that logs every step.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemStore } from '../src/memstore.mjs';
import { goodput } from '../src/goodput.mjs';

const H = 3600, T0 = Date.UTC(2026, 10, 16) / 1000, N = 130000;
// one-second steps, one record each, the first one starting `lead` seconds into the attempt; a 0.5 s blocking save every 10,000th step
const stepsFrom = (job, start, lead, n) => Array.from({ length: n }, (_, i) => ({ t: start + lead + i + 1, job, step: i, durS: 1, rank: 0, ...(i % 10000 === 9999 ? { ckptS: 0.5 } : {}) }));

test('an attempt with 130,000 step records is split, not thrown on', () => {
  const s = new MemStore(), end = T0 + 10 + N + 90;
  s.append('placement', [{ t: T0, job: 'long', start: T0, end, gpus: 8, class: 'training' }]);
  s.append('step', stepsFrom('long', T0, 10, N));
  const g = goodput(s, { from: T0, to: end });
  const j = g.jobs.find(x => x.job === 'long'), a = j.attemptsList[0];
  // 10 s to the first step, 130,000 one-second steps (13 of them half spent saving a checkpoint), 90 s after the last
  assert.equal(a.toFirstStepS, 10);
  assert.equal(j.resolution, 'step');
  assert.ok(Math.abs(j.gpuHours.startup - 10 * 8 / H) < 1e-5, `startup ${j.gpuHours.startup}`);
  assert.ok(Math.abs(j.gpuHours.checkpoint - 13 * 0.5 * 8 / H) < 1e-5, `checkpoint ${j.gpuHours.checkpoint}`);
  assert.ok(Math.abs(j.gpuHours.idle - 90 * 8 / H) < 1e-5, `idle ${j.gpuHours.idle}`);
  assert.ok(Math.abs(j.totalGpuHours - (end - T0) * 8 / H) < 1e-5);
});

test('a restarted attempt with 130,000 step records gives its restart cost to the checkpoint advice', () => {
  const s = new MemStore(), r = T0 + 1000, end = r + 30 + N + 90;
  s.append('placement', [
    { t: T0, job: 'long#1', start: T0, end: r, gpus: 8, class: 'training' },
    { t: r, job: 'long#2', start: r, end, gpus: 8, class: 'training' },
  ]);
  s.append('job', [{ t: r, job: 'long#1', status: 'failed', cause: 'infra' }]);
  s.append('step', [...stepsFrom('long', T0, 20, 900), ...stepsFrom('long', r, 30, N)]);
  const g = goodput(s, { from: T0, to: end });
  const j = g.jobs.find(x => x.job === 'long');
  assert.equal(j.attempts, 2);
  assert.equal(j.attemptsList[1].toFirstStepS, 30);
  assert.ok(j.advice, 'checkpoint advice');
  assert.equal(j.advice.restartS, 30);
});

test('one step logged by 130,000 ranks: the slowest rank sets the step time', () => {
  const s = new MemStore(), R = 130000;
  s.append('placement', [{ t: T0, job: 'wide', start: T0, end: T0 + 100, gpus: 8, class: 'training' }]);
  s.append('step', Array.from({ length: R }, (_, k) => ({ t: T0 + 10 + (k % 5), job: 'wide', step: 0, durS: k === 7 ? 3 : 1, rank: k })));
  const g = goodput(s, { from: T0, to: T0 + 100 });
  const j = g.jobs.find(x => x.job === 'wide');
  assert.equal(j.idealStepS, 3);
  // the last rank finished at T0 + 14, so the step began at T0 + 11
  assert.equal(j.attemptsList[0].toFirstStepS, 11);
});
