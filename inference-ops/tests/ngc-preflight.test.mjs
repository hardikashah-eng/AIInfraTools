import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { UsageError } from '../src/cli.mjs';
import { ngcImage, readManifests, containersOf, imageContainer, check, parseTarget, releaseInfo, RELEASES, SOURCES, LATEST } from '../src/ngc.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLE = path.join(ROOT, 'examples', 'ngc-fleet.yaml');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngc-preflight-'));
const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
const cli = (args, input) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'ngc-preflight', ...args], { encoding: 'utf8', input });
const run = (text, opts) => check(containersOf(readManifests(text, 'f.yaml')), opts);
const rules = r => r.findings.map(f => f.rule).sort();
const find = (r, rule) => r.findings.filter(f => f.rule === rule);

// a Deployment with one container; extra pod-spec YAML (nodeSelector, affinity, initContainers) through `pod`
const dep = (name, { image = 'nvcr.io/nvidia/vllm:26.10-py3', command = ['vllm', 'serve', 'm'], args = [], env = '', pod = '', mounts = '' } = {}) => `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
spec:
  template:
    spec:
${pod}      containers:
        - name: engine
          image: ${image}
          command: ${JSON.stringify(command)}
          args: ${JSON.stringify(args)}
${env ? '          env:\n' + env : ''}${mounts ? '          volumeMounts:\n' + mounts : ''}`;
const sel = (k, v) => `      nodeSelector:\n        ${k}: ${v}\n`;

test('ngcImage reads NGC vLLM and SGLang releases and ignores everything else', () => {
  assert.deepEqual(ngcImage('nvcr.io/nvidia/vllm:26.12-py3'), { engine: 'vllm', release: '26.12', tag: '26.12-py3', digest: false });
  assert.deepEqual(ngcImage('nvcr.io/nvidia/sglang:26.12-py3@sha256:abc'), { engine: 'sglang', release: '26.12', tag: '26.12-py3', digest: true });
  assert.deepEqual(ngcImage('nvcr.io/nvidia/vllm@sha256:abc'), { engine: 'vllm', release: null, tag: null, digest: true });
  assert.equal(ngcImage('nvcr.io/nvidia/vllm:latest').release, null);
  assert.equal(ngcImage('mirror.local:5000/nvidia/vllm:26.10-py3').release, '26.10'); // a mirror keeping NGC's tag
  assert.equal(ngcImage('mirror.local/nvidia/vllm:v0.35.0'), null); // not NGC's tag, not nvcr.io
  assert.equal(ngcImage('vllm/vllm-openai:v0.35.0'), null);
  assert.equal(ngcImage('nvcr.io/nvidia/tritonserver:26.12-vllm-python-py3'), null);
  assert.equal(ngcImage('nvcr.io/nvidia/vllm:26.13-py3').release, null); // no month 13
  assert.equal(ngcImage(''), null);
});

test('the release table holds only the releases whose notes were read, each with its source', () => {
  assert.deepEqual(Object.keys(RELEASES.vllm), ['26.09', '26.10', '26.12']);
  assert.deepEqual(Object.keys(RELEASES.sglang), ['26.12']);
  assert.equal(releaseInfo('vllm', '26.12').engineVersion, '0.35.0');
  assert.equal(releaseInfo('vllm', '26.12').build, '0.35.0+5f81e324');
  assert.equal(releaseInfo('vllm', '26.10').engineVersion, '0.31.0');
  assert.equal(releaseInfo('vllm', '26.09').engineVersion, '0.29.0');
  assert.equal(releaseInfo('sglang', '26.12').engineVersion, '1.0.0');
  assert.equal(releaseInfo('vllm', '26.11'), null);
  assert.equal(releaseInfo('vllm', '26.12').python, '3.14');
  assert.equal(releaseInfo('vllm', '26.10').pythonInferred, true);
  for (const e of ['vllm', 'sglang']) for (const r of Object.keys(RELEASES[e])) assert.match(SOURCES[e][r], /^https:\/\/docs\.nvidia\.com\//);
});

test('parseTarget: default latest, known releases only', () => {
  assert.equal(parseTarget(undefined), LATEST);
  assert.equal(parseTarget('26.10'), '26.10');
  assert.throws(() => parseTarget('26.11'), UsageError);
  assert.throws(() => parseTarget('0.35'), UsageError);
  assert.throws(() => parseTarget(true), UsageError);
});

test('each container gets the engine its release ships and the upstream preflight to run next', () => {
  const r = run([dep('a', { image: 'nvcr.io/nvidia/vllm:26.10-py3' }), dep('b', { image: 'nvcr.io/nvidia/sglang:26.12-py3', command: ['python3', '-m', 'sglang.launch_server'], args: ['--model-path', 'm'] })].join('\n---\n'));
  const [a, b] = r.containers;
  assert.equal(a.engineVersion, '0.31.0');
  assert.equal(a.targetEngineVersion, '0.35.0'); // 26.12 ships 0.35, not 0.36
  assert.equal(a.status, 'older');
  assert.equal(a.followUp, 'aiinfra inference vllm-preflight --profile f.yaml --from 0.31 --target 0.35');
  assert.equal(b.status, 'at-target');
  assert.equal(b.followUp, 'aiinfra inference sglang-preflight --manifest f.yaml --target 1.0');
  assert.equal(r.verdict, 'no_known_issues');
});

test('no follow-up when the target engine predates the upstream preflight (vLLM < 0.34)', () => {
  const r = run(dep('a', { image: 'nvcr.io/nvidia/vllm:26.09-py3' }), { target: '26.10' });
  assert.equal(r.containers[0].followUp, null);
  assert.equal(r.containers[0].targetEngineVersion, '0.31.0');
});

test('python-314: a CPython 3.12 wheel or python3.12 paths block, a plain pip install warns', () => {
  const wheel = run(dep('a', { command: ['sh', '-c', 'pip install /w/x-1-cp312-cp312-linux_x86_64.whl && vllm serve m'] }));
  assert.equal(find(wheel, 'python-314')[0].severity, 'error');
  const plain = run(dep('a', { command: ['sh', '-c', 'pip install some-plugin && vllm serve m'] }));
  assert.equal(find(plain, 'python-314')[0].severity, 'warning');
  const envPath = run(dep('a', { env: '            - name: PYTHONPATH\n              value: /x/lib/python3.12/site-packages\n' }));
  assert.equal(find(envPath, 'python-314')[0].severity, 'error');
  const mount = run(dep('a', { mounts: '            - name: ext\n              mountPath: /usr/local/lib/python3.12/dist-packages/ext\n' }));
  assert.match(find(mount, 'python-314')[0].setting, /volume mounted/);
  const init = run(dep('a', { pod: '      initContainers:\n        - name: deps\n          image: nvcr.io/nvidia/vllm:26.10-py3\n          command: ["python3", "-m", "pip", "install", "plugin"]\n' }));
  assert.match(find(init, 'python-314')[0].setting, /init container deps/);
  // an env var from a Secret or ConfigMap has no literal to read: not flagged
  const ref = run(dep('a', { env: '            - name: PYTHONPATH\n              valueFrom:\n                configMapKeyRef: { name: c, key: k }\n' }));
  assert.deepEqual(find(ref, 'python-314'), []);
  // already on 26.12, or a target that keeps Python 3.12: nothing
  assert.deepEqual(find(run(dep('a', { image: 'nvcr.io/nvidia/vllm:26.12-py3', command: ['sh', '-c', 'pip install x && vllm serve m'] })), 'python-314'), []);
  assert.deepEqual(find(run(dep('a', { image: 'nvcr.io/nvidia/vllm:26.09-py3', command: ['sh', '-c', 'pip install x && vllm serve m'] }), { target: '26.10' }), 'python-314'), []);
});

test('unified-memory-gpu-util: a warning on Spark/Jetson nodes, one fleet-wide info elsewhere, nothing when set', () => {
  const spark = run(dep('a', { pod: sel('nvidia.com/gpu.product', 'NVIDIA-GB10') }));
  assert.equal(find(spark, 'unified-memory-gpu-util')[0].severity, 'warning');
  const jetson = run(dep('a', { pod: '      affinity:\n        nodeAffinity:\n          requiredDuringSchedulingIgnoredDuringExecution:\n            nodeSelectorTerms:\n              - matchExpressions:\n                  - { key: nvidia.com/gpu.family, operator: In, values: [jetson] }\n' }));
  assert.equal(find(jetson, 'unified-memory-gpu-util')[0].severity, 'warning');
  const plain = run([dep('a'), dep('b')].join('\n---\n'));
  const info = find(plain, 'unified-memory-gpu-util');
  assert.equal(info.length, 1);
  assert.equal(info[0].severity, 'info');
  assert.match(info[0].setting, /^2 vLLM containers/);
  assert.deepEqual(find(run(dep('a', { args: ['--gpu-memory-utilization', '0.7'], pod: sel('nvidia.com/gpu.product', 'NVIDIA-GB10') })), 'unified-memory-gpu-util'), []);
  // a NotIn expression does not target the node
  const notIn = run(dep('a', { pod: '      affinity:\n        nodeAffinity:\n          requiredDuringSchedulingIgnoredDuringExecution:\n            nodeSelectorTerms:\n              - matchExpressions:\n                  - { key: nvidia.com/gpu.product, operator: NotIn, values: [NVIDIA-GB10] }\n' }));
  assert.equal(find(notIn, 'unified-memory-gpu-util')[0].severity, 'info');
});

test('spark-nemotron-max-num-seqs: Nemotron Nano/Super V3 NVFP4 on Spark above 4 sequences', () => {
  const pod = sel('nvidia.com/gpu.product', 'NVIDIA-GB10');
  assert.equal(find(run(dep('a', { command: ['vllm', 'serve', 'nvidia/NVIDIA-Nemotron-Nano-V3-NVFP4'], pod })), 'spark-nemotron-max-num-seqs').length, 1);
  assert.equal(find(run(dep('a', { command: ['vllm', 'serve', 'nvidia/Nemotron-3-Super-NVFP4'], args: ['--max-num-seqs', '16'], pod })), 'spark-nemotron-max-num-seqs').length, 1);
  assert.deepEqual(find(run(dep('a', { command: ['vllm', 'serve', 'nvidia/NVIDIA-Nemotron-Nano-V3-NVFP4'], args: ['--max-num-seqs', '4'], pod })), 'spark-nemotron-max-num-seqs'), []);
  assert.deepEqual(find(run(dep('a', { command: ['vllm', 'serve', 'nvidia/NVIDIA-Nemotron-Nano-V3-FP8'], pod })), 'spark-nemotron-max-num-seqs'), []); // not NVFP4
  assert.deepEqual(find(run(dep('a', { command: ['vllm', 'serve', 'nvidia/NVIDIA-Nemotron-Nano-V3-NVFP4'], pod: sel('nvidia.com/gpu.product', 'NVIDIA-H100') })), 'spark-nemotron-max-num-seqs'), []);
});

test('nvfp4-moe-backend: NVFP4 on B200/B300 (x86) with no --moe-backend; not GB200, not arm64', () => {
  const b200 = run(dep('a', { command: ['vllm', 'serve', 'org/Big-MoE-NVFP4'], pod: sel('nvidia.com/gpu.product', 'NVIDIA-B200') }));
  const f = find(b200, 'nvfp4-moe-backend')[0];
  assert.equal(f.severity, 'warning');
  assert.match(f.message, /cannot be read from a manifest/);
  assert.equal(find(run(dep('a', { command: ['vllm', 'serve', 'org/m'], args: ['--quantization', 'modelopt_fp4'], pod: sel('nvidia.com/gpu.product', 'NVIDIA-B300') })), 'nvfp4-moe-backend').length, 1);
  assert.deepEqual(find(run(dep('a', { command: ['vllm', 'serve', 'org/Big-MoE-NVFP4'], pod: sel('nvidia.com/gpu.product', 'NVIDIA-GB200') })), 'nvfp4-moe-backend'), []);
  assert.deepEqual(find(run(dep('a', { command: ['vllm', 'serve', 'org/Big-MoE-NVFP4'], args: ['--moe-backend', 'flashinfer_cutlass'], pod: sel('nvidia.com/gpu.product', 'NVIDIA-B200') })), 'nvfp4-moe-backend'), []);
  assert.deepEqual(find(run(dep('a', { command: ['vllm', 'serve', 'org/Big-MoE-FP8'], pod: sel('nvidia.com/gpu.product', 'NVIDIA-B200') })), 'nvfp4-moe-backend'), []);
  const arm = run(dep('a', { command: ['vllm', 'serve', 'org/Big-MoE-NVFP4'], pod: '      nodeSelector:\n        nvidia.com/gpu.product: NVIDIA-B200\n        kubernetes.io/arch: arm64\n' }));
  assert.deepEqual(find(arm, 'nvfp4-moe-backend'), []);
});

test('sglang-mtp-nemotron-3-super: an error for MTP on Nemotron 3 Super, also when already on 26.12', () => {
  const sg = (args, image = 'nvcr.io/nvidia/sglang:26.12-py3') => dep('s', { image, command: ['python3', '-m', 'sglang.launch_server'], args });
  const r = run(sg(['--model-path', 'nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-FP8', '--speculative-algorithm', 'NEXTN']));
  assert.equal(find(r, 'sglang-mtp-nemotron-3-super')[0].severity, 'error');
  assert.equal(r.verdict, 'blocked');
  assert.equal(r.blocking, 1);
  assert.deepEqual(find(run(sg(['--model-path', 'nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-FP8'])), 'sglang-mtp-nemotron-3-super'), []);
  assert.deepEqual(find(run(sg(['--model-path', 'nvidia/Other', '--speculative-algorithm', 'EAGLE'])), 'sglang-mtp-nemotron-3-super'), []);
  // a vLLM rule never fires on SGLang, and vice versa
  assert.deepEqual(find(run(sg(['--model-path', 'x'])), 'unified-memory-gpu-util'), []);
});

test('SGLang to a target with no SGLang notes: one info, no known-issue checks', () => {
  const r = run(dep('s', { image: 'nvcr.io/nvidia/sglang:26.09-py3', command: ['python3', '-m', 'sglang.launch_server'], args: ['--model-path', 'x'] }), { target: '26.10' });
  assert.deepEqual(rules(r), ['engine-version-unknown', 'target-not-recorded']);
});

test('flashinfer-autotune: one info when a vLLM container crosses from before 26.09', () => {
  const r = run([dep('a', { image: 'nvcr.io/nvidia/vllm:26.08-py3' }), dep('b', { image: 'nvcr.io/nvidia/vllm:26.07-py3' })].join('\n---\n'));
  const f = find(r, 'flashinfer-autotune');
  assert.equal(f.length, 1);
  assert.equal(f[0].source, SOURCES.vllm['26.09']);
  assert.equal(find(r, 'engine-version-unknown').length, 2); // 26.07 and 26.08 notes are not recorded
  assert.deepEqual(find(run(dep('a', { image: 'nvcr.io/nvidia/vllm:26.10-py3' })), 'flashinfer-autotune'), []);
});

test('unknown releases: latest tag, digest only, unread month', () => {
  const latest = run(dep('a', { image: 'nvcr.io/nvidia/vllm:latest' }));
  assert.equal(find(latest, 'unpinned-ngc-tag')[0].severity, 'warning');
  assert.equal(latest.containers[0].status, 'unknown');
  assert.equal(latest.containers[0].followUp, 'aiinfra inference vllm-preflight --profile f.yaml --target 0.35'); // no --from
  const digest = run(dep('a', { image: 'nvcr.io/nvidia/vllm@sha256:0123' }));
  assert.equal(find(digest, 'release-unknown').length, 1);
  const nov = run(dep('a', { image: 'nvcr.io/nvidia/vllm:26.11-py3' }));
  assert.equal(find(nov, 'engine-version-unknown')[0].severity, 'info');
  assert.equal(nov.containers[0].engineVersion, null);
});

test('a target older than the container: listed as newer, nothing checked', () => {
  const r = run(dep('a', { image: 'nvcr.io/nvidia/vllm:26.12-py3', command: ['sh', '-c', 'pip install x && vllm serve m'], pod: sel('nvidia.com/gpu.product', 'NVIDIA-GB10') }), { target: '26.10' });
  assert.equal(r.containers[0].status, 'newer');
  assert.equal(r.containers[0].followUp, null);
  assert.deepEqual(r.findings, []);
});

test('manifests: a kubectl List, LeaderWorkerSet templates and non-NGC images', () => {
  const list = JSON.stringify({ kind: 'List', items: [
    { kind: 'LeaderWorkerSet', metadata: { name: 'lws' }, spec: { leaderWorkerTemplate: {
      leaderTemplate: { spec: { containers: [{ name: 'leader', image: 'nvcr.io/nvidia/vllm:26.10-py3', command: ['vllm', 'serve', 'm'] }] } },
      workerTemplate: { spec: { containers: [{ name: 'worker', image: 'nvcr.io/nvidia/vllm:26.10-py3' }] } } } } },
    { kind: 'Deployment', metadata: { name: 'up' }, spec: { template: { spec: { containers: [{ name: 'v', image: 'vllm/vllm-openai:v0.35.0' }] } } } },
  ] });
  const cs = containersOf(readManifests(list, 'list.json'));
  assert.deepEqual(cs.map(c => c.container), ['leader', 'worker']);
  const none = check(containersOf(readManifests(dep('x', { image: 'vllm/vllm-openai:v0.35.0' }), 'f.yaml')));
  assert.equal(none.verdict, 'nothing_to_check');
  assert.throws(() => readManifests('', 'e.yaml'), UsageError);
  assert.throws(() => readManifests('a: [', 'bad.yaml'), UsageError);
  assert.throws(() => readManifests('foo: bar\n', 'nokind.yaml'), UsageError);
});

test('--image alone: release and engine, no arguments to check', () => {
  const r = check([imageContainer('nvcr.io/nvidia/vllm:26.10-py3')]);
  assert.equal(r.containers[0].engineVersion, '0.31.0');
  assert.equal(r.containers[0].followUp, 'aiinfra inference vllm-preflight --profile FILE --from 0.31 --target 0.35');
  assert.throws(() => imageContainer('vllm/vllm-openai:v0.35.0'), UsageError);
});

test('the example fleet', () => {
  const r = check(containersOf(readManifests(fs.readFileSync(EXAMPLE, 'utf8'), EXAMPLE)));
  assert.equal(r.containers.length, 4);
  assert.deepEqual(rules(r), ['nvfp4-moe-backend', 'python-314', 'python-314', 'sglang-mtp-nemotron-3-super', 'spark-nemotron-max-num-seqs', 'unified-memory-gpu-util', 'unpinned-ngc-tag']);
  assert.equal(r.verdict, 'blocked');
  assert.deepEqual(r.findings.slice(0, 3).map(f => f.severity), ['error', 'error', 'error']);
});

test('CLI: text, --json, --fail exit 3, stdin, usage errors exit 2', () => {
  const text = cli(['--manifest', EXAMPLE]);
  assert.equal(text.status, 0);
  assert.match(text.stdout, /NGC preflight to 26\.12: blocked/);
  assert.match(text.stdout, /vllm-preflight --profile .*ngc-fleet\.yaml --from 0\.31 --target 0\.35/);
  const json = cli(['--manifest', EXAMPLE, '--json', '--fail']);
  assert.equal(json.status, 3);
  const r = JSON.parse(json.stdout);
  assert.equal(r.target, '26.12');
  assert.ok(r.findings.every(f => f.rule && f.severity && f.message && f.fix && f.source));
  assert.equal(cli(['--manifest', '-'], dep('a')).status, 0);
  assert.equal(cli(['--image', 'nvcr.io/nvidia/vllm:26.10-py3', '--json']).status, 0);
  assert.equal(cli(['--manifest', EXAMPLE, '--target', '27.01']).status, 2);
  assert.equal(cli(['--manifest', EXAMPLE, '--target']).status, 2);
  assert.equal(cli([]).status, 2);
  assert.equal(cli(['--manifest']).status, 2);
  assert.equal(cli(['--manifest', '-', '--manifest', '-'], '').status, 2);
  assert.equal(cli(['--image', 'vllm/vllm-openai:v0.35.0']).status, 2);
  const empty = cli(['--manifest', write('up.yaml', dep('x', { image: 'vllm/vllm-openai:v0.35.0' }))]);
  assert.equal(empty.status, 0);
  assert.match(empty.stdout, /nothing to check/);
});
