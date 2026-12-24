// fleetops power: a --cap, --now, --hours, --fit-alpha, --max-slowdown, --gpu-share or --save-kw it can't read is a
// usage error (exit 2, nothing on stdout, no plan written or queued), not a NaN that goes through with exit 0.
// Before: `power predict --cap abc` printed "cap NaN W → 0.0% slower, −– kW IT"; `power plan --max-slowdown 1%` read
// NaN, so no slowdown was too much, and it queued a 4.7%-slower cap on the demo for approval; `--fit-alpha abc`
// printed "NaN% slower"; `--gpu-share 0` divided by zero; `--hours abc` read an empty window; `--save-kw abc` was
// dropped; a bare `--now` was +true, 1 (1970).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { powerFlagError } from '../tools/cmd/capacity.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });

// the power demo: two racks of four 8×H100 nodes, rack r1 over its 24 kW budget
function demo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fo-power-flags-')), s = path.join(dir, 's');
  const r = run(['power', 'demo', '--store', s, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const d = JSON.parse(r.stdout).demo;
  return { dir, s, budgets: d.budgets, w: ['--from', String(d.from), '--to', String(d.to), '--store', s] };
}

test('power predict and report: an unusable flag is exit 2 with the flag named and nothing on stdout', () => {
  const d = demo();
  for (const [cmd, flags, re] of [
    ['predict', ['--cap', 'abc'], /^error: fleetops power predict: --cap takes a share of the power limit or watts above 0, such as 70% or 500W \(got "abc"\)$/m],
    ['predict', ['--cap'], /--cap takes .*\(no value\)/],
    ['predict', ['--cap', '-5%'], /--cap takes .*\(got "-5%"\)/],      // was a −35 W cap and "NaN% slower"
    ['predict', ['--cap', '0W'], /--cap takes .*\(got "0W"\)/],        // was "Infinity% slower"
    ['predict', ['--cap', '70%', '--now', 'abc'], /--now takes epoch seconds.*\(got "abc"\)/],
    ['predict', ['--cap', '70%', '--now'], /--now takes epoch seconds.*\(no value\)/],
    ['predict', ['--cap', '70%', '--hours', 'abc'], /--hours takes a number of hours above 0.*\(got "abc"\)/],
    ['predict', ['--cap', '70%', '--hours', '-2'], /--hours takes .*\(got "-2"\)/],
    ['predict', ['--cap', '70%', '--fit-alpha', 'abc'], /--fit-alpha takes .*such as 0\.35 \(got "abc"\)/],
    ['predict', ['--cap', '70%', '--fit-alpha'], /--fit-alpha takes .*\(no value\)/],
    ['predict', ['--cap', '70%', '--gpu-share', 'abc'], /--gpu-share takes .*\(got "abc"\)/],
    ['report', ['--gpu-share', '0'], /^error: fleetops power report: --gpu-share takes the GPUs' share of node power, above 0 and at most 1, such as 0\.7 \(got "0"\)$/m],
    ['report', ['--gpu-share', '1.5'], /--gpu-share takes .*\(got "1\.5"\)/],
    ['jobs', ['--max-slowdown', 'abc'], /^error: fleetops power jobs: --max-slowdown takes/m],
  ]) {
    const r = run(['power', cmd, ...flags, ...d.w]);
    assert.equal(r.status, 2, `${cmd} ${flags.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, re);
    assert.equal(r.stdout, '');
  }
  const j = run(['power', 'predict', '--cap', 'abc', ...d.w, '--json']);
  assert.equal(j.status, 2);
  assert.deepEqual(JSON.parse(j.stdout), { error: 'fleetops power predict: --cap takes a share of the power limit or watts above 0, such as 70% or 500W (got "abc")' });
});

test('power plan: an unusable --max-slowdown or --save-kw writes no plan and queues nothing for approval', () => {
  const d = demo(), out = path.join(d.dir, 'plan.json'), state = path.join(d.s, 'rollouts', 'state');
  for (const flags of [['--max-slowdown', '1%'], ['--max-slowdown', 'abc'], ['--max-slowdown'], ['--save-kw', 'abc'], ['--save-kw', '0'], ['--save-kw']]) {
    const r = run(['power', 'plan', '--budgets', d.budgets, '--out', out, ...flags, ...d.w]);
    assert.equal(r.status, 2, `${flags.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, new RegExp(`^error: fleetops power plan: ${flags[0]} takes `, 'm'));
    assert.equal(r.stdout, '');
    assert.equal(fs.existsSync(out), false, `${flags.join(' ')} wrote a plan`);
    assert.equal(fs.existsSync(state), false, `${flags.join(' ')} queued a stage`);
  }
});

test('power: usable values read as before', () => {
  const d = demo();
  const jobs = a => { const r = run(['power', 'predict', ...a, ...d.w, '--json']); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout).jobs; };
  const pct = jobs(['--cap', '70%']), w = jobs(['--cap', '490W']), lower = jobs(['--cap', '490w']);
  assert.ok(pct.length > 0);
  for (const j of pct) { assert.equal(j.prediction.capW, 0.7 * j.limitW); assert.ok(Number.isFinite(j.prediction.slowdown)); assert.ok(Number.isFinite(j.prediction.savedKw)); }
  assert.deepEqual(w.map(j => j.prediction.capW), pct.map(() => 490));
  assert.deepEqual(lower, w);
  // 0 is a usable exponent (compute-bound work modelled as not slowing; memory-bound keeps its default) and slowdown limit
  const a0 = jobs(['--cap', '70%', '--fit-alpha', '0']), byJob = new Map(pct.map(j => [j.job, j.prediction.slowdown]));
  for (const j of a0) { assert.ok(Number.isFinite(j.prediction.slowdown)); assert.ok(j.prediction.slowdown <= byJob.get(j.job)); }
  assert.ok(a0.some(j => j.prediction.slowdown < byJob.get(j.job)));
  const tight = run(['power', 'plan', '--budgets', d.budgets, '--out', path.join(d.dir, 'p0.json'), '--max-slowdown', '0', ...d.w, '--json']);
  assert.equal(tight.status, 0, tight.stderr);
  assert.equal(JSON.parse(tight.stdout).plan.caps.length, 0);
  const loose = run(['power', 'plan', '--budgets', d.budgets, '--out', path.join(d.dir, 'p1.json'), '--max-slowdown', '0.01', '--save-kw', '1.5', '--gpu-share', '0.7', '--hours', '6', '--now', '1795154400', ...d.w, '--json']);
  assert.equal(loose.status, 0, loose.stderr);
  const p = JSON.parse(loose.stdout).plan;
  assert.equal(p.assumptions.maxSlowdown, 0.01);
  for (const c of p.caps) assert.ok(c.predictedSlowdown <= 0.01, `${c.job} ${c.predictedSlowdown}`);
});

test('powerFlagError: each flag, bare or unreadable, is named; usable values and absent flags pass', () => {
  assert.equal(powerFlagError({}), null);
  assert.equal(powerFlagError({ cap: '70%', now: '1795154400', hours: '24', 'fit-alpha': '0.35', 'max-slowdown': '0.05', 'gpu-share': '0.7', 'save-kw': '2.5' }), null);
  assert.equal(powerFlagError({ cap: '500W' }), null);
  assert.equal(powerFlagError({ 'gpu-share': '1' }), null);
  for (const k of ['cap', 'now', 'hours', 'fit-alpha', 'max-slowdown', 'gpu-share', 'save-kw']) {
    assert.match(powerFlagError({ [k]: true }), new RegExp(`^--${k} takes .*\\(no value\\)$`));
    assert.match(powerFlagError({ [k]: 'abc' }), new RegExp(`^--${k} takes .*\\(got "abc"\\)$`));
  }
  for (const v of ['1e3', '.5', '70 %', '70%%', 'Infinity']) assert.ok(powerFlagError({ cap: v }), v);
});
