// vLLM's single-dash aliases (-tp, -pp, -dp, -q) are the same settings as their long flags, for drift and the upgrade
// checks that read engine arguments the same way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { words, fromArgs } from '../src/drift.mjs';
import { fromProfile, checkOne } from '../src/vllm-preflight.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const drift = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'drift', ...args], { encoding: 'utf8', cwd: ROOT });
const sites = cmds => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drift-short-'));
  return Object.entries(cmds).map(([name, cmd]) => { const f = path.join(dir, `${name}.sh`); fs.writeFileSync(f, cmd); return ['--site', `${name}=${f}`]; }).flat();
};

test('-tp, -pp, -dp and -q read as their long flags, with a space or =', () => {
  const short = fromArgs(words('vllm serve org/m -tp 4 -pp=2 -dp 2 -q fp8 --max-model-len 8192'));
  const long = fromArgs(words('vllm serve org/m --tensor-parallel-size 4 --pipeline-parallel-size 2 --data-parallel-size 2 --quantization fp8 --max-model-len 8192'));
  assert.deepEqual(short, long);
  assert.deepEqual(short, { model: 'org/m', tensor_parallel_size: 4, pipeline_parallel_size: 2, data_parallel_size: 2, quantization: 'fp8', max_model_len: 8192 });
});

test('a boolean flag before a short flag stays a boolean', () => {
  assert.deepEqual(fromArgs(words('vllm serve m --enable-prefix-caching -q awq')), { model: 'm', enable_prefix_caching: true, quantization: 'awq' });
  assert.deepEqual(fromArgs(words('vllm serve m --no-enable-chunked-prefill -tp 2')), { model: 'm', enable_chunked_prefill: false, tensor_parallel_size: 2 });
});

test('unknown single-dash words and negative values are read as before', () => {
  assert.deepEqual(fromArgs(words('vllm serve m --seed -1 -x 3')), { model: 'm', seed: -1 });
});

test('drift: the same engine written with short and long flags is no drift', () => {
  const r = drift([...sites({ onprem: 'vllm serve org/m -tp 4 -q fp8', cloud: 'vllm serve org/m --tensor-parallel-size 4 --quantization fp8' }), '--json', '--fail']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const j = JSON.parse(r.stdout);
  assert.equal(j.behaviorDiffs, 0);
  assert.deepEqual(j.models[0].diffs, []);
});

test('drift: different quantization behind -q is behavior drift', () => {
  const r = drift([...sites({ onprem: 'vllm serve org/m -q fp8', cloud: 'vllm serve org/m -q awq' }), '--json', '--fail']);
  assert.equal(r.status, 3, r.stderr + r.stdout);
  const d = JSON.parse(r.stdout).models[0].diffs.find(x => x.key === 'quantization');
  assert.equal(d.class, 'behavior');
  assert.deepEqual(d.values, { onprem: 'fp8', cloud: 'awq' });
});

test('vllm-preflight: -q fp_quant is the removed quantization', () => {
  const f = checkOne(fromProfile({ name: 'p', args: ['-q', 'fp_quant'] }, 'p.json')).findings.find(x => x.id === 'fp-quant');
  assert.ok(f, 'fp-quant finding');
  assert.equal(f.severity, 'error');
});
