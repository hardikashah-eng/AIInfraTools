import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { UsageError } from '../src/cli.mjs';
import { parseTarget, parseFrom, imageVersion, vcmp, fromCommand, fromProfile, fromManifest, readProfiles, settingsOf, checkOne, fleetChecks, preflight, NOTES } from '../src/vllm-preflight.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GUIDE = path.join(ROOT, '..', 'fleetops', 'tests', 'fixtures', 'real', 'llm-d', 'pd-disaggregation.disaggregatedset.yaml');
const EXAMPLE = path.join(ROOT, 'examples', 'vllm-upgrade.yaml');
const EXAMPLE35 = path.join(ROOT, 'examples', 'vllm-035-upgrade.yaml');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vllm-preflight-'));
const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
const cli = (args, input) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'vllm-preflight', ...args], { encoding: 'utf8', input });
const prof = (args, extra = {}) => fromProfile({ name: 'p', args, ...extra }, 'p.json');
const ids = r => r.findings.map(f => f.id).sort();
const one = (args, extra, opts) => checkOne(prof(args, extra), opts);
const find = (r, id) => r.findings.find(f => f.id === id);
const deploy = (name, args, { env = [], limits = { 'nvidia.com/gpu': '1' }, image = 'vllm/vllm-openai:v0.33.0', labels = {} } = {}) => ({
  apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name, labels },
  spec: { template: { metadata: { labels }, spec: { containers: [{ name: 'vllm', image, command: ['vllm', 'serve'], args, env, resources: { limits } }] } } },
});

test('target: 0.34 or later; earlier or malformed versions are usage errors', () => {
  assert.deepEqual(parseTarget('0.34'), { version: '0.34', beyond: false, through: '0.34.0' });
  assert.deepEqual(parseTarget('v0.34.2'), { version: '0.34.2', beyond: false, through: '0.34.0' });
  assert.deepEqual(parseTarget('0.35'), { version: '0.35', beyond: false, through: '0.35.0' });
  assert.equal(parseTarget('0.35.3').beyond, false);
  assert.deepEqual(parseTarget('0.36'), { version: '0.36', beyond: false, through: '0.36.0' });
  assert.equal(parseTarget('0.36.2').beyond, false);
  assert.equal(parseTarget('0.37.0').beyond, true);
  assert.equal(parseTarget('1.0').beyond, true);
  for (const t of ['0.33.9', '0.9', 'latest', '', true, undefined, '0.34.x']) assert.throws(() => parseTarget(t), UsageError, String(t));
  const later = preflight([prof(['--block-size', '16', '--gpu-memory-utilization', '1'])], { target: '0.37' });
  assert.match(later.scope, /through 0\.36\.0 only/); assert.match(later.scope, /after 0\.36\.0 are not checked \(target 0\.37\)/);
  assert.equal(later.checksThrough, '0.36.0');
  const at34 = preflight([prof(['--block-size', '16', '--gpu-memory-utilization', '1'])], { target: '0.34.1' });
  assert.equal(at34.checksThrough, '0.34.0'); assert.doesNotMatch(at34.scope, /not checked/);
});

test('v1-runner: =0 blocks, =1 is a hint, a reference is a warning', () => {
  for (const v of ['0', 'false', 'False', 0]) {
    const f = find(one([], { env: { VLLM_USE_V2_MODEL_RUNNER: v } }), 'v1-runner');
    assert.equal(f.severity, 'error', String(v)); assert.match(f.message, /fails at startup/); assert.match(f.advice, /vllm\.v1\.worker\.gpu\.sample\.logits_processor/);
    assert.equal(f.source, 'https://github.com/vllm-project/vllm/pull/63373');
  }
  assert.equal(find(one([], { env: { VLLM_USE_V2_MODEL_RUNNER: '1' } }), 'v1-runner').severity, 'info');
  assert.equal(find(one([], { env: [{ name: 'VLLM_USE_V2_MODEL_RUNNER', valueFrom: { configMapKeyRef: { name: 'c', key: 'k' } } }] }), 'v1-runner').severity, 'warning');
  assert.equal(find(one([], { env: { VLLM_USE_V2_MODEL_RUNNER: { ref: 1 } } }), 'v1-runner').severity, 'warning', 'a non-scalar is unknown');
  assert.equal(find(one([]), 'v1-runner'), undefined);
});

test('fp-quant, removed-model and marlin-input-dtype', () => {
  assert.equal(find(one(['--quantization', 'fp_quant']), 'fp-quant').severity, 'error');
  assert.equal(find(one(['--quantization=FP-Quant']), 'fp-quant').severity, 'error');
  assert.equal(find(one(['--quantization', 'fp8']), 'fp-quant'), undefined);
  assert.equal(find(one([], { config: { quantization: 'fp_quant' } }), 'fp-quant').setting, '--quantization fp_quant');
  const keye = one(['vllm', 'serve', 'Kwai-Keye/Keye-VL-1_5-8B']);
  assert.equal(find(keye, 'removed-model').severity, 'error'); assert.equal(keye.profile.model, 'Kwai-Keye/Keye-VL-1_5-8B');
  assert.equal(find(one(['--model', 'kwai-keye/keye-vl-8b-preview']), 'removed-model').severity, 'error');
  assert.equal(find(one([], { model: 'Kwai-Keye/Keye-VL-8B' }), 'removed-model').severity, 'error', 'the profile model field');
  assert.equal(find(one(['vllm', 'serve', 'Qwen/Qwen3-8B']), 'removed-model'), undefined);
  const m = find(one([], { env: { VLLM_MARLIN_INPUT_DTYPE: 'fp8' } }), 'marlin-input-dtype');
  assert.equal(m.severity, 'warning'); assert.equal(m.setting, 'env VLLM_MARLIN_INPUT_DTYPE=fp8'); assert.match(m.advice, /--quantization humming with VLLM_HUMMING_INPUT_QUANT_CONFIG/);
  assert.match(m.message, /do not say whether/);
  assert.equal(find(one([], { env: [{ name: 'VLLM_MARLIN_INPUT_DTYPE', valueFrom: {} }] }), 'marlin-input-dtype').setting, 'env VLLM_MARLIN_INPUT_DTYPE');
});

test('block size: the default moves to 64 on CUDA and stays 16 on ROCm; a pinned size is left alone', () => {
  const cuda = one([]);
  assert.deepEqual(cuda.profile.blockSize, { explicit: null, before: 16, after: 64 });
  const w = find(cuda, 'block-size-default');
  assert.equal(w.severity, 'warning'); assert.match(w.message, /shortest shareable prefix grows to 64 tokens/); assert.match(w.advice, /--block-size 16/);
  assert.doesNotMatch(w.message, /KV events \(--kv-events-config\)/);
  assert.match(find(one(['--kv-events-config', '{"enable_kv_cache_events":true}']), 'block-size-default').message, /publishes KV events/);
  const rocm = one([], {}, { platform: 'rocm' });
  assert.deepEqual(rocm.profile.blockSize, { explicit: null, before: 16, after: 16 });
  assert.equal(find(rocm, 'block-size-default').severity, 'info');
  for (const a of [['--block-size', '16'], ['--block-size=32'], ['--block-size', '128']]) {
    const r = one(a);
    assert.equal(find(r, 'block-size-default'), undefined, a.join(' '));
    assert.equal(r.profile.blockSize.before, r.profile.blockSize.after);
  }
  assert.equal(one([], { config: { block_size: 32 } }).profile.blockSize.after, 32, 'from config');
  assert.equal(one(['--block-size', '16'], { config: { 'block-size': 32 } }).profile.blockSize.after, 16, 'args win over config');
});

test('GPU memory: the default warns, an explicit cap below 1 is noted, an opt-out is quiet', () => {
  const d = find(one([]), 'gpu-memory-default');
  assert.equal(d.severity, 'warning'); assert.match(d.message, /6-18%/); assert.match(d.advice, /--gpu-memory-utilization 0\.9/); assert.match(d.advice, /--no-enable-extensible-kv-cache/);
  const e = find(one(['--gpu-memory-utilization', '0.85']), 'gpu-memory-explicit');
  assert.equal(e.severity, 'info'); assert.equal(e.source, 'https://github.com/vllm-project/vllm/pull/66704');
  assert.equal(one(['--gpu-memory-utilization', '0.85']).profile.gpuMemoryUtilization, 0.85);
  assert.deepEqual(ids(one(['--gpu-memory-utilization', '1.0', '--block-size', '16'])), []);
  assert.deepEqual(ids(one(['--no-enable-extensible-kv-cache', '--block-size', '16'])), []);
  assert.deepEqual(ids(one(['--no-enable-extensible-kv-cache', '--gpu-memory-utilization', '0.9', '--block-size', '16'])), []);
  assert.deepEqual(ids(one(['--block-size', '16'], { config: { gpu_memory_utilization: '0.8' } })), ['gpu-memory-explicit']);
});

test('deprecated keys as flags, dotted flags, JSON values or config', () => {
  const dep = r => r.findings.filter(f => f.id === 'deprecated').map(f => f.setting).sort();
  assert.deepEqual(dep(one(['--enable-layerwise-nvtx-tracing'])), ['enable_layerwise_nvtx_tracing']);
  assert.deepEqual(dep(one(['--profiler-config', '{"capture_torch_profiler": true}'])), ['capture_torch_profiler']);
  assert.deepEqual(dep(one(['--profiler-config.capture-torch-profiler', 'true'])), ['capture_torch_profiler']);
  assert.deepEqual(dep(one([], { config: { observability_config: { enable_layerwise_nvtx_tracing: true }, capture_torch_profiler: false } })), ['capture_torch_profiler', 'enable_layerwise_nvtx_tracing']);
  assert.deepEqual(dep(one(['--profiler-config', '{not json'])), []);
  assert.equal(find(one(['--enable-layerwise-nvtx-tracing']), 'deprecated').source, NOTES);
});

test('roles: kv_role from --kv-transfer-config (JSON or dotted), the profile, DisaggregatedSet roles and labels', () => {
  assert.equal(one(['--kv-transfer-config', '{"kv_connector":"NixlConnector","kv_role":"kv_producer"}']).profile.role, 'prefill');
  const c = one(['--kv-transfer-config={"kv_role":"kv_consumer"}']).profile;
  assert.equal(c.role, 'decode'); assert.equal(c.roleFrom, 'kv_role');
  assert.equal(one(['--kv-transfer-config.kv_role', 'kv_consumer']).profile.role, 'decode');
  assert.equal(one(['--kv-transfer-config', '{"kv_role":"kv_both"}']).profile.role, null);
  assert.equal(one(['--kv-transfer-config', '{broken']).profile.role, null);
  const p = one(['--kv-transfer-config', '{"kv_role":"kv_consumer"}'], { role: 'prefill' }).profile;
  assert.equal(p.role, 'prefill'); assert.equal(p.roleFrom, 'profile');
  assert.equal(one(['--kv-transfer-config', '{"kv_role":"kv_consumer"}'], { role: 'both' }).profile.role, null, 'an explicit non-P/D role wins');
  assert.equal(one(['--kv-transfer-config', '{"kv_role":"kv_producer","kv_connector_extra_config":{"transfer_mode":"push"}}']).profile.pushMode, true);
  const { kv } = settingsOf({ args: ['--kv-transfer-config', '{"kv_role":"kv_producer"}'], config: {} });
  assert.equal(kv.kv_role, 'kv_producer');
  const labelled = fromManifest(deploy('d', ['m'], { labels: { 'llm-d.ai/role': 'decode' } }), 'd.yaml')[0];
  assert.equal(labelled.role, 'decode'); assert.equal(labelled.roleFrom, 'label');
});

test('platform: --platform, the profile, amd.com/gpu, a rocm image, the llm-d vendor label, else cuda', () => {
  const pf = (doc, opts) => checkOne(fromManifest(doc, 'x.yaml')[0], opts).profile;
  assert.deepEqual([pf(deploy('a', ['m'], { limits: { 'amd.com/gpu': '1' } })).platform, pf(deploy('a', ['m'], { limits: { 'amd.com/gpu': '1' } })).platformFrom], ['rocm', 'resources']);
  assert.deepEqual([pf(deploy('a', ['m'], { limits: {}, image: 'rocm/vllm:latest' })).platform, pf(deploy('a', ['m'], { limits: {}, image: 'rocm/vllm:latest' })).platformFrom], ['rocm', 'image']);
  assert.equal(pf(deploy('a', ['m'], { limits: {}, labels: { 'llm-d.ai/accelerator-vendor': 'amd' } })).platformFrom, 'labels');
  assert.equal(pf(deploy('a', ['m'], { limits: {}, labels: { 'llm-d.ai/accelerator-vendor': 'nvidia' } })).platform, 'cuda');
  assert.equal(pf(deploy('a', ['m'], { limits: { 'nvidia.com/gpu': 1 }, image: 'rocm/vllm' })).platform, 'cuda', 'resources beat the image');
  assert.deepEqual([pf(deploy('a', ['m'], { limits: {} })).platform, pf(deploy('a', ['m'], { limits: {} })).platformFrom], ['cuda', 'default']);
  assert.deepEqual([pf(deploy('a', ['m'], { limits: { 'nvidia.com/gpu': 1 } }), { platform: 'rocm' }).platform, pf(deploy('a', ['m']), { platform: 'rocm' }).platformFrom], ['rocm', 'flag']);
  const p = one([], { platform: 'rocm' }).profile;
  assert.deepEqual([p.platform, p.platformFrom], ['rocm', 'profile']);
  assert.throws(() => prof([], { platform: 'tpu' }), /cuda or rocm/);
  assert.throws(() => preflight([prof([])], { target: '0.34', platform: 'tpu' }), UsageError);
});

test('command lines: leading environment, env/export, quotes, line continuations, and nothing after --', () => {
  const [c] = fromCommand('VLLM_USE_V2_MODEL_RUNNER=0 env VLLM_MARLIN_INPUT_DTYPE=fp8 vllm serve org/m \\\n  --block-size 16 -- --quantization fp_quant', 'serve.sh');
  assert.deepEqual(c.env, { VLLM_USE_V2_MODEL_RUNNER: '0', VLLM_MARLIN_INPUT_DTYPE: 'fp8' });
  assert.deepEqual(c.args, ['vllm', 'serve', 'org/m', '--block-size', '16']);
  const r = checkOne(c);
  assert.deepEqual(ids(r), ['gpu-memory-default', 'marlin-input-dtype', 'v1-runner']);
  assert.equal(r.profile.model, 'org/m'); assert.equal(r.profile.kind, 'command');
  const [e] = fromCommand('export HF_HOME=/x\npython -m vllm.entrypoints.openai.api_server --model org/n', 'run.sh');
  assert.deepEqual(e.env, { HF_HOME: '/x' }); assert.equal(checkOne(e).profile.model, 'org/n');
  assert.equal(readProfiles('vllm serve org/m --block-size 32\n', '/x/args.txt')[0].name, 'args.txt');
  assert.equal(readProfiles('vllm serve org/m', '-')[0].name, 'stdin');
});

test('JSON and YAML profiles, one or a list; invalid profiles are usage errors', () => {
  const [p] = readProfiles(JSON.stringify({ name: 'dc1-prefill', role: 'prefill', platform: 'rocm', args: ['vllm', 'serve', 'org/m', '--', '--block-size', '64'], env: [{ name: 'A', value: 1 }] }), 'p.json');
  assert.equal(p.name, 'dc1-prefill'); assert.deepEqual(p.args, ['vllm', 'serve', 'org/m']); assert.deepEqual(p.env, { A: '1' });
  const list = readProfiles(JSON.stringify([{ args: [] }, { env: { X: 'y' } }]), 'fleet.json');
  assert.deepEqual(list.map(x => x.name), ['fleet.json#1', 'fleet.json#2']);
  const y = readProfiles('name: from-yaml\nmodel: org/m\nargs:\n  - --block-size\n  - "16"\nenv:\n  VLLM_USE_V2_MODEL_RUNNER: 0\n', 'p.yaml');
  assert.equal(y[0].name, 'from-yaml'); assert.equal(y[0].env.VLLM_USE_V2_MODEL_RUNNER, '0');
  assert.equal(readProfiles('config:\n  block_size: 16\n', 'c.yaml')[0].config.block_size, 16);
  assert.equal(readProfiles('{"args":["--block-size","16"]}', '-')[0].name, 'stdin');
  for (const bad of [{ args: 'x' }, { args: [1] }, { config: [] }, { args: [], role: 3 }, { args: [], extra: 1 }, { args: [], platform: 'tpu' }, { env: 'A=1' }, { env: [{ value: 1 }] }]) {
    assert.throws(() => readProfiles(JSON.stringify(bad), 'b.json'), UsageError, JSON.stringify(bad));
  }
  assert.throws(() => fromProfile({ kind: 'Deployment' }, 'x'), UsageError);
  assert.throws(() => readProfiles('', 'e.json'), /empty/);
  assert.throws(() => readProfiles('"just a string"', 's.json'), /not a profile/);
  assert.throws(() => readProfiles('{"args": [', 'broken.json'), SyntaxError);
});

test('manifests: Deployment, LeaderWorkerSet leader and worker, a List, sh -c, sidecars, and no vLLM container', () => {
  const lws = { apiVersion: 'leaderworkerset.x-k8s.io/v1', kind: 'LeaderWorkerSet', metadata: { name: 'big', labels: { 'llm-d.ai/model': 'org/big' } },
    spec: { leaderWorkerTemplate: {
      leaderTemplate: { spec: { containers: [{ name: 'leader', image: 'vllm/vllm-openai', command: ['sh', '-c', 'vllm serve org/big --tensor-parallel-size 16 --block-size 16 -- ignored'] }] } },
      workerTemplate: { spec: { containers: [{ name: 'worker', image: 'vllm/vllm-openai', command: ['vllm', 'serve', 'org/big', '--headless'] }] } } } } };
  const ps = fromManifest(lws, 'lws.yaml');
  assert.deepEqual(ps.map(p => p.name), ['big/leader/leader', 'big/worker/worker']);
  assert.deepEqual(ps[0].args, ['sh', '-c', 'vllm', 'serve', 'org/big', '--tensor-parallel-size', '16', '--block-size', '16']);
  const checked = ps.map(p => checkOne(p).profile);
  assert.equal(checked[0].blockSize.after, 16); assert.equal(checked[1].headless, true);
  assert.equal(fleetChecks(checked).length, 0, 'a headless worker follows its leader');
  const list = { apiVersion: 'v1', kind: 'List', items: [deploy('a', ['org/m']), { apiVersion: 'v1', kind: 'Service', metadata: { name: 's' }, spec: {} },
    { kind: 'Pod', metadata: { name: 'side' }, spec: { containers: [{ name: 'envoy', image: 'envoy' }, { name: 'e', image: 'vllm/vllm-openai:v0.33.0', args: ['--model', 'org/m', '--block-size 16', '--seed=1 2'] }] } }] };
  const lp = fromManifest(list, 'list.yaml');
  assert.deepEqual(lp.map(p => p.name), ['a/vllm', 'side/e'], 'a vLLM image started by its own entrypoint counts; a sidecar does not');
  assert.deepEqual(lp[1].args, ['--model', 'org/m', '--block-size', '16', '--seed=1 2']);
  assert.equal(lp[0].kind, 'Deployment');
  assert.throws(() => fromManifest({ kind: 'Service', metadata: {}, spec: {} }, 'svc.yaml'), /no vLLM container/);
  assert.throws(() => fromManifest({ kind: 'Deployment', metadata: {}, spec: { template: { spec: { containers: [{ name: 'x', image: 'nginx' }] } } } }, 'n.yaml'), /no vLLM container/);
  const multi = readProfiles([deploy('a', ['org/m']), deploy('b', ['org/m'])].map(d => JSON.stringify(d)).join('\n---\n').replace(/^/, 'kind: List\nitems: []\n---\n'), 'multi.yaml');
  assert.deepEqual(multi.map(p => p.name), ['a/vllm', 'b/vllm']);
  assert.throws(() => readProfiles('kind: List\nitems: []\n', 'empty.yaml'), /no vLLM container/);
  const noName = fromManifest({ spec: { containers: [{ image: 'vllm/vllm-openai' }] } }, '/x/bare.yaml');
  assert.equal(noName[0].name, 'bare.yaml');
});

test('fleet: the vendored llm-d P/D guide pins 128 on both roles, so no P/D finding', () => {
  const ps = readProfiles(fs.readFileSync(GUIDE, 'utf8'), GUIDE);
  assert.deepEqual(ps.map(p => [p.name, p.role, p.roleFrom, p.model]), [
    ['pd-disagg-vllm/prefill/modelserver', 'prefill', 'disaggregatedset', 'gpt-oss-120b'],
    ['pd-disagg-vllm/decode/modelserver', 'decode', 'disaggregatedset', 'gpt-oss-120b'],
  ]);
  assert.equal(ps[0].env.HF_TOKEN, null); assert.equal(ps[0].env.VLLM_HTTP_TIMEOUT_KEEP_ALIVE, '120');
  assert.equal(ps[0].labels['llm-d.ai/role'], 'prefill');
  const r = preflight(ps, { target: '0.34' });
  assert.equal(r.verdict, 'warnings'); assert.equal(r.blocking, 0);
  assert.deepEqual(ids(r), ['gpu-memory-default', 'gpu-memory-default']);
  for (const p of r.profiles) { assert.deepEqual(p.blockSize, { explicit: 128, before: 128, after: 128 }); assert.equal(p.platformFrom, 'resources'); assert.equal(p.model, 'openai/gpt-oss-120b'); }
});

test('fleet: P/D roles split by the new default, by kv_role and by labels; ROCm keeps 16', () => {
  const r = preflight(readProfiles(fs.readFileSync(EXAMPLE, 'utf8'), EXAMPLE), { target: '0.34' });
  assert.equal(r.verdict, 'blocked'); assert.equal(r.blocking, 1);
  const pd = find(r, 'pd-block-size');
  assert.equal(pd.severity, 'warning'); assert.equal(pd.model, 'openai/gpt-oss-120b');
  assert.match(pd.message, /They match today/); assert.match(pd.source, /59746.*59747/);
  assert.deepEqual(r.profiles.map(p => [p.role, p.blockSize.before, p.blockSize.after]), [['prefill', 16, 16], ['decode', 16, 64], [null, 16, 64]]);
  assert.deepEqual(r.counts, { error: 1, warning: 5, info: 1 });
  assert.deepEqual(r.findings.map(f => f.severity), [...r.findings.map(f => f.severity)].sort((a, b) => ['error', 'warning', 'info'].indexOf(a) - ['error', 'warning', 'info'].indexOf(b)));

  const kvp = (role, extra = []) => ['vllm', 'serve', 'org/m', '--kv-transfer-config', JSON.stringify({ kv_connector: 'NixlConnector', kv_role: role, kv_connector_extra_config: { transfer_mode: 'push' } }), ...extra];
  const byKv = preflight([prof(kvp('kv_producer', ['--block-size', '16'])), prof(kvp('kv_consumer'))], { target: '0.34' });
  assert.match(find(byKv, 'pd-block-size').message, /NIXL push mode/);
  assert.equal(find(preflight([prof(kvp('kv_producer', ['--block-size', '16'])), prof(kvp('kv_consumer'))], { target: '0.34', platform: 'rocm' }), 'pd-block-size'), undefined, 'ROCm stays at 16 on both');
  assert.equal(find(preflight([prof(kvp('kv_producer')), prof(kvp('kv_consumer'))], { target: '0.34' }), 'pd-block-size'), undefined, 'both on the default move together');
  const already = find(preflight([prof(kvp('kv_producer', ['--block-size', '32'])), prof(kvp('kv_consumer', ['--block-size', '16']))], { target: '0.34' }), 'pd-block-size');
  assert.match(already.message, /already differ today/);
  assert.equal(find(preflight([prof(kvp('kv_producer', ['--block-size', '32'])), prof(kvp('kv_consumer'))], { target: '0.34' }), 'pd-block-size').message.includes('already differ'), true);
  assert.equal(find(preflight([prof(kvp('kv_producer', ['--block-size', '32']))], { target: '0.34' }), 'pd-block-size'), undefined, 'one side only');

  const labels = [deploy('pre', ['org/l', '--block-size=16'], { labels: { 'llm-d.ai/role': 'prefill' } }), deploy('dec', ['org/l'], { labels: { 'llm-d.ai/role': 'decode' } })];
  const lr = preflight(labels.flatMap(d => fromManifest(d, 'l.yaml')), { target: '0.34' });
  assert.deepEqual(find(lr, 'pd-block-size').profile, 'pre/vllm, dec/vllm');
  const other = preflight([prof(kvp('kv_producer', ['--block-size', '16'])), prof(['vllm', 'serve', 'org/other', '--kv-transfer-config', '{"kv_role":"kv_consumer"}'])], { target: '0.34' });
  assert.equal(find(other, 'pd-block-size'), undefined, 'different models are not paired');
});

test('fleet: replicas of one model on CUDA and ROCm split; unknown models are left out', () => {
  const reps = [prof(['vllm', 'serve', 'org/m'], { name: 'nv' }), prof(['vllm', 'serve', 'org/m'], { name: 'amd', platform: 'rocm' })];
  const r = preflight(reps, { target: '0.34' });
  const w = find(r, 'replica-block-size');
  assert.equal(w.severity, 'warning'); assert.match(w.message, /share a 16-token block layout today/); assert.match(w.message, /depends on the router/);
  assert.equal(w.profile, 'nv, amd');
  assert.equal(find(preflight(reps, { target: '0.34', platform: 'cuda' }), 'replica-block-size'), undefined, 'all on CUDA move together');
  const already = [prof(['vllm', 'serve', 'org/m', '--block-size', '32'], { name: 'a' }), prof(['vllm', 'serve', 'org/m'], { name: 'b' })];
  assert.equal(find(preflight(already, { target: '0.34' }), 'replica-block-size'), undefined, 'a difference that exists today is drift, not the upgrade');
  const anon = preflight([prof([]), prof([], { platform: 'rocm' })], { target: '0.34' });
  assert.equal(find(anon, 'replica-block-size'), undefined);
  assert.deepEqual(anon.ungrouped, ['p', 'p#2'], 'repeated names get an index');
});

test('versions: --from, the vLLM image tag, and which releases apply', () => {
  assert.equal(parseFrom(null), null); assert.equal(parseFrom('v0.34.1'), '0.34.1');
  for (const f of ['x', '0.34.x', true, '']) assert.throws(() => parseFrom(f), UsageError, String(f));
  assert.equal(vcmp('0.34', '0.34.0'), 0); assert.equal(vcmp('0.33.9', '0.34'), -1); assert.equal(vcmp('1.0', '0.35.2'), 1);
  assert.equal(imageVersion('vllm/vllm-openai:v0.34.1'), '0.34.1');
  assert.equal(imageVersion('docker.io/vllm/vllm-openai:v0.35.0-cu129'), '0.35.0');
  assert.equal(imageVersion('vllm/vllm-openai-rocm:v0.35.0'), '0.35.0');
  assert.equal(imageVersion('registry.local:5000/vllm/vllm:0.33.2@sha256:abc'), '0.33.2');
  for (const i of ['vllm/vllm-openai', 'vllm/vllm-openai:latest', 'vllm/vllm-openai:nightly-2026', 'ghcr.io/llm-d/llm-d-cuda:v0.9.0', 'rocm/vllm:rocm7_vllm_0.10', 'registry.local:5000/vllm', null, 7])
    assert.equal(imageVersion(i), null, String(i));
  // an engine on 0.34 going to 0.35 gets only 0.35's changes: no block size or memory warnings, and its block size is already 64
  const on34 = fromManifest(deploy('a', ['org/m', '--disable-cascade-attn'], { image: 'vllm/vllm-openai:v0.34.1' }), 'a.yaml');
  const r = preflight(on34, { target: '0.35' });
  assert.deepEqual(ids(r), ['image-defaults', 'removed-flag']);
  assert.deepEqual(r.profiles[0].version, { current: '0.34.1', source: 'image' });
  assert.deepEqual(r.profiles[0].blockSize, { explicit: null, before: 64, after: 64 });
  assert.ok(r.findings.every(f => f.since === '0.35.0'));
  // unknown version: both releases
  const both = preflight([prof(['vllm', 'serve', 'org/m', '--disable-cascade-attn'])], { target: '0.35' });
  assert.deepEqual(ids(both), ['block-size-default', 'gpu-memory-default', 'removed-flag']);
  assert.deepEqual(both.findings.map(f => f.since).sort(), ['0.34.0', '0.34.0', '0.35.0']);
  // --from beats the image; a target of 0.34 never checks 0.35
  const flagged = preflight(on34, { target: '0.35', from: '0.33' });
  assert.deepEqual(flagged.profiles[0].version, { current: '0.33', source: 'flag' }); assert.equal(flagged.from, '0.33');
  assert.ok(ids(flagged).includes('block-size-default'));
  assert.equal(find(preflight([prof(['vllm', 'serve', 'org/m', '--disable-cascade-attn'])], { target: '0.34' }), 'removed-flag'), undefined);
  assert.throws(() => preflight(on34, { target: '0.35', from: '0.35' }), /not older than --target/);
  assert.throws(() => preflight(on34, { target: '0.35', from: 'old' }), UsageError);
  // already at the target: nothing to check, and the scope says so
  const done = preflight(fromManifest(deploy('z', ['org/m', '--disable-cascade-attn'], { image: 'vllm/vllm-openai:v0.35.0' }), 'z.yaml'), { target: '0.35' });
  assert.equal(done.findings.length, 0); assert.match(done.scope, /already at or past 0\.35 have nothing to check: z\/vllm/);
  // fleet checks follow the versions: P/D roles already on 0.34 share 64 and are not split again
  const pd = ['prefill', 'decode'].map(role => fromManifest(deploy(role, ['org/pd'], { image: 'vllm/vllm-openai:v0.34.0', labels: { 'llm-d.ai/role': role } }), 'pd.yaml')[0]);
  assert.equal(find(preflight(pd, { target: '0.35' }), 'pd-block-size'), undefined);
  const fleet = find(preflight([prof(['vllm', 'serve', 'org/r'], { name: 'nv' }), prof(['vllm', 'serve', 'org/r'], { name: 'amd', platform: 'rocm' })], { target: '0.35' }), 'replica-block-size');
  assert.equal(fleet.since, '0.34.0');
});

test('0.35: removed flags fail at startup, in args, dotted or config', () => {
  for (const [args, setting] of [[['--mamba-cache-mode', 'align'], '--mamba-cache-mode align'], [['--log-config-file=/etc/log.json'], '--log-config-file /etc/log.json'], [['--disable-cascade-attn'], '--disable-cascade-attn']]) {
    const f = find(one(['vllm', 'serve', 'org/m', ...args], {}, { target: '0.35' }), 'removed-flag');
    assert.equal(f.severity, 'error', setting); assert.equal(f.setting, setting); assert.match(f.message, /does not start/); assert.equal(f.since, '0.35.0');
    assert.match(f.source, /^https:\/\/github\.com\/vllm-project\/vllm\/pull\/\d+$/);
  }
  assert.equal(find(one([], { config: { 'mamba-cache-mode': 'all' } }, { target: '0.35' }), 'removed-flag').setting, '--mamba-cache-mode all');
  assert.equal(one(['vllm', 'serve', 'org/m', '--mamba-cache-mode', 'all', '--disable-cascade-attn'], {}, { target: '0.35' }).findings.filter(f => f.id === 'removed-flag').length, 2);
  assert.equal(find(one(['vllm', 'serve', 'org/m', '--block-size', '16'], {}, { target: '0.35' }), 'removed-flag'), undefined);
});

test('0.35: the lm-format-enforcer backend, wherever it is set', () => {
  for (const args of [['--structured-outputs-config.backend', 'lm-format-enforcer'], ['--structured-outputs-config', '{"backend": "lm_format_enforcer", "disable_fallback": true}'], ['--guided-decoding-backend', 'lm-format-enforcer']]) {
    const f = find(one(['vllm', 'serve', 'org/m', ...args], {}, { target: '0.35' }), 'structured-outputs-backend');
    assert.equal(f.severity, 'error', args.join(' ')); assert.match(f.advice, /xgrammar or guidance/);
    assert.equal(f.source, 'https://github.com/vllm-project/vllm/pull/69564');
  }
  assert.equal(find(one([], { config: { structured_outputs_config: { backend: 'lm-format-enforcer' } } }, { target: '0.35' }), 'structured-outputs-backend').setting, '--structured-outputs-config.backend lm-format-enforcer');
  assert.equal(find(one(['vllm', 'serve', 'org/m', '--structured-outputs-config.backend', 'xgrammar'], {}, { target: '0.35' }), 'structured-outputs-backend'), undefined);
});

test('0.35: removed models by served name; Mamba2 and Codestral Mamba stay', () => {
  const sev = m => find(one(['vllm', 'serve', m], {}, { target: '0.35' }), 'removed-model')?.severity;
  assert.equal(sev('state-spaces/mamba-2.8b-hf'), 'error');
  assert.equal(sev('databricks/dbrx-instruct'), 'error');
  assert.equal(sev('Tele-AI/TeleChat2-7B'), 'error'); assert.equal(sev('Tele-AI/TeleChat3-36B'), 'error');
  assert.equal(sev('CofeAI/Tele-FLM'), 'error');
  assert.equal(sev('FreedomIntelligence/openPangu-VL-7B'), 'error');
  assert.equal(sev('jinaai/jina-embeddings-v5-text-small'), 'error');
  assert.equal(sev('tiiuae/falcon-mamba-7b'), 'warning');
  assert.equal(sev('ai21labs/AI21-Jamba-Mini-1.7'), 'warning');
  for (const m of ['state-spaces/mamba2-2.7b', 'mistralai/Mamba-Codestral-7B-v0.1', 'Qwen/Qwen3-8B', 'jinaai/jina-embeddings-v4']) assert.equal(sev(m), undefined, m);
  assert.match(find(one(['vllm', 'serve', 'databricks/dbrx-base'], {}, { target: '0.35' }), 'removed-model').message, /0\.35 removes DBRX/);
});

test('0.35: vocabulary LoRA becomes opt-in; TorchAO, legacy entrypoints and image defaults', () => {
  const lora = find(one(['vllm', 'serve', 'org/m', '--enable-lora', '--lora-modules', 'sql=/a/sql'], {}, { target: '0.35' }), 'lora-vocab-modules');
  assert.equal(lora.severity, 'warning'); assert.match(lora.message, /adapters: sql=\/a\/sql/); assert.match(lora.advice, /--lora-enable-vocab-modules/);
  assert.equal(find(one(['vllm', 'serve', 'org/m', '--enable-lora', '--lora-enable-vocab-modules'], {}, { target: '0.35' }), 'lora-vocab-modules'), undefined);
  assert.equal(find(one(['vllm', 'serve', 'org/m'], {}, { target: '0.35' }), 'lora-vocab-modules'), undefined);
  assert.doesNotMatch(find(one(['vllm', 'serve', 'org/m', '--enable-lora'], {}, { target: '0.35' }), 'lora-vocab-modules').message, /adapters:/);
  const ao = find(one(['vllm', 'serve', 'org/m', '--quantization', 'torchao'], {}, { target: '0.35' }), 'torchao');
  assert.equal(ao.severity, 'info'); assert.match(ao.message, /removal in 0\.37\.0/);
  for (const [mod, cmd] of [['vllm.entrypoints.openai.api_server', 'vllm serve'], ['vllm.entrypoints.api_server', 'vllm serve'], ['vllm.entrypoints.openai.run_batch', 'vllm run_batch'], ['vllm.entrypoints.grpc_server', 'vllm serve']]) {
    const e = find(checkOne(fromCommand(`python3 -m ${mod} --model org/m`, 'c')[0], { target: '0.35' }), 'legacy-entrypoint');
    assert.equal(e.severity, 'info', mod); assert.equal(e.setting, `python -m ${mod}`); assert.ok(e.advice.includes(cmd), mod);
  }
  assert.equal(find(checkOne(fromCommand('vllm serve org/m', 'c')[0], { target: '0.35' }), 'legacy-entrypoint'), undefined);
  const img = find(preflight(fromManifest(deploy('a', ['org/m'], { image: 'vllm/vllm-openai:v0.34.0' }), 'a.yaml'), { target: '0.35' }), 'image-defaults');
  assert.match(img.message, /Python 3\.14/); assert.match(img.advice, /cuda-preflight/);
  assert.equal(find(preflight(fromManifest(deploy('a', ['org/m'], { image: 'ghcr.io/acme/serving:1' }), 'a.yaml'), { target: '0.35' }), 'image-defaults'), undefined, 'not an upstream vLLM image');
});

test('0.35 example: an engine on 0.34 and one of unknown version', () => {
  const r = preflight(readProfiles(fs.readFileSync(EXAMPLE35, 'utf8'), EXAMPLE35), { target: '0.35' });
  assert.equal(r.verdict, 'blocked'); assert.equal(r.checksThrough, '0.35.0');
  assert.deepEqual(r.profiles.map(p => [p.name, p.version.current]), [['chat-onprem/vllm', '0.34.1'], ['legacy-dbrx/vllm', null]]);
  assert.deepEqual(ids(r), ['block-size-default', 'gpu-memory-default', 'image-defaults', 'lora-vocab-modules', 'removed-flag', 'removed-model', 'structured-outputs-backend']);
  assert.deepEqual(r.findings.filter(f => f.profile === 'chat-onprem/vllm').map(f => f.since), ['0.35.0', '0.35.0', '0.35.0']);
});

test('verdicts and counts', () => {
  assert.equal(preflight([prof(['--block-size', '16', '--gpu-memory-utilization', '1'])], { target: '0.34' }).verdict, 'no_known_incompatibilities');
  const info = preflight([prof(['--gpu-memory-utilization', '0.9'], { platform: 'rocm' })], { target: '0.34' });
  assert.equal(info.verdict, 'no_known_incompatibilities'); assert.equal(info.counts.info, 2);
  assert.equal(info.kind, 'aiinfra.inference.vllm-preflight');
  assert.throws(() => preflight([], { target: '0.34' }), /no engine profiles/);
});

test('CLI: text, --json, repeated --profile, stdin, --fail exit codes and usage errors', () => {
  const agg = write('agg.sh', 'VLLM_USE_V2_MODEL_RUNNER=0 vllm serve openai/gpt-oss-120b --block-size 16 --gpu-memory-utilization 0.9\n');
  const amd = write('amd.json', JSON.stringify({ name: 'mi300x', platform: 'rocm', args: ['vllm', 'serve', 'openai/gpt-oss-120b'] }));
  const t = cli(['--profile', EXAMPLE, '--profile', amd, '--target', '0.34']);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /vLLM 0\.34 preflight: blocked \(1 blocking/); assert.match(t.stdout, /16 → 64/); assert.match(t.stdout, /mi300x/); assert.match(t.stdout, /pd-block-size/);
  const j = cli(['--profile', agg, '--profile', amd, '--target', '0.34.1', '--json', '--fail']);
  assert.equal(j.status, 3, j.stderr);
  const r = JSON.parse(j.stdout);
  assert.equal(r.target, '0.34.1'); assert.equal(r.profiles.length, 2); assert.equal(r.findings[0].id, 'v1-runner');
  assert.equal(find(r, 'replica-block-size'), undefined, 'agg pinned 16, amd stays 16');
  const ok = cli(['--profile', amd, '--target', '0.34', '--fail', '--platform', 'rocm']);
  assert.equal(ok.status, 0, ok.stderr); assert.match(ok.stdout, /no_known_incompatibilities|warnings/);
  const stdin = cli(['--profile', '-', '--target', '0.34', '--json', '--fail'], '{"args":["vllm","serve","m"],"env":{"VLLM_USE_V2_MODEL_RUNNER":"0"}}');
  assert.equal(stdin.status, 3); assert.equal(JSON.parse(stdin.stdout).profiles[0].name, 'stdin');
  const anon = cli(['--profile', '-', '--target', '0.34'], '{"args":["--block-size","16"]}');
  assert.match(anon.stdout, /Not in the fleet checks \(no model named\): stdin/);
  for (const bad of [['--target', '0.34'], ['--profile', amd], ['--profile', amd, '--target', '0.33'], ['--profile', amd, '--target', '0.34', '--platform', 'tpu'],
    ['--profile', amd, '--target', '0.34', '--platform'], ['--profile', '-', '--profile', '-', '--target', '0.34'], ['--profile', '--target', '0.34'], ['--profile', write('b.json', '{"args":"x"}'), '--target', '0.34']]) {
    const x = cli(bad, '{}');
    assert.equal(x.status, 2, bad.join(' ') + x.stdout); assert.match(x.stderr, /vllm-preflight --profile FILE/);
  }
  assert.equal(cli(['--profile', path.join(dir, 'missing.yaml'), '--target', '0.34']).status, 1);
  assert.match(cli(['--help']).stdout, /--platform {2}cuda or rocm/);
});
