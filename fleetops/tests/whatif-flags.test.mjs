// fleetops whatif: --gpus, --gpu-hour and --window it can't read are usage errors (exit 2), not a prediction priced,
// counted or measured on a value nobody gave. The job is the one in whatif.test.mjs: a 1.0 s step that is 0.7 s compute,
// 0.2 s exposed communication and 0.1 s data, so a 1.25× compute speedup saves 14%.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { whatifFlagError } from '../tools/cmd/whatif.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const T = Date.parse('2026-12-08T12:00:00Z') / 1000, H = 3600;
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
const steps = (t0, n) => Array.from({ length: n }, (_, i) => ({ t: t0 + i * 60, job: 'llama-train', rank: 0, step: i, durS: 1.0, computeS: 0.7, commS: 0.2, dataS: 0.1, source: 'kineto' }));

function store() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fo-wf-flags-')), s = path.join(dir, 's'), f = path.join(dir, 'steps.jsonl');
  fs.writeFileSync(f, steps(T - 5 * H, 60).map(x => JSON.stringify(x)).join('\n') + '\n');
  assert.equal(run(['data', 'import', 'step-log', f, '--store', s, '--job', 'llama-train']).status, 0);
  return s;
}
const base = s => ['whatif', 'job:llama-train', '--speedup', 'compute=1.25', '--to', '2026-12-08T12:00:00Z', '--store', s];

test('flag checks: what is read and what is refused', () => {
  for (const o of [{}, { gpus: '64' }, { gpus: '1' }, { 'gpu-hour': '2.50' }, { 'gpu-hour': '3' }, { window: '6h' }, { window: '21600' }, { window: '90m' }]) assert.equal(whatifFlagError(o), null, JSON.stringify(o));
  for (const [o, re] of [
    [{ gpus: 'abc' }, /--gpus takes a whole number of GPUs above 0.*got "abc"/],
    [{ gpus: true }, /--gpus .*no value/],
    [{ gpus: '-8' }, /--gpus/], [{ gpus: '0' }, /--gpus/], [{ gpus: '1.5' }, /--gpus/], [{ gpus: '64x' }, /--gpus/],
    [{ 'gpu-hour': 'abc' }, /--gpu-hour takes a price per GPU-hour above 0.*got "abc"/],
    [{ 'gpu-hour': true }, /--gpu-hour .*no value/],
    [{ 'gpu-hour': '-2' }, /--gpu-hour/], [{ 'gpu-hour': '0' }, /--gpu-hour/], [{ 'gpu-hour': '$2.50' }, /--gpu-hour/],
    [{ window: 'abc' }, /--window takes a duration above 0.*got "abc"/], [{ window: true }, /--window .*no value/], [{ window: '0' }, /--window/], [{ window: '6h30m' }, /--window/],
  ]) assert.match(whatifFlagError(o) || '', re, JSON.stringify(o));
  // verify takes --window but not --gpus or --gpu-hour, which it never reads
  assert.equal(whatifFlagError({ gpus: 'abc', window: '6h' }, { verifying: true }), null);
  assert.match(whatifFlagError({ window: 'abc' }, { verifying: true }), /--window/);
});

test('CLI: a --gpus, --gpu-hour or --window it cannot read is exit 2, nothing on stdout and nothing recorded', () => {
  const s = store();
  for (const extra of [['--gpus', 'abc', '--gpu-hour', '2.5'], ['--gpus', '64', '--gpu-hour'], ['--gpus', '64', '--gpu-hour', 'abc'], ['--gpus', '-8'], ['--gpus', '0'], ['--gpus', '64', '--gpu-hour', '-2'], ['--window', 'abc']]) {
    const r = run([...base(s), ...extra, '--record', '--id', 'wf-bad']);
    assert.equal(r.status, 2, `${extra.join(' ')}: ${r.stdout}`);
    assert.equal(r.stdout, '', extra.join(' '));
    assert.match(r.stderr, /^error: fleetops whatif: --(gpus|gpu-hour|window) takes /, extra.join(' '));
  }
  const j = run([...base(s), '--gpus', 'abc', '--json']);
  assert.equal(j.status, 2);
  assert.match(JSON.parse(j.stdout).error, /fleetops whatif: --gpus takes a whole number of GPUs above 0, such as 64 \(got "abc"\)/);
  const v = run(['whatif', 'verify', '--window', 'abc', '--store', s]);
  assert.equal(v.status, 2);
  assert.match(v.stderr, /fleetops whatif verify: --window takes a duration/);
  assert.match(run(['whatif', 'verify', '--store', s]).stdout, /no recorded predictions/, 'no refused run was recorded');
});

test('CLI: usable values read as before', () => {
  const s = store();
  const one = run([...base(s), '--gpus', '64', '--gpu-hour', '2.5', '--window', '6h']);
  assert.equal(one.status, 0, one.stderr);
  assert.match(one.stdout, /per step: 1\.000 s → 860\.0 ms: 14\.0% faster/);
  // 64 GPUs × 730 h × 14% = 6,540.8 GPU-hours a month; × $2.50 = $16,352
  assert.match(one.stdout, /on 64 GPU\(s\): 6,540\.8 GPU-hours a month freed, \$16,352 a month/);
  const two = run([...base(s), '--gpus', '64', '--window', '21600']);
  assert.match(two.stdout, /6,540\.8 GPU-hours a month freed \(add --gpu-hour for dollars\)/);
});
