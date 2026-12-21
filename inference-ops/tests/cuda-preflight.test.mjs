import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { UsageError } from '../src/cli.mjs';
import {
  vcmp, gaDriver, splitImage, cudaFromTag, imageCuda, ccOfProduct, readNodes, mergeNodes, readEngines, engineFromProfile,
  schedulable, checkNode, parseOverrides, preflight, NOTES_13_0, NOTES_13_2, FLOOR, GA,
} from '../src/cuda-preflight.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EX = p => path.join(ROOT, 'examples', p);
const GUIDE = path.join(ROOT, '..', 'fleetops', 'tests', 'fixtures', 'real', 'llm-d', 'pd-disaggregation.disaggregatedset.yaml');
const DRA = path.join(ROOT, '..', 'fleetops', 'tests', 'fixtures', 'dra.json');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuda-preflight-'));
const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, typeof text === 'string' ? text : JSON.stringify(text)); return f; };
const cli = (args, input) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'cuda-preflight', ...args], { encoding: 'utf8', input });
const nv = (extra = {}) => ({ node: 'n', pool: null, vendor: 'nvidia', driver: '595.58.03', cudaDriver: null, product: 'NVIDIA-H100-80GB-HBM3', cc: 9.0, ccFrom: 'labels', labels: {}, from: 'node', ...extra });
const img = (cuda, vendor = 'nvidia') => ({ vendor, cuda, from: 'test' });
const ids = fs_ => fs_.map(f => f.id).sort();
const sev = (i, n) => { const f = checkNode(i, n); return f.length ? f.map(x => `${x.id}:${x.severity}`).sort() : ['ok']; };
const node = (name, labels = {}, alloc = { 'nvidia.com/gpu': '8' }) => ({ apiVersion: 'v1', kind: 'Node', metadata: { name, labels }, status: { allocatable: alloc } });
const deploy = (name, image, { limits = { 'nvidia.com/gpu': '1' }, nodeSelector, affinity, env } = {}) => ({
  apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name },
  spec: { template: { spec: { ...(nodeSelector ? { nodeSelector } : {}), ...(affinity ? { affinity } : {}), containers: [{ name: 'engine', image, ...(env ? { env } : {}), resources: { limits } }] } } },
});
const aff = (...exprs) => ({ nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchExpressions: exprs }] } } });

test('versions compare numerically per component; 580.95.05 is 580.95.5', () => {
  assert.equal(vcmp('580.95.05', '580.95.5'), 0);
  assert.equal(vcmp('580.95.05', '580.95.10'), -1);
  assert.equal(vcmp('580', '580.65.06'), -1);
  assert.equal(vcmp('595.58.03', '595.45.04'), 1);
  assert.equal(vcmp('v13.2', '13.2.0'), 0);
});

test('toolkit driver: exact update rows, 13.2 GA vs 13.2 Update 1, nearest row below, none for a major or a missing minor', () => {
  assert.deepEqual(gaDriver('13.2'), { version: '13.2', driver: '595.45.04', exact: true });
  assert.deepEqual(gaDriver('13.2.0'), { version: '13.2', driver: '595.45.04', exact: true });
  assert.deepEqual(gaDriver('13.2.1'), { version: '13.2.1', driver: '595.58.03', exact: true });
  assert.deepEqual(gaDriver('13.0.2'), { version: '13.0.2', driver: '580.95.05', exact: true });
  assert.deepEqual(gaDriver('13.0.3'), { version: '13.0.2', driver: '580.95.05', exact: false });
  assert.deepEqual(gaDriver('12.8'), { version: '12.8', driver: '570.26', exact: true });
  assert.equal(gaDriver('13'), null);
  assert.equal(gaDriver('13.3'), null);
  assert.equal(gaDriver('12.7'), null);
  assert.equal(gaDriver('banana'), null);
  assert.deepEqual(FLOOR, { 13: 580, 12: 525, 11: 450 });
  assert.equal(GA['13.0'], '580.65.06');
});

test('image references: registry ports are not tags, digests are dropped', () => {
  assert.deepEqual(splitImage('vllm/vllm-openai:v0.35.0'), { repo: 'vllm/vllm-openai', tag: 'v0.35.0' });
  assert.deepEqual(splitImage('registry.local:5000/vllm/vllm-openai'), { repo: 'registry.local:5000/vllm/vllm-openai', tag: null });
  assert.deepEqual(splitImage('vllm/vllm-openai@sha256:abc'), { repo: 'vllm/vllm-openai', tag: null });
  assert.deepEqual(splitImage('reg:5000/x/y:1.2@sha256:abc'), { repo: 'reg:5000/x/y', tag: '1.2' });
  assert.deepEqual(splitImage(null), { repo: '', tag: null });
});

test('CUDA in a tag: cu130, cu128, cu12.8, cuda13.0.2, cuda-13.2, -cuda13; none otherwise', () => {
  const cases = { 'v0.11.0-cu130': '13.0', 'latest-cu128': '12.8', 'cu121': '12.1', 'nightly-cu12.8': '12.8', '25.01-cuda13.0.2-py3': '13.0.2',
    'cuda-13.2': '13.2', 'v1-cuda13': '13', 'cuda_12.6.3': '12.6.3', 'v0.35.0': null, 'latest': null, 'docu123': null, '': null };
  for (const [t, v] of Object.entries(cases)) assert.equal(cudaFromTag(t), v, t);
});

test('CUDA major alone in a tag: SGLang\'s dev-cu13 is CUDA 13, not 1.3; PyTorch\'s cu92 is still 9.2', () => {
  // lmsysorg/sglang:dev-cu13 is SGLang's nightly for CUDA 13 environments (https://sgl-project.github.io/_sources/get_started/install.md)
  const cases = { 'dev-cu13': '13', 'latest-cu12': '12', 'cu11': '11', 'cu10': '10', 'cu92': '9.2', 'cu80': '8.0', 'latest-cu130-runtime': '13.0' };
  for (const [t, v] of Object.entries(cases)) assert.equal(cudaFromTag(t), v, t);
  // on a 570 driver it is the CUDA 13 floor's blocker, not "CUDA 1 is not in the compatibility tables"
  const i = imageCuda('lmsysorg/sglang:dev-cu13');
  assert.deepEqual([i.vendor, i.cuda, i.from], ['nvidia', '13', 'tag']);
  assert.deepEqual(sev(i, nv({ driver: '570.124.06' })), ['driver-below-floor:blocker']);
  assert.deepEqual(sev(i, nv({ cc: 7.0, product: 'Tesla-V100-SXM2-32GB' })), ['arch-removed:blocker']);
});

test('image CUDA: --cuda (exact, then repository) > env > tag > known-image table; ROCm images are AMD; unknown is null', () => {
  const ov = parseOverrides(['vllm/vllm-openai:v0.35.0=13.2.0', 'vllm/vllm-openai=13.1', 'my/engine=rocm']);
  assert.deepEqual(imageCuda('vllm/vllm-openai:v0.35.0', { CUDA_VERSION: '12.8' }, ov), { vendor: 'nvidia', cuda: '13.2.0', from: 'override' });
  assert.equal(imageCuda('vllm/vllm-openai:v0.36.0', {}, ov).cuda, '13.1');
  assert.deepEqual(imageCuda('my/engine:1', {}, ov), { vendor: 'amd', cuda: null, from: 'override' });
  assert.deepEqual(imageCuda('x/y:latest-cu128', { CUDA_VERSION: '13.0.2' }), { vendor: 'nvidia', cuda: '13.0.2', from: 'env CUDA_VERSION' });
  assert.deepEqual(imageCuda('x/y:1', { NVIDIA_REQUIRE_CUDA: 'cuda>=12.9 brand=tesla,driver>=535' }), { vendor: 'nvidia', cuda: '12.9', from: 'env NVIDIA_REQUIRE_CUDA' });
  assert.equal(imageCuda('x/y:1', { CUDA_VERSION: null }).cuda, null);
  assert.deepEqual(imageCuda('vllm/vllm-openai:v0.35.0-cu129'), { vendor: 'nvidia', cuda: '12.9', from: 'tag' });
  const t = imageCuda('vllm/vllm-openai:v0.35.0');
  assert.equal(t.cuda, '13.2.1'); assert.equal(t.from, 'table'); assert.match(t.source, /vllm-v0-35-0/);
  assert.equal(imageCuda('docker.io/vllm/vllm-openai:v0.35.2').cuda, '13.2.1');
  assert.equal(imageCuda('vllm/vllm-openai:v0.34.0').cuda, null, 'before 0.35 the table has no source');
  assert.equal(imageCuda('vllm/vllm-openai:latest').cuda, null);
  assert.equal(imageCuda('vllm/vllm-openai@sha256:abc').cuda, null, 'digest only: unknown');
  assert.equal(imageCuda('lmsysorg/sglang:v1.0.0').cuda, '13');
  assert.equal(imageCuda('lmsysorg/sglang:v0.5.9').cuda, null);
  assert.equal(imageCuda('ghcr.io/llm-d/llm-d-cuda:v0.8.0').cuda, '13.0.2');
  assert.equal(imageCuda('ghcr.io/llm-d/llm-d-cuda:v0.6.0').cuda, null);
  assert.equal(imageCuda('nvcr.io/nvidia/ai-dynamo/vllm-runtime:1.7.1').cuda, '13.0');
  assert.equal(imageCuda('nvcr.io/nvidia/ai-dynamo/sglang-runtime:1.7.0').cuda, '13.0');
  assert.equal(imageCuda('nvcr.io/nvidia/ai-dynamo/tensorrtllm-runtime:1.7.1').cuda, '13.1');
  assert.equal(imageCuda('nvcr.io/nvidia/ai-dynamo/tensorrtllm-runtime:1.6.0').cuda, null);
  assert.equal(imageCuda('rocm/vllm:rocm7.0_vllm_0.11.1').vendor, 'amd');
  assert.equal(imageCuda('lmsysorg/sglang:v1.0.0-rocm700-mi30x').vendor, 'amd');
  assert.deepEqual(imageCuda(null), { vendor: null, cuda: null, from: null });
});

test('--cuda overrides: IMAGE=VERSION or =rocm, anything else is a usage error', () => {
  assert.deepEqual(parseOverrides(['a/b:1=13.0', 'reg:5000/c=12.8.1']), { 'a/b:1': '13.0', 'reg:5000/c': '12.8.1' });
  assert.deepEqual(parseOverrides(undefined), {});
  for (const bad of ['a/b', '=13', 'a/b=', 'a/b=thirteen', true]) {
    if (bad === true) { assert.deepEqual(parseOverrides([true]), {}); continue; }
    assert.throws(() => parseOverrides([bad]), UsageError, String(bad));
  }
});

test('compute capability from the product name only for known GPUs', () => {
  const cases = { 'Tesla-V100-SXM2-32GB': 7.0, 'NVIDIA-A100-SXM4-80GB': 8.0, 'NVIDIA-A10G': 8.6, 'NVIDIA A10': 8.6, 'NVIDIA-L40S': 8.9, 'NVIDIA-L4': 8.9,
    'Tesla-T4': 7.5, 'NVIDIA-H200': 9.0, 'NVIDIA-GH200-480GB': 9.0, 'NVIDIA-B200': 10.0, 'NVIDIA-GB300': 10.3, 'Tesla-P100-PCIE-16GB': 6.0, 'NVIDIA-RTX-PRO-6000': null, '': null };
  for (const [p, cc] of Object.entries(cases)) assert.equal(ccOfProduct(p), cc, p);
});

test('driver floor: below 580 blocks a CUDA 13 image, exactly 580 passes the floor; the floor names cuda-compat', () => {
  const below = checkNode(img('13.0'), nv({ driver: '575.57.08' }));
  assert.deepEqual(ids(below), ['driver-below-floor']);
  assert.equal(below[0].severity, 'blocker'); assert.match(below[0].action, /cuda-compat/); assert.match(below[0].action, /580\.65\.06/);
  assert.match(below[0].action, /nvidia\.com\/cuda\.driver\.major Gt 579/); assert.equal(below[0].source, NOTES_13_0);
  assert.deepEqual(sev(img('13.0'), nv({ driver: '580' })), ['minor-version-compat:warning'], 'at the floor: starts, under minor-version compatibility');
  assert.deepEqual(sev(img('13.0'), nv({ driver: '580.65.06' })), ['ok'], 'at the toolkit driver: ok');
  assert.deepEqual(sev(img('12.8'), nv({ driver: '524.99' })), ['driver-below-floor:blocker']);
  assert.deepEqual(sev(img('12.8'), nv({ driver: '525.60.13' })), ['minor-version-compat:warning']);
  assert.deepEqual(sev(img('12.8.1'), nv({ driver: '570.124.06' })), ['ok']);
  assert.deepEqual(sev(img('11.8'), nv({ driver: '449.0' })), ['driver-below-floor:blocker']);
  assert.match(checkNode(img('11.8'), nv({ driver: '449.0' }))[0].action, /450 or later/, 'no 11.x toolkit rows: the floor itself');
});

test('toolkit driver: 13.2 and 13.2.1 differ; the warning names PTX JIT and the 13.2 notes', () => {
  assert.deepEqual(sev(img('13.2'), nv({ driver: '595.45.04' })), ['ok']);
  const w = checkNode(img('13.2.1'), nv({ driver: '595.45.04' }));
  assert.deepEqual(ids(w), ['minor-version-compat']);
  assert.match(w[0].message, /595\.58\.03/); assert.match(w[0].message, /CUDA_ERROR_UNSUPPORTED_PTX_VERSION/); assert.equal(w[0].source, NOTES_13_2);
  assert.match(checkNode(img('13.0.3'), nv({ driver: '580.82.07' }))[0].message, /newest row at or below 13\.0\.3/);
  assert.deepEqual(sev(img('13.0.2'), nv({ driver: '580.95.05' })), ['ok']);
});

test('a major-only or unlisted CUDA version: unknown below the newest toolkit driver, ok at or above it', () => {
  assert.deepEqual(sev(img('13'), nv({ driver: '590.48.01' })), ['toolkit-driver-unknown:unknown']);
  assert.match(checkNode(img('13'), nv({ driver: '590.48.01' }))[0].message, /names its CUDA major only/);
  assert.deepEqual(sev(img('13'), nv({ driver: '595.58.03' })), ['ok']);
  assert.match(checkNode(img('13.3'), nv({ driver: '590' }))[0].message, /not in the table/);
  assert.deepEqual(sev(img('13'), nv({ driver: '570' })), ['driver-below-floor:blocker']);
  assert.deepEqual(sev(img('14.0'), nv()), ['cuda-major-unknown:unknown']);
});

test('architecture: CUDA 13 on Volta blocks (and drops the driver warning); CUDA 12 on Volta is fine; unknown CC is unknown', () => {
  const v = checkNode(img('13.2.1'), nv({ cc: 7.0, product: 'Tesla-V100', driver: '580.65.06' }));
  assert.deepEqual(ids(v), ['arch-removed']);
  assert.match(v[0].message, /Maxwell, Pascal and Volta/); assert.match(v[0].action, /CUDA 12 build/);
  assert.deepEqual(sev(img('13.0'), nv({ cc: 7.0, driver: '570' })), ['arch-removed:blocker', 'driver-below-floor:blocker'], 'a driver blocker stays');
  assert.deepEqual(sev(img('13.0'), nv({ cc: 7.5, driver: '580.65.06' })), ['ok'], 'Turing is the minimum');
  assert.deepEqual(sev(img('12.8'), nv({ cc: 7.0, driver: '570.26' })), ['ok']);
  assert.deepEqual(sev(img('12.8'), nv({ cc: 3.7, driver: '570.26' })), ['arch-removed:blocker']);
  assert.match(checkNode(img('13.0'), nv({ cc: 7.0, ccFrom: 'family' }))[0].message, /at least, from the GPU family/);
  assert.match(checkNode(img('13.0'), nv({ cc: 7.0, ccFrom: 'product' }))[0].message, /from the product name/);
  assert.deepEqual(sev(img('13.0'), nv({ cc: null, product: null, driver: '580.65.06' })), ['cc-unknown:unknown']);
  assert.deepEqual(sev(img('13.0'), nv({ cudaDriver: '13.0', driver: null, cc: 7.0 })), ['arch-removed:blocker'], 'no driver warning when the arch blocks');
});

test('only the CUDA version the driver supports: below the major blocks, below the minor warns; nothing known is unknown', () => {
  assert.deepEqual(sev(img('13.0'), nv({ driver: null, cudaDriver: '12.8' })), ['driver-below-floor:blocker']);
  assert.deepEqual(sev(img('13.2.1'), nv({ driver: null, cudaDriver: '13.0' })), ['minor-version-compat:warning']);
  assert.deepEqual(sev(img('13.0'), nv({ driver: null, cudaDriver: '13.2' })), ['ok']);
  assert.deepEqual(sev(img('13'), nv({ driver: null, cudaDriver: '13.0' })), ['ok'], 'major only: the floor is all that can be checked');
  assert.deepEqual(sev(img('13.0'), nv({ driver: null, cudaDriver: null })), ['driver-unknown:unknown']);
  assert.deepEqual(sev(img('13.0'), nv({ driver: 'n/a' })), ['driver-unknown:unknown']);
});

test('vendors: ROCm on NVIDIA and CUDA on AMD block; ROCm on AMD is not checked; an unknown image is unknown', () => {
  const amd = nv({ vendor: 'amd', driver: null, cc: null });
  assert.deepEqual(sev(img(null, 'amd'), nv()), ['vendor-mismatch:blocker']);
  assert.match(checkNode(img(null, 'amd'), nv())[0].message, /a ROCm image on an NVIDIA node/);
  assert.deepEqual(sev(img('13.0'), amd), ['vendor-mismatch:blocker']);
  assert.match(checkNode(img('13.0'), amd)[0].action, /ROCm build/);
  assert.deepEqual(sev(img(null, 'amd'), amd), ['rocm-not-checked:unknown']);
  assert.deepEqual(sev(img(null, null), nv()), ['image-cuda-unknown:unknown']);
});

test('nodes: GPU Feature Discovery labels, older label names, family and product fallbacks, AMD and CPU nodes', () => {
  const ns = readNodes(fs.readFileSync(EX('cuda-nodes.json'), 'utf8'), 'cuda-nodes.json');
  assert.equal(ns.length, 8);
  const h = ns.find(n => n.node === 'h100-b1');
  assert.deepEqual([h.vendor, h.driver, h.cudaDriver, h.cc, h.ccFrom, h.pool], ['nvidia', '580.95.05', '13.0', 9.0, 'labels', 'h100-old']);
  assert.equal(ns.find(n => n.node === 'mi300x-e1').vendor, 'amd');
  assert.equal(ns.find(n => n.node === 'cpu-f1').vendor, null);
  const old = readNodes(JSON.stringify(node('o', { 'nvidia.com/cuda.driver.major': '570', 'nvidia.com/cuda.driver.minor': '86', 'nvidia.com/cuda.driver.rev': '15',
    'nvidia.com/cuda.runtime.major': '12', 'nvidia.com/cuda.runtime.minor': '8', 'nvidia.com/gpu.family': 'volta' })), 'o.json')[0];
  assert.deepEqual([old.driver, old.cudaDriver, old.cc, old.ccFrom], ['570.86.15', '12.8', 7.0, 'family']);
  const split = readNodes(JSON.stringify(node('s', { 'nvidia.com/cuda.driver-version.major': '595', 'nvidia.com/cuda.driver-version.minor': '58', 'nvidia.com/cuda.driver-version.revision': '03',
    'nvidia.com/cuda.runtime-version.major': '13', 'nvidia.com/cuda.runtime-version.minor': '2', 'nvidia.com/gpu.product': 'NVIDIA-L40S' })), 's.json')[0];
  assert.deepEqual([split.driver, split.cudaDriver, split.cc, split.ccFrom], ['595.58.03', '13.2', 8.9, 'product']);
  const bare = readNodes(JSON.stringify(node('b', {}, { 'nvidia.com/gpu': '1' })), 'b.json')[0];
  assert.deepEqual([bare.vendor, bare.driver, bare.cc, bare.pool], ['nvidia', null, null, null]);
  const yaml = readNodes('apiVersion: v1\nkind: Node\nmetadata:\n  name: y\n  labels:\n    nvidia.com/cuda.driver-version.full: 580.95.05\n    nvidia.com/gpu.compute.major: 9\n    nvidia.com/gpu.compute.minor: 0\n', 'y.yaml')[0];
  assert.deepEqual([yaml.driver, yaml.cc], ['580.95.05', 9.0]);
});

test('nodes: DRA ResourceSlices (the NVIDIA driver\'s attributes), merged with the Node objects for labels', () => {
  const dra = readNodes(fs.readFileSync(DRA, 'utf8'), 'dra.json');
  assert.deepEqual(dra.map(n => n.node).sort(), ['node-a', 'node-b', 'node-c']);
  const a = dra.find(n => n.node === 'node-a');
  assert.deepEqual([a.vendor, a.driver, a.cudaDriver, a.cc, a.ccFrom, a.labels, a.from], ['nvidia', '580.95.5', '13.0.0', 9.0, 'dra', null, 'dra']);
  const slice = { kind: 'ResourceSlice', spec: { driver: 'gpu.nvidia.com', nodeName: 'n1', pool: { name: 'n1' }, devices: [
    { name: 'nic-0', attributes: { type: { string: 'nic' } } },
    { name: 'gpu-0', attributes: { 'gpu.nvidia.com/driverVersion': { version: '570.124.6' }, productName: { string: 'Tesla V100' }, architecture: { string: 'Volta' } } }] } };
  const amdSlice = { kind: 'ResourceSlice', spec: { driver: 'gpu.amd.com', nodeName: 'm1', devices: [{ name: 'gpu-0', attributes: {} }] } };
  const other = { kind: 'ResourceSlice', spec: { driver: 'dra.example.com', nodeName: 'x', devices: [{ name: 'd' }] } };
  const noNode = { kind: 'ResourceSlice', spec: { driver: 'gpu.nvidia.com', devices: [{ name: 'gpu-0' }] } };
  const merged = readNodes(JSON.stringify({ kind: 'List', items: [node('n1', { 'karpenter.sh/nodepool': 'p', 'nvidia.com/gpu.family': 'volta' }), slice, amdSlice, other, noNode] }), 'm.json');
  const n1 = merged.find(n => n.node === 'n1');
  assert.deepEqual([n1.driver, n1.cc, n1.ccFrom, n1.pool, n1.from], ['570.124.6', 7.0, 'family', 'p', 'node+dra']);
  assert.equal(merged.find(n => n.node === 'm1').vendor, 'amd');
  assert.ok(!merged.some(n => n.node === 'x'));
  const productOnly = readNodes(JSON.stringify({ kind: 'ResourceSlice', spec: { driver: 'gpu.nvidia.com', nodeName: 'q', devices: [{ name: 'gpu-0', basic: { attributes: { productName: { string: 'NVIDIA H200' } } } }] } }), 'q.json')[0];
  assert.deepEqual([productOnly.cc, productOnly.ccFrom], [9.0, 'product']);
  // a measured CC from a second file beats one guessed from the family
  const m = mergeNodes([{ node: 'z', vendor: 'nvidia', cc: 7.0, ccFrom: 'family', labels: {}, from: 'node' }, { node: 'z', vendor: 'nvidia', cc: 7.5, ccFrom: 'dra', driver: '580', labels: null, from: 'dra' }])[0];
  assert.deepEqual([m.cc, m.ccFrom, m.driver], [7.5, 'dra', '580']);
});

test('nodes: CSV with optional labels; bad rows and empty or unrecognised files are usage errors', () => {
  const ns = readNodes('node,pool,vendor,driver,gpu,computeCapability,labels\nc1,p1,nvidia,580.95.05,NVIDIA H100,,team=a;tier=gold\nc2,p2,amd,,MI300X,,\nc3,p3,nvidia,,Tesla V100,7.0,\n', 'n.csv');
  assert.deepEqual(ns.map(n => [n.node, n.vendor, n.driver, n.cc, n.ccFrom]), [['c1', 'nvidia', '580.95.05', 9.0, 'product'], ['c2', 'amd', null, null, null], ['c3', 'nvidia', null, 7.0, 'csv']]);
  assert.deepEqual(ns[0].labels, { team: 'a', tier: 'gold' });
  assert.equal(ns[1].labels, null);
  assert.throws(() => readNodes('node,vendor\nc1,intel\n', 'n.csv'), /vendor is nvidia or amd/);
  assert.throws(() => readNodes('node,vendor,computeCapability\nc1,nvidia,nine\n', 'n.csv'), /computeCapability/);
  assert.throws(() => readNodes('pool,vendor\n,nvidia\n', 'n.csv'), /node name is required/);
  assert.throws(() => readNodes('  ', 'e.json'), /empty/);
  assert.throws(() => readNodes('{"kind":"Pod","metadata":{"name":"p"}}', 'p.json'), /no Node or ResourceSlice/);
});

test('engines: manifests (Deployment, LeaderWorkerSet leader/worker, DisaggregatedSet roles), profiles, and errors', () => {
  const ex = readEngines(fs.readFileSync(EX('cuda-engines.yaml'), 'utf8'), EX('cuda-engines.yaml'));
  assert.deepEqual(ex.map(e => e.name), ['chat-vllm/vllm', 'llmd-decode/leader/vllm', 'llmd-decode/worker/vllm', 'batch-sglang/sglang', 'trtllm-worker/worker', 'embed-rocm/vllm']);
  assert.equal(ex[0].wants, 'nvidia'); assert.equal(ex[5].wants, 'amd');
  assert.deepEqual(ex[3].nodeSelector, { 'karpenter.sh/nodepool': 'a100-legacy' });
  assert.equal(ex[1].terms.length, 1);
  const guide = readEngines(fs.readFileSync(GUIDE, 'utf8'), GUIDE);
  assert.deepEqual(guide.map(e => e.name).sort(), ['pd-disagg-vllm/decode/modelserver', 'pd-disagg-vllm/prefill/modelserver'], 'the routing sidecar has no GPU and is not an engine');
  // DRA: a pod that claims devices counts even without GPU limits or an engine image
  const dra = readEngines(JSON.stringify({ kind: 'Pod', metadata: { name: 'p' }, spec: { resourceClaims: [{ name: 'gpu' }], containers: [{ name: 'c', image: 'my/app:1', env: [{ name: 'CUDA_VERSION', value: '13.0.1' }, { name: 'S', valueFrom: {} }] }] } }), 'p.json');
  assert.deepEqual([dra[0].name, dra[0].wants, dra[0].env], ['p/c', null, { CUDA_VERSION: '13.0.1', S: null }]);
  const profs = readEngines(JSON.stringify([{ name: 'a', image: 'x/y:cu128', nodeSelector: { pool: 1 } }, { image: 'z/w:1', vendor: 'amd', env: { K: 'v' } }]), 'list.json');
  assert.deepEqual(profs.map(p => [p.name, p.wants, p.nodeSelector]), [['a', null, { pool: '1' }], ['list.json#2', 'amd', {}]]);
  assert.equal(readEngines('image: x/y:cu130\n', 'one.yaml')[0].name, 'one.yaml');
  assert.throws(() => engineFromProfile({ image: 'x', model: 'm' }, 'p'), /unknown profile field model/);
  assert.throws(() => engineFromProfile({ image: '' }, 'p'), /image must be/);
  assert.throws(() => engineFromProfile({ image: 'x', vendor: 'intel' }, 'p'), /vendor is nvidia or amd/);
  assert.throws(() => engineFromProfile({ image: 'x', nodeSelector: ['a'] }, 'p'), /nodeSelector must be/);
  assert.throws(() => readEngines(JSON.stringify(deploy('web', 'nginx:1', { limits: { cpu: '1' } })), 'w.json'), /no GPU container/);
  assert.throws(() => readEngines(' ', 'e.yaml'), /empty/);
});

test('scheduling: nodeSelector, In/NotIn/Exists/DoesNotExist/Gt, OR of terms, GPU resource vendor; unevaluable affinity counts every GPU node', () => {
  const ns = readNodes(fs.readFileSync(EX('cuda-nodes.json'), 'utf8'), 'cuda-nodes.json');
  const names = (e) => schedulable(e, ns).nodes.map(n => n.node).sort();
  const e = (o = {}) => ({ name: 'e', nodeSelector: {}, terms: [], wants: null, ...o });
  assert.equal(names(e()).length, 7, 'every GPU node, no CPU node');
  assert.deepEqual(names(e({ wants: 'amd' })), ['mi300x-e1']);
  assert.deepEqual(names(e({ nodeSelector: { 'karpenter.sh/nodepool': 'h100-new' } })), ['h100-a1', 'h100-a2']);
  const notIn = aff({ key: 'karpenter.sh/nodepool', operator: 'NotIn', values: ['v100', 'a100-legacy', 'mi300x'] }).nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms;
  assert.deepEqual(names(e({ terms: notIn })), ['h100-a1', 'h100-a2', 'h100-b1', 'h100-b2']);
  assert.deepEqual(names(e({ terms: [{ matchExpressions: [{ key: 'nvidia.com/gpu.family', operator: 'Exists' }, { key: 'nvidia.com/gpu.family', operator: 'In', values: ['volta'] }] }, { matchExpressions: [{ key: 'karpenter.sh/nodepool', operator: 'In', values: ['a100-legacy'] }] }] })), ['a100-c1', 'v100-d1']);
  assert.deepEqual(names(e({ terms: [{ matchExpressions: [{ key: 'nvidia.com/gpu.product', operator: 'DoesNotExist' }] }] })), ['mi300x-e1']);
  const gt = schedulable(e({ terms: [{ matchExpressions: [{ key: 'nvidia.com/cuda.driver-version.major', operator: 'Gt', values: ['579'] }] }] }), ns);
  assert.deepEqual(gt.nodes.map(n => n.node).sort(), ['h100-a1', 'h100-a2', 'h100-b1', 'h100-b2', 'v100-d1']); assert.deepEqual(gt.notes, []);
  assert.match(schedulable(e({ terms: [{ matchFields: [{ key: 'metadata.name', operator: 'In', values: ['x'] }] }] }), ns).notes[0], /cannot evaluate/);
  // nodes known only from DRA have no labels: they match, and the engine says so
  const unl = [{ node: 'd1', vendor: 'nvidia', labels: null }, { node: 'd2', vendor: 'nvidia', labels: { pool: 'b' } }];
  const s = schedulable(e({ nodeSelector: { pool: 'a' } }), unl);
  assert.deepEqual(s.nodes.map(n => n.node), ['d1']); assert.match(s.notes[0], /1 node has no labels/);
  assert.deepEqual(schedulable(e(), unl).notes, [], 'no selector: nothing to say');
});

test('the example fleet: blocked, a half-failing rollout, and the drivers that clear it', () => {
  const engines = readEngines(fs.readFileSync(EX('cuda-engines.yaml'), 'utf8'), 'cuda-engines.yaml');
  const r = preflight(engines, readNodes(fs.readFileSync(EX('cuda-nodes.json'), 'utf8'), 'cuda-nodes.json'));
  assert.equal(r.verdict, 'blocked');
  assert.deepEqual(r.counts, { blocker: 2, warning: 1, unknown: 1, ok: 2 });
  assert.deepEqual(r.engines.map(e => [e.name, e.status]), [['batch-sglang/sglang', 'blocker'], ['chat-vllm/vllm', 'blocker'], ['trtllm-worker/worker', 'warning'],
    ['embed-rocm/vllm', 'unknown'], ['llmd-decode/leader/vllm', 'ok'], ['llmd-decode/worker/vllm', 'ok']]);
  const chat = r.engines.find(e => e.name === 'chat-vllm/vllm');
  assert.deepEqual([chat.cuda, chat.cudaFrom, chat.schedulable, chat.starts, chat.blocked, chat.split], ['13.2.1', 'table', 6, 4, 2, true]);
  assert.deepEqual(chat.groups.map(g => [g.status, g.pools[0], g.count]), [['blocker', 'a100-legacy', 1], ['blocker', 'v100', 1], ['warning', 'h100-old', 2], ['ok', 'h100-new', 2]]);
  const ll = r.engines.find(e => e.name === 'llmd-decode/leader/vllm');
  assert.deepEqual(ll.groups.map(g => g.status), ['ok', 'ok'], '580.95.05 is exactly the 13.0.2 toolkit driver');
  assert.deepEqual(r.fleet.split.map(s => s.engine), ['chat-vllm/vllm']);
  assert.deepEqual(r.fleet.driverUpgrade.clearsBlockers, { driver: '580.65.06', engines: ['batch-sglang/sglang', 'chat-vllm/vllm'], nodesBelow: ['a100-c1'] });
  assert.deepEqual(r.fleet.driverUpgrade.clearsAll, { driver: '595.58.03', engines: ['batch-sglang/sglang', 'chat-vllm/vllm', 'trtllm-worker/worker'], nodesBelow: ['a100-c1', 'h100-b1', 'h100-b2', 'v100-d1'] });
  assert.deepEqual(r.nodes, { total: 8, gpu: 7, groups: r.nodes.groups });
  assert.equal(r.nodes.groups.reduce((a, g) => a + g.count, 0), 7);
});

test('preflight: an engine no node can take is unknown with a note; all-ok fleets; no GPU nodes is a usage error', () => {
  const ns = [nv({ node: 'a', labels: { pool: 'x' } })];
  const none = preflight([engineFromProfile({ image: 'x/y:cu130', nodeSelector: { pool: 'nope' } }, 'p')], ns);
  assert.equal(none.engines[0].status, 'unknown'); assert.match(none.engines[0].notes[0], /no GPU node/);
  assert.equal(none.verdict, 'unknown');
  const ok = preflight([engineFromProfile({ image: 'x/y:cuda13.2.1' }, 'p')], ns);
  assert.equal(ok.verdict, 'ok'); assert.equal(ok.fleet.driverUpgrade, null); assert.deepEqual(ok.fleet.split, []);
  const ov = preflight([engineFromProfile({ image: 'x/y:cu130' }, 'p')], ns, { cuda: { 'x/y:cu130': 'rocm' } });
  assert.equal(ov.engines[0].groups[0].findings[0].id, 'vendor-mismatch', 'an override wins over the tag');
  assert.throws(() => preflight([], ns), /no engines/);
  assert.throws(() => preflight([engineFromProfile({ image: 'x' }, 'p')], [{ node: 'c', vendor: null }]), /no GPU nodes/);
});

test('the real llm-d P/D guide: placeholder images are unknown until --cuda names them', () => {
  const engines = readEngines(fs.readFileSync(GUIDE, 'utf8'), GUIDE), ns = [nv({ node: 'h', driver: '580.95.05' })];
  assert.ok(preflight(engines, ns).engines.every(e => e.status === 'unknown' && e.groups[0].findings[0].id === 'image-cuda-unknown'));
  const named = preflight(engines, ns, { cuda: parseOverrides(['REPLACE_MODEL_SERVER_IMAGE=13.0.2']) });
  assert.ok(named.engines.every(e => e.status === 'ok'), JSON.stringify(named.engines.map(e => e.status)));
});

test('CLI: text, --json, --fail exits 3, stdin, and usage errors exit 2', () => {
  const base = ['--profile', EX('cuda-engines.yaml'), '--nodes', EX('cuda-nodes.json')];
  const t = cli(base);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /^CUDA preflight: blocked \(2 blocked, 1 warnings, 1 unknown, 2 ok\) across 6 engines and 7 GPU nodes/);
  assert.match(t.stdout, /Rollouts that would half-fail:\n {2}chat-vllm\/vllm starts on 4 of 6/);
  assert.match(t.stdout, /595\.58\.03 or later clears every driver finding/);
  assert.match(t.stdout, /cuda-toolkit-release-notes/);
  const j = cli([...base, '--json', '--fail']);
  assert.equal(j.status, 3);
  assert.equal(JSON.parse(j.stdout).blocking, 2);
  const ok = cli(['--profile', '-', '--nodes', EX('cuda-nodes.json'), '--cuda', 'my/engine=13.0.2', '--fail', '--json'],
    JSON.stringify({ image: 'my/engine:1', nodeSelector: { 'karpenter.sh/nodepool': 'h100-new' } }));
  assert.equal(ok.status, 0, ok.stderr); assert.equal(JSON.parse(ok.stdout).verdict, 'ok');
  const out = path.join(dir, 'r.json');
  assert.equal(cli([...base, '--out', out]).status, 0);
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).verdict, 'blocked');
  for (const [args, re] of [[['--profile', EX('cuda-engines.yaml')], /missing --nodes/], [['--nodes', EX('cuda-nodes.json')], /missing --profile/],
    [[...base, '--cuda', 'bad'], /--cuda takes IMAGE=VERSION/], [['--profile', '-', '--nodes', '-'], /stdin/]]) {
    const r = cli(args, '');
    assert.equal(r.status, 2, args.join(' ')); assert.match(r.stderr, re);
  }
  const csv = write('n.csv', 'node,vendor,driver\n');
  const bad = cli(['--profile', EX('cuda-engines.yaml'), '--nodes', csv]);
  assert.equal(bad.status, 2); assert.match(bad.stderr, /no GPU nodes/);
  const help = cli(['--help']);
  assert.equal(help.status, 0); assert.match(help.stdout, /--cuda/);
});
