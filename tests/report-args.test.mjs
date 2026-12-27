// aiinfra report reads `--flag=value` as `--flag value`, and refuses a flag it doesn't know, a value flag with no
// value, a value on a switch, a --format it can't write and a bare argument. Before, `--store=DIR` was kept under the
// key "store=DIR" and never read, so `aiinfra report --store=DIR --model=M --gpu=G` reported on ./fleet-data with no
// model or GPU and exited 0; a misspelt flag (--modle) and a bare argument were dropped the same way; and `--harness`
// with nothing after it read as no harness.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// run from an empty folder, so a report that falls back to ./fleet-data can't find one
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'report-args-')), store = path.join(cwd, 'store');
const run = a => spawnSync(process.execPath, [path.join(ROOT, 'bin', 'aiinfra.mjs'), 'report', ...a], { encoding: 'utf8', cwd });
const fails = (a, re) => { const r = run(a); assert.equal(r.status, 1, `${a.join(' ')}: ${r.stdout}`); assert.match(r.stderr, re); assert.equal(r.stdout, ''); };

test('--store=DIR --model=M --gpu=G read as --store DIR --model M --gpu G', () => {
  const spaced = run(['--store', store, '--model', 'llama33-70b', '--gpu', 'H100', '--set', 'tpot=50', '--json']);
  const joined = run([`--store=${store}`, '--model=llama33-70b', '--gpu=H100', '--set=tpot=50', '--json']);
  assert.equal(joined.status, 0, joined.stderr);
  const j = JSON.parse(joined.stdout);
  assert.equal(j.store, store); assert.equal(j.model, 'llama33-70b'); assert.equal(j.gpu, 'H100');
  assert.ok(j.plan && j.plan.sizer.gpus > 0, 'sized, not "no model and GPU"');
  assert.equal(j.plan.sizer.targets.tpotMs, 50, '--set=tpot=50 keeps every = after the first');
  assert.deepEqual(j, JSON.parse(spaced.stdout));
});

test('--format=md writes Markdown', () => {
  const r = run([`--store=${store}`, '--format=md']); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^# AI infrastructure report$/m);
});

test('an unknown or misspelt flag is refused, naming it, not dropped', () => {
  fails(['--store', store, '--modle', 'llama33-70b', '--gpu', 'H100'], /unknown flag --modle/);
  fails(['--store', store, '--gpu_rate=3'], /unknown flag --gpu_rate\b/);
});

test('a value flag with no value is refused, not read as unset', () => {
  fails(['--store', store, '--harness'], /--harness needs a value/);
  fails(['--store', store, '--harness', '--json'], /--harness needs a value/);
  fails(['--store=', '--json'], /--store needs a value/);
});

test('a bare argument, a value on a switch and a format it cannot write are refused', () => {
  fails([store], /unexpected argument /);
  fails(['--store', store, '--json=yes'], /--json takes no value/);
  fails(['--store', store, '--format', 'html'], /--format is text or md, not html/);
});

test('--help still prints the usage, whatever else is on the line', () => {
  const r = run(['--help', '--nope']); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^aiinfra report: plan → verify → account/);
});
