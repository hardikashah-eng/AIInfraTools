// A `partitions` entry of 0 or below in the config is refused with an error naming the entry. Before, the partition
// plan's fill step (`while (left >= size) left -= size`) never used up the free part of a GPU with such a size, so
// `gpu-health analyze --config` with `"partitions": [0, 0.25, 0.5, 1]` hung for good, with no output, as soon as one
// job was right-sized onto a partition. Every run here is a child process with a timeout, so a hang fails the test
// instead of stalling the suite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { partitionPlan } from '../src/fragmentation.mjs';

const CLI = fileURLToPath(new URL('../tools/gpu-health.mjs', import.meta.url));
const FRAG = new URL('../src/fragmentation.mjs', import.meta.url).href;
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-partitions-'));
const TIMEOUT = 20000; // ms; the demo analysis takes about a second, a hang never ends
const run = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', cwd, timeout: TIMEOUT });
// a fixed --now keeps the demo's window, and so its right-sized jobs, the same on every run
const demo = run('demo', '--out', 'd', '--now', '1765000000', '--json');
assert.equal(demo.status, 0, demo.stderr + demo.stdout);
const data = path.join(cwd, 'd', 'data');
const analyze = (partitions, name) => {
  const cfg = path.join(cwd, `${name}.json`);
  fs.writeFileSync(cfg, JSON.stringify({ partitions }));
  return run('analyze', '--samples', path.join(data, 'samples.jsonl'), '--jobs', path.join(data, 'jobs.json'),
    '--cluster', path.join(data, 'cluster.json'), '--config', cfg, '--state', path.join(cwd, `state-${name}`), '--now', '1765000000', '--json');
};

test('the default partition sizes still give the demo its partition plan', () => {
  const r = analyze([0.125, 0.25, 0.5, 1], 'ok');
  assert.equal(r.error, undefined, 'analyze finished before the timeout');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const plan = JSON.parse(r.stdout).partitionPlan;
  assert.ok(plan.length > 0, 'the demo has fractional jobs to pack');
  assert.ok(plan.every(p => p.gpusNeeded === null && p.estimatedGpusNeeded >= 1 && p.layout.length === p.estimatedGpusNeeded));
});

for (const [name, partitions, shown] of [['zero', [0, 0.25, 0.5, 1], 'entry 1 is 0'], ['negative', [0.25, -0.125, 0.5, 1], 'entry 2 is -0.125'],
  ['zero-text', ['0', 0.25, 0.5, 1], 'entry 1 is "0"']]) {
  test(`analyze refuses partitions ${JSON.stringify(partitions)} at once instead of hanging`, () => {
    const r = analyze(partitions, name);
    assert.equal(r.error, undefined, `analyze did not finish within ${TIMEOUT} ms`);
    assert.equal(r.status, 1, r.stderr + r.stdout);
    const out = JSON.parse(r.stdout);
    assert.match(out.error, /config partitions must be GPU fractions above 0/);
    assert.ok(out.error.includes(shown), out.error);
  });
}

test('partitionPlan throws on a 0 size even with nothing to pack, so a bad config fails on every run', () => {
  // in a child process too: on the old code a 0 size with a job to pack never returns
  const code = `import { partitionPlan } from ${JSON.stringify(FRAG)};
    const rec = { job: 'a', sku: 'H200', gpus: 1, rightSize: { target: 0.25 } };
    for (const recs of [[rec], []]) { try { partitionPlan(recs, [0, 0.25, 0.5, 1]); console.log('no error'); } catch (e) { console.log('error: ' + e.message); } }`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: TIMEOUT });
  assert.equal(r.error, undefined, 'partitionPlan returned before the timeout');
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines.length, 2, r.stderr + r.stdout);
  for (const l of lines) assert.match(l, /^error: config partitions must be GPU fractions above 0/);
});

test('partitionPlan packs and fills as before with valid sizes', () => {
  const recs = [{ job: 'a', sku: 'H200', gpus: 1, rightSize: { target: 0.25 } }, { job: 'b', sku: 'H200', gpus: 1, rightSize: { target: 0.5 } }];
  assert.deepEqual(partitionPlan(recs, [0.125, 0.25, 0.5, 1]), [{ sku: 'H200', gpusNeeded: null, estimatedGpusNeeded: 1, placementStatus: 'unverified', gpusNow: 2, layout: ['0.5:b + 0.25:a + 0.25:free'] }]);
  assert.throws(() => partitionPlan(recs, 0.25), /must be a list of GPU fractions/);
});
