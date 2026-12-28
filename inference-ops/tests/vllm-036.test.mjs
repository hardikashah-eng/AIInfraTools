import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fromProfile, fromManifest, fromCommand, checkOne, preflight, readProfiles, NOTES_036, CHECKED } from '../src/vllm-preflight.mjs';
import { check036, fleet036 } from '../src/vllm-036.mjs';
import fs from 'node:fs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLE = path.join(ROOT, 'examples', 'vllm-036-upgrade.yaml');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'vllm-preflight', ...args], { encoding: 'utf8' });
const prof = (args, extra = {}) => fromProfile({ name: 'p', args, ...extra }, 'p.json');
const at36 = (args, extra) => checkOne(prof(args, extra), { target: '0.36', from: '0.35' });
const find = (r, id) => r.findings.find(f => f.id === id);
const PR = n => `https://github.com/vllm-project/vllm/pull/${n}`;

test('0.36 is a checked release, from its release notes', () => {
  assert.equal(CHECKED.at(-1), '0.36.0');
  assert.equal(NOTES_036, 'https://newreleases.io/project/pypi/vllm/release/0.36.0');
});

test('eplb-lora: EPLB with LoRA blocks; either alone does not', () => {
  for (const args of [['--enable-eplb', '--enable-lora'], ['--enable-lora', '--enable-eplb=true'], ['--enable-eplb', '--enable-lora', '--lora-modules', 'a=/a']]) {
    const f = find(at36(['vllm', 'serve', 'org/moe', ...args]), 'eplb-lora');
    assert.equal(f.severity, 'error', args.join(' ')); assert.match(f.message, /fails fast at startup/); assert.equal(f.source, PR(72374)); assert.equal(f.since, '0.36.0');
  }
  assert.equal(find(at36([], { config: { enable_eplb: true, enable_lora: true } }), 'eplb-lora').severity, 'error', 'config keys count');
  for (const args of [['--enable-eplb'], ['--enable-lora'], ['--enable-eplb', '--no-enable-lora'], ['--no-enable-eplb', '--enable-lora'], []]) {
    assert.equal(find(at36(['vllm', 'serve', 'org/moe', ...args]), 'eplb-lora'), undefined, args.join(' '));
  }
});

test('gptq-kernels: a forced gptq method is a warning, an auto-detected GPTQ checkpoint an info, other methods nothing', () => {
  const f = find(at36(['vllm', 'serve', 'org/m', '--quantization', 'gptq']), 'gptq-kernels');
  assert.equal(f.severity, 'warning'); assert.match(f.message, /gptq_gemm and ExllamaLinearKernel/); assert.match(f.message, /Humming/); assert.equal(f.source, PR(73517));
  assert.equal(find(at36(['vllm', 'serve', 'org/m', '-q', 'GPTQ']), 'gptq-kernels').severity, 'warning');
  const auto = find(at36(['vllm', 'serve', 'TheBloke/Llama-2-7B-GPTQ']), 'gptq-kernels');
  assert.equal(auto.severity, 'info'); assert.equal(auto.setting, 'model TheBloke/Llama-2-7B-GPTQ');
  for (const q of ['gptq_marlin', 'awq', 'fp8']) assert.equal(find(at36(['vllm', 'serve', 'TheBloke/Llama-2-7B-GPTQ', '--quantization', q]), 'gptq-kernels'), undefined, q);
  assert.equal(find(at36(['vllm', 'serve', 'org/m']), 'gptq-kernels'), undefined);
});

test('nixl-cu12: named in the start command or environment; a NIXL connector alone is fine', () => {
  const [p] = fromManifest({ kind: 'Deployment', metadata: { name: 'd' }, spec: { template: { spec: { containers: [{ name: 'v', image: 'vllm/vllm-openai:v0.35.0',
    command: ['sh', '-c', 'pip install nixl-cu12==0.9 && vllm serve org/m --kv-transfer-config {"kv_connector":"NixlConnector"}'] }] } } } }, 'd.yaml');
  const f = find(checkOne(p, { target: '0.36' }), 'nixl-cu12');
  assert.equal(f.severity, 'warning'); assert.equal(f.setting, 'nixl-cu12==0.9'); assert.equal(f.source, PR(71639));
  assert.equal(find(at36([], { env: { LD_LIBRARY_PATH: '/opt/nixl_cu12/lib' } }), 'nixl-cu12').setting, '/opt/nixl_cu12/lib');
  assert.equal(find(at36(['vllm', 'serve', 'org/m', '--kv-transfer-config', '{"kv_connector":"NixlConnector","kv_role":"kv_both"}']), 'nixl-cu12'), undefined);
  // a whole long shell line is not printed as the setting
  const long = 'pip install ' + 'x'.repeat(90) + '-nixl-cu12';
  assert.equal(find(at36([long]), 'nixl-cu12').setting, 'nixl-cu12');
});

test('mamba-prefix-retention: Mamba models block, Mamba hybrids warn, 0/None and other models pass', () => {
  const e = find(at36(['vllm', 'serve', 'state-spaces/mamba2-2.7b', '--prefix-cache-retention-interval', '300']), 'mamba-prefix-retention');
  assert.equal(e.severity, 'error'); assert.match(e.message, /0 or None for Mamba models/); assert.equal(e.source, PR(72081));
  assert.equal(find(at36(['vllm', 'serve', 'mistralai/Mamba-Codestral-7B-v0.1', '--prefix-cache-retention-interval=60']), 'mamba-prefix-retention').severity, 'error');
  for (const m of ['ai21labs/AI21-Jamba-Mini-1.7', 'nvidia/Nemotron-H-8B-Base-8K', 'tiiuae/Falcon-H1-7B-Instruct', 'ibm-granite/granite-4.0-h-small']) {
    const w = find(at36(['vllm', 'serve', m, '--prefix-cache-retention-interval', '60']), 'mamba-prefix-retention');
    assert.equal(w?.severity, 'warning', m); assert.match(w.message, /do not say whether hybrids count/);
  }
  for (const v of ['0', 'None', 'none', 'null']) assert.equal(find(at36(['vllm', 'serve', 'state-spaces/mamba-2.8b', '--prefix-cache-retention-interval', v]), 'mamba-prefix-retention'), undefined, v);
  assert.equal(find(at36(['vllm', 'serve', 'meta-llama/Llama-3.1-8B', '--prefix-cache-retention-interval', '300']), 'mamba-prefix-retention'), undefined);
  assert.equal(find(at36(['--prefix-cache-retention-interval', '300']), 'mamba-prefix-retention'), undefined, 'no model: not guessed');
  assert.equal(find(at36(['vllm', 'serve', 'state-spaces/mamba2-2.7b']), 'mamba-prefix-retention'), undefined);
});

test('rocm-image: only an upstream vLLM image on ROCm', () => {
  const r = ([p]) => checkOne(p, { target: '0.36' });
  const dep = (image, limits) => fromManifest({ kind: 'Deployment', metadata: { name: 'd' }, spec: { template: { spec: { containers: [{ name: 'v', image, command: ['vllm', 'serve', 'org/m'], resources: { limits } }] } } } }, 'd.yaml');
  const f = find(r(dep('vllm/vllm-openai-rocm:v0.35.0', { 'amd.com/gpu': '1' })), 'rocm-image');
  assert.equal(f.severity, 'info'); assert.match(f.message, /ROCm 10\.1 on PyTorch 2\.14/); assert.equal(f.source, PR(62530));
  assert.equal(find(r(dep('vllm/vllm-openai:v0.35.0', { 'nvidia.com/gpu': '1' })), 'rocm-image'), undefined);
  assert.equal(find(r(dep('ghcr.io/acme/vllm-serving:rocm-2025', { 'amd.com/gpu': '1' })), 'rocm-image'), undefined, 'an in-house image is not the upstream one');
});

test('0.36 applies only past the version an engine runs and up to the target', () => {
  const args = ['vllm', 'serve', 'org/moe', '--enable-eplb', '--enable-lora', '--block-size', '16', '--gpu-memory-utilization', '0.9'];
  assert.equal(find(checkOne(prof(args), { target: '0.35' }), 'eplb-lora'), undefined, 'target 0.35 never checks 0.36');
  assert.equal(find(checkOne(prof(args), { target: '0.36', from: '0.36.0' }), 'eplb-lora'), undefined);
  assert.equal(find(checkOne(prof(args), { target: '0.36.1', from: '0.35.2' }), 'eplb-lora').severity, 'error');
  const [img] = fromManifest({ kind: 'Deployment', metadata: { name: 'd' }, spec: { template: { spec: { containers: [{ name: 'v', image: 'vllm/vllm-openai:v0.36.0', command: ['vllm', 'serve'], args: args.slice(2) }] } } } }, 'd.yaml');
  const r = preflight([img], { target: '0.36.1' });
  assert.equal(find(r, 'eplb-lora'), undefined, 'an engine on a 0.36.0 image has taken 0.36 already');
  assert.equal(find(r, 'request-validation'), undefined);
  assert.equal(r.verdict, 'no_known_incompatibilities');
});

test('request-validation: one note per run, naming the engines that take 0.36', () => {
  const r = preflight([prof(['vllm', 'serve', 'org/a', '--block-size', '16', '--gpu-memory-utilization', '0.9'], { name: 'a' }),
    prof(['vllm', 'serve', 'org/b', '--block-size', '16', '--gpu-memory-utilization', '0.9'], { name: 'b' })], { target: '0.36', from: '0.35' });
  const notes = r.findings.filter(f => f.id === 'request-validation');
  assert.equal(notes.length, 1); assert.equal(notes[0].profile, 'a, b'); assert.equal(notes[0].severity, 'info');
  assert.match(notes[0].message, /top_k or stream_interval gets HTTP 400/); assert.match(notes[0].message, /HTTP 422/);
  assert.equal(notes[0].source, `${PR(71061)} ${PR(63916)}`);
  assert.equal(r.verdict, 'no_known_incompatibilities');
  assert.deepEqual(fleet036([]), []);
});

test('check036 on its own adds nothing for a plain engine', () => {
  const out = [];
  check036({ s: { model: 'org/m' }, p: { args: [], env: {}, image: null }, model: 'org/m', platform: 'cuda', add: (...a) => out.push(a) });
  assert.deepEqual(out, []);
});

test('example: three engines on 0.35.0 going to 0.36, blocked twice, and the CLI exit codes', () => {
  const r = preflight(readProfiles(fs.readFileSync(EXAMPLE, 'utf8'), EXAMPLE), { target: '0.36' });
  assert.equal(r.verdict, 'blocked'); assert.equal(r.blocking, 2); assert.equal(r.checksThrough, '0.36.0');
  assert.deepEqual(r.findings.map(f => f.id).sort(), ['eplb-lora', 'gptq-kernels', 'mamba-prefix-retention', 'nixl-cu12', 'request-validation', 'rocm-image']);
  assert.ok(r.findings.every(f => f.since === '0.36.0'), 'engines on 0.35.0 take only 0.36');
  const run = cli(['--profile', EXAMPLE, '--target', '0.36', '--fail', '--json']);
  assert.equal(run.status, 3); assert.equal(JSON.parse(run.stdout).kind, 'aiinfra.inference.vllm-preflight');
  const text = cli(['--profile', EXAMPLE, '--target', '0.36']);
  assert.equal(text.status, 0); assert.match(text.stdout, /eplb-lora/); assert.match(text.stdout, /through 0\.36\.0 only/);
});

test('a command line reaches the 0.36 checks too', () => {
  const [p] = fromCommand('vllm serve org/moe --enable-eplb --enable-lora', 'serve.sh');
  assert.equal(find(checkOne(p, { target: '0.36', from: '0.35' }), 'eplb-lora').severity, 'error');
});
