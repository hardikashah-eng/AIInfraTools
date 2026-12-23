// --set and --input values the model cannot use stop the CLI with exit 2 and the input's name, instead of sizing a
// plan from NaN or a truthy string with exit 0. See docs/design/2026-12-22-sizer-set-values.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'size.mjs');
const run = (a, input) => spawnSync(process.execPath, [CLI, '--model', 'llama33-70b', '--gpu', 'B200', ...a], { encoding: 'utf8', input });

test('a number input given text, nothing or a negative number is a usage error, not a NaN plan', () => {
  // before: `--set tpot=abc` printed "TPOT NaN ms (targets 1000 / abc ms)" with a plan and exit 0;
  // `conc=` and `conc=-5` sized fewer GPUs than the default concurrency, with exit 0
  for (const [kv, shown] of [['tpot=abc', '"abc"'], ['conc=', '""'], ['conc=-5', '"-5"'], ['ttft=1s', '"1s"'], ['price=Infinity', '"Infinity"']]) {
    const r = run(['--set', kv]);
    assert.equal(r.status, 2, `${kv}: ${r.stdout}`);
    assert.equal(r.stdout, '', `${kv}: no plan printed`);
    assert.equal(r.stderr.trim(), `--set ${kv.split('=')[0]} takes a number, 0 or more (got ${shown})`);
  }
});

test('a true/false input takes true or false', () => {
  // before: `nPlus1=no` was the string "no", which is truthy, so the N+1 spare stayed and the plan had 24 GPUs, not 16
  const r = run(['--set', 'nPlus1=no']);
  assert.equal(r.status, 2); assert.equal(r.stderr.trim(), '--set nPlus1 takes true or false (got "no")');
  const on = JSON.parse(run(['--set', 'nPlus1=true', '--json']).stdout), off = JSON.parse(run(['--set', 'nPlus1=false', '--json']).stdout);
  assert.ok(off.provisionedGpus < on.provisionedGpus, 'false still turns the spare off');
});

test('--set without NAME=VALUE names the flag, not a cut-off input', () => {
  // before: `--set conc` reported Unknown input "con"
  const r = run(['--set', 'conc']);
  assert.equal(r.status, 2); assert.equal(r.stderr.trim(), '--set takes NAME=VALUE (got "conc")');
});

test('--input values are checked the same way, and --json gets the error as JSON', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sizer-set-')), f = path.join(d, 'in.json');
  fs.writeFileSync(f, JSON.stringify({ tpot: 'fast' }));
  const r = run(['--input', f]);
  assert.equal(r.status, 2); assert.equal(r.stderr.trim(), '--input tpot takes a number, 0 or more (got "fast")');
  const n = run(['--input', '-', '--json'], JSON.stringify({ conc: null }));
  assert.equal(n.status, 2); assert.deepEqual(JSON.parse(n.stdout), { error: '--input conc takes a number, 0 or more (got null)' });
  const c = spawnSync(process.execPath, [CLI, '--model', 'llama33-70b', '--compare', 'B200,H200', '--set', 'tpot=abc'], { encoding: 'utf8' });
  assert.equal(c.status, 2, 'every path that sizes checks its inputs'); assert.match(c.stderr, /--set tpot takes a number/);
});

test('good values still size as before: numbers as text, 0, booleans and strings', () => {
  const a = JSON.parse(run(['--set', 'tpot=40', '--set', 'prefixHit=0', '--set', 'wprec=fp4', '--json']).stdout);
  assert.equal(a.found, true); assert.equal(a.targets.tpotMs, 40);
  const b = JSON.parse(run(['--input', '-', '--json'], JSON.stringify({ conc: '800', nPlus1: false, mode: 'agg' })).stdout);
  assert.equal(b.targets.concurrency, 800); assert.equal(b.mode, 'agg');
});
