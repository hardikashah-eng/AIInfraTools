// fleetops rollout plan / optimize plan --bake and optimize candidates --price: a value that is not a duration or a
// price is a usage error (exit 2, nothing on stdout, no plan written), not a NaN that goes through with exit 0.
// Before: `--bake abc` wrote "bakeS": null into every stage, and `advance` compares `now - appliedAt < null`, which
// is false, so each wave was judged the moment it was applied, with no bake at all; `--bake 6h30m` baked 6 minutes;
// `--price abc` priced the fleet at $NaN/week.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { bakeFlagError, priceFlagError } from '../tools/cmd/rollout.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });

// the rollout demo fleet: 24 H100 nodes on one driver
function demo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fo-rollout-flags-')), s = path.join(dir, 's');
  const r = run(['rollout', 'demo', '--good', '--store', s]);
  assert.equal(r.status, 0, r.stderr);
  return { dir, s };
}
const plan = (d, extra) => run(['rollout', 'plan', '--field', 'driver', '--version', '570.86', '--out', path.join(d.dir, 'p.json'), '--store', d.s, '--now', '1794787200', ...extra]);

test('rollout plan: an unusable --bake is exit 2 with the flag named, nothing on stdout and no plan written', () => {
  const d = demo();
  for (const [flags, re] of [
    [['--bake', 'abc'], /^fleetops rollout plan: --bake takes a duration such as 1800 \(seconds\), 90s, 30m, 6h or 2d \(got "abc"\)$/m],
    [['--bake'], /--bake takes a duration .*\(no value\)/],
    [['--bake', '-1h'], /--bake takes a duration .*\(got "-1h"\)/],
    [['--bake', '6h30m'], /--bake takes a duration .*\(got "6h30m"\)/],   // was 6 minutes: parseFloat("6h30m") × 60
  ]) {
    const r = plan(d, flags);
    assert.equal(r.status, 2, `${flags.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, re);
    assert.equal(r.stdout, '');
    assert.equal(fs.existsSync(path.join(d.dir, 'p.json')), false, `${flags.join(' ')} wrote a plan`);
  }
  const j = plan(d, ['--bake', 'abc', '--json']);
  assert.equal(j.status, 2);
  assert.deepEqual(JSON.parse(j.stdout), { error: 'fleetops rollout plan: --bake takes a duration such as 1800 (seconds), 90s, 30m, 6h or 2d (got "abc")' });
});

test('rollout plan: usable --bake values read as before, and a fresh wave bakes before it is judged', () => {
  const d = demo(), file = path.join(d.dir, 'p.json');
  for (const [v, s] of [['90m', 5400], ['6h', 21600], ['1800', 1800], ['1.5h', 5400], ['2d', 172800]]) {
    const r = plan(d, ['--bake', v, '--id', `r-${s}`]);
    assert.equal(r.status, 0, r.stderr);
    for (const st of JSON.parse(fs.readFileSync(file, 'utf8')).stages) assert.equal(st.bakeS, s, `--bake ${v}`);
  }
  const p = JSON.parse(fs.readFileSync(file, 'utf8')), state = p.state, id = `rollout-stage:${p.id}#1`;
  // approve the canary, apply it (dry run), then advance again at the same moment: it bakes, it is not judged
  const gh = path.join(here, '..', '..', 'gpu-health', 'tools', 'gpu-health.mjs');
  assert.equal(spawnSync(process.execPath, [gh, 'actions', 'approve', id, '--by', 'test', '--state', state], { encoding: 'utf8' }).status, 0);
  const adv = () => run(['rollout', 'advance', '--plan', file, '--store', d.s, '--now', '1794787200']);
  assert.equal(adv().status, 0);
  assert.match(adv().stdout, /baking until 2026-11-18T00:00:00/);
});

test('optimize candidates --price and optimize plan --bake: unusable values are exit 2', () => {
  const d = demo();
  for (const [args, re] of [
    [['optimize', 'candidates', '--price', 'abc'], /^fleetops optimize candidates: --price takes a price per GPU-hour above 0, such as 4 or 2\.49 \(got "abc"\)$/m],
    [['optimize', 'candidates', '--price'], /--price takes a price .*\(no value\)/],
    [['optimize', 'candidates', '--price', '0'], /--price takes a price .*\(got "0"\)/],
    [['optimize', 'candidates', '--price', '-4'], /--price takes a price .*\(got "-4"\)/],
    [['optimize', 'plan', '--bake', 'abc', '--candidates', 'c.json', '--out', path.join(d.dir, 'o.json')], /^fleetops optimize plan: --bake takes a duration .*\(got "abc"\)$/m],
    [['optimize', 'plan', '--bake', '--candidates', 'c.json', '--out', path.join(d.dir, 'o.json')], /^fleetops optimize plan: --bake takes a duration .*\(no value\)$/m],
  ]) {
    const r = run([...args, '--store', d.s]);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, re);
    assert.equal(r.stdout, '');
  }
  const ok = run(['optimize', 'candidates', '--price', '2.49', '--store', d.s]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /at \$2\.49\/GPU-hour/);
});

test('bakeFlagError and priceFlagError', () => {
  assert.equal(bakeFlagError({}), null);
  assert.equal(bakeFlagError({ bake: '0' }), null);   // no bake, said on purpose
  assert.equal(bakeFlagError({ bake: '600' }), null);
  assert.match(bakeFlagError({ bake: 'NaN' }), /got "NaN"/);
  assert.equal(priceFlagError({}), null);
  assert.equal(priceFlagError({ price: '4' }), null);
  assert.match(priceFlagError({ price: 'Infinity' }), /got "Infinity"/);
  assert.match(priceFlagError({ price: '1e3' }), /got "1e3"/);
});
