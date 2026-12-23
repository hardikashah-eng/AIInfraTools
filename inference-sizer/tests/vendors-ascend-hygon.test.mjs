// Huawei Ascend and Hygon DCU nodes are recognized (vendor, kind, device plugin resource) but not sized.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const R = createRequire(import.meta.url)('../src/accelerators.js');

test('Ascend SKUs from MindCluster labels and npu-smi names match the most specific chip', () => {
  const cases = { 'huawei-Ascend910': 'Ascend-910', Ascend910B3: 'Ascend-910B', 'Ascend 910C': 'Ascend-910C', Ascend950DT: 'Ascend-950', 'Atlas 300I Duo Ascend310P': 'Ascend-310P' };
  for (const [sku, id] of Object.entries(cases)) {
    assert.equal(R.match(sku).id, id, sku);
    assert.equal(R.vendorKeyOf(sku), 'ascend', sku);
  }
  const v = R.vendor('Huawei Ascend');
  assert.equal(v.k8sResource, 'huawei.com/Ascend910');
  assert.equal(v.collectives, 'HCCL');
  assert.equal(v.images.vllm, 'quay.io/ascend/vllm-ascend');
});

test('Hygon DCUs match and carry HAMi\'s resource; no vLLM image is assumed', () => {
  assert.equal(R.match('Hygon BW1100').id, 'Hygon-BW1100');
  assert.equal(R.match('Hygon Z100L').id, 'Hygon-Z100');
  const v = R.vendor('hygon');
  assert.equal(v.k8sResource, 'hygon.com/dcunum');
  assert.equal(v.images.vllm, undefined);
});

test('the new patterns leave NVIDIA, AMD and TPU names where they were', () => {
  for (const [sku, id] of [['NVIDIA H100 80GB HBM3', 'H100'], ['H20', 'H20'], ['AMD Instinct MI300X', 'MI300X'], ['NVIDIA A100-SXM4-40GB', 'A100-40GB']]) assert.equal(R.match(sku).id, id, sku);
  assert.equal(R.byId('Ascend-910B'), null, 'recognized chips are not sizable');
});
