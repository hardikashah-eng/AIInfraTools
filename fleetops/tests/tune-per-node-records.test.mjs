// tune's flaky-nodes check when a job runs on several nodes and is written as one placement per node: podless
// `{ job, node, gpuCount }` records (a scheduler export), or one Kubernetes pod per node that share the job's name
// (src/adapters/live.mjs names the job by its app label). Before the fix nodeFailures kept one placement per job name,
// so only one of a job's nodes counted its GPU-hours and its failures: a flaky node written first was never blamed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemStore } from '../src/memstore.mjs';
import { tune, holdout } from '../src/tune.mjs';

const H = 3600, D = 86400, T0 = Date.UTC(2026, 10, 2) / 1000;

// 20 nodes × 8 GPUs; each day, three 4-hour two-node jobs per node pair, with n07 paired with a different partner
// each day; jobs on n07 fail 40% of the time, the rest about 3%. Synthetic, the shape of tune-node-level-placements.
function fleet(form) {
  const s = new MemStore(), place = [], jobs = [];
  let id = 0;
  const name = n => `n${String(n).padStart(2, '0')}`;
  for (let d = 0; d < 8; d++) {
    // n07 with partner p (rotating), the other 18 nodes in fixed pairs
    const p = [1, 2, 3, 4, 5, 6, 8, 9][d], rest = Array.from({ length: 20 }, (_, i) => i + 1).filter(n => n !== 7 && n !== p);
    const pairs = [[7, p]];
    for (let i = 0; i < rest.length; i += 2) pairs.push([rest[i], rest[i + 1]]);
    for (const [a, b] of pairs) for (let k = 0; k < 6; k++) {
      const start = T0 + d * D + k * 4 * H, end = start + 4 * H, job = `j${id++}`, bad = a === 7 ? (id % 5 < 2) : id % 33 === 0;
      const nodes = [name(a), name(b)];
      if (form === 'devices') place.push({ t: start, job, start, end, devices: nodes.flatMap(node => Array.from({ length: 8 }, (_, g) => ({ node, gpu: String(g) }))) });
      else if (form === 'pods') nodes.forEach((node, r) => place.push({ t: start, job, pod: `${job}-${r}`, namespace: 'train', start, end, node, gpuCount: 8, source: 'kubernetes' }));
      else for (const node of nodes) place.push({ t: start, job, start, end, node, gpuCount: 8 });
      jobs.push({ t: end, job, status: bad ? 'failed' : 'ok', cause: bad ? 'device' : 'unknown', start, end });
    }
  }
  s.append('placement', place); s.append('job', jobs);
  return s;
}
const flaky = s => tune(s, { from: T0, to: T0 + 8 * D }).recommendations.find(r => r.id === 'flaky-nodes');

test('a job written as one { node, gpuCount } record per node blames every node it ran on', () => {
  const dev = flaky(fleet('devices'));
  assert.ok(dev && dev.target.split(', ').includes('n07'), 'the device-level form names n07');
  const f = flaky(fleet('node'));
  assert.ok(f, 'a flaky-nodes recommendation');
  assert.ok(f.target.split(', ').includes('n07'), `n07 is named (got ${f.target})`);
  assert.equal(f.title, dev.title, 'the same shares as when one placement lists both nodes\' GPUs');
  assert.deepEqual(f.evidence, dev.evidence);
});

test('one pod per node under the same job name counts every pod', () => {
  const dev = flaky(fleet('devices')), f = flaky(fleet('pods'));
  assert.ok(f && f.target.split(', ').includes('n07'));
  assert.deepEqual(f.evidence, dev.evidence);
});

test('a record repeated by a later poll is counted once', () => {
  const s = fleet('pods');
  // the same pods re-read an hour later: no new GPU-hours, no new failures
  s.append('placement', s.query('placement', { to: T0 + 8 * D }).map(p => Object.assign({}, p, { t: p.t + H })));
  assert.deepEqual(flaky(s).evidence, flaky(fleet('pods')).evidence);
});

test('the holdout counts every node of a per-node job too', () => {
  const row = holdout(fleet('node'), { from: T0, split: T0 + 4 * D, to: T0 + 8 * D }).rows.find(r => r.id === 'flaky-nodes');
  assert.ok(row, 'the in-sample half names a node');
  const dev = holdout(fleet('devices'), { from: T0, split: T0 + 4 * D, to: T0 + 8 * D }).rows.find(r => r.id === 'flaky-nodes');
  assert.deepEqual(row.outOfSample, dev.outOfSample);
});

test('a failed attempt is blamed on the nodes it ran on, not on those of the retry after it', () => {
  const s = fleet('node');
  // every failed job on n07 is retried right after it ends, for 4 hours on n20 alone, and that attempt succeeds
  const failed = s.query('job', { to: T0 + 9 * D, where: j => j.status === 'failed' });
  const onN07 = new Set(s.query('placement', { to: T0 + 9 * D, where: p => p.node === 'n07' }).map(p => p.job));
  s.append('placement', failed.filter(j => onN07.has(j.job)).map(j => ({ t: j.end, job: j.job, start: j.end, end: j.end + 4 * H, node: 'n20', gpuCount: 8 })));
  const blamed = r => Number((r.evidence.find(e => e.startsWith('n07:')) || '').match(/^n07: ([\d.]+) failed/)[1]);
  assert.equal(blamed(flaky(s)), blamed(flaky(fleet('node'))), 'n07 keeps its whole share of each failed attempt');
  assert.ok(!flaky(s).evidence.some(e => e.startsWith('n20:')), 'the retry\'s node is not blamed');
});
