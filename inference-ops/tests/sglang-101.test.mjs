import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkFleet101, profileIssues101, reaches101, sglangImage, vcmp, NOTES_101 } from '../src/sglang-101.mjs';
import { checkManifests, checkProfile } from '../src/commands/sglang-preflight.mjs';
import { readManifests } from '../src/sglang-fleet.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLE = path.join(ROOT, 'examples', 'sglang-101-fleet.yaml');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'sglang-preflight', ...args], { encoding: 'utf8' });
const PR = n => `https://github.com/sgl-project/sglang/pull/${n}`;
const dep = (name, { image = 'lmsysorg/sglang:v1.0.0', args = [], command = ['python3', '-m', 'sglang.launch_server'], env = [] } = {}) => ({
  apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name, namespace: 'ns' },
  spec: { template: { spec: { containers: [{ name: 'c', image, command, args, env }] } } } });
const fleet = (docs, target = '1.0.1') => checkFleet101([{ file: 'f.yaml', docs }], target);
const ids = fs_ => fs_.map(f => f.id).sort();
const find = (fs_, id) => fs_.find(f => f.id === id);

test('versions: 1.0.1 and later reach the checks; images of every lmsysorg SGLang repository are read', () => {
  for (const t of ['1.0.1', '1.0.2', '1.0.10']) assert.equal(reaches101(t), true, t);
  for (const t of ['1.0', '1.0.0', '0.5.9', 'latest', '']) assert.equal(reaches101(t), false, t);
  assert.equal(vcmp('1.0', '1.0.0'), 0); assert.equal(vcmp('1.0.0', '1.0.1'), -1);
  assert.deepEqual(sglangImage('lmsysorg/sglang:v1.0.0-rocm700-mi30x'), { repo: 'lmsysorg/sglang', tag: 'v1.0.0-rocm700-mi30x', version: '1.0.0' });
  assert.deepEqual(sglangImage('docker.io/lmsysorg/sglang-rocm:v1.0.1-rocm10-mi35x'), { repo: 'lmsysorg/sglang-rocm', tag: 'v1.0.1-rocm10-mi35x', version: '1.0.1' });
  assert.deepEqual(sglangImage('lmsysorg/sglang:latest'), { repo: 'lmsysorg/sglang', tag: 'latest', version: null });
  assert.equal(sglangImage('ghcr.io/acme/sglang:1.0'), null);
  assert.equal(sglangImage(''), null);
});

test('a target below 1.0.1 checks nothing new', () => {
  assert.deepEqual(fleet([dep('a', { args: ['--schedule-policy', 'priority'] })], '1.0'), []);
  assert.deepEqual(fleet([dep('a', { args: ['--schedule-policy', 'priority'] })], '1.0.0'), []);
  assert.deepEqual(profileIssues101(['--schedule-policy', 'priority'], {}, '1.0'), []);
});

test('schedule-policy-priority blocks; other policies and servers already on 1.0.1 do not', () => {
  const f = find(fleet([dep('a', { args: ['--model-path', 'm', '--schedule-policy', 'priority'] })]), 'schedule-policy-priority');
  assert.equal(f.severity, 'error'); assert.equal(f.since, '1.0.1'); assert.match(f.message, /does not start/); assert.equal(f.source, `${PR(56827)} ${PR(54313)}`);
  assert.equal(find(fleet([dep('a', { args: ['--schedule-policy=PRIORITY'] })]), 'schedule-policy-priority').severity, 'error');
  assert.equal(find(fleet([dep('a', { args: ['--schedule-policy', 'lpm'] })]), 'schedule-policy-priority'), undefined);
  assert.equal(find(fleet([dep('a', { image: 'lmsysorg/sglang:v1.0.1', args: ['--schedule-policy', 'priority'] })]), 'schedule-policy-priority'), undefined);
  assert.equal(find(fleet([dep('a', { image: 'lmsysorg/sglang:v1.0.2', args: ['--schedule-policy', 'priority'] })], '1.0.3'), 'schedule-policy-priority'), undefined);
  // an in-house image: unknown version, so checked
  assert.equal(find(fleet([dep('a', { image: 'ghcr.io/acme/llm:7', args: ['--schedule-policy', 'priority'] })]), 'schedule-policy-priority').severity, 'error');
  // a shell command line
  assert.equal(find(fleet([dep('a', { command: ['sh', '-c', 'python3 -m sglang.launch_server --model-path m --schedule-policy priority'] })]), 'schedule-policy-priority').severity, 'error');
});

test('deprecated and renamed flags, and the removed delayed sampling', () => {
  const fs_ = fleet([dep('a', { args: ['--enable-shared-experts-attn-tp', '--kda-dwdp-size', '2', '--max-loras-per-batch', '4', '--lora-eviction-policy', 'lru'],
    env: [{ name: 'SGLANG_ENABLE_DELAY_SAMPLE', value: '1' }] })]);
  assert.equal(find(fs_, 'shared-experts-attn-tp').severity, 'warning'); assert.match(find(fs_, 'shared-experts-attn-tp').advice, /--shared-experts-tp-size/);
  assert.equal(find(fs_, 'shared-experts-attn-tp').source, PR(57640));
  assert.equal(find(fs_, 'kda-dwdp-renamed').setting, '--kda-dwdp-size'); assert.match(find(fs_, 'kda-dwdp-renamed').message, /--dense-dwdp-size/);
  assert.equal(find(fs_, 'lora-capacity-flags').setting, '--max-loras-per-batch --lora-eviction-policy'); assert.equal(find(fs_, 'lora-capacity-flags').severity, 'info');
  assert.equal(find(fs_, 'delayed-sampling-removed').source, PR(54849));
  assert.deepEqual(ids(fleet([dep('a', { args: ['--model-path', 'm', '--shared-experts-tp-size', '4', '--dense-dwdp-size', '2'] })])), ['cuda134-pytorch'], 'the new names are fine');
});

test('image-repository: platform tags on lmsysorg/sglang move to their own repositories; nightlies too', () => {
  const at = image => find(fleet([dep('a', { image })]), 'image-repository');
  const rocm = at('lmsysorg/sglang:v1.0.0-rocm700-mi30x');
  assert.equal(rocm.severity, 'warning'); assert.match(rocm.message, /lmsysorg\/sglang-rocm \(v1\.0\.1-rocm10-mi35x or v1\.0\.1-rocm10-mi30x\)/);
  assert.match(at('lmsysorg/sglang:v1.0.0-xpu').message, /lmsysorg\/sglang-xpu/);
  assert.match(at('lmsysorg/sglang:v1.0.0-cpu').message, /lmsysorg\/sglang-cpu/);
  assert.match(at('lmsysorg/sglang:v1.0.0-xeon').message, /lmsysorg\/sglang-cpu/);
  const nightly = at('lmsysorg/sglang:nightly-dev-20261220');
  assert.equal(nightly.severity, 'info'); assert.match(nightly.message, /lmsysorg\/sglang-nightly/);
  assert.equal(at('lmsysorg/sglang:v1.0.0'), undefined); assert.equal(at('lmsysorg/sglang:v1.0.0-cu130'), undefined);
  assert.equal(at('lmsysorg/sglang-rocm:v1.0.0-rocm10-mi30x'), undefined, 'already on its own repository');
});

test('NVIDIA servers: CUDA 13.4 once per run; AllReduce Fusion note only for tensor parallel without an explicit backend', () => {
  const fs_ = fleet([dep('tp8', { args: ['--tp-size', '8'] }), dep('tp1', { args: ['--model-path', 'm'] }), dep('pinned', { args: ['--tp', '4', '--flashinfer-allreduce-fusion-backend', 'trtllm'] }),
    dep('amd', { image: 'lmsysorg/sglang:v1.0.0-rocm700-mi30x', args: ['--tp-size', '8'] }), dep('amd2', { image: 'lmsysorg/sglang-rocm:v1.0.0-rocm10-mi30x', args: ['--tp-size', '8'] })]);
  const fusion = fs_.filter(f => f.id === 'allreduce-fusion-sm90');
  assert.equal(fusion.length, 1); assert.equal(fusion[0].component, 'f.yaml: Deployment/tp8/c'); assert.equal(fusion[0].source, PR(51146));
  const cuda = fs_.filter(f => f.id === 'cuda134-pytorch');
  assert.equal(cuda.length, 1); assert.equal(cuda[0].component, 'f.yaml: Deployment/tp8/c, f.yaml: Deployment/tp1/c, f.yaml: Deployment/pinned/c');
  assert.match(cuda[0].message, /PyTorch 2\.15 for CUDA 13\.4/); assert.equal(cuda[0].source, NOTES_101);
});

test('sgl-router: the chat routing default and the new retry, and neither is a server', () => {
  const router = (args, image = 'lmsysorg/sgl-router:v0.1.0') => fleet([dep('r', { image, command: ['sgl-router', ...args] })]);
  const fs_ = router(['--worker-urls', 'http://a:30000']);
  assert.deepEqual(ids(fs_), ['router-chat-routing-default', 'router-retry-default']);
  assert.equal(find(fs_, 'router-chat-routing-default').source, PR(55467)); assert.equal(find(fs_, 'router-retry-default').source, PR(55696));
  assert.deepEqual(ids(router(['--chat-routing', 'reorg'])), ['router-retry-default']);
  assert.deepEqual(ids(fleet([dep('r', { image: 'python:3.12', command: ['python3', '-m', 'sglang_router.launch_router', '--worker-urls', 'x'] })])), ['router-chat-routing-default', 'router-retry-default']);
});

test('runtime-v1-bridge: any text in the manifests that imports sglang.runtime.v1', () => {
  const cm = { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'client', namespace: 'ns' }, data: { 'c.py': 'from sglang.runtime.v1 import x\n' } };
  const f = find(fleet([cm]), 'runtime-v1-bridge');
  assert.equal(f.severity, 'error'); assert.equal(f.component, 'f.yaml: ConfigMap/client'); assert.equal(f.setting, 'data.c.py'); assert.equal(f.source, PR(52996));
  assert.equal(find(fleet([{ ...cm, data: { 'c.py': 'from sglang.api.v1 import x' } }]), 'runtime-v1-bridge'), undefined);
});

test('--profile: priority blocks and the deprecated flag warns only from 1.0.1; args after -- are not flags', () => {
  const r = checkProfile({ args: ['--schedule-policy', 'priority', '--enable-shared-experts-attn-tp'] }, '1.0.1');
  assert.equal(r.verdict, 'blocked'); assert.equal(r.blocking, 1);
  assert.deepEqual(r.findings.map(f => [f.flag, f.severity, f.since]), [['schedule-policy', 'error', '1.0.1'], ['enable-shared-experts-attn-tp', 'warning', '1.0.1']]);
  assert.match(r.scope, /through 1\.0\.1/);
  assert.equal(checkProfile({ args: ['--schedule-policy', 'priority'] }, '1.0').verdict, 'no_known_incompatibilities');
  assert.equal(checkProfile({ config: { schedule_policy: 'priority' } }, '1.0.1').blocking, 1);
  assert.deepEqual(profileIssues101(['--', '--schedule-policy', 'priority'], {}, '1.0.1'), []);
});

test('example: the 1.0.1 fleet, through checkManifests and the CLI', () => {
  const r = checkManifests([readManifests(fs.readFileSync(EXAMPLE, 'utf8'), EXAMPLE)], '1.0.1');
  const later = r.findings.filter(f => f.since === '1.0.1');
  assert.deepEqual(ids(later), ['allreduce-fusion-sm90', 'cuda134-pytorch', 'delayed-sampling-removed', 'image-repository', 'lora-capacity-flags', 'router-chat-routing-default', 'router-retry-default', 'runtime-v1-bridge', 'schedule-policy-priority', 'shared-experts-attn-tp']);
  assert.ok(later.every(f => !f.component.includes('Deployment/canary/')), 'the canary on v1.0.1 is not checked again');
  assert.equal(r.verdict, 'blocked'); assert.match(r.scope, /Also 1\.0\.1's changes/);
  const ranks = r.findings.map(f => ({ error: 0, warning: 1, info: 2 })[f.severity]);
  assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b), 'worst first');
  const run = cli(['--manifest', EXAMPLE, '--target', '1.0.1', '--fail', '--json']);
  assert.equal(run.status, 3); assert.equal(JSON.parse(run.stdout).target, '1.0.1');
  const before = checkManifests([readManifests(fs.readFileSync(EXAMPLE, 'utf8'), EXAMPLE)], '1.0');
  assert.equal(before.findings.filter(f => f.since === '1.0.1').length, 0); assert.doesNotMatch(before.scope, /1\.0\.1/);
});
