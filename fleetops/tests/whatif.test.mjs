// fleetops whatif: a 64-GPU training job whose step is 0.7 s compute, 0.2 s exposed communication and 0.1 s data, and a
// serving pool whose requests spend 0.2 s in prefill and 0.8 s in decode. A compute optimization is predicted,
// recorded, shipped and verified; the next prediction is calibrated by how much of the first one was delivered.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MemStore } from '../src/memstore.mjs';
import { KINDS } from '../src/schema.mjs';
import { whatif, predict, verify, calibration, parseSpeedups, measure, predictionRecord } from '../src/whatif.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const T = Date.parse('2026-12-08T12:00:00Z') / 1000, H = 3600;
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
const near = (x, y, e = 1e-9) => assert.ok(Math.abs(x - y) < e, `${x} ≠ ${y}`);
const steps = (t0, n, o = {}) => Array.from({ length: n }, (_, i) => ({ t: t0 + i * 60, job: 'llama-train', rank: 0, step: i, durS: 1.0, computeS: 0.7, commS: 0.2, dataS: 0.1, source: 'kineto', ...o }));

function seed(s = new MemStore()) {
  s.append('step', steps(T - 5 * H, 60));
  s.append('placement', Array.from({ length: 8 }, (_, i) => ({ t: T - 10 * H, job: 'llama-train', pod: `llama-train-${i}`, node: `gpu-${i}`, gpuCount: 8, start: T - 10 * H })));
  s.append('request', Array.from({ length: 40 }, (_, i) => ({ t: T - 2 * H + i * 30, pool: 'chat', isl: 1000, osl: 200, stages: { queue: 0.05, prefill: 0.2, decode: 0.8 }, source: 'traces' })));
  s.append('placement', [{ t: T - 10 * H, job: 'chat', pod: 'chat-0', start: T - 10 * H, devices: Array.from({ length: 4 }, (_, g) => ({ node: 'gpu-9', gpu: String(g) })) }]);
  return s;
}

test('speedups parse, and bad ones say what is wrong', () => {
  assert.deepEqual(parseSpeedups('GEMM=1.3, comm=2'), { gemm: 1.3, comm: 2 });
  assert.throws(() => parseSpeedups(true), /--speedup PART=FACTOR/);
  assert.throws(() => parseSpeedups('gemm=0'), /positive factor/);
  assert.throws(() => parseSpeedups('gemm'), /"gemm" is not PART=FACTOR/);
});

test('Amdahl inside compute by kind of kernel: a 1.3× GEMM on 60% of compute; aliases; untouched parts named', () => {
  const m = { type: 'job', parts: { compute: 0.7, comm: 0.2, data: 0.1 }, kernelShares: { GEMM: 0.6, SDPA_fwd: 0.25, elementwise: 0.15 } };
  const p = predict(m, { gemm: 1.3, attention: 1.25, moe: 2 });
  near(p.byPart.compute.after, 0.7 * (0.6 / 1.3 + 0.25 / 1.25 + 0.15));
  near(p.before, 1.0);
  assert.deepEqual(p.unused, ['moe'], 'no MoE kernels in the profile');
  near(predict(m, { compute: 2 }).after, 0.35 + 0.3, 1e-12);
  near(predict(m, { comm: 2, data: 2 }).after, 0.85);
  const serving = predict({ type: 'pool', parts: { prefill: 0.2, decode: 0.8 }, kernelShares: { GEMM: 0.5, SDPA_fwd: 0.5 } }, { attention: 2, decode: 1.25 });
  near(serving.byPart.prefill.after, 0.2 * 0.75);
  near(serving.byPart.decode.after, 0.64, 1e-12);
});

test('a training job: compute ×1.25 is 14% per step, 1.16× capacity, 6541 GPU-hours and $16,352 a month on 64 GPUs', () => {
  const r = whatif(seed(), 'job:llama-train', { compute: 1.25 }, { to: T, gpuHour: 2.5 });
  assert.equal(r.measured.samples, 60);
  assert.equal(r.measured.gpus, 64);
  near(r.prediction.saving, 0.14);
  near(r.capacity, 1 / 0.86);
  assert.deepEqual(r.impact, { gpus: 64, gpuHoursPerMonth: 6540.8, usdPerMonth: 16352 });
  assert.deepEqual(r.calibration, { n: 0 });
  assert.equal(r.adjusted, null);
  near(whatif(seed(), 'job:llama-train', { comm: 2 }, { to: T }).prediction.saving, 0.1);
  assert.throws(() => whatif(seed(), 'job:llama-train', { gemm: 1.3 }, { to: T }), KINDS.kernel ? /no kernel profile|its profile has/ : /nothing in job:llama-train matches gemm: no kernel profile, so use compute=; parts are compute, comm, data/);
  assert.throws(() => whatif(seed(), 'job:none', { compute: 2 }, { to: T }), /no steps for job none/);
  assert.throws(() => measure(seed(), 'node:x', { from: 0, to: T }), /job:NAME or pool:NAME/);
  assert.equal(whatif(seed(), 'job:llama-train', { compute: 2 }, { to: T, gpus: 10 }).impact.gpus, 10, '--gpus overrides placements');
});

test('a serving pool: decode ×1.25 is 16% of service time; queueing is left out', () => {
  const r = whatif(seed(), 'pool:chat', { decode: 1.25 }, { to: T });
  near(r.prediction.before, 1.0);
  near(r.prediction.saving, 0.16, 1e-12);
  assert.equal(r.measured.unit, 'request (prefill + decode)');
  assert.deepEqual(r.impact, { gpus: 4, gpuHoursPerMonth: 467.2 });
  assert.throws(() => whatif(seed(), 'pool:none', { decode: 2 }, { to: T }), /no requests with prefill or decode stages for pool none/);
  const s = seed();
  s.append('step', [{ t: T - 600, job: 'bare', rank: 0, step: 1, durS: 2 }]);
  assert.deepEqual(measure(s, 'job:bare', { from: T - H, to: T }).parts, { compute: 2 }, 'a step without a split is all compute');
});

test('record, ship, verify, then calibrate: 71% of the predicted saving was delivered', () => {
  const s = seed(), ship = T + H;
  const r = whatif(s, 'job:llama-train', { compute: 1.25 }, { to: T });
  s.append('prediction', [predictionRecord(r, { id: 'wf-1', t: T, at: ship })]);
  s.append('prediction', [predictionRecord(whatif(s, 'job:llama-train', { comm: 2 }, { to: T }), { id: 'wf-2', t: T })]);
  assert.deepEqual(verify(s, { now: ship + H }).map(v => [v.id, v.status]), [['wf-1', 'waiting'], ['wf-2', 'waiting']]);
  assert.match(verify(s, { now: ship + H })[0].why, /the window after the change ends/);
  assert.match(verify(s, { now: ship + H })[1].why, /no ship time/);
  s.append('step', steps(ship + 60, 60, { durS: 0.9, computeS: 0.6 }));
  const v = verify(s, { now: ship + 7 * H, id: 'wf-1' });
  assert.equal(v[0].status, 'verified');
  near(v[0].observedRatio, 0.9);
  near(v[0].realization, 0.1 / 0.14);
  s.append('prediction', v.map(({ status, ...x }) => x));
  assert.deepEqual(verify(s, { now: ship + 7 * H, id: 'wf-1' }), [], 'verified once');
  const cal = calibration(s, 'job', { keys: ['compute'] });
  assert.equal(cal.n, 1);
  near(cal.realization, 0.1 / 0.14);
  assert.equal(calibration(s, 'pool').n, 0, 'serving predictions are calibrated separately');
  assert.equal(calibration(s, 'job', { keys: ['gemm'] }).n, 0, 'by the parts a change touches');
  const next = whatif(s, 'job:llama-train', { compute: 1.25 }, { to: ship + H, gpuHour: 2.5 });
  near(next.adjusted.saving, next.prediction.saving * (0.1 / 0.14));
  // a change record for the job ships the second prediction
  s.append('change', [{ t: ship + 2 * H, kind: 'deploy', target: 'llama-train', summary: 'overlap all-reduce' }]);
  assert.match(verify(s, { now: ship + 20 * H, id: 'wf-2' })[0].why, /no steps for job llama-train/, 'nothing measured after the change yet');
  s.append('step', steps(ship + 2 * H + 60, 30, { durS: 0.85, computeS: 0.6, commS: 0.15 }));
  const v2 = verify(s, { now: ship + 20 * H, id: 'wf-2' })[0];
  assert.deepEqual([v2.status, v2.at], ['verified', ship + 2 * H], 'the change record is the ship time');
});

test('CLI: whatif, --record, verify and --json', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fo-wf-')), store = path.join(dir, 's'), f = path.join(dir, 'steps.jsonl');
  fs.writeFileSync(f, [...steps(T - 5 * H, 60), ...steps(T + H + 60, 60, { durS: 0.9, computeS: 0.6 })].map(x => JSON.stringify(x)).join('\n') + '\n');
  // steps come in through the step-log importer
  assert.equal(run(['data', 'import', 'step-log', f, '--store', store, '--job', 'llama-train']).status, 0);
  const one = run(['whatif', 'job:llama-train', '--speedup', 'compute=1.25', '--gpus', '64', '--gpu-hour', '2.5', '--to', '2026-12-08T12:00:00Z', '--record', '--id', 'wf-a', '--at', '2026-12-08T13:00:00Z', '--store', store]);
  assert.equal(one.status, 0, one.stderr);
  assert.match(one.stdout, /per step: 1\.000 s → 860\.0 ms: 14\.0% faster, 1\.16× capacity/);
  assert.match(one.stdout, /on 64 GPU\(s\): 6,540\.8 GPU-hours a month freed, \$16,352 a month/);
  assert.match(one.stdout, /uncalibrated/);
  assert.match(one.stdout, /recorded as wf-a/);
  const v = run(['whatif', 'verify', '--now', '2026-12-08T20:00:00Z', '--store', store]);
  assert.equal(v.status, 0, v.stderr);
  assert.match(v.stdout, /wf-a {2}job:llama-train: predicted 14\.0% saving, observed 10\.0% → 71% realized/);
  const again = run(['whatif', 'job:llama-train', '--speedup', 'compute=1.25', '--gpus', '64', '--to', '2026-12-08T14:00:00Z', '--store', store]);
  assert.match(again.stdout, /calibrated: 1 past job change\(s\) delivered 71% of their predicted saving \(71–71%\) → expect 9\.5%, 4,449\.\d GPU-hours a month/);
  const j = JSON.parse(run(['whatif', 'job:llama-train', '--speedup', 'comm=2', '--to', '2026-12-08T12:00:00Z', '--json', '--store', store]).stdout).whatif;
  assert.equal(j.impact, null);
  assert.match(run(['whatif', 'verify', '--store', path.join(dir, 'empty')]).stdout, /no recorded predictions/);
  assert.notEqual(run(['whatif', '--store', store]).status, 0);
});
