// `aiinfra inference mig`: a workload cell it can't read stops the run (exit 2, naming the workload, row and column),
// instead of a plan built on a default. Through the CLI, as a spreadsheet export reaches it.
//
// Llama 3.1 8B (inference-sizer catalog, from its Hugging Face config): 8.03 GB of fp8 weights and 32 layers × 8 KV
// heads × 128 dims × K and V × 2 bytes = 128 KiB of bf16 KV per token, so 16 sequences of 4,096 tokens take
// 8.03 + 8.59 + 2 = 18.6 GB (a 3g.40gb instance) and 16 of 32,768 take 78.7 GB (more than 95% of 7g.80gb: a whole GPU).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'mig', ...args], { encoding: 'utf8', cwd: ROOT });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-row-values-'));
const file = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
const HEAD = 'name,replicas,gpu_share,memory_gb,model,concurrency,ctx,kv_prec\n';
const run = (rows, ...extra) => cli(['--workloads', file(`w${Math.random().toString(36).slice(2)}.csv`, HEAD + rows), '--gpu', 'H100', '--json', ...extra]);
const refused = (r, re) => {
  assert.equal(r.status, 2, `exit ${r.status}: ${r.stdout.slice(0, 200)}`);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, re);
};
const sum = r => { assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout).workloads.find(w => w.name === 'sum'); };

test('a context it cannot read is refused, not sized at 4,096 tokens', () => {
  // before: "32k" became 4096, so a 78.7 GB workload got a 3g.40gb instance (18.6 GB), exit 0
  refused(run('sum,1,0.4,,llama31-8b,16,32k,\n'), /workload "sum" \(row 1\): ctx must be a whole number of tokens of 1 or more \(got "32k"\)/);
  refused(run('sum,1,0.4,,llama31-8b,16,0,\n'), /ctx must be/);
  refused(run('sum,1,0.4,,llama31-8b,16,4096.5,\n'), /ctx must be/);
  const w = sum(run('sum,1,0.4,,llama31-8b,16,32768,\n'));
  assert.equal(w.profile, null, 'the context as written needs a whole GPU');
  assert.ok(Math.abs(w.memGB - 78.75) < 0.01, String(w.memGB));
});

test('a concurrency it cannot read is refused, not 8 sequences', () => {
  refused(run('sum,1,0.4,,llama31-8b,sixteen,4096,\n'), /workload "sum" \(row 1\): concurrency must be a whole number of sequences of 1 or more \(got "sixteen"\)/);
  refused(run('sum,1,0.4,,llama31-8b,0,4096,\n'), /concurrency must be/);
  refused(run('sum,1,0.4,,llama31-8b,-4,4096,\n'), /concurrency must be/);
});

test('a memory_gb it cannot read is refused, not replaced by the model estimate', () => {
  refused(run('sum,1,0.4,abc,llama31-8b,16,4096,\n'), /workload "sum" \(row 1\): memory_gb must be a number of GB above 0 \(got "abc"\)/);
  refused(run('sum,1,0.4,-5,llama31-8b,16,4096,\n'), /memory_gb must be/);
  refused(run('sum,1,0.4,abc,,,,\n'), /memory_gb must be .*\(got "abc"\)/);
  assert.equal(sum(run('sum,1,0.4,30,llama31-8b,16,4096,\n')).memGB, 30, 'a readable memory_gb still wins over the model');
});

test('a KV precision the sizer does not model is refused, not counted as one byte', () => {
  refused(run('sum,1,0.4,,llama31-8b,16,4096,fp9\n'), /workload "sum" \(row 1\): kv_prec must be bf16 or fp8 \(got "fp9"\)/);
  const bf16 = sum(run('sum,1,0.4,,llama31-8b,16,4096,BF16\n')).memGB;
  assert.ok(Math.abs(bf16 - 18.62) < 0.01, `BF16 reads as bf16 (2 bytes): ${bf16}`);
  const fp8 = sum(run('sum,1,0.4,,llama31-8b,16,4096,fp8\n')).memGB;
  assert.ok(Math.abs(fp8 - 14.32) < 0.01, String(fp8));
});

test('blank cells still take the defaults, and the row named is the one at fault', () => {
  const dflt = sum(run('sum,1,0.4,,llama31-8b,,,\n'));
  const spelled = sum(run('sum,1,0.4,,llama31-8b,8,4096,bf16\n'));
  assert.equal(dflt.memGB, spelled.memGB, '8 sequences of 4,096 tokens in bf16');
  refused(run('embed,2,0.1,6,,,,\nsum,1,0.4,,llama31-8b,16,32k,\n'), /workload "sum" \(row 2\): ctx/);
  refused(run(',1,0.1,6,,,,\n'), /row 1: every workload needs a name/);
});

test('gpu_share and replicas name their column; a share above 1 is still whole GPUs', () => {
  refused(run('sum,1,abc,6,,,,\n'), /workload "sum" \(row 1\): gpu_share must be a share of a GPU above 0 .*\(got "abc"\)/);
  refused(run('sum,1.5,0.1,6,,,,\n'), /replicas must be a whole number of 1 or more \(got "1.5"\)/);
  const r = run('sum,1,2,100,,,,\n');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).wholeGpus, 2, 'a workload bigger than one GPU takes ⌈share⌉ GPUs (docs/mig.md)');
});

test('JSON rows: numbers read as numbers, a string it cannot read is refused', () => {
  const ok = cli(['--workloads', file('ok.json', JSON.stringify([{ name: 'sum', model: 'llama31-8b', concurrency: 16, ctx: 32768 }])), '--json']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).workloads[0].profile, null);
  const bad = cli(['--workloads', file('bad.json', JSON.stringify([{ name: 'sum', model: 'llama31-8b', concurrency: 16, ctx: '32k' }])), '--json']);
  refused(bad, /workload "sum" \(row 1\): ctx must be/);
});
