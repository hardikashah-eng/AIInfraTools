// Right-sizing onto a partition picks the smallest configured partition that holds the job's need, and the whole GPU
// when none does. Before, `roundUpTo` took the first entry of the config's `partitions` that held the need, or the last
// entry when none did: a list without 1 (only the partition shapes, say [0.125, 0.25, 0.5]) moved a job needing 0.67 of
// a GPU onto a 0.5 GPU partition, and a list written largest first ([1, 0.5, 0.25, 0.125]) never proposed a partition.
// A `partitions` value that is not a list crashed with "sizes.find is not a function" instead of the config error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { rightSize, roundUpTo } from '../src/savings.mjs';

// one job on G GPUs whose need is `frac` of each GPU before headroom (compute-led; memory well below)
const job = (G, frac) => ({ gpus: Array.from({ length: G }, () => ({})), st: { memPeakGB: 1, memTotalGB: 141, effP95: frac, dramP95: 0.1 } });
const sized = (partitions, G, frac) => rightSize(job(G, frac), loadConfig({ partitions }));

test('roundUpTo: the smallest size that holds x, in any order; undefined when none does', () => {
  assert.equal(roundUpTo(0.2, [0.125, 0.25, 0.5, 1]), 0.25);
  assert.equal(roundUpTo(0.2, [1, 0.5, 0.25, 0.125]), 0.25);
  assert.equal(roundUpTo(0.2, ['0.5', '0.25']), 0.25, 'numeric strings are read as numbers');
  assert.equal(roundUpTo(0.7, [0.125, 0.25, 0.5]), undefined);
});

test('the default list is unchanged: 0.25 partition for a quarter-GPU need, 1 GPU above one half', () => {
  const small = sized([0.125, 0.25, 0.5, 1], 1, 0.15); // 0.15 x 1.2 = 0.18
  assert.deepEqual([small.target, small.shape], [0.25, '0.25 GPU partition']);
  const big = sized([0.125, 0.25, 0.5, 1], 4, 0.14); // 4 x 0.168 = 0.672
  assert.deepEqual([big.target, big.shape], [1, '1 GPU']);
});

test('a list without 1 never gives a partition smaller than the need: the whole GPU instead', () => {
  const rs = sized([0.125, 0.25, 0.5], 4, 0.14); // needs 0.672 of a GPU; main gave the 0.5 partition
  assert.ok(Math.abs(rs.total - 0.672) < 1e-9);
  assert.deepEqual([rs.target, rs.shape], [1, '1 GPU']);
  assert.deepEqual([sized([0.125, 0.25, 0.5], 1, 0.15).target], [0.25], 'a need a partition holds still gets one');
});

test('a list written largest first still gives the smallest partition that holds the need', () => {
  const rs = sized([1, 0.5, 0.25, 0.125], 1, 0.15); // main gave 1, the first entry >= 0.18
  assert.deepEqual([rs.target, rs.shape], [0.25, '0.25 GPU partition']);
});

test('numeric-string entries give a number target; an entry above 1 is never a target under one GPU', () => {
  const rs = sized(['0.125', '0.25', '0.5', '1'], 1, 0.15);
  assert.equal(rs.target, 0.25);
  assert.equal(typeof rs.target, 'number');
  const over = sized([0.25, 0.5, 2], 4, 0.14); // main gave 2 GPUs for a need of 0.672
  assert.deepEqual([over.target, over.shape], [1, '1 GPU']);
});

test('a partitions value that is not a list gets the config error, not a TypeError', () => {
  assert.throws(() => sized('0.25', 1, 0.15), { message: /config partitions must be a list of GPU fractions/ });
});

// End to end: the demo's embed-svc (4 inference GPUs, p95 effective use 14%) needs about 0.67 of one GPU.
const CLI = fileURLToPath(new URL('../tools/gpu-health.mjs', import.meta.url));
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-partition-fit-'));
const run = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', cwd, timeout: 60000 });
const NOW = '1765000000'; // a fixed --now keeps the demo's window, and so its right-sized jobs, the same on every run
const demo = run('demo', '--out', 'd', '--now', NOW, '--json');
assert.equal(demo.status, 0, demo.stderr + demo.stdout);
const data = path.join(cwd, 'd', 'data');
const analyze = (partitions, name) => {
  const cfg = path.join(cwd, `${name}.json`);
  fs.writeFileSync(cfg, JSON.stringify({ partitions }));
  return run('analyze', '--samples', path.join(data, 'samples.jsonl'), '--jobs', path.join(data, 'jobs.json'),
    '--cluster', path.join(data, 'cluster.json'), '--config', cfg, '--state', path.join(cwd, `state-${name}`), '--now', NOW, '--json');
};
const byJob = out => Object.fromEntries(out.recommendations.map(r => [r.job, r]));

test('analyze: partitions [0.125, 0.25, 0.5] scale embed-svc to 1 GPU, as the default list does, not onto 0.5', () => {
  const base = JSON.parse(analyze([0.125, 0.25, 0.5, 1], 'default').stdout);
  const r = analyze([0.125, 0.25, 0.5], 'no-whole');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const out = JSON.parse(r.stdout), embed = byJob(out)['embed-svc'];
  assert.equal(embed.lever, byJob(base)['embed-svc'].lever);
  assert.equal(embed.lever, 'fewer-gpus');
  assert.match(embed.text, /1 GPU\(s\) cover the observed peak/);
  assert.equal(embed.weekly, byJob(base)['embed-svc'].weekly);
  assert.ok(!out.partitionPlan.some(p => p.layout.some(l => l.includes('embed-svc'))), JSON.stringify(out.partitionPlan));
  assert.deepEqual(out.partitionPlan, base.partitionPlan);
});

test('analyze: partitions written largest first give the same plan as the default list', () => {
  const base = JSON.parse(analyze([0.125, 0.25, 0.5, 1], 'default2').stdout);
  const r = analyze([1, 0.5, 0.25, 0.125], 'descending');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const out = JSON.parse(r.stdout);
  assert.equal(byJob(out)['rerank-svc'].lever, 'partition');
  assert.deepEqual(out.partitionPlan, base.partitionPlan);
  assert.equal(out.summary.weeklySavings, base.summary.weeklySavings);
});

test('analyze: a partitions value that is not a list is refused with the config error', () => {
  const r = analyze('0.25', 'not-a-list');
  assert.equal(r.status, 1, r.stderr + r.stdout);
  assert.match(JSON.parse(r.stdout).error, /^config partitions must be a list of GPU fractions/);
});
