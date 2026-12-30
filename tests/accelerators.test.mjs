// The shared accelerator registry: one list of chips and vendor adapters behind the sizer, FleetScope, fleetops' power
// model and serving manifests, and gpu-health's vendor profiles.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { VENDORS as GH } from '../gpu-health/src/vendors.mjs';
import { tdpOf } from '../fleetops/src/power.mjs';
import { planDeployment } from '../fleetops/src/serving.mjs';
import { k8sNodes } from '../fleetops/src/adapters/live.mjs';

const require = createRequire(import.meta.url);
const R = require('../inference-sizer/src/accelerators.js'), C = require('../inference-sizer/src/catalog.js'), E = require('../fleetscope/src/engine.js');

test('registry: every chip is a valid sizer entry, ids are unique, every vendor has an adapter and a gpu-health profile', () => {
  const ids = R.ACCELERATORS.concat(R.OTHER_SKUS).flatMap(a => [a.id, a.short].filter(Boolean));
  assert.equal(new Set(ids).size, ids.length);
  for (const a of R.ACCELERATORS) {
    const v = C.validateGPU(a);
    assert.ok(v.ok, `${a.id}: ${v.errors.join('; ')}`);
    for (const k of ['match', 'vendorKey', 'kind', 'source']) assert.ok(a[k], `${a.id} has ${k}`);
    if (a.kind === 'gpu') assert.ok(a.tdpW > 0, `${a.id} has board power`);
    if (a.kind === 'tpu') assert.ok(a.gkeAccelerator, `${a.id} has its GKE accelerator label`);
    assert.ok(/^https:\/\//.test(a.source));
  }
  // vendors whose gpu-health profile lands separately: sizing works without one, health checks don't yet
  const HEALTH_PENDING = { gaudi: 'Intel Gaudi profile: the vendor-kit health PR', neuron: 'AWS Neuron profile: the vendor-kit health PR', intel: 'Crescent Island: no exporter published yet',
    ascend: 'NPU-Exporter profile: the gpu-health Ascend PR (#315)', hygon: 'dcu-exporter metric names not sourced yet' };
  for (const a of R.ACCELERATORS.concat(R.OTHER_SKUS)) {
    assert.ok(R.VENDORS[a.vendorKey], `${a.id}: adapter for ${a.vendorKey}`);
    assert.ok(GH[a.vendorKey] || HEALTH_PENDING[a.vendorKey], `${a.id}: gpu-health profile for ${a.vendorKey}`);
  }
  for (const [k, v] of Object.entries(R.VENDORS)) {
    for (const f of ['productLabels', 'smi', 'collectives', 'images']) assert.ok(v[f], `${k}.${f}`);
    assert.ok(v.k8sResource === null || /^[a-z0-9.-]+\/[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?$/.test(v.k8sResource), `${k}.k8sResource is a device plugin resource or null`);
  }
});

test('registry: telemetry SKU names resolve to the most specific chip (power falls back to its board power)', () => {
  const cases = {
    'NVIDIA GB200': 'GB200-NVL72', 'NVIDIA GB300': 'GB300-NVL72', 'NVIDIA B200': 'B200', 'NVIDIA B300 SXM6 AC': 'B300', 'NVIDIA H200': 'H200', 'NVIDIA H20': 'H20',
    'NVIDIA H100 80GB HBM3': 'H100', 'NVIDIA H100 PCIe': 'H100-PCIe', 'NVIDIA H800': 'H100', 'NVIDIA A100-SXM4-80GB': 'A100', 'NVIDIA A100 80GB PCIe': 'A100-PCIe',
    'NVIDIA L40S': 'L40S', 'NVIDIA L4': 'L4', 'NVIDIA A10': 'A10', 'Tesla T4': 'T4', 'Tesla V100-SXM2-32GB': 'V100',
    'AMD Instinct MI300X': 'MI300X', 'AMD Instinct MI325X OAM': 'MI325X', 'AMD Instinct MI355X': 'MI355X', 'AMD Instinct MI350X': 'MI350X', 'AMD Instinct MI250X': 'MI250',
    'MI355X': 'MI355X', 'GB300': 'GB300-NVL72', 'unknown-chip': null, '': null,
    'NVIDIA Vera Rubin': 'VR200-NVL72', 'NVIDIA R200': 'VR200-NVL72', 'VR200': 'VR200-NVL72', 'NVIDIA Rubin CPX': null, 'AMD Instinct MI455X': 'MI455X-Helios', 'AMD Instinct MI450X': 'MI450X-Helios', 'MI450X': 'MI450X-Helios',
    'NVIDIA RTX PRO 6000 Blackwell Server Edition': 'RTX-PRO-6000', 'NVIDIA RTX 6000 Ada Generation': null,
    // the AMD node labeller's amd.com/gpu.product-name and amd-smi's name: an MI350P is not an MI350X
    'AMD_Instinct_MI350P': 'MI350P', 'AMD Instinct MI350P': 'MI350P', 'MI350P': 'MI350P', 'AMD_Instinct_MI350X_OAM': 'MI350X',
  };
  for (const [sku, id] of Object.entries(cases)) assert.equal((R.match(sku) || {}).id || null, id, sku);
  // the values the old hard-coded power table had, unchanged
  const old = { 'GB200': 1200, 'B300': 1100, 'B200': 1000, 'H200': 700, 'H100 PCIe': 350, 'H100': 700, 'H800': 700, 'H20': 400, 'A100 PCIe': 300, 'A100': 400, 'A800': 400,
    'L40S': 350, 'L4': 72, 'A10': 150, 'T4': 70, 'MI325X': 1000, 'MI300X': 750, 'MI250': 560, 'V100': 300 };
  for (const [sku, w] of Object.entries(old)) assert.equal(tdpOf(`NVIDIA ${sku}`.replace(/NVIDIA (MI)/, 'AMD Instinct $1')), w, sku);
  assert.equal(tdpOf('AMD Instinct MI355X'), 1400);
  // MI350P: 600 W TBP from AMD's product page, where it used to take the MI350X's 1000 W
  assert.equal(tdpOf('AMD_Instinct_MI350P'), 600);
  assert.equal(tdpOf('AMD Instinct MI350X'), 1000);
  assert.equal(tdpOf(null), null);
  assert.equal(R.vendorKeyOf('AMD'), 'amd'); assert.equal(R.vendorKeyOf('NVIDIA H100 80GB HBM3'), 'nvidia'); assert.equal(R.vendorKeyOf({ id: 'MI355X' }), 'amd');
  assert.throws(() => R.vendor('acme-npu'), /no vendor adapter for acme-npu; known: nvidia, amd, tpu, gaudi, neuron, sambanova, ascend, hygon, intel/);
});

test('registry: the sizer catalog and FleetScope read it (same figures for the chips they had, plus the new ones)', () => {
  for (const id of ['MI325X', 'MI355X', 'GB300-NVL72']) assert.ok(C.GPUS.find(g => g.id === id), id);
  assert.equal(C.GPUS[0].id, 'B200', 'the default GPU is unchanged');
  const was = { A100: [80, 2.0, 312, 312, 0.9, 1.6, 400], L40S: [48, 0.864, 362, 733, 0.7, 1.1, 350], H100: [80, 3.35, 989, 1979, 1.4, 2.4, 700], H200: [141, 4.8, 989, 1979, 2.0, 3.5, 700],
    MI300X: [192, 5.3, 1307, 2615, 1.5, 2.6, 750], B200: [180, 8.0, 2250, 4500, 3.2, 5.5, 1000], B300: [262, 8.0, 2250, 4500, 4.0, 7.0, 1100], GB200: [186, 8.0, 2500, 5000, 3.6, 6.0, 1200] };
  for (const [k, v] of Object.entries(was)) { const g = E.GPUS[k]; assert.deepEqual([g.hbm, g.bw, g.bf16, g.fp8, g.onprem, g.rent, g.tdpW], v, k); }
  assert.deepEqual(Object.keys(E.GPUS).slice(0, 8), Object.keys(was), 'FleetScope keeps its order');
  for (const k of ['GB300', 'MI325X', 'MI355X', 'MI350P']) assert.ok(E.GPUS[k] && E.GPUS[k].hbm > 0, k);
  // MI350P: AMD's product page figures, dense, per card; a PCIe card in an 8-card server
  const p = C.GPUS.find(g => g.id === 'MI350P');
  assert.deepEqual([p.hbmGB, p.hbmTBs, p.tfBf16, p.tfFp8, p.tfFp4, p.tdpW, p.scaleUpGBs, p.domain], [144, 4, 1150, 2300, 4600, 600, 64, 8]);
  assert.ok(!p.estimated && !/estimated/.test(p.label));
  assert.equal(R.vendor('MI350P').k8sResource, 'amd.com/gpu');
  // both pages inline the registry ahead of the code that reads it
  for (const f of ['inference-sizer/dist/index.html', 'fleetscope/dist/index.html']) {
    const h = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.ok(h.indexOf('root.AIInfraAccelerators = api') > 0 && h.indexOf('root.AIInfraAccelerators = api') < h.indexOf('AIInfraAccelerators;'), f);
  }
});

test('vendor adapters: manifests take the resource, image and KV buffer from the chip\'s vendor', () => {
  const amd = planDeployment({ model: 'llama33-70b', gpu: 'MI355X', nodes: 1, name: 'chat' });
  assert.equal(amd.vendor, 'amd');
  assert.match(amd.yaml, /amd\.com\/gpu/); assert.match(amd.yaml, /image: rocm\/vllm:latest/); assert.doesNotMatch(amd.yaml, /nvidia\.com/);
  const nv = planDeployment({ model: 'llama33-70b', gpu: 'GB300-NVL72', nodes: 1, name: 'chat' });
  assert.equal(nv.vendor, 'nvidia'); assert.match(nv.yaml, /nvidia\.com\/gpu/);
  const pd = planDeployment({ model: 'llama33-70b', gpu: 'MI300X', rate: 20, isl: 8000, osl: 300, mode: 'disagg', name: 'pd' });
  assert.match(pd.yaml, /vllm-openai-rocm/); assert.match(pd.yaml, /kv_buffer_device\\?":\\?"cpu/);
  // Kubernetes inventory reads each vendor's resource and product label
  const nodes = k8sNodes({ items: [
    { metadata: { name: 'a', labels: { 'amd.com/gpu.product-name': 'AMD_Instinct_MI355X' } }, status: { capacity: { 'amd.com/gpu': '8' } } },
    { metadata: { name: 'n', labels: { 'nvidia.com/gpu.product': 'NVIDIA-GB300' } }, status: { capacity: { 'nvidia.com/gpu': '4' } } }] }, { t: 1 });
  assert.deepEqual(nodes.map(n => [n.node, n.vendor, n.sku, n.devices]), [['a', 'amd', 'AMD_Instinct_MI355X', 8], ['n', 'nvidia', 'NVIDIA-GB300', 4]]);
});

test('registry: estimated chips say so in their label and name every figure no source gives', () => {
  const est = R.ACCELERATORS.filter(a => a.estimated);
  assert.deepEqual(est.map(a => a.id), ['Gaudi3', 'Trainium2', 'Trainium3', 'SN50', 'CrescentIsland', 'Inferentia2', 'SN40L']);
  for (const a of R.ACCELERATORS) {
    assert.equal(/\(estimated\)$/.test(a.label), !!a.estimated, `${a.id}: the label ends in (estimated) exactly when it is`);
    if (!a.estimated) continue;
    assert.ok(a.estimated.basis && a.estimated.note.length > 40, `${a.id}: basis and note`);
    for (const f of a.estimated.assumed) assert.ok(f in a, `${a.id}: assumed field ${f} exists on the entry`);
  }
  assert.deepEqual(R.byId('CrescentIsland').estimated.assumed.slice(0, 3), ['hbmTBs', 'tfBf16', 'tfFp8'], 'Intel publishes neither bandwidth nor throughput');
  // telemetry and instance names resolve to the new chips, and nothing older moves
  const cases = { 'HL-325L': 'Gaudi3', 'Intel Gaudi 3': 'Gaudi3', 'trn2.48xlarge': 'Trainium2', 'Trainium3': 'Trainium3', 'SambaNova SN50': 'SN50', 'Intel Crescent Island': 'CrescentIsland',
    'HL-205': null, 'Trainium': null, 'SN30': null, 'NVIDIA H100 80GB HBM3': 'H100', 'AMD Instinct MI355X': 'MI355X' };
  for (const [sku, id] of Object.entries(cases)) assert.equal((R.match(sku) || {}).id || null, id, sku);
  assert.deepEqual(R.instanceOf('trn2.48xlarge'), { cloud: 'aws', chip: 'Trainium2', gpus: 16 });
  // the sizer catalog keeps the mark; cloud-only chips stay out of FleetScope's power model, the rest join it
  assert.ok(C.GPUS.find(g => g.id === 'SN50').estimated);
  assert.ok(E.GPUS.Gaudi3 && E.GPUS.CRI && !E.GPUS.Trn2 && !E.GPUS.SN50);
  assert.equal(tdpOf('HL-325L'), 900);
});

test('vendor adapters: Gaudi, Neuron and Intel nodes are counted by their device plugin resource; no image is guessed', () => {
  const nodes = k8sNodes({ items: [
    { metadata: { name: 'g', labels: {} }, status: { capacity: { 'habana.ai/gaudi': '8' } } },
    { metadata: { name: 't', labels: { 'node.kubernetes.io/instance-type': 'trn2.48xlarge' } }, status: { capacity: { 'aws.amazon.com/neuron': '16' } } },
    { metadata: { name: 'x', labels: {} }, status: { capacity: { 'gpu.intel.com/xe': '8' } } }] }, { t: 1 });
  assert.deepEqual(nodes.map(n => [n.node, n.vendor, n.devices]), [['g', 'gaudi', 8], ['t', 'neuron', 16], ['x', 'intel', 8]]);
  assert.equal(nodes[1].sku, 'Trainium2', 'the instance type names the chip');
  assert.throws(() => planDeployment({ model: 'llama33-70b', gpu: 'Gaudi3', nodes: 1, name: 'chat' }), /no validated vLLM image for Intel Gaudi here: pass --image/);
  assert.throws(() => planDeployment({ model: 'llama33-70b', gpu: 'SN50', nodes: 6, name: 'chat' }), /SambaNova has no Kubernetes device plugin resource/);
  const g = planDeployment({ model: 'llama33-70b', gpu: 'Gaudi3', nodes: 1, name: 'chat', image: 'registry.example.internal/vllm-gaudi:1.23' });
  assert.match(g.yaml, /habana\.ai\/gaudi/); assert.doesNotMatch(g.yaml, /nvidia\.com/);
});

test('registry: the inference chips already in service (Gaudi 2, Inferentia2, SN40L) carry their sources\' figures', () => {
  const pick = (id, ks) => ks.map(k => R.byId(id)[k]);
  const KS = ['hbmGB', 'hbmTBs', 'tfBf16', 'tfFp8', 'tdpW', 'domain'];
  // Intel's Gaudi 3 white paper, Tables 1 and 8; every figure published, so not estimated
  assert.deepEqual(pick('Gaudi2', KS), [96, 2.46, 432, 865, 600, 8]);
  assert.equal(R.byId('Gaudi2').estimated, undefined);
  assert.equal(R.byId('Gaudi2').scaleUpGBs, 21 * 100 / 8, '21 × 100 Gb/s ports in the all-to-all, in GB/s per direction');
  // AWS: 190 TFLOPS BF16 and cFP8, 32 GB at 820 GB/s per chip, 12 per inf2.48xlarge at $12.98/h
  assert.deepEqual(pick('Inferentia2', KS), [32, 0.82, 190, 190, undefined, 12]);
  assert.equal(R.byId('Inf2').price, +(12.98 / 12).toFixed(2));
  // SambaNova SN40L paper: 638 BF16 TFLOPS, 64 GB HBM at 1.8 TB/s, 8 per node, no FP8
  assert.deepEqual(pick('SN40L', KS), [64, 1.8, 638, 0, undefined, 8]);
  const cases = { 'HL-225H': 'Gaudi2', 'Intel Gaudi 2': 'Gaudi2', 'Gaudi2': 'Gaudi2', 'Intel Gaudi 3': 'Gaudi3', 'AWS Inferentia2': 'Inferentia2', 'inf2.48xlarge': 'Inferentia2', 'SambaNova SN40L': 'SN40L', 'SN50': 'SN50' };
  for (const [sku, id] of Object.entries(cases)) assert.equal((R.match(sku) || {}).id || null, id, sku);
  assert.equal(tdpOf('HL-225H'), 600);
  for (const [t, n] of [['inf2.xlarge', 1], ['inf2.8xlarge', 1], ['inf2.24xlarge', 6], ['inf2.48xlarge', 12]]) assert.deepEqual(R.instanceOf(t), { cloud: 'aws', chip: 'Inferentia2', gpus: n });
  const nodes = k8sNodes({ items: [{ metadata: { name: 'i', labels: { 'node.kubernetes.io/instance-type': 'inf2.48xlarge' } }, status: { capacity: { 'aws.amazon.com/neuron': '12' } } }] }, { t: 1 });
  assert.deepEqual(nodes.map(n => [n.vendor, n.sku, n.devices]), [['neuron', 'Inferentia2', 12]]);
  // Gaudi 2 publishes board power, so FleetScope simulates it; the cloud-only and powerless ones stay out
  assert.ok(E.GPUS.Gaudi2 && !E.GPUS.Inf2 && !E.GPUS.SN40L);
  for (const id of ['Gaudi2', 'Inferentia2', 'SN40L']) assert.ok(C.GPUS.find(g => g.id === id), id);
});
