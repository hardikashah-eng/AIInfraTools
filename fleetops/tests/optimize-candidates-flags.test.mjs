// fleetops optimize candidates --max-attempts and --target: a value it can't use is a usage error (exit 2, nothing
// on stdout, no candidates file written), not a number that goes through `+v` with exit 0.
// Before: `--max-attempts abc` priced the retry cap at $0 and wrote "capping at NaN attempts" and "maxAttempts": null;
// `--max-attempts 0` counted every attempt, the first included, as savings; `--target abc` or `99` can never be met,
// so FleetScope's optimizer kept growing the graph (over a minute, gigabytes of memory, no answer on the burst template).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DataStore } from '../src/store.mjs';
import { candidateFlagError } from '../tools/cmd/rollout.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
const t0 = 1_800_000_000, H = 3600;

// a retry storm: 2 jobs × 3 failed attempts, each 1 hour on 4 GPUs (24 GPU-hours), blamed on one namespace by rca
function storm() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fo-cand-flags-')), s = path.join(dir, 's'), store = new DataStore(s), pl = [], jobs = [];
  for (let j = 0; j < 2; j++) for (let a = 0; a < 3; a++) {
    const st = t0 + a * H;
    pl.push({ t: st, job: `j${j}#${a}`, namespace: 'ns-bad', start: st, end: st + H, node: 'n1', gpuCount: 4 });
    jobs.push({ t: st + H, job: `j${j}#${a}`, status: 'failed', cause: 'device', devices: [{ node: 'n1', gpu: '2' }], source: 'gpu-health' });
  }
  store.append('placement', pl); store.append('job', jobs);
  store.append('incident', [{ t: t0 + 10 * H, id: 'job-failures@x', hypotheses: [{ rule: 'workload', title: 'One namespace (ns-bad) owns 95% of the failures', score: 0.9 }] }]);
  return { dir, s, out: path.join(dir, 'cands.json') };
}
const cands = (d, extra) => run(['optimize', 'candidates', '--from', String(t0 - H), '--to', String(t0 + 12 * H), '--out', d.out, '--store', d.s, ...extra]);

test('optimize candidates: an unusable --max-attempts or --target is exit 2 with the flag named, nothing on stdout and no file', () => {
  const d = storm();
  for (const [flags, re] of [
    [['--max-attempts', 'abc'], /^fleetops optimize candidates: --max-attempts takes the attempts each job keeps, a whole number of 1 or more, such as 2 \(got "abc"\)$/m],
    [['--max-attempts', '0'], /--max-attempts takes .*\(got "0"\)/],        // was every attempt counted as savings
    [['--max-attempts', '-1'], /--max-attempts takes .*\(got "-1"\)/],
    [['--max-attempts', '1.5'], /--max-attempts takes .*\(got "1.5"\)/],    // was a cap at 2 that said 1.5
    [['--max-attempts'], /--max-attempts takes .*\(no value\)/],           // was +true, a cap at 1
    [['--target', 'abc'], /^fleetops optimize candidates: --target takes the SLO attainment to keep, a fraction above 0 and at most 1, such as 0.99 \(got "abc"\)$/m],
    [['--target', '99'], /--target takes .*\(got "99"\)/],                  // a percentage where a fraction is read
    [['--target', '0'], /--target takes .*\(got "0"\)/],
    [['--target'], /--target takes .*\(no value\)/],
  ]) {
    const r = cands(d, flags);
    assert.equal(r.status, 2, `${flags.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, re);
    assert.equal(r.stdout, '');
    assert.equal(fs.existsSync(d.out), false, `${flags.join(' ')} wrote candidates`);
  }
  const j = cands(d, ['--max-attempts', 'abc', '--json']);
  assert.equal(j.status, 2);
  assert.deepEqual(JSON.parse(j.stdout), { error: 'fleetops optimize candidates: --max-attempts takes the attempts each job keeps, a whole number of 1 or more, such as 2 (got "abc")' });
});

test('optimize candidates: usable --max-attempts values cap where they say, and the default is still 2', () => {
  const d = storm();
  // 3 attempts per job: a cap at 2 avoids the 2 third attempts (8 GPU-hours), a cap at 1 the 4 retries (16 GPU-hours)
  for (const [flags, n, gpuH] of [[[], 2, 8], [['--max-attempts', '2'], 2, 8], [['--max-attempts', '1'], 1, 16]]) {
    const r = cands(d, flags);
    assert.equal(r.status, 0, r.stderr);
    const [c] = JSON.parse(fs.readFileSync(d.out, 'utf8')).candidates.filter(x => x.kind === 'retry-cap');
    assert.equal(c.change.maxAttempts, n, flags.join(' '));
    assert.match(c.detail, new RegExp(`capping at ${n} attempts per job avoids ${gpuH / 4} attempts, ${gpuH} GPU-hours`));
  }
});

test('candidateFlagError: --target reads fractions in (0, 1]; flags left out are not checked', () => {
  for (const v of ['0.99', '0.95', '.9', '1', '1.0', 0.5]) assert.equal(candidateFlagError({ target: v }), null, String(v));
  for (const v of ['1.01', '-0.5', '95%', '', 'NaN', 'Infinity']) assert.match(candidateFlagError({ target: v }), /^--target takes/, v);
  for (const v of ['1', '2', '10', '02']) assert.equal(candidateFlagError({ 'max-attempts': v }), null, v);
  assert.equal(candidateFlagError({}), null);
});
