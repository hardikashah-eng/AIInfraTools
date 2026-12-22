// fromRetryStorms takes an attempt's GPU-hours from its placement (as goodput.mjs does), not only from the job record:
// job-ends with no start (gpu-health results) still count, and a job with `gpus: 0` is not counted as one GPU.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DataStore } from '../src/store.mjs';
import * as O from '../src/optimize.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fleetops-retry-pl-'));
const t0 = 1_800_000_000, H = 3600;
// rca's workload hypothesis, the shape fromRetryStorms reads
const incident = { t: t0 + 10 * H, id: 'job-failures@x', hypotheses: [{ rule: 'workload', title: 'One namespace (ns-bad) owns 95% of the failures', score: 0.9 }] };

test('retry-cap: job-ends with no start take start and GPU count from each attempt\'s own placement', () => {
  const s = new DataStore(tmp()), pl = [], jobs = [];
  // 2 jobs × 3 attempts, each attempt 1 hour on a 4-GPU node-level placement; the job-end names only the failing GPU
  for (let j = 0; j < 2; j++) for (let a = 0; a < 3; a++) {
    const st = t0 + a * H;
    pl.push({ t: st, job: `j${j}#${a}`, namespace: 'ns-bad', start: st, end: st + H, node: 'n1', gpuCount: 4 });
    jobs.push({ t: st + H, job: `j${j}#${a}`, status: 'failed', cause: 'device', devices: [{ node: 'n1', gpu: '2' }], source: 'gpu-health' });
  }
  s.append('placement', pl); s.append('job', jobs); s.append('incident', [incident]);
  const [c] = O.fromRetryStorms(s, { price: 2 });
  // 6 attempts × 1 h × 4 GPUs = 24 GPU-hours; the cap at 2 avoids the 2 third attempts = 8 GPU-hours in one day
  assert.match(c.detail, /used 24 GPU-hours .* avoids 2 attempts, 8 GPU-hours/);
  assert.ok(Math.abs(c.gpuHoursWeekly - 8 * 7) < 1e-6, `8 avoidable GPU-hours a day → 56 a week (${c.gpuHoursWeekly})`);
  assert.ok(Math.abs(c.savingsWeekly - 56 * 2) < 1e-6);
});

test('retry-cap: attempts sharing one placement count from the previous attempt\'s end, not each from its start', () => {
  const s = new DataStore(tmp());
  // one long-lived 8-GPU placement for `train`; three job-ends an hour apart with no start (gpu-health's shape)
  s.append('placement', [{ t: t0, job: 'train', namespace: 'ns-bad', start: t0, devices: Array.from({ length: 8 }, (_, g) => ({ node: 'n1', gpu: String(g) })) }]);
  s.append('job', [1, 2, 3].map(k => ({ t: t0 + k * H, job: 'train', status: 'failed', cause: 'device', devices: [{ node: 'n1', gpu: '0' }], source: 'gpu-health' })));
  s.append('incident', [incident]);
  const [c] = O.fromRetryStorms(s, {});
  // 1 + 1 + 1 hours × 8 GPUs = 24, not 1 + 2 + 3 hours; the third attempt (8 GPU-hours) is the one the cap avoids
  assert.match(c.detail, /used 24 GPU-hours .* avoids 1 attempts, 8 GPU-hours/);
});

test('retry-cap: a CPU job (gpus: 0, placement with no GPUs) burns no GPU-hours', () => {
  const s = new DataStore(tmp()), pl = [], jobs = [];
  for (let j = 0; j < 2; j++) for (let a = 0; a < 3; a++) {
    const st = t0 + a * H;
    pl.push({ t: st, job: `c${j}#${a}`, namespace: 'ns-bad', start: st, end: st + H, node: 'cpu1', gpuCount: 0 });
    jobs.push({ t: st + H, job: `c${j}#${a}`, status: 'failed', cause: 'app', start: st, end: st + H, gpus: 0 });
  }
  s.append('placement', pl); s.append('job', jobs); s.append('incident', [incident]);
  const [c] = O.fromRetryStorms(s, { price: 2 });
  assert.equal(c.gpuHoursWeekly, 0); assert.equal(c.savingsWeekly, 0);
  assert.match(c.detail, /used 0 GPU-hours/);
});

test('retry-cap: the placement\'s GPU count wins over the job record\'s `gpus: 0`', () => {
  const s = new DataStore(tmp());
  s.append('placement', [0, 1, 2].map(a => ({ t: t0 + a * H, job: `x#${a}`, namespace: 'ns-bad', start: t0 + a * H, end: t0 + (a + 1) * H, node: 'n2', gpuCount: 2 })));
  s.append('job', [0, 1, 2].map(a => ({ t: t0 + (a + 1) * H, job: `x#${a}`, status: 'failed', cause: 'unknown', start: t0 + a * H, end: t0 + (a + 1) * H, gpus: 0 })));
  s.append('incident', [incident]);
  const [c] = O.fromRetryStorms(s, {});
  assert.match(c.detail, /used 6 GPU-hours .* avoids 1 attempts, 2 GPU-hours/);
});
