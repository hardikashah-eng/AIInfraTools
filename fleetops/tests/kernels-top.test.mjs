// fleetops kernels PROFILE --top N: a --top that is not a count of 1 or more is a usage error (exit 2, nothing on
// stdout), not a wrong list with exit 0. Before, --top went straight into slice(0, top): --top -1 dropped the last op
// of the list, --top abc and --top 0 dropped every one (with no other finding: "every large op is near its
// roofline"), --top 2.5 kept 2, and a bare --top kept 1.
// The profile is the TraceLens fixture tracelens.test.mjs reads (fixtures/tracelens/make-fixtures.py): three roofline
// ops below roofline, so three kernel findings by default.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { kernelsFlagError } from '../tools/cmd/kernels.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const A = path.join(here, 'fixtures', 'tracelens', 'llama-node1-before');
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });

function store() {
  const s = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fo-kernels-top-')), 's');
  const r = run(['--store', s, 'data', 'import', 'tracelens', A, '--profile', 'before', '--job', 'llama', '--node', 'node-1']);
  assert.equal(r.status, 0, r.stderr);
  return s;
}
const kernelFindings = j => j.kernels.findings.filter(f => f.kind === 'kernel');

test('unusable --top values are exit 2 with the flag named, and nothing on stdout', () => {
  const s = store();
  for (const [flags, re] of [
    [['--top', '-1'], /^fleetops kernels: --top takes a whole number of ops, 1 or more \(got "-1"\)$/m],
    [['--top', '0'], /--top takes a whole number of ops, 1 or more \(got "0"\)/],
    [['--top', 'abc'], /--top takes a whole number of ops, 1 or more \(got "abc"\)/],
    [['--top', '2.5'], /--top takes a whole number of ops, 1 or more \(got "2.5"\)/],
    [['--top'], /--top takes a whole number of ops, 1 or more \(no value\)/],
  ]) {
    const r = run(['--store', s, 'kernels', 'before', ...flags]);
    assert.equal(r.status, 2, `${flags.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, re, flags.join(' '));
    assert.equal(r.stdout, '', flags.join(' '));
  }
  const j = run(['--store', s, 'kernels', 'before', '--top', '-1', '--json']);
  assert.equal(j.status, 2);
  assert.deepEqual(JSON.parse(j.stdout), { error: 'fleetops kernels: --top takes a whole number of ops, 1 or more (got "-1")' });
});

test('usable --top values read as before: the N ops furthest below roofline, largest first', () => {
  const s = store();
  const get = a => { const r = run(['--store', s, 'kernels', 'before', ...a, '--json']); assert.equal(r.status, 0, r.stderr); return kernelFindings(JSON.parse(r.stdout)); };
  const all = get([]);
  assert.equal(all.length, 3, 'the fixture has three ops below roofline');
  assert.deepEqual(get(['--top', '2']), all.slice(0, 2));
  assert.deepEqual(get(['--top', '1']), all.slice(0, 1));
  assert.deepEqual(get(['--top', '10']), all);
  assert.match(run(['--store', s, 'kernels', 'before', '--top', '2']).stdout, /What to do, largest first:/);
});

test('kernelsFlagError: only --top is checked, and only when given', () => {
  assert.equal(kernelsFlagError({}), null);
  assert.equal(kernelsFlagError({ top: '5' }), null);
  assert.equal(kernelsFlagError({ vs: 'after' }), null);
  assert.match(kernelsFlagError({ top: '+3' }), /--top takes a whole number/);
  assert.match(kernelsFlagError({ top: '1e3' }), /--top takes a whole number/);
});
