// spec-decode --kv-prec: an unknown precision is refused (exit 2), not planned at the sizer's 1-byte fallback, and the
// known names are read in any case.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOL = path.join(ROOT, 'tools', 'inference.mjs');
const cli = args => spawnSync(process.execPath, [TOOL, 'spec-decode', ...args], { encoding: 'utf8', cwd: ROOT });

// A short context and a batch of 64 on one H100: compute-bound enough that the KV bytes per step change the answer
// (bf16 keeps k=3, fp8 moves it), so a precision read as the other one shows in the plan.
const BASE = ['--accept', '0.8,0.6,0.45', '--batch', '64', '--model', 'llama31-8b', '--gpu', 'H100', '--ctx', '1024', '--json'];
const plan = prec => {
  const p = cli([...BASE, ...(prec === undefined ? [] : ['--kv-prec', prec])]);
  assert.equal(p.status, 0, p.stderr);
  const r = JSON.parse(p.stdout);
  return { action: r.action, speedups: r.rows.map(x => x.speedup) };
};

test('bf16 and fp8 plan differently here, so the cases below can tell them apart', () => {
  assert.deepEqual(plan(undefined), plan('bf16'), 'bf16 is the default');
  assert.notDeepEqual(plan('bf16'), plan('fp8'));
});

test('the known precisions are read in any case and with spaces around them', () => {
  assert.deepEqual(plan('BF16'), plan('bf16'));
  assert.deepEqual(plan(' Bf16 '), plan('bf16'));
  assert.deepEqual(plan('FP8'), plan('fp8'));
  const eq = cli([...BASE, '--kv-prec=BF16']);
  assert.equal(eq.status, 0, eq.stderr);
  assert.deepEqual(JSON.parse(eq.stdout).rows.map(x => x.speedup), plan('bf16').speedups);
});

test('an unknown, empty or missing precision is exit 2 naming --kv-prec, with nothing on stdout', () => {
  for (const args of [['--kv-prec', 'fp9'], ['--kv-prec', 'int8'], ['--kv-prec', 'fp4'], ['--kv-prec', ''], ['--kv-prec=  '], ['--kv-prec']]) {
    const p = cli([...BASE, ...args]);
    assert.equal(p.status, 2, `${args.join(' ')}: ${p.stdout}`);
    assert.match(p.stderr, /--kv-prec: one of bf16, fp8/, args.join(' '));
    assert.equal(p.stdout, '', `${args.join(' ')}: no plan on stdout`);
  }
});

test('the precision is checked before any scrape is read', () => {
  const p = cli(['--metrics', 'no-such-file.prom', '--kv-prec', 'fp9']);
  assert.equal(p.status, 2, p.stderr);
  assert.match(p.stderr, /--kv-prec/);
});
