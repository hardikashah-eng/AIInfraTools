// tune's flaky-nodes check on placements that name only the node and a GPU count ({ node, gpuCount }), the form
// fleetops writes for Kubernetes pods that request GPUs (src/adapters/live.mjs). Before the fix those placements
// counted 0 GPU-hours on every node, so a fleet fed by Kubernetes never got the recommendation, and the holdout
// checked nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemStore } from '../src/memstore.mjs';
import { tune, holdout } from '../src/tune.mjs';

const H = 3600, D = 86400, T0 = Date.UTC(2026, 10, 2) / 1000;

// 20 nodes × 8 GPUs, six 4-hour one-node jobs a day for 8 days; n07 fails 40% of its jobs, the rest about 3%
// (the same fleet as tune.test.mjs's device-level case, so the counts must match it)
function fleet(form) {
  const s = new MemStore(), place = [], jobs = [];
  let id = 0;
  for (let d = 0; d < 8; d++) for (let n = 1; n <= 20; n++) for (let k = 0; k < 6; k++) {
    const node = `n${String(n).padStart(2, '0')}`, start = T0 + d * D + k * 4 * H, job = `j${id++}`, bad = node === 'n07' ? (id % 5 < 2) : id % 33 === 0;
    place.push(form === 'devices'
      ? { t: start, job, start, end: start + 4 * H, devices: Array.from({ length: 8 }, (_, g) => ({ node, gpu: String(g) })) }
      : { t: start, job, start, end: start + 4 * H, node, gpuCount: 8, source: 'kubernetes' });
    jobs.push({ t: start + 4 * H, job, status: bad ? 'failed' : 'ok', cause: bad ? 'device' : 'unknown', start, end: start + 4 * H });
  }
  s.append('placement', place); s.append('job', jobs);
  return s;
}

test('node-level placements ({ node, gpuCount }) find the flaky node, as device-level ones do', () => {
  const t = tune(fleet('node'), { from: T0, to: T0 + 8 * D }), f = t.recommendations.find(r => r.id === 'flaky-nodes');
  assert.ok(f, 'a flaky-nodes recommendation on a Kubernetes-fed fleet');
  assert.equal(f.target, 'n07');
  const dev = tune(fleet('devices'), { from: T0, to: T0 + 8 * D }).recommendations.find(r => r.id === 'flaky-nodes');
  assert.equal(f.title, dev.title, 'the same shares whichever form the placements take');
  assert.deepEqual(f.evidence, dev.evidence);
});

test('the holdout counts node-level placements too', () => {
  const row = holdout(fleet('node'), { from: T0, split: T0 + 4 * D, to: T0 + 8 * D }).rows.find(r => r.id === 'flaky-nodes');
  assert.ok(row, 'the in-sample half names the node');
  assert.equal(row.held, true);
  assert.ok(row.outOfSample.expected > 0 && row.outOfSample.ratio > 5);
});

test('a failed job that names its nodes (job.nodes) is blamed on them in the holdout as in tune', () => {
  const s = fleet('devices');
  // ten more failed jobs on n07 known only from the job record's nodes, with no placement, in the second half
  s.append('job', Array.from({ length: 10 }, (_, i) => ({ t: T0 + 5 * D + i * H, job: `x${i}`, status: 'failed', cause: 'device', nodes: ['n07'] })));
  const row = holdout(s, { from: T0, split: T0 + 4 * D, to: T0 + 8 * D }).rows.find(r => r.id === 'flaky-nodes');
  assert.equal(row.outOfSample.failed, 18, '8 from placements, 10 from job.nodes');
});
